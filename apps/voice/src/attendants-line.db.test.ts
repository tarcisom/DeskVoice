import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ATTENDANT_RECORDING_SETTING, attendantRecordingPath, encryptSecret, withSystem } from "@deskvoice/core";
import { loadTools } from "@deskvoice/tools";
import { createSimulatedEngine, type VoiceEngine } from "@deskvoice/voice-engine";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { openTestDbs } from "../../../packages/core/test/helpers";
import { ATTENDANT_FRAME_BYTES } from "./attendant-audio";
import { attendantRecordingNotice, NOTICE_TAIL_MS } from "./attendant-recording";
import { ATTENDANT_GRACE_MS, ATTENDANT_RING_TIMEOUT_MS } from "./attendants";
import { startVoiceServer, type VoiceServer } from "./server";
import { callOf, createOrganization, createPhoneNumber, createTrunk, fakeAri, fakeClock, kindsOf, secretKey, testSchedule } from "./testing/db";
import { fakeAsterisk, waitFor, type FakeAsterisk } from "./testing/helpers";

const { app } = openTestDbs();
let scratch: string;
let server: VoiceServer | undefined;
const sockets: Array<WebSocket | FakeAsterisk> = [];
beforeAll(async () => (scratch = await mkdtemp(path.join(tmpdir(), "atendentes-"))));
afterAll(() => rm(scratch, { recursive: true, force: true }));
afterEach(async () => {
  for (const socket of sockets.splice(0)) {
    if ("terminate" in socket) socket.terminate();
    else socket.socket.destroy();
  }
  await server?.close();
  server = undefined;
});

async function scene(label: string, options: { recording?: boolean } = {}) {
  const organizationId = await createOrganization(app, label);
  const trunkId = await createTrunk(app, organizationId);
  const numberId = await createPhoneNumber(app, organizationId, trunkId, "+553130000001", null);
  await withSystem(app, (q) => q.exec("update phone_numbers set mode = 'attendants' where id = $1", [numberId]));
  const connector = { type: "deskcomm", url: "https://au.exemplo.com/wa", crmUrl: "https://au.exemplo.com", token: encryptSecret("dsk_x", secretKey) };
  await withSystem(app, (q) => q.exec("insert into settings (organization_id, key, value, secret) values ($1, 'whatsapp.connector', $2, true)", [organizationId, JSON.stringify(connector)]));
  if (options.recording) await withSystem(app, (q) => q.exec("insert into settings (organization_id, key, value, secret) values ($1, $2, 'true', false)", [organizationId, ATTENDANT_RECORDING_SETTING]));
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
  const channelId = `canal-${label}`;
  ari.emit({ type: "StasisStart", args: ["inbound"], channel: { id: channelId, name: `PJSIP/trunk-${trunkId}-00000001`, dialplan: { exten: "553130000001" }, caller: { number: "31999998888" } } });
  const variable = await waitFor(() => ari.log.find((entry) => entry.startsWith(`set ${channelId} AUDIOSOCKET_UUID=`)), "AUDIOSOCKET_UUID");
  const callId = variable.split("=")[1] ?? "";
  const asterisk = await fakeAsterisk(running.audioSocketPort);
  sockets.push(asterisk);
  asterisk.sendUuid(callId);
  await waitFor(async () => (await kindsOf(app, callId)).includes("attendants_ringing"), "the room to ring");
  return { organizationId, callId, asterisk, timers, clock, posted, running };
}

const types = (posted: Array<Record<string, unknown>>, callId: string) => posted.filter((body) => body.callId === callId).map((body) => body.type);

function attendantSocket(port: number, ticket: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/voice-ws/atendente?ticket=${ticket}`);
  sockets.push(ws);
  const texts: Array<Record<string, unknown>> = [];
  const frames: Buffer[] = [];
  ws.on("message", (data: Buffer, binary: boolean) => (binary ? frames.push(data) : texts.push(JSON.parse(data.toString()) as Record<string, unknown>)));
  const closed = new Promise<number>((resolve) => ws.on("close", (code) => resolve(code)));
  return { ws, texts, frames, closed };
}

describe("linha que toca direto para os atendentes", { timeout: 60_000 }, () => {
  it("toca 425 Hz para quem ligou, o atendente pega, conversa em 16 kHz e desliga", async () => {
    const { organizationId, callId, asterisk, posted, running } = await scene("linha-ok");
    // O tom de chamada sai para quem ligou: quadros de áudio (0x10) com energia.
    await waitFor(() => asterisk.frames.some((frame) => frame.type === 0x10 && frame.payload.some((byte) => byte !== 0)), "the ring tone");
    const claim = await running.attendants.claim({ organizationId, callId, userId: "u-1" });
    if (!("ticket" in claim)) throw new Error(`claim refused: ${claim.code}`);
    expect(claim.expiresInSeconds).toBe(60);
    expect(await running.attendants.claim({ organizationId, callId, userId: "u-2" })).toEqual({ code: "already_claimed" });

    const browser = attendantSocket(running.webPort, claim.ticket);
    await waitFor(() => browser.texts.some((text) => text.type === "connected"), "connected");
    // Navegador → quem ligou: 640 bytes viram 320.
    const before = asterisk.frames.length;
    browser.ws.send(Buffer.alloc(ATTENDANT_FRAME_BYTES, 3));
    await waitFor(() => asterisk.frames.slice(before).some((frame) => frame.type === 0x10 && frame.payload.length === 320), "audio to the caller");
    // Quem ligou → navegador: 320 bytes viram 640.
    asterisk.sendAudio(20);
    await waitFor(() => browser.frames.some((frame) => frame.length === ATTENDANT_FRAME_BYTES), "audio to the attendant");

    browser.ws.send(JSON.stringify({ type: "hangup" }));
    expect(await browser.closed).toBe(1000);
    expect(browser.texts.at(-1)).toEqual({ type: "ended", status: "completed", reason: "attendant_hangup" });
    await waitFor(() => asterisk.closed, "the AudioSocket to close");
    await waitFor(async () => (await callOf(app, callId)).status === "completed", "the call to complete");
    expect(await callOf(app, callId)).toMatchObject({ status: "completed", end_reason: "attendant_hangup" });
    expect(await kindsOf(app, callId)).toEqual(expect.arrayContaining(["attendants_ringing", "attendant_claimed", "attendant_connected", "attendant_ended", "call_ended"]));
    await waitFor(() => types(posted, callId).length === 4, "four events at the AU");
    expect(types(posted, callId)).toEqual(["ringing", "claimed", "connected", "ended"]);
    expect(posted.filter((body) => body.callId === callId).map((body) => body.seq)).toEqual([1, 2, 3, 4]);
    expect(posted.find((body) => body.callId === callId && body.type === "ended")).toMatchObject({ origin: "line", direction: "inbound", userId: "u-1", reason: "attendant_hangup" });
  });

  it("ninguém pegou em 30 s: ocupado no áudio, desliga e avisa missed", async () => {
    const { callId, asterisk, timers, posted } = await scene("linha-ninguem");
    expect(timers.held()).toContain(ATTENDANT_RING_TIMEOUT_MS);
    timers.fire(ATTENDANT_RING_TIMEOUT_MS);
    await waitFor(() => asterisk.closed, "the AudioSocket to close after the busy tone");
    await waitFor(async () => (await callOf(app, callId)).status === "failed", "the call to fail");
    expect(await callOf(app, callId)).toMatchObject({ status: "failed", end_reason: "attendants_unanswered" });
    expect(await kindsOf(app, callId)).toEqual(expect.arrayContaining(["attendants_unanswered", "call_ended"]));
    await waitFor(() => types(posted, callId).includes("missed"), "missed at the AU");
    expect(posted.find((body) => body.callId === callId && body.type === "missed")).toMatchObject({ reason: "no_answer" });
  });

  it("quem ligou desistiu enquanto tocava: missed com caller_hangup", async () => {
    const { callId, asterisk, posted } = await scene("linha-desistiu");
    asterisk.hangup();
    await waitFor(() => types(posted, callId).includes("missed"), "missed at the AU");
    expect(posted.find((body) => body.callId === callId && body.type === "missed")).toMatchObject({ reason: "caller_hangup" });
    expect(await callOf(app, callId)).toMatchObject({ status: "failed", end_reason: "caller_hangup" });
  });

  it("passe errado ou reusado: o socket fecha com 4401", async () => {
    const { organizationId, callId, running } = await scene("linha-passe");
    expect(await attendantSocket(running.webPort, "nao-vale").closed).toBe(4401);
    const claim = await running.attendants.claim({ organizationId, callId, userId: "u-1" });
    if (!("ticket" in claim)) throw new Error("claim refused");
    const first = attendantSocket(running.webPort, claim.ticket);
    await waitFor(() => first.texts.some((text) => text.type === "connected"), "connected");
    expect(await attendantSocket(running.webPort, claim.ticket).closed).toBe(4401);
  });

  it("o mesmo atendente pede de novo com a ponte aberta: passe novo, o socket antigo fecha com 4409 e a conversa segue", async () => {
    const { organizationId, callId, asterisk, running } = await scene("linha-recarrega");
    const first = await running.attendants.claim({ organizationId, callId, userId: "u-1" });
    if (!("ticket" in first)) throw new Error("claim refused");
    const old = attendantSocket(running.webPort, first.ticket);
    await waitFor(() => old.texts.some((text) => text.type === "connected"), "connected");
    expect(await running.attendants.state({ organizationId, callId })).toEqual({ callId, status: "connected", claimedBy: "u-1", endedReason: null });
    const again = await running.attendants.claim({ organizationId, callId, userId: "u-1" });
    if (!("ticket" in again)) throw new Error("second claim refused");
    expect(again.ticket).not.toBe(first.ticket);
    const fresh = attendantSocket(running.webPort, again.ticket);
    expect(await old.closed).toBe(4409);
    await waitFor(() => fresh.texts.some((text) => text.type === "connected"), "connected again");
    asterisk.sendAudio(20);
    await waitFor(() => fresh.frames.length > 0, "audio on the new socket");
    expect(asterisk.closed).toBe(false);
    expect(await running.attendants.claim({ organizationId, callId, userId: "u-2" })).toEqual({ code: "already_claimed" });
  });

  it("o socket cai sem hangup (recarregou a página): a ligação segue no sinal de espera, o atendente pede de novo e o áudio volta", async () => {
    const { organizationId, callId, asterisk, running, timers, posted } = await scene("linha-cai-volta");
    const first = await running.attendants.claim({ organizationId, callId, userId: "u-1" });
    if (!("ticket" in first)) throw new Error("claim refused");
    const old = attendantSocket(running.webPort, first.ticket);
    await waitFor(() => old.texts.some((text) => text.type === "connected"), "connected");
    const before = asterisk.frames.length;
    old.ws.terminate();
    await waitFor(() => timers.held().includes(ATTENDANT_GRACE_MS), "the grace period");
    // Quem ligou não cai: ouve o sinal de espera (425 Hz) pelo mesmo AudioSocket.
    await waitFor(() => asterisk.frames.slice(before).some((frame) => frame.type === 0x10 && frame.payload.some((byte) => byte !== 0)), "the hold tone");
    expect(asterisk.closed).toBe(false);
    expect(await running.attendants.state({ organizationId, callId })).toEqual({ callId, status: "connected", claimedBy: "u-1", endedReason: null });
    expect(await running.attendants.claim({ organizationId, callId, userId: "u-2" })).toEqual({ code: "already_claimed" });
    const again = await running.attendants.claim({ organizationId, callId, userId: "u-1" });
    if (!("ticket" in again)) throw new Error(`second claim refused: ${again.code}`);
    const fresh = attendantSocket(running.webPort, again.ticket);
    await waitFor(() => fresh.texts.some((text) => text.type === "connected"), "connected again");
    expect(timers.held()).not.toContain(ATTENDANT_GRACE_MS);
    asterisk.sendAudio(20);
    await waitFor(() => fresh.frames.some((frame) => frame.length === ATTENDANT_FRAME_BYTES), "audio on the new socket");
    expect(asterisk.closed).toBe(false);
    // Só a mensagem hangup desliga.
    fresh.ws.send(JSON.stringify({ type: "hangup" }));
    expect(await fresh.closed).toBe(1000);
    await waitFor(async () => (await callOf(app, callId)).status === "completed", "the call to complete");
    expect(await callOf(app, callId)).toMatchObject({ end_reason: "attendant_hangup" });
    await waitFor(() => types(posted, callId).includes("ended"), "ended at the AU");
    expect(types(posted, callId)).toEqual(["ringing", "claimed", "connected", "ended"]);
  });

  it("o socket cai e o atendente não volta em 15 s: a ligação termina com attendant_lost", async () => {
    const { organizationId, callId, asterisk, running, timers, posted } = await scene("linha-cai-some");
    const claim = await running.attendants.claim({ organizationId, callId, userId: "u-1" });
    if (!("ticket" in claim)) throw new Error("claim refused");
    const browser = attendantSocket(running.webPort, claim.ticket);
    await waitFor(() => browser.texts.some((text) => text.type === "connected"), "connected");
    browser.ws.close(1001);
    await waitFor(() => timers.held().includes(ATTENDANT_GRACE_MS), "the grace period");
    expect(asterisk.closed).toBe(false);
    timers.fire(ATTENDANT_GRACE_MS);
    await waitFor(() => asterisk.closed, "the caller to be hung up");
    await waitFor(async () => (await callOf(app, callId)).status === "completed", "the call to complete");
    expect(await callOf(app, callId)).toMatchObject({ status: "completed", end_reason: "attendant_lost" });
    await waitFor(() => types(posted, callId).includes("ended"), "ended at the AU");
    expect(posted.find((body) => body.callId === callId && body.type === "ended")).toMatchObject({ userId: "u-1", reason: "attendant_lost" });
    expect(await running.attendants.state({ organizationId, callId })).toEqual({ callId, status: "ended", claimedBy: "u-1", endedReason: "attendant_lost" });
  });

  it("o socket substituído (4409) não desliga nem abre o prazo de volta", async () => {
    const { organizationId, callId, asterisk, running, timers } = await scene("linha-4409");
    const first = await running.attendants.claim({ organizationId, callId, userId: "u-1" });
    if (!("ticket" in first)) throw new Error("claim refused");
    const old = attendantSocket(running.webPort, first.ticket);
    await waitFor(() => old.texts.some((text) => text.type === "connected"), "connected");
    const again = await running.attendants.claim({ organizationId, callId, userId: "u-1" });
    if (!("ticket" in again)) throw new Error("second claim refused");
    const fresh = attendantSocket(running.webPort, again.ticket);
    expect(await old.closed).toBe(4409);
    await waitFor(() => fresh.texts.some((text) => text.type === "connected"), "connected again");
    expect(timers.held()).not.toContain(ATTENDANT_GRACE_MS);
    expect(asterisk.closed).toBe(false);
  });

  it("estado da chamada: tocando, com dono, encerrada; e null para o que não é de atendente", async () => {
    const { organizationId, callId, asterisk, running } = await scene("linha-estado");
    expect(await running.attendants.state({ organizationId, callId })).toEqual({ callId, status: "ringing", claimedBy: null, endedReason: null });
    await running.attendants.claim({ organizationId, callId, userId: "u-1" });
    expect(await running.attendants.state({ organizationId, callId })).toEqual({ callId, status: "claimed", claimedBy: "u-1", endedReason: null });
    asterisk.hangup();
    await waitFor(async () => (await running.attendants.state({ organizationId, callId }))?.status === "ended", "ended");
    expect(await running.attendants.state({ organizationId, callId })).toEqual({ callId, status: "ended", claimedBy: "u-1", endedReason: "caller_hangup" });
    expect(await running.attendants.state({ organizationId, callId: "c0000000-0000-4000-8000-00000000dead" })).toBeNull();
  });

  it("claim que chega depois do fim gravado (a corrida com o prazo de 30 s): call_ended, e nenhum claimed vai ao AU", async () => {
    const { organizationId, callId, running, posted } = await scene("linha-corrida");
    // O fim já está no banco e a sala ainda não tirou a chamada: o pedido que chega agora perde.
    await withSystem(app, (q) => q.exec("update attendant_calls set terminal_type = 'missed', ended_reason = 'no_answer' where call_id = $1", [callId]));
    expect(await running.attendants.claim({ organizationId, callId, userId: "u-1" })).toEqual({ code: "call_ended" });
    expect(await withSystem(app, (q) => q.many("select 1 from attendant_call_events where call_id = $1 and type = 'claimed'", [callId]))).toEqual([]);
    expect(await kindsOf(app, callId)).not.toContain("attendant_claimed");
    expect(types(posted, callId)).not.toContain("claimed");
  });

  it("claim de chamada que não existe ou já acabou", async () => {
    const { organizationId, callId, running, asterisk } = await scene("linha-claim");
    expect(await running.attendants.claim({ organizationId, callId: "c0000000-0000-4000-8000-00000000dead", userId: "u-1" })).toEqual({ code: "call_not_found" });
    asterisk.hangup();
    await waitFor(async () => (await callOf(app, callId)).status === "failed", "the call to end");
    expect(await running.attendants.claim({ organizationId, callId, userId: "u-1" })).toEqual({ code: "call_ended" });
  });

  it("com a gravação ligada: o aviso toca antes, a conversa vai para o arquivo próprio e o ended diz recorded", async () => {
    const { organizationId, callId, asterisk, timers, posted, running } = await scene("linha-grava", { recording: true });
    const noticeMs = (await attendantRecordingNotice("pt-BR")).length * 20 + NOTICE_TAIL_MS;
    const claim = await running.attendants.claim({ organizationId, callId, userId: "u-1" });
    if (!("ticket" in claim)) throw new Error("claim refused");
    const browser = attendantSocket(running.webPort, claim.ticket);
    await waitFor(() => timers.held().includes(noticeMs), "the notice");
    await waitFor(() => browser.texts.some((text) => text.type === "connected"), "connected");
    // Enquanto o aviso toca, o atendente ouve o aviso, e não quem ligou.
    expect(await kindsOf(app, callId)).not.toContain("attendant_recording_started");
    // Com a linha muda, o atendente ouve o aviso mesmo assim: o relógio é o nosso.
    await waitFor(() => browser.frames.length === (noticeMs - NOTICE_TAIL_MS) / 20, "the notice at the attendant");
    timers.fire(noticeMs);
    await waitFor(async () => (await kindsOf(app, callId)).includes("attendant_recording_started"), "the recording to start");
    asterisk.sendAudio(100);
    await waitFor(() => browser.frames.length >= (noticeMs - NOTICE_TAIL_MS) / 20 + 5, "the caller at the attendant");
    browser.ws.send(JSON.stringify({ type: "hangup" }));
    await waitFor(async () => (await kindsOf(app, callId)).includes("recording_saved"), "the file to close");
    const wav = await readFile(attendantRecordingPath(path.join(scratch, "recordings"), organizationId, callId));
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.length).toBeGreaterThan(44);
    // O arquivo fechou: a conversão para MP3 entra na fila na mesma transação do `recording_saved`.
    const queued = await withSystem(app, (q) =>
      q.many<{ kind: string; call_id: string }>("select kind, call_id::text as call_id from tasks where organization_id = $1 and kind = 'convert_attendant_recording'", [organizationId]),
    );
    expect(queued).toEqual([{ kind: "convert_attendant_recording", call_id: callId }]);
    await waitFor(() => types(posted, callId).includes("ended"), "ended at the AU");
    expect(posted.filter((body) => body.callId === callId).map((body) => [body.type, body.recorded])).toEqual([["ringing", false], ["claimed", false], ["connected", false], ["ended", true]]);
  });

  it("desligada, que é como vem: sem aviso, sem arquivo e recorded falso", async () => {
    const { organizationId, callId, posted, running } = await scene("linha-nao-grava");
    const claim = await running.attendants.claim({ organizationId, callId, userId: "u-1" });
    if (!("ticket" in claim)) throw new Error("claim refused");
    const browser = attendantSocket(running.webPort, claim.ticket);
    await waitFor(() => browser.texts.some((text) => text.type === "connected"), "connected");
    browser.ws.send(JSON.stringify({ type: "hangup" }));
    await waitFor(() => types(posted, callId).includes("ended"), "ended at the AU");
    expect(posted.find((body) => body.callId === callId && body.type === "ended")).toMatchObject({ recorded: false });
    await expect(readFile(attendantRecordingPath(path.join(scratch, "recordings"), organizationId, callId))).rejects.toThrow();
    expect(await kindsOf(app, callId)).not.toContain("attendant_recording_started");
    // Sem gravação, nada a converter.
    expect(await withSystem(app, (q) => q.many("select 1 from tasks where organization_id = $1 and kind = 'convert_attendant_recording'", [organizationId]))).toEqual([]);
  });
});
