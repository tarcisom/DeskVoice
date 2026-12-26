import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ATTENDANT_RECORDING_SETTING, attendantRecordingPath, recordingPath, setAttendantRecording, withOrg, withSystem } from "@deskvoice/core";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createOrganization, depsFor, openTestDbs, putSetting, t0, task, tasksOf } from "../../test/helpers";
import purge from "./purge_attendant_recordings";

const { app, owner } = openTestDbs();
let dir: string;
beforeEach(async () => (dir = await mkdtemp(path.join(tmpdir(), "purge-atendente-"))));
afterEach(() => rm(dir, { recursive: true, force: true }));
afterAll(async () => {
  await app.close();
  await owner.close();
});

const KIND = "purge_attendant_recordings";
const DAY_MS = 24 * 60 * 60 * 1000;
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const orgEventsOf = (org: string) => withSystem(app, (q) => q.many("select kind, payload from organization_events where organization_id = $1 order by id", [org]));
const queuedOf = async (org: string) => (await tasksOf(app, org)).filter((row) => row.kind === KIND && row.status === "queued").map((row) => row.run_at);
async function put(file: string, days: number): Promise<void> {
  const at = new Date(t0.getTime() - days * DAY_MS);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "RIFF");
  await utimes(file, at, at);
}
const run = (org: string, payload: Record<string, unknown> = {}): Promise<void> => purge.run({ ...task(org, KIND), payload }, { ...depsFor(app), recordingsDir: dir });

describe("purge_attendant_recordings", () => {
  it("apaga a de mais de 90 dias, deixa a recente e a da IA, registra e marca a de amanhã", async () => {
    const org = await createOrganization(app, "atendente prazo");
    await putSetting(app, org, ATTENDANT_RECORDING_SETTING, true, false);
    await put(attendantRecordingPath(dir, org, A), 91);
    await put(attendantRecordingPath(dir, org, B), 89);
    await put(recordingPath(dir, org, A), 91);
    await run(org);
    expect((await readdir(path.join(dir, org))).sort()).toEqual([`${A}.wav`, `${B}.attendant.wav`]);
    expect(await orgEventsOf(org)).toEqual([{ kind: "attendant_recordings_purged", payload: { count: 1, retentionDays: 90 } }]);
    expect(await queuedOf(org)).toEqual([new Date(t0.getTime() + DAY_MS)]);
  });

  it("desligada: segue enquanto há arquivo, e para quando não há mais", async () => {
    const org = await createOrganization(app, "atendente desligada");
    await put(attendantRecordingPath(dir, org, A), 10);
    await run(org);
    expect(await queuedOf(org)).toHaveLength(1);
    const empty = await createOrganization(app, "atendente vazia");
    await run(empty);
    expect(await queuedOf(empty)).toEqual([]);
  });

  it("com callIds: apaga só as pedidas, registra a contagem e não mexe na corrente", async () => {
    const org = await createOrganization(app, "atendente pedido");
    await put(attendantRecordingPath(dir, org, A), 1);
    await put(attendantRecordingPath(dir, org, B), 1);
    await run(org, { callIds: [A] });
    expect(await readdir(path.join(dir, org))).toEqual([`${B}.attendant.wav`]);
    expect(await orgEventsOf(org)).toEqual([{ kind: "attendant_recordings_purged", payload: { count: 1 } }]);
    expect(await queuedOf(org)).toEqual([]);
    // Pedir de novo não é erro nem deixa registro.
    await run(org, { callIds: [A] });
    expect(await orgEventsOf(org)).toHaveLength(1);
  });

  it("falha de disco: o pedido do titular volta em uma hora só com o que faltou, e a corrente diária não morre", async () => {
    const org = await createOrganization(app, "atendente disco");
    await mkdir(path.join(attendantRecordingPath(dir, org, A), "dentro"), { recursive: true });
    await put(attendantRecordingPath(dir, org, B), 1);
    await run(org, { callIds: [A, B] });
    const again = (await tasksOf(app, org)).filter((row) => row.kind === KIND);
    expect(again.map((row) => row.run_at)).toEqual([new Date(t0.getTime() + 60 * 60 * 1000)]);

    const broken = await createOrganization(app, "atendente pasta");
    // Um arquivo no lugar da pasta da organização: não dá para listar.
    await writeFile(path.join(dir, broken), "x");
    await expect(run(broken)).rejects.toThrow();
    expect(await queuedOf(broken)).toEqual([new Date(t0.getTime() + DAY_MS)]);
  });

  it("ligar começa uma corrente só, e desligar e ligar de novo não abre outra", async () => {
    const org = await createOrganization(app, "atendente liga");
    for (const enabled of [true, true, false, true]) await withOrg(app, org, (q) => setAttendantRecording(q, enabled, t0));
    expect(await queuedOf(org)).toEqual([t0]);
    expect(await orgEventsOf(org)).toEqual([
      { kind: "attendant_recording_changed", payload: { from: false, to: true } },
      { kind: "attendant_recording_changed", payload: { from: true, to: false } },
      { kind: "attendant_recording_changed", payload: { from: false, to: true } },
    ]);
  });
});
