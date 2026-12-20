// A IA transfere a ligação para os atendentes do AU (Etapas 3 e 4, Tarefa 7): o AudioSocket continua
// aberto (nada de `Dial`), a sala toca por ele e, se ninguém pegar em 30 s, a conversa volta para a IA.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { encryptSecret, openAttendantCall, withOrg, withSystem } from "@deskvoice/core";
import { loadTools } from "@deskvoice/tools";
import type { VoiceEngine } from "@deskvoice/voice-engine";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { openTestDbs } from "../../../packages/core/test/helpers";
import { ATTENDANT_RING_TIMEOUT_MS } from "./attendants";
import { startVoiceServer, type VoiceServer } from "./server";
import { callOf, createAgent, createOrganization, createPhoneNumber, createTrunk, fakeAri, fakeClock, kindsOf, manualEngine, secretKey, testSchedule } from "./testing/db";
import { fakeAsterisk, waitFor, type FakeAsterisk } from "./testing/helpers";

const { app } = openTestDbs();
let scratch: string;
let server: VoiceServer | undefined;
const sockets: Array<WebSocket | FakeAsterisk> = [];
beforeAll(async () => (scratch = await mkdtemp(path.join(tmpdir(), "atendentes-ia-"))));
afterAll(() => rm(scratch, { recursive: true, force: true }));
afterEach(async () => {
  for (const socket of sockets.splice(0)) {
    if ("terminate" in socket) socket.terminate();
    else socket.socket.destroy();
  }
  await server?.close();
  server = undefined;
});

/** Como o `scene` de `attendants-line.db.test.ts`, com o número em `mode = 'ai'` e um agente que transfere para os atendentes. */
async function scene(label: string) {
  const organizationId = await createOrganization(app, label);
  const trunkId = await createTrunk(app, organizationId);
  const manual = manualEngine({ keyless: true });
  const agentId = await createAgent(app, organizationId, { engine: manual.engine.id, tools: ["transfer_to_human"] });
  await withSystem(app, (q) => q.exec("update agents set transfer_target = 'attendants', transfer_to_e164 = null where id = $1", [agentId]));
  await createPhoneNumber(app, organizationId, trunkId, "+553130000002", agentId);
  const connector = { type: "deskcomm", url: "https://au.exemplo.com/wa", crmUrl: "https://au.exemplo.com", token: encryptSecret("dsk_x", secretKey) };
  await withSystem(app, (q) => q.exec("insert into settings (organization_id, key, value, secret) values ($1, 'whatsapp.connector', $2, true)", [organizationId, JSON.stringify(connector)]));
  const clock = fakeClock();
  const timers = testSchedule();
  const ari = fakeAri();
  const posted: Array<Record<string, unknown>> = [];
  const engines = new Map<string, VoiceEngine>([[manual.engine.id, manual.engine]]);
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
  ari.emit({ type: "StasisStart", args: ["inbound"], channel: { id: channelId, name: `PJSIP/trunk-${trunkId}-00000001`, dialplan: { exten: "553130000002" }, caller: { number: "31999998888" } } });
  const variable = await waitFor(() => ari.log.find((entry) => entry.startsWith(`set ${channelId} AUDIOSOCKET_UUID=`)), "AUDIOSOCKET_UUID");
  const callId = variable.split("=")[1] ?? "";
  const asterisk = await fakeAsterisk(running.audioSocketPort);
  sockets.push(asterisk);
  asterisk.sendUuid(callId);
  await waitFor(() => manual.configs.length === 1, "the AI session to open");
  await waitFor(async () => (await kindsOf(app, callId)).includes("call_answered"), "the call to be answered");
  return { organizationId, callId, asterisk, ari, manual, timers, posted, running };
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

const types = (posted: Array<Record<string, unknown>>, callId: string) => posted.filter((body) => body.callId === callId).map((body) => body.type);

const transfer = { id: "t1", name: "transfer_to_human", args: { reason: "pediu pessoa", summary: "quer orçamento" } };

describe("a IA transfere para os atendentes", { timeout: 60_000 }, () => {
  it("o atendente pega: a ligação fica 'transferred' e a ponte segue até alguém desligar", async () => {
    const { organizationId, callId, asterisk, ari, manual, posted, running } = await scene("ia-pega");
    manual.emit("toolCall", transfer);
    await waitFor(async () => (await kindsOf(app, callId)).includes("attendants_ringing"), "the room to ring");
    // O AudioSocket continua aberto (nada de Dial): o tom sai por ele.
    expect(asterisk.closed).toBe(false);
    expect(ari.log.some((line) => line.includes("deskvoice-transfer"))).toBe(false);
    const claim = await running.attendants.claim({ organizationId, callId, userId: "u-7" });
    if (!("ticket" in claim)) throw new Error(`claim refused: ${claim.code}`);
    const browser = attendantSocket(running.webPort, claim.ticket);
    await waitFor(() => browser.texts.some((text) => text.type === "connected"), "connected");
    await waitFor(async () => (await callOf(app, callId)).status === "transferred", "the AI leg to end as transferred");
    // A ponte continua depois do fim da conversa com a IA (o fim da IA não a derruba).
    asterisk.sendAudio(20);
    await waitFor(() => browser.frames.length > 0, "audio after the AI leg ended");
    expect(asterisk.closed).toBe(false);
    asterisk.hangup();
    expect(await browser.closed).toBe(1000);
    expect(browser.texts.at(-1)).toEqual({ type: "ended", status: "caller_left", reason: "caller_hangup" });
    await waitFor(() => posted.filter((b) => b.callId === callId).length === 4, "four events");
    expect(posted.filter((b) => b.callId === callId).map((b) => [b.type, b.origin])).toEqual([
      ["ringing", "ai_transfer"],
      ["claimed", "ai_transfer"],
      ["connected", "ai_transfer"],
      ["ended", "ai_transfer"],
    ]);
  });

  it("ninguém pega em 30 s: volta para a IA no mesmo áudio e avisa returned_to_ai", async () => {
    const { organizationId, callId, asterisk, timers, posted, manual, running } = await scene("ia-volta");
    manual.emit("toolCall", transfer);
    await waitFor(async () => (await kindsOf(app, callId)).includes("attendants_ringing"), "the room to ring");
    timers.fire(ATTENDANT_RING_TIMEOUT_MS);
    await waitFor(async () => (await kindsOf(app, callId)).includes("transfer_returned"), "the return to the AI");
    // A conversa de volta abriu um motor novo (o trecho de volta), sem a ferramenta de transferência.
    await waitFor(() => manual.configs.length === 2, "the return leg to open");
    expect(manual.configs[1]?.tools.map((tool) => tool.name)).not.toContain("transfer_to_human");
    expect(asterisk.closed).toBe(false);
    expect(await kindsOf(app, callId)).toEqual(expect.arrayContaining(["attendants_unanswered", "transfer_returned"]));
    await waitFor(() => posted.some((b) => b.callId === callId && b.type === "returned_to_ai"), "returned_to_ai");
    expect(posted.find((b) => b.callId === callId && b.type === "returned_to_ai")).toMatchObject({ reason: "no_answer", origin: "ai_transfer" });
    // A ligação segue com a IA (`in_progress`), mas a espera acabou: pegar agora é 410, não 404.
    expect(await running.attendants.claim({ organizationId, callId, userId: "u-7" })).toEqual({ code: "call_ended" });
    expect(types(posted, callId)).not.toContain("claimed");
  });

  it("depois do returned_to_ai, uma segunda transferência da mesma ligação toca de novo, com seq novo, e o claim volta a valer", async () => {
    const { organizationId, callId, timers, posted, manual, running } = await scene("ia-de-novo");
    manual.emit("toolCall", transfer);
    await waitFor(async () => (await kindsOf(app, callId)).includes("attendants_ringing"), "the room to ring");
    timers.fire(ATTENDANT_RING_TIMEOUT_MS);
    await waitFor(() => posted.some((b) => b.callId === callId && b.type === "returned_to_ai"), "returned_to_ai");
    expect(await running.attendants.claim({ organizationId, callId, userId: "u-7" })).toEqual({ code: "call_ended" });
    // A segunda transferência, pelo mesmo caminho do `holdForAttendants` do transporte do Asterisk: abre a chamada
    // de atendente e a sala toca. O trecho de volta de hoje não oferece a ferramenta; o contrato já aceita.
    const leg = { sendAudio: () => undefined, clearAudio: () => undefined, onHangup: () => undefined, hangup: async () => undefined, tapAudio: () => undefined };
    await withOrg(app, organizationId, (q) => openAttendantCall(q, { callId, origin: "ai_transfer" }, new Date("2026-12-20T12:01:00Z")));
    const second = running.attendants.ring({ organizationId, callId, origin: "ai_transfer", leg });
    await waitFor(() => posted.filter((b) => b.callId === callId && b.type === "ringing").length === 2, "the second ringing");
    const claim = await running.attendants.claim({ organizationId, callId, userId: "u-7" });
    expect("ticket" in claim).toBe(true);
    await waitFor(() => posted.some((b) => b.callId === callId && b.type === "claimed"), "claimed");
    expect(posted.filter((b) => b.callId === callId).map((b) => [b.seq, b.type])).toEqual([
      [1, "ringing"],
      [2, "returned_to_ai"],
      [3, "ringing"],
      [4, "claimed"],
    ]);
    expect(await running.attendants.state({ organizationId, callId })).toMatchObject({ status: "claimed", claimedBy: "u-7" });
    await running.attendants.hangup({ organizationId, callId });
    expect(await second).toBe("hung_up");
  });

  it("quem ligou desliga enquanto toca: a ligação termina e o AU recebe ended/caller_hangup", async () => {
    const { callId, asterisk, posted, manual } = await scene("ia-desiste");
    manual.emit("toolCall", transfer);
    await waitFor(async () => (await kindsOf(app, callId)).includes("attendants_ringing"), "the room to ring");
    asterisk.hangup();
    await waitFor(() => posted.some((b) => b.callId === callId && b.type === "ended"), "ended");
    expect(posted.find((b) => b.callId === callId && b.type === "ended")).toMatchObject({ reason: "caller_hangup" });
    await waitFor(async () => (await callOf(app, callId)).ended_at !== null, "the call to end");
  });
});
