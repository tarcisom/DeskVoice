// A saída pelo navegador do atendente e a saída da IA pedida pelo AU (Etapas 3 e 4, Tarefa 8).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { encryptSecret, withSystem } from "@deskvoice/core";
import { loadTools } from "@deskvoice/tools";
import { createSimulatedEngine, type VoiceEngine } from "@deskvoice/voice-engine";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { openTestDbs } from "../../../packages/core/test/helpers";
import { ATTENDANT_GRACE_MS, outboundStatusOf } from "./attendants";
import { silentLogger } from "./log";
import { startOutboundCall } from "./outbound";
import { startVoiceServer, type VoiceServer } from "./server";
import { callOf, createAgent, createOrganization, createPhoneNumber, createTrunk, fakeAri, fakeClock, secretKey, testSchedule } from "./testing/db";
import { fakeAsterisk, waitFor, type FakeAsterisk } from "./testing/helpers";

const { app } = openTestDbs();
let scratch: string;
let server: VoiceServer | undefined;
const sockets: Array<WebSocket | FakeAsterisk> = [];
beforeAll(async () => (scratch = await mkdtemp(path.join(tmpdir(), "atendentes-saida-"))));
afterAll(() => rm(scratch, { recursive: true, force: true }));
afterEach(async () => {
  for (const socket of sockets.splice(0)) {
    if ("terminate" in socket) socket.terminate();
    else socket.socket.destroy();
  }
  await server?.close();
  server = undefined;
});

/**
 * Como o `scene` de `attendants-line.db.test.ts`, sem o StasisStart: o tronco tem um número em
 * `mode = 'attendants'`, há um agente `simulated` ligado (para a saída da IA) e a política de saída está
 * ligada o dia todo.
 */
async function outboundScene(label: string) {
  const organizationId = await createOrganization(app, label);
  const trunkId = await createTrunk(app, organizationId);
  const numberId = await createPhoneNumber(app, organizationId, trunkId, "+553130000003", null);
  await withSystem(app, (q) => q.exec("update phone_numbers set mode = 'attendants' where id = $1", [numberId]));
  const connector = { type: "deskcomm", url: "https://au.exemplo.com/wa", crmUrl: "https://au.exemplo.com", token: encryptSecret("dsk_x", secretKey) };
  await withSystem(app, (q) => q.exec("insert into settings (organization_id, key, value, secret) values ($1, 'whatsapp.connector', $2, true)", [organizationId, JSON.stringify(connector)]));
  const agentId = await createAgent(app, organizationId, { engine: "simulated" });
  await withSystem(app, (q) =>
    q.exec(
      "insert into outbound_policy (organization_id, enabled, window_start, window_end, timezone) values ($1, true, '00:00', '23:59', 'UTC') on conflict (organization_id) do update set enabled = true, window_start = '00:00', window_end = '23:59', timezone = 'UTC'",
      [organizationId],
    ),
  );
  const clock = fakeClock();
  const timers = testSchedule();
  const ari = fakeAri();
  const posted: Array<Record<string, unknown>> = [];
  const engines = new Map<string, VoiceEngine>([["simulated", createSimulatedEngine()]]);
  server = await startVoiceServer({
    db: app,
    clock,
    engines,
    tools: await loadTools(),
    ari,
    secretKey,
    audioSocketPort: 0,
    internalPort: 0,
    webPort: 0,
    internalToken: "t",
    trunksFile: path.join(scratch, `${organizationId}.conf`),
    recordingsDir: path.join(scratch, "recordings"),
    publicIp: null,
    host: "127.0.0.1",
    schedule: timers.schedule,
    resolveName: async () => ["192.0.2.53"],
    now: timers.now,
    attendantNet: {
      fetch: async (_url, init) => (posted.push(JSON.parse(String(init?.body)) as Record<string, unknown>), new Response("{}", { status: 202 })),
      lookup: async () => ["93.184.216.34"],
    },
  });
  const running = server;
  const deps = { db: app, ari, clock, calls: running.calls, log: silentLogger };
  return { organizationId, agentId, running, ari, deps, posted, timers };
}

function attendantSocket(port: number, ticket: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/voice-ws/atendente?ticket=${ticket}`);
  sockets.push(ws);
  const texts: Array<Record<string, unknown>> = [];
  const frames: Buffer[] = [];
  ws.on("message", (data: Buffer, binary: boolean) => (binary ? frames.push(data) : texts.push(JSON.parse(data.toString()) as Record<string, unknown>)));
  const closed = new Promise<number>((resolve) => ws.on("close", (code) => resolve(code)));
  return { ws, texts, frames, closed };
}

const TO = "+5531988887777";

async function internal(port: number, route: string, body: unknown): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`http://127.0.0.1:${port}${route}`, { method: "POST", headers: { "x-internal-token": "t", "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}

describe("o atendente liga pelo navegador", { timeout: 60_000 }, () => {
  it("cause_txt vira o status do contrato", () => {
    expect(outboundStatusOf("User busy")).toBe("busy");
    expect(outboundStatusOf("No answer")).toBe("no_answer");
    expect(outboundStatusOf("No user responding")).toBe("no_answer");
    expect(outboundStatusOf("Normal Clearing")).toBe("no_answer");
    expect(outboundStatusOf("Congestion")).toBe("failed");
    expect(outboundStatusOf(undefined)).toBe("failed");
  });

  it("toca no navegador, a pessoa atende, conversa e o atendente desliga", async () => {
    const { organizationId, running, ari, deps, posted } = await outboundScene("saida-ok");
    const started = await startOutboundCall(deps, { organizationId, toE164: TO, mode: "attendant", requestedBy: "u-9" });
    if (!("callId" in started)) throw new Error(`refused: ${started.code}`);
    const { callId } = started;
    expect(ari.originated.at(-1)).toMatchObject({ channelId: callId, context: "deskvoice-audio", variables: { AUDIOSOCKET_UUID: callId } });
    expect(await callOf(app, callId)).toMatchObject({ direction: "outbound", agent_id: null, status: "ringing" });
    const { ticket } = running.attendants.expectOutbound({ organizationId, callId, userId: "u-9" });
    const browser = attendantSocket(running.webPort, ticket);
    await waitFor(() => browser.texts.some((text) => text.type === "ringing"), "ringing in the browser");
    expect(await running.attendants.state({ organizationId, callId })).toEqual({ callId, status: "ringing", claimedBy: "u-9", endedReason: null });
    const asterisk = await fakeAsterisk(running.audioSocketPort);
    sockets.push(asterisk);
    asterisk.sendUuid(callId);
    await waitFor(() => browser.texts.some((text) => text.type === "connected"), "connected");
    await waitFor(async () => (await callOf(app, callId)).status === "in_progress", "in progress");
    asterisk.sendAudio(20);
    await waitFor(() => browser.frames.length > 0, "audio to the attendant");
    browser.ws.send(JSON.stringify({ type: "hangup" }));
    await waitFor(() => asterisk.closed, "the call to hang up");
    await waitFor(async () => (await callOf(app, callId)).status === "completed", "the call to complete");
    expect(await callOf(app, callId)).toMatchObject({ status: "completed", end_reason: "attendant_hangup" });
    await waitFor(() => posted.filter((b) => b.callId === callId).length === 2, "two events");
    expect(posted.filter((b) => b.callId === callId).map((b) => [b.type, b.origin, b.direction, b.userId])).toEqual([
      ["connected", "attendant_outbound", "outbound", "u-9"],
      ["ended", "attendant_outbound", "outbound", "u-9"],
    ]);
    expect(await running.attendants.state({ organizationId, callId })).toEqual({ callId, status: "ended", claimedBy: "u-9", endedReason: "attendant_hangup" });
  });

  it("ocupado: o navegador recebe ended/busy e o AU recebe ended/busy", async () => {
    const { organizationId, running, ari, deps, posted } = await outboundScene("saida-ocupado");
    const started = await startOutboundCall(deps, { organizationId, toE164: TO, mode: "attendant", requestedBy: "u-9" });
    if (!("callId" in started)) throw new Error("refused");
    const { ticket } = running.attendants.expectOutbound({ organizationId, callId: started.callId, userId: "u-9" });
    const browser = attendantSocket(running.webPort, ticket);
    await waitFor(() => browser.texts.some((text) => text.type === "ringing"), "ringing");
    ari.emit({ type: "ChannelDestroyed", channel: { id: started.callId }, cause_txt: "User busy" });
    expect(await browser.closed).toBe(1000);
    expect(browser.texts.at(-1)).toEqual({ type: "ended", status: "busy", reason: "busy" });
    await waitFor(() => posted.some((b) => b.callId === started.callId && b.type === "ended"), "ended");
    expect(posted.find((b) => b.callId === started.callId && b.type === "ended")).toMatchObject({ reason: "busy", userId: "u-9" });
  });

  it("o atendente desliga antes de atenderem: o canal cai e o motivo é attendant_hangup", async () => {
    const { organizationId, running, ari, deps, posted } = await outboundScene("saida-desiste");
    const started = await startOutboundCall(deps, { organizationId, toE164: TO, mode: "attendant", requestedBy: "u-9" });
    if (!("callId" in started)) throw new Error("refused");
    running.attendants.expectOutbound({ organizationId, callId: started.callId, userId: "u-9" });
    expect(await running.attendants.hangup({ organizationId, callId: started.callId })).toEqual({ ok: true });
    await waitFor(() => ari.log.includes(`hangup ${started.callId}`), "the channel hangup");
    ari.emit({ type: "ChannelDestroyed", channel: { id: started.callId }, cause_txt: "Normal Clearing" });
    await waitFor(() => posted.some((b) => b.callId === started.callId && b.type === "ended"), "ended");
    expect(posted.find((b) => b.callId === started.callId && b.type === "ended")).toMatchObject({ reason: "attendant_hangup" });
    // A chamada diz o mesmo que o AU recebeu, e a saída do atendente não abre revisão (não há agente).
    expect(await callOf(app, started.callId)).toMatchObject({ status: "failed", end_reason: "attendant_hangup" });
    expect(await withSystem(app, (q) => q.many("select 1 from tasks where call_id = $1 and kind = 'review_call'", [started.callId]))).toEqual([]);
  });

  it("o socket cai enquanto toca e o atendente não volta em 15 s: o canal cai com attendant_lost", async () => {
    const { organizationId, running, ari, deps, posted, timers } = await outboundScene("saida-some");
    let pass: { ticket: string } | undefined;
    const started = await startOutboundCall(deps, { organizationId, toE164: TO, mode: "attendant", requestedBy: "u-9" }, {
      beforeDial: (id) => (pass = running.attendants.expectOutbound({ organizationId, callId: id, userId: "u-9" })),
    });
    if (!("callId" in started) || !pass) throw new Error("refused");
    const browser = attendantSocket(running.webPort, pass.ticket);
    await waitFor(() => browser.texts.some((text) => text.type === "ringing"), "ringing");
    browser.ws.terminate();
    await waitFor(() => timers.held().includes(ATTENDANT_GRACE_MS), "the grace period");
    expect(ari.log).not.toContain(`hangup ${started.callId}`);
    timers.fire(ATTENDANT_GRACE_MS);
    await waitFor(() => ari.log.includes(`hangup ${started.callId}`), "the channel hangup");
    ari.emit({ type: "ChannelDestroyed", channel: { id: started.callId }, cause_txt: "Normal Clearing" });
    await waitFor(() => posted.some((b) => b.callId === started.callId && b.type === "ended"), "ended");
    expect(posted.find((b) => b.callId === started.callId && b.type === "ended")).toMatchObject({ reason: "attendant_lost", userId: "u-9" });
    expect(await callOf(app, started.callId)).toMatchObject({ status: "failed", end_reason: "attendant_lost" });
  });

  it("pela API interna: a saída entra na sala antes do originate, e o canal que cai logo de cara a encerra", async () => {
    const { organizationId, running, ari, posted } = await outboundScene("saida-cedo");
    const original = ari.originate.bind(ari);
    const seen: Array<unknown> = [];
    // O canal cai antes de o originate voltar (a operadora recusou na hora): a sala já precisa conhecer a chamada.
    ari.originate = async (params) => {
      seen.push(await running.attendants.state({ organizationId, callId: params.channelId ?? "" }));
      await original(params);
      ari.emit({ type: "ChannelDestroyed", channel: { id: params.channelId ?? "" }, cause_txt: "User busy" });
    };
    const response = await internal(running.internalPort, "/calls/outbound", { organizationId, toE164: TO, mode: "attendant", requestedBy: "u-9" });
    expect(response.status).toBe(200);
    const { callId, ticket } = response.body as { callId: string; ticket: string };
    expect(seen).toEqual([{ callId, status: "ringing", claimedBy: "u-9", endedReason: null }]);
    await waitFor(() => posted.some((b) => b.callId === callId && b.type === "ended"), "ended at the AU");
    // Nada ficou na sala: o estado é o do banco, e o passe não abre mais o socket.
    expect(await running.attendants.state({ organizationId, callId })).toMatchObject({ status: "ended" });
    expect(await attendantSocket(running.webPort, ticket).closed).toBe(4401);
  });

  it("pela API interna: o originate falha, a sala esquece a saída, o passe não vale e o AU recebe o erro", async () => {
    const { organizationId, running, ari } = await outboundScene("saida-falha");
    let ticket: string | undefined;
    const original = ari.originate.bind(ari);
    ari.originate = async () => {
      throw new Error("Allocation failed");
    };
    const response = await internal(running.internalPort, "/calls/outbound", { organizationId, toE164: TO, mode: "attendant", requestedBy: "u-9" });
    ari.originate = original;
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ code: "originate_failed" });
    const call = await withSystem(app, (q) => q.one<{ id: string }>("select id from calls where organization_id = $1", [organizationId]));
    const callId = call?.id ?? "";
    expect(await callOf(app, callId)).toMatchObject({ status: "failed" });
    expect(await running.attendants.state({ organizationId, callId })).toMatchObject({ status: "ended" });
    // O passe que a sala chegou a emitir antes do originate foi revogado junto.
    const failing = await startOutboundCall(
      { db: app, ari: { ...ari, originate: async () => Promise.reject(new Error("Allocation failed")) }, clock: fakeClock(), calls: running.calls, log: silentLogger },
      { organizationId, toE164: TO, mode: "attendant", requestedBy: "u-9" },
      { beforeDial: (id) => (ticket = running.attendants.expectOutbound({ organizationId, callId: id, userId: "u-9" }).ticket) },
    );
    expect(failing).toMatchObject({ code: "originate_failed" });
    if (!ticket) throw new Error("no ticket issued before the originate");
    expect(await attendantSocket(running.webPort, ticket).closed).toBe(4401);
  });

  it("a política barra: recusa com o código do motor e nenhuma discagem", async () => {
    const { organizationId, ari, deps } = await outboundScene("saida-barrada");
    await withSystem(app, (q) => q.exec("update outbound_policy set enabled = false where organization_id = $1", [organizationId]));
    const before = ari.originated.length;
    expect(await startOutboundCall(deps, { organizationId, toE164: TO, mode: "attendant", requestedBy: "u-9" })).toMatchObject({ code: "outbound_disabled" });
    expect(ari.originated.length).toBe(before);
  });

  it("saída da IA a pedido do AU que ninguém atendeu: outbound_result/no_answer", async () => {
    const { organizationId, agentId, ari, deps, posted } = await outboundScene("saida-ia");
    const started = await startOutboundCall(deps, { organizationId, toE164: TO, agentId, requestedBy: "u-9" });
    if (!("callId" in started)) throw new Error("refused");
    expect(await callOf(app, started.callId)).toMatchObject({ direction: "outbound", agent_id: agentId });
    ari.emit({ type: "ChannelDestroyed", channel: { id: started.callId }, cause_txt: "No answer" });
    await waitFor(() => posted.some((b) => b.callId === started.callId), "outbound_result");
    expect(posted.filter((b) => b.callId === started.callId)).toEqual([
      expect.objectContaining({ type: "outbound_result", origin: "ai_outbound", userId: "u-9", reason: "no_answer", direction: "outbound" }),
    ]);
  });

  it("o contactRef do pedido fica na chamada e volta em cada evento para o AU", async () => {
    const { organizationId, agentId, ari, deps, posted } = await outboundScene("saida-contact-ref");
    const started = await startOutboundCall(deps, { organizationId, toE164: TO, agentId, requestedBy: "u-9", contactRef: "c-42" });
    if (!("callId" in started)) throw new Error("refused");
    const row = await withSystem(app, (q) => q.one<{ contact_ref: string | null }>("select contact_ref from attendant_calls where call_id = $1", [started.callId]));
    expect(row).toEqual({ contact_ref: "c-42" });
    ari.emit({ type: "ChannelDestroyed", channel: { id: started.callId }, cause_txt: "No answer" });
    await waitFor(() => posted.some((b) => b.callId === started.callId), "outbound_result");
    expect(posted.filter((b) => b.callId === started.callId)).toEqual([expect.objectContaining({ type: "outbound_result", contactRef: "c-42" })]);
  });

  it("saída do agente sem requestedBy (painel, religação): nada vai para o AU", async () => {
    const { organizationId, agentId, ari, deps, posted } = await outboundScene("saida-painel");
    const started = await startOutboundCall(deps, { organizationId, toE164: TO, agentId });
    if (!("callId" in started)) throw new Error("refused");
    ari.emit({ type: "ChannelDestroyed", channel: { id: started.callId }, cause_txt: "No answer" });
    await waitFor(async () => (await callOf(app, started.callId)).status === "failed", "the call to fail");
    expect(await withSystem(app, (q) => q.many("select 1 from attendant_calls where call_id = $1", [started.callId]))).toEqual([]);
    expect(posted.filter((b) => b.callId === started.callId)).toEqual([]);
  });
});
