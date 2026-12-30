import { afterAll, describe, expect, it } from "vitest";
import { createCall, createOrganization, openTestDbs } from "../test/helpers";
import {
  CONVERT_ATTENDANT_RECORDING_TASK,
  PURGE_ATTENDANT_RECORDINGS_TASK,
  attendantRecordingQuota,
  attendantRecordingsToConvert,
  enqueueTask,
  recordEvent,
  setAttendantRecordingQuota,
  withOrg,
  withSystem,
} from "./index";

const { app, owner } = openTestDbs();
const created: string[] = [];
const NOW = new Date("2031-03-01T09:00:00Z");
afterAll(async () => {
  await withSystem(app, (q) => q.exec("delete from organizations where id = any($1::uuid[])", [created.splice(0)]));
  await app.close();
  await owner.close();
});
async function organization(label: string): Promise<string> {
  const id = await createOrganization(app, label);
  created.push(id);
  return id;
}
const orgEventsOf = (org: string) => withSystem(app, (q) => q.many("select kind, payload from organization_events where organization_id = $1 order by id", [org]));
const purgesOf = (org: string) =>
  withSystem(app, (q) => q.many<{ run_at: Date }>("select run_at from tasks where organization_id = $1 and kind = $2 and status = 'queued' order by run_at", [org, PURGE_ATTENDANT_RECORDINGS_TASK]));

describe("a cota de horas da gravação do atendente", () => {
  it("vem sem limite; gravar a cota registra a mudança e marca uma passagem do expurgo para já", async () => {
    const org = await organization("cota grava");
    expect(await withOrg(app, org, attendantRecordingQuota)).toBeNull();
    await withOrg(app, org, (q) => setAttendantRecordingQuota(q, 60, NOW));
    expect(await withOrg(app, org, attendantRecordingQuota)).toBe(60);
    expect(await orgEventsOf(org)).toEqual([{ kind: "attendant_recording_quota_changed", payload: { from: null, to: 60 } }]);
    expect(await purgesOf(org)).toEqual([{ run_at: NOW }]);
  });

  it("gravar o mesmo valor não registra de novo; tirar o limite apaga a chave", async () => {
    const org = await organization("cota repete");
    await withOrg(app, org, (q) => setAttendantRecordingQuota(q, 60, NOW));
    await withOrg(app, org, (q) => setAttendantRecordingQuota(q, 60, NOW));
    await withOrg(app, org, (q) => setAttendantRecordingQuota(q, null, NOW));
    expect(await withOrg(app, org, attendantRecordingQuota)).toBeNull();
    expect((await orgEventsOf(org)).map((event) => event.payload)).toEqual([{ from: null, to: 60 }, { from: 60, to: null }]);
    expect(await withOrg(app, org, (q) => q.many("select key from settings where key like 'calls.attendant_recording_quota%'"))).toEqual([]);
  });

  it("recusa cota fora da faixa, sem gravar nada", async () => {
    const org = await organization("cota invalida");
    for (const hours of [0, -5, 10_001, Number.NaN]) {
      await expect(withOrg(app, org, (q) => setAttendantRecordingQuota(q, hours, NOW))).rejects.toThrow(/quota/);
    }
    expect(await orgEventsOf(org)).toEqual([]);
  });

  it("a cota de uma organização não aparece na outra", async () => {
    const a = await organization("cota A");
    const b = await organization("cota B");
    await withOrg(app, a, (q) => setAttendantRecordingQuota(q, 60, NOW));
    expect(await withOrg(app, b, attendantRecordingQuota)).toBeNull();
  });

  it("a converter: só a chamada sem tarefa de conversão pendente e sem falha registrada", async () => {
    const org = await organization("cota converter");
    const [fresh, queued, failed] = [await createCall(app, org, NOW), await createCall(app, org, NOW), await createCall(app, org, NOW)];
    await withOrg(app, org, async (q) => {
      await enqueueTask(q, { kind: CONVERT_ATTENDANT_RECORDING_TASK, payload: {}, callId: queued, runAt: NOW });
      await recordEvent(q, failed, "recording_conversion_failed", { reason: "encoder_failed", error: "x", attempts: 3, attendant: true }, NOW);
    });
    expect(await withOrg(app, org, (q) => attendantRecordingsToConvert(q, [fresh, queued, failed]))).toEqual([fresh]);
    expect(await withOrg(app, org, (q) => attendantRecordingsToConvert(q, []))).toEqual([]);
  });
});
