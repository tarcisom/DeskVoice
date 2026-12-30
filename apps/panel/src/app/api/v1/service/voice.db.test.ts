// As rotas de voz do serviço integrado (o Atendimento Único): contrato §5.1 da spec das Etapas 3 e 4
// (`au-voz-e2/docs/superpowers/specs/2026-12-20-voz-etapas3-4-atendente-e-saida-design.md`). O corpo de
// sucesso vai dentro de `data`, como em toda rota de serviço; o motivo de `outbound_blocked` vai em
// `error.reason`.
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { attendantMp3Path, attendantRecordingPath, FOUNDING_ORGANIZATION_KEY, withOrg, withSystem } from "@deskvoice/core";
import { afterAll, describe, expect, it } from "vitest";
import { clearInstallationState, openTestDbs } from "../../../../../../../packages/core/test/helpers";
import { SERVICE_TOKEN, call, startPanel, type Result } from "../../../../../test/kit";
import { GET as capabilities } from "./organizations/[id]/voice/capabilities/route";
import { GET as callState } from "./organizations/[id]/voice/calls/[callId]/route";
import { POST as claim } from "./organizations/[id]/voice/calls/[callId]/claim/route";
import { POST as hangup } from "./organizations/[id]/voice/calls/[callId]/hangup/route";
import { GET as audio } from "./organizations/[id]/voice/calls/[callId]/recording/route";
import { GET as recording, PUT as setRecording } from "./organizations/[id]/voice/recording/route";
import { POST as deleteRecordings } from "./organizations/[id]/voice/recordings/delete/route";
import { POST as outbound } from "./organizations/[id]/voice/calls/outbound/route";
import { POST as createOrganization } from "./organizations/route";

const panel = startPanel();
// O dono do schema, só para devolver a instalação ao começo em volta do teste da fundadora.
const { app: spare, owner } = openTestDbs();
const created: string[] = [];
afterAll(async () => {
  await withSystem(panel.app, (q) => q.exec("delete from organizations where id = any($1::uuid[])", [created.splice(0)]));
  await spare.close();
  await owner.close();
  await panel.close();
});
const AUTH = { authorization: `Bearer ${SERVICE_TOKEN}` };
const UNKNOWN = "00000000-0000-4000-8000-000000000000";
const CALL = "0d000000-0000-4000-8000-000000000003";
type Handler = Parameters<typeof call>[0];
const send = (handler: Handler, method: string, params: Record<string, string>, body?: unknown): Promise<Result> =>
  call(handler, { method, headers: AUTH, params, ...(body !== undefined && { body }) });

async function create(): Promise<string> {
  const result = await call(createOrganization, { method: "POST", headers: AUTH, body: { name: "Empresa com voz", crmUrl: "http://app:3000", crmToken: "dsk_a_b_token" } });
  const id = (result.data as { organizationId: string }).organizationId;
  created.push(id);
  return id;
}
/** O motor falso responde a cada caminho com o que o teste mandar. */
const voiceAnswers = (answers: Record<string, [number, unknown]>) => {
  panel.voice.respond = (url) => {
    const [status, body] = answers[new URL(url).pathname] ?? [500, {}];
    return new Response(JSON.stringify(body), { status });
  };
};

describe("rotas de voz do serviço integrado", () => {
  it("recusam sem o segredo", async () => {
    expect((await call(capabilities, { method: "GET", params: { id: UNKNOWN } })).status).toBe(401);
    expect((await call(callState, { method: "GET", params: { id: UNKNOWN, callId: CALL } })).status).toBe(401);
    expect((await call(claim, { method: "POST", params: { id: UNKNOWN, callId: CALL }, body: { userId: "u", userName: "U" } })).status).toBe(401);
    expect((await call(hangup, { method: "POST", params: { id: UNKNOWN, callId: CALL } })).status).toBe(401);
    expect((await call(outbound, { method: "POST", params: { id: UNKNOWN }, body: {} })).status).toBe(401);
  });

  it("a fundadora e a organização que não existe ficam fora de alcance: 404 sem falar com o motor", async () => {
    const founding = await create();
    await clearInstallationState(owner);
    await withSystem(panel.app, (q) => q.exec("insert into installation_settings (key, value) values ($1, to_jsonb($2::text))", [FOUNDING_ORGANIZATION_KEY, founding]));
    try {
      voiceAnswers({
        "/calls/outbound": [200, { callId: CALL, ticket: "tk", expiresInSeconds: 60 }],
        "/attendants/claim": [200, { ticket: "tk", expiresInSeconds: 60 }],
        "/attendants/hangup": [200, { ok: true }],
        "/attendants/state": [200, { callId: CALL, status: "ringing", claimedBy: null, endedReason: null }],
      });
      const asked = panel.voice.requests.length;
      for (const id of [founding, UNKNOWN]) {
        const out = { toE164: "+5531988887777", mode: "attendant", userId: "u-1", userName: "Ana", contactRef: "c-1" };
        expect(await send(outbound, "POST", { id }, out)).toMatchObject({ status: 404, code: "organization_not_found" });
        expect(await send(claim, "POST", { id, callId: CALL }, { userId: "u-1", userName: "Ana" })).toMatchObject({ status: 404, code: "call_not_found" });
        expect(await send(hangup, "POST", { id, callId: CALL })).toMatchObject({ status: 404, code: "call_not_found" });
        expect(await send(callState, "GET", { id, callId: CALL })).toMatchObject({ status: 404, code: "call_not_found" });
        expect(await send(capabilities, "GET", { id })).toMatchObject({ status: 404, code: "organization_not_found" });
      }
      expect(panel.voice.requests.length).toBe(asked);
    } finally {
      await clearInstallationState(owner);
    }
  });

  it("capacidades: linha, saída e agentes ligados; organização que não existe é 404", async () => {
    expect(await send(capabilities, "GET", { id: UNKNOWN })).toMatchObject({ status: 404, code: "organization_not_found" });
    const id = await create();
    expect(await send(capabilities, "GET", { id })).toMatchObject({ status: 200, data: { line: false, outbound: false, agents: [] } });
    await withOrg(panel.app, id, async (q) => {
      const trunk = await q.one<{ id: string }>("insert into trunks (organization_id, name, host, auth_mode) values ($1, 'T', '203.0.113.63', 'ip') returning id", [id]);
      await q.exec("insert into phone_numbers (organization_id, trunk_id, e164, mode) values ($1, $2, '+553130009999', 'attendants')", [id, trunk?.id]);
      await q.exec("insert into agents (organization_id, name, engine, enabled) values ($1, 'Recepção', 'simulated', true), ($1, 'Desligado', 'simulated', false)", [id]);
      await q.exec("insert into outbound_policy (organization_id, enabled) values ($1, true) on conflict (organization_id) do update set enabled = true", [id]);
    });
    const result = await send(capabilities, "GET", { id });
    expect(result).toMatchObject({ status: 200, data: { line: true, outbound: true } });
    expect((result.data as { agents: Array<{ name: string }> }).agents.map((agent) => agent.name)).toEqual(["Recepção"]);
  });

  it("estado da chamada: passa ao motor; 404 quando não existe ou o id não é UUID", async () => {
    const id = await create();
    voiceAnswers({ "/attendants/state": [200, { callId: CALL, status: "claimed", claimedBy: "u-1", endedReason: null }] });
    expect(await send(callState, "GET", { id, callId: CALL })).toMatchObject({ status: 200, data: { callId: CALL, status: "claimed", claimedBy: "u-1", endedReason: null } });
    expect(panel.voice.requests.at(-1)?.body).toEqual({ organizationId: id, callId: CALL });
    voiceAnswers({ "/attendants/state": [409, { code: "call_not_found", message: "x" }] });
    expect(await send(callState, "GET", { id, callId: CALL })).toMatchObject({ status: 404, code: "call_not_found" });
    const asked = panel.voice.requests.length;
    expect(await send(callState, "GET", { id, callId: "nao-e-uuid" })).toMatchObject({ status: 404, code: "call_not_found" });
    expect(panel.voice.requests.length).toBe(asked);
  });

  it("claim: passa ao motor e traduz as recusas em 409/410/404", async () => {
    const id = await create();
    voiceAnswers({ "/attendants/claim": [200, { ticket: "tk", expiresInSeconds: 60 }] });
    expect(await send(claim, "POST", { id, callId: CALL }, { userId: "u-1", userName: "Ana" })).toMatchObject({ status: 200, data: { ticket: "tk", expiresInSeconds: 60 } });
    // O nome não vai ao motor (desvio 13).
    expect(panel.voice.requests.at(-1)?.body).toEqual({ organizationId: id, callId: CALL, userId: "u-1" });
    for (const [code, status] of [
      ["already_claimed", 409],
      ["call_ended", 410],
      ["call_not_found", 404],
    ] as const) {
      voiceAnswers({ "/attendants/claim": [409, { code, message: "x" }] });
      expect(await send(claim, "POST", { id, callId: CALL }, { userId: "u-1", userName: "Ana" })).toMatchObject({ status, code });
    }
    expect(await send(claim, "POST", { id, callId: "nao-e-uuid" }, { userId: "u-1", userName: "Ana" })).toMatchObject({ status: 404, code: "call_not_found" });
    expect((await send(claim, "POST", { id, callId: CALL }, { userId: "", userName: "Ana" })).status).toBe(400);
  });

  it("hangup: 200 e 404", async () => {
    const id = await create();
    voiceAnswers({ "/attendants/hangup": [200, { ok: true }] });
    expect(await send(hangup, "POST", { id, callId: CALL })).toMatchObject({ status: 200, data: { ok: true } });
    voiceAnswers({ "/attendants/hangup": [409, { code: "call_not_found", message: "x" }] });
    expect(await send(hangup, "POST", { id, callId: CALL })).toMatchObject({ status: 404, code: "call_not_found" });
  });

  it("saída: traduz os códigos do motor para os do contrato; o motivo vai em error.reason", async () => {
    const id = await create();
    const body = { toE164: "+5531988887777", mode: "attendant", userId: "u-1", userName: "Ana", contactRef: "c-1" };
    voiceAnswers({ "/calls/outbound": [200, { callId: CALL, ticket: "tk", expiresInSeconds: 60 }] });
    expect(await send(outbound, "POST", { id }, body)).toMatchObject({ status: 200, data: { callId: CALL, ticket: "tk", expiresInSeconds: 60 } });
    expect(panel.voice.requests.at(-1)?.body).toEqual({ organizationId: id, toE164: "+5531988887777", mode: "attendant", requestedBy: "u-1", contactRef: "c-1" });
    const AGENT = "0b000000-0000-4000-8000-000000000002";
    voiceAnswers({ "/calls/outbound": [200, { callId: CALL }] });
    expect(await send(outbound, "POST", { id }, { ...body, mode: "ai", agentId: AGENT })).toMatchObject({ status: 200, data: { callId: CALL } });
    expect(panel.voice.requests.at(-1)?.body).toEqual({ organizationId: id, toE164: "+5531988887777", mode: "ai", agentId: AGENT, requestedBy: "u-1", contactRef: "c-1" });
    const cases: Array<[string, number, string, string | undefined]> = [
      ["outbound_disabled", 409, "outbound_blocked", "outbound_disabled"],
      ["do_not_call", 409, "outbound_blocked", "do_not_call"],
      ["outside_window", 409, "outbound_blocked", "outside_window"],
      ["daily_cap_reached", 409, "outbound_blocked", "daily_cap"],
      ["attempts_exhausted", 409, "outbound_blocked", "max_attempts"],
      ["spend_cap_reached", 409, "outbound_blocked", "spend_cap"],
      ["organization_suspended", 409, "outbound_blocked", "suspended"],
      ["outbound_not_allowed", 409, "outbound_blocked", "not_allowed"],
      ["invalid_number", 422, "invalid_number", undefined],
      ["no_line", 409, "no_line", undefined],
      ["agent_not_found", 409, "agent_unavailable", undefined],
      ["agent_disabled", 409, "agent_unavailable", undefined],
      ["originate_failed", 502, "voice_unavailable", undefined],
    ];
    for (const [motor, status, code, reason] of cases) {
      voiceAnswers({ "/calls/outbound": [409, { code: motor, message: "x" }] });
      const result = await send(outbound, "POST", { id }, body);
      expect([result.status, result.code]).toEqual([status, code]);
      expect((JSON.parse(result.text) as { error: { reason?: string } }).error.reason).toBe(reason);
    }
    // O motor fora do ar: 502 voice_unavailable, como o painel já responde.
    panel.voice.respond = () => {
      throw new Error("connect ECONNREFUSED");
    };
    expect(await send(outbound, "POST", { id }, body)).toMatchObject({ status: 502, code: "voice_unavailable" });
    expect((await send(outbound, "POST", { id }, { ...body, mode: "ai" })).status).toBe(400);
  });

  it("gravação do atendente: vem desligada, liga, desliga, e recusa sem o segredo e fora de alcance", async () => {
    const id = await create();
    expect((await call(recording, { method: "GET", params: { id } })).status).toBe(401);
    expect((await call(setRecording, { method: "PUT", params: { id }, body: { enabled: true } })).status).toBe(401);
    expect(await send(recording, "GET", { id: UNKNOWN })).toMatchObject({ status: 404, code: "organization_not_found" });
    expect(await send(recording, "GET", { id })).toMatchObject({ status: 200, data: { enabled: false, retentionDays: 15 } });
    expect(await send(setRecording, "PUT", { id }, { enabled: true })).toMatchObject({ status: 200, data: { enabled: true, retentionDays: 15 } });
    expect(await send(recording, "GET", { id })).toMatchObject({ data: { enabled: true } });
    // Não liga a gravação da IA nem a caixa postal: a chave é outra.
    expect(await withOrg(panel.app, id, (q) => q.many("select key from settings where key like 'calls.%'"))).toEqual([{ key: "calls.attendant_recording_enabled" }]);
    expect(await send(setRecording, "PUT", { id }, { enabled: false })).toMatchObject({ data: { enabled: false } });
    expect((await send(setRecording, "PUT", { id }, { enabled: "sim" })).status).toBe(400);
  });

  it("cota e uso: vem sem limite e com zero; grava, lê e tira o limite; o uso soma MP3 e WAV da organização", async () => {
    const id = await create();
    const other = await create();
    expect(await send(recording, "GET", { id })).toMatchObject({ status: 200, data: { enabled: false, retentionDays: 15, quotaHours: null, usedSeconds: 0 } });
    expect(await send(setRecording, "PUT", { id }, { quotaHours: 60 })).toMatchObject({ status: 200, data: { enabled: false, quotaHours: 60 } });
    // Só a cota mudou: a gravação continua desligada, e a outra organização continua sem limite.
    expect(await send(recording, "GET", { id })).toMatchObject({ data: { enabled: false, quotaHours: 60 } });
    expect(await send(recording, "GET", { id: other })).toMatchObject({ data: { quotaHours: null } });
    // Os dois campos juntos, no mesmo pedido.
    expect(await send(setRecording, "PUT", { id }, { enabled: true, quotaHours: 30 })).toMatchObject({ data: { enabled: true, quotaHours: 30 } });

    // 2 s de MP3 (8 000 bytes) e 2 s de WAV (44 + 64 000 bytes); o arquivo da outra organização não conta.
    const mp3 = attendantMp3Path(panel.deps.recordingsDir, id, CALL);
    await mkdir(path.dirname(mp3), { recursive: true });
    await writeFile(mp3, Buffer.alloc(8000));
    await writeFile(attendantRecordingPath(panel.deps.recordingsDir, id, "0d000000-0000-4000-8000-000000000004"), Buffer.alloc(44 + 64_000));
    const foreign = attendantMp3Path(panel.deps.recordingsDir, other, CALL);
    await mkdir(path.dirname(foreign), { recursive: true });
    await writeFile(foreign, Buffer.alloc(80_000));
    expect(await send(recording, "GET", { id })).toMatchObject({ data: { usedSeconds: 4 } });

    expect(await send(setRecording, "PUT", { id }, { quotaHours: null })).toMatchObject({ data: { enabled: true, quotaHours: null } });
    for (const invalid of [{}, { quotaHours: 0 }, { quotaHours: -1 }, { quotaHours: 10_001 }, { quotaHours: "60" }, { quotaHours: 60, organizationId: other }]) {
      expect((await send(setRecording, "PUT", { id }, invalid)).status).toBe(400);
    }
    expect((await call(setRecording, { method: "PUT", params: { id }, body: { quotaHours: 60 } })).status).toBe(401);
    expect(await send(setRecording, "PUT", { id: UNKNOWN }, { quotaHours: 60 })).toMatchObject({ status: 404, code: "organization_not_found" });
  });

  it("o áudio em MP3: com os dois arquivos, serve o MP3; só com o WAV antigo, serve o WAV", async () => {
    const id = await create();
    const get = (callId: string, headers: Record<string, string> = {}): Promise<Response> =>
      audio(new Request("http://painel/x", { headers: { ...AUTH, ...headers } }), { params: Promise.resolve({ id, callId }) });
    const old = "0d000000-0000-4000-8000-000000000005";
    await mkdir(path.dirname(attendantMp3Path(panel.deps.recordingsDir, id, CALL)), { recursive: true });
    await writeFile(attendantMp3Path(panel.deps.recordingsDir, id, CALL), "mp3-012345");
    await writeFile(attendantRecordingPath(panel.deps.recordingsDir, id, CALL), "wav-que-sobrou");
    await writeFile(attendantRecordingPath(panel.deps.recordingsDir, id, old), "wav-antigo");
    const converted = await get(CALL);
    expect([converted.status, converted.headers.get("content-type"), converted.headers.get("accept-ranges"), await converted.text()]).toEqual([200, "audio/mpeg", "bytes", "mp3-012345"]);
    const part = await get(CALL, { range: "bytes=4-6" });
    expect([part.status, part.headers.get("content-type"), part.headers.get("content-range"), await part.text()]).toEqual([206, "audio/mpeg", "bytes 4-6/10", "012"]);
    const legacy = await get(old);
    expect([legacy.status, legacy.headers.get("content-type"), await legacy.text()]).toEqual([200, "audio/wav", "wav-antigo"]);
  });

  it("o áudio: inteiro, por trecho, e 404 sem arquivo, de outra organização ou sem o segredo", async () => {
    const id = await create();
    const other = await create();
    const file = attendantRecordingPath(panel.deps.recordingsDir, id, CALL);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "0123456789");
    const get = (organizationId: string, headers: Record<string, string> = {}, callId = CALL): Promise<Response> =>
      audio(new Request("http://painel/x", { headers: { ...AUTH, ...headers } }), { params: Promise.resolve({ id: organizationId, callId }) });
    const whole = await get(id);
    expect([whole.status, whole.headers.get("content-type"), whole.headers.get("content-length"), await whole.text()]).toEqual([200, "audio/wav", "10", "0123456789"]);
    const part = await get(id, { range: "bytes=2-4" });
    expect([part.status, part.headers.get("content-range"), await part.text()]).toEqual([206, "bytes 2-4/10", "234"]);
    expect((await get(id, { range: "bytes=10-" })).status).toBe(416);
    expect((await get(other)).status).toBe(404);
    expect((await get(id, {}, UNKNOWN)).status).toBe(404);
    expect((await get(id, {}, "..")).status).toBe(404);
    expect((await get(id, { authorization: "Bearer errado" })).status).toBe(401);
  });

  it("apagar gravações: vira tarefa da rotina, e só aceita ids de chamada", async () => {
    const id = await create();
    expect(await send(deleteRecordings, "POST", { id }, { callIds: [CALL] })).toMatchObject({ status: 200, data: { queued: 1 } });
    expect(await withOrg(panel.app, id, (q) => q.many("select kind, payload, status from tasks"))).toEqual([{ kind: "purge_attendant_recordings", payload: { callIds: [CALL] }, status: "queued" }]);
    for (const callIds of [[], ["../fora"], undefined]) expect((await send(deleteRecordings, "POST", { id }, { callIds })).status).toBe(400);
    expect(await send(deleteRecordings, "POST", { id: UNKNOWN }, { callIds: [CALL] })).toMatchObject({ status: 404 });
  });
});
