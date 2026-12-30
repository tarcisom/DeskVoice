import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ATTENDANT_RECORDING_QUOTA_SETTING,
  ATTENDANT_RECORDING_SETTING,
  attendantMp3Path,
  attendantRecordingPath,
  recordEvent,
  recordingPath,
  setAttendantRecording,
  withOrg,
  withSystem,
} from "@deskvoice/core";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCall, createOrganization, depsFor, openTestDbs, putSetting, t0, task, tasksOf } from "../../test/helpers";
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
async function putSized(file: string, days: number, bytes: number): Promise<void> {
  const at = new Date(t0.getTime() - days * DAY_MS);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, Buffer.alloc(bytes));
  await utimes(file, at, at);
}
const convertsOf = async (org: string) => (await tasksOf(app, org)).filter((row) => row.kind === "convert_attendant_recording").map((row) => row.call_id);

describe("purge_attendant_recordings", () => {
  it("apaga a de mais de 15 dias, deixa a recente e a da IA, registra e marca a de amanhã", async () => {
    const org = await createOrganization(app, "atendente prazo");
    await putSetting(app, org, ATTENDANT_RECORDING_SETTING, true, false);
    await put(attendantRecordingPath(dir, org, A), 16);
    await put(attendantRecordingPath(dir, org, B), 14);
    await put(recordingPath(dir, org, A), 16);
    await run(org);
    expect((await readdir(path.join(dir, org))).sort()).toEqual([`${A}.wav`, `${B}.attendant.wav`]);
    expect(await orgEventsOf(org)).toEqual([{ kind: "attendant_recordings_purged", payload: { count: 1, retentionDays: 15 } }]);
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

  it("a passagem diária aplica a cota de horas depois do prazo: saem as mais antigas e o Registro diz o motivo", async () => {
    const org = await createOrganization(app, "atendente cota");
    await putSetting(app, org, ATTENDANT_RECORDING_SETTING, true, false);
    // 0,01 h são 36 s; cada MP3 tem 20 s. O de 16 dias sai pelo prazo; dos três que ficam (60 s), saem os dois mais antigos.
    await putSetting(app, org, ATTENDANT_RECORDING_QUOTA_SETTING, 0.01, false);
    await putSized(attendantMp3Path(dir, org, "33333333-3333-4333-8333-333333333333"), 16, 80_000);
    await putSized(attendantMp3Path(dir, org, A), 3, 80_000);
    await putSized(attendantMp3Path(dir, org, B), 2, 80_000);
    await putSized(attendantMp3Path(dir, org, "44444444-4444-4444-8444-444444444444"), 1, 80_000);
    await run(org);
    expect(await readdir(path.join(dir, org))).toEqual(["44444444-4444-4444-8444-444444444444.attendant.mp3"]);
    expect(await orgEventsOf(org)).toEqual([
      { kind: "attendant_recordings_purged", payload: { count: 1, retentionDays: 15 } },
      { kind: "attendant_recordings_purged", payload: { count: 2, quotaHours: 0.01, seconds: 20 } },
    ]);
  });

  it("sem cota gravada, a passagem só aplica o prazo", async () => {
    const org = await createOrganization(app, "atendente sem cota");
    await putSized(attendantMp3Path(dir, org, A), 3, 80_000_000);
    await run(org);
    expect(await readdir(path.join(dir, org))).toEqual([`${A}.attendant.mp3`]);
    expect(await orgEventsOf(org)).toEqual([]);
  });

  it("o WAV que sobrou entra na fila de conversão uma vez; o que já falhou e o que não é chamada daqui ficam", async () => {
    const org = await createOrganization(app, "atendente sobra");
    const [left, failed] = [await createCall(app, org, t0), await createCall(app, org, t0)];
    await withOrg(app, org, (q) => recordEvent(q, failed, "recording_conversion_failed", { reason: "encoder_failed", error: "x", attempts: 3, attendant: true }, t0));
    await put(attendantRecordingPath(dir, org, left), 1);
    await put(attendantRecordingPath(dir, org, failed), 1);
    // Um WAV cujo id não é chamada desta organização: não vira tarefa.
    await put(attendantRecordingPath(dir, org, A), 1);
    await run(org);
    await run(org);
    expect(await convertsOf(org)).toEqual([left]);
  });

  it("o estoque de WAV entra escalonado, um por minuto, e a passagem seguinte não repete o que ainda espera a hora", async () => {
    const org = await createOrganization(app, "atendente estoque");
    const calls = [await createCall(app, org, t0), await createCall(app, org, t0), await createCall(app, org, t0)];
    for (const call of calls) await put(attendantRecordingPath(dir, org, call), 1);
    const queued = async () =>
      (await tasksOf(app, org))
        .filter((row) => row.kind === "convert_attendant_recording")
        .map((row) => ({ call: row.call_id, at: row.run_at }))
        .sort((a, b) => a.at.getTime() - b.at.getTime());
    await run(org);
    const first = await queued();
    expect(first.map((row) => row.at)).toEqual([0, 1, 2].map((minute) => new Date(t0.getTime() + minute * 60_000)));
    expect(first.map((row) => row.call).sort()).toEqual([...calls].sort());
    await run(org);
    expect(await queued()).toEqual(first);
  });
});
