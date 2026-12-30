import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ATTENDANT_RECORDING_QUOTA_SETTING, attendantMp3Path, attendantRecordingPath, recordingPath, removeAttendantRecordings, withSystem } from "@deskvoice/core";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCall, createOrganization, depsFor, eventsOf, openTestDbs, putSetting, t0, task } from "../../test/helpers";
import convert from "./convert_attendant_recording";

const { app, owner } = openTestDbs();
const created: string[] = [];
let dir: string;
beforeEach(async () => (dir = await mkdtemp(path.join(tmpdir(), "converte-atendente-"))));
afterEach(() => rm(dir, { recursive: true, force: true }));
afterAll(async () => {
  await withSystem(app, (q) => q.exec("delete from organizations where id = any($1::uuid[])", [created.splice(0)]));
  await app.close();
  await owner.close();
});

const KIND = "convert_attendant_recording";
const DAY_MS = 24 * 60 * 60 * 1000;
// 10 s de WAV estéreo a 8 kHz; o codificador falso devolve 10 s de MP3 a 32 kbit/s.
const WAV_10S = Buffer.alloc(44 + 320_000);
const MP3_10S = Buffer.alloc(40_000, 7);
const MP3_20S = 80_000;
const fakeEncoder = async (_wav: string, mp3: string): Promise<void> => writeFile(mp3, MP3_10S);
const brokenEncoder = async (_wav: string, mp3: string): Promise<void> => {
  // Como o programa de verdade quando morre no meio: deixa um pedaço e falha.
  await writeFile(mp3, "pedaço");
  throw new Error("lame failed: unsupported audio format");
};

async function organization(label: string): Promise<string> {
  const id = await createOrganization(app, label);
  created.push(id);
  return id;
}
async function put(file: string, content: Buffer, days: number): Promise<void> {
  const at = new Date(t0.getTime() - days * DAY_MS);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
  await utimes(file, at, at);
}
const filesOf = async (org: string): Promise<string[]> => (await readdir(path.join(dir, org)).catch(() => [])).sort();
const orgEventsOf = (org: string) => withSystem(app, (q) => q.many("select kind, payload from organization_events where organization_id = $1 order by id", [org]));
const run = (org: string, callId: string, encodeMp3 = fakeEncoder, attempts = 1): Promise<void> =>
  convert.run({ ...task(org, KIND, {}, callId), attempts }, { ...depsFor(app), recordingsDir: dir, encodeMp3 });

describe("convert_attendant_recording", () => {
  it("troca o WAV pelo MP3, guarda a data do fim da ligação e registra tamanho e impressão digital", async () => {
    const org = await organization("converte ok");
    const call = await createCall(app, org, t0);
    await put(attendantRecordingPath(dir, org, call), WAV_10S, 2);
    await put(recordingPath(dir, org, call), WAV_10S, 2);
    await run(org, call);
    // A gravação da conversa com a IA não é tocada.
    expect(await filesOf(org)).toEqual([`${call}.attendant.mp3`, `${call}.wav`]);
    expect((await stat(attendantMp3Path(dir, org, call))).mtime).toEqual(new Date(t0.getTime() - 2 * DAY_MS));
    expect((await eventsOf(app, call)).map((event) => [event.kind, event.payload])).toEqual([
      ["recording_converted", { bytes: MP3_10S.length, fromBytes: WAV_10S.length, sha256: createHash("sha256").update(MP3_10S).digest("hex"), attendant: true }],
    ]);
  });

  it("o codificador falhou: o WAV fica, nenhum pedaço sobra, e a tarefa volta à fila sem evento", async () => {
    const org = await organization("converte falha");
    const call = await createCall(app, org, t0);
    await put(attendantRecordingPath(dir, org, call), WAV_10S, 1);
    await expect(run(org, call, brokenEncoder, 1)).rejects.toThrow("unsupported audio format");
    expect(await filesOf(org)).toEqual([`${call}.attendant.wav`]);
    expect(await eventsOf(app, call)).toEqual([]);
  });

  it("na última tentativa a falha vira evento, o WAV continua audível e a tarefa termina", async () => {
    const org = await organization("converte desiste");
    const call = await createCall(app, org, t0);
    await put(attendantRecordingPath(dir, org, call), WAV_10S, 1);
    await run(org, call, brokenEncoder, 3);
    expect(await filesOf(org)).toEqual([`${call}.attendant.wav`]);
    expect((await eventsOf(app, call)).map((event) => [event.kind, event.payload])).toEqual([
      ["recording_conversion_failed", { reason: "encoder_failed", error: "lame failed: unsupported audio format", attempts: 3, attendant: true }],
    ]);
  });

  it("codificador que devolve arquivo vazio conta como falha", async () => {
    const org = await organization("converte vazio");
    const call = await createCall(app, org, t0);
    await put(attendantRecordingPath(dir, org, call), WAV_10S, 1);
    await run(org, call, async (_wav, mp3) => writeFile(mp3, ""), 3);
    expect(await filesOf(org)).toEqual([`${call}.attendant.wav`]);
    expect((await eventsOf(app, call)).map((event) => event.kind)).toEqual(["recording_conversion_failed"]);
  });

  it("sem o WAV (já convertido, ou apagado) não faz nada e não registra", async () => {
    const org = await organization("converte nada");
    const call = await createCall(app, org, t0);
    await put(attendantMp3Path(dir, org, call), MP3_10S, 1);
    await run(org, call, brokenEncoder);
    expect(await filesOf(org)).toEqual([`${call}.attendant.mp3`]);
    expect(await eventsOf(app, call)).toEqual([]);
  });

  it("depois de converter, aplica a cota: saem as mais antigas e o Registro diz quantas", async () => {
    const org = await organization("converte cota");
    const other = await organization("converte cota vizinha");
    const [old1, old2, fresh] = [await createCall(app, org, t0), await createCall(app, org, t0), await createCall(app, org, t0)];
    const neighbor = await createCall(app, other, t0);
    // 0,01 h são 36 s. Depois da conversão: 20 + 20 + 10 = 50 s; sai a mais antiga e ficam 30 s.
    await putSetting(app, org, ATTENDANT_RECORDING_QUOTA_SETTING, 0.01, false);
    await put(attendantMp3Path(dir, org, old1), Buffer.alloc(MP3_20S), 3);
    await put(attendantMp3Path(dir, org, old2), Buffer.alloc(MP3_20S), 2);
    await put(attendantRecordingPath(dir, org, fresh), WAV_10S, 0);
    await put(attendantMp3Path(dir, other, neighbor), Buffer.alloc(MP3_20S * 10), 9);
    await run(org, fresh);
    expect(await filesOf(org)).toEqual([`${old2}.attendant.mp3`, `${fresh}.attendant.mp3`].sort());
    expect(await orgEventsOf(org)).toEqual([{ kind: "attendant_recordings_purged", payload: { count: 1, quotaHours: 0.01, seconds: 30 } }]);
    // A cota de uma organização não apaga nada da outra.
    expect(await filesOf(other)).toEqual([`${neighbor}.attendant.mp3`]);
    expect(await orgEventsOf(other)).toEqual([]);
  });

  it("a conversão falhou na 3ª tentativa e a cota mesmo assim é aplicada: o WAV que ficou conta", async () => {
    const org = await organization("converte falha cota");
    const [old, fresh] = [await createCall(app, org, t0), await createCall(app, org, t0)];
    // 0,007 h são 25,2 s. 20 s de MP3 mais os 10 s do WAV que não converteu são 30 s: sai a mais antiga.
    await putSetting(app, org, ATTENDANT_RECORDING_QUOTA_SETTING, 0.007, false);
    await put(attendantMp3Path(dir, org, old), Buffer.alloc(MP3_20S), 3);
    await put(attendantRecordingPath(dir, org, fresh), WAV_10S, 0);
    await run(org, fresh, brokenEncoder, 3);
    expect(await filesOf(org)).toEqual([`${fresh}.attendant.wav`]);
    expect((await eventsOf(app, fresh)).map((event) => event.kind)).toEqual(["recording_conversion_failed"]);
    expect(await orgEventsOf(org)).toEqual([{ kind: "attendant_recordings_purged", payload: { count: 1, quotaHours: 0.007, seconds: 10 } }]);
  });

  it("sem cota gravada, nada sai além do WAV convertido", async () => {
    const org = await organization("converte sem cota");
    const [old, fresh] = [await createCall(app, org, t0), await createCall(app, org, t0)];
    await put(attendantMp3Path(dir, org, old), Buffer.alloc(MP3_20S * 100), 9);
    await put(attendantRecordingPath(dir, org, fresh), WAV_10S, 0);
    await run(org, fresh);
    expect(await filesOf(org)).toEqual([`${old}.attendant.mp3`, `${fresh}.attendant.mp3`].sort());
    expect(await orgEventsOf(org)).toEqual([]);
  });

  it("o MP3 herda a data do WAV mesmo na gravação antiga: a ordem da cota não muda com a conversão", async () => {
    const org = await organization("converte ordem da cota");
    const [oldest, newer] = [await createCall(app, org, t0), await createCall(app, org, t0)];
    // 0,004 h são 14,4 s: só cabe uma das duas, e a que sai é a recém-convertida, porque é a mais antiga.
    await putSetting(app, org, ATTENDANT_RECORDING_QUOTA_SETTING, 0.004, false);
    await put(attendantRecordingPath(dir, org, oldest), WAV_10S, 5);
    await put(attendantMp3Path(dir, org, newer), MP3_10S, 1);
    await run(org, oldest);
    expect(await filesOf(org)).toEqual([`${newer}.attendant.mp3`]);
  });

  it("o pedaço que sobrou de uma conversão interrompida é sobrescrito, e a gravação sai inteira", async () => {
    const org = await organization("converte retoma");
    const call = await createCall(app, org, t0);
    await put(attendantRecordingPath(dir, org, call), WAV_10S, 1);
    await put(`${attendantMp3Path(dir, org, call)}.part`, Buffer.from("pedaço"), 1);
    await run(org, call, async (_wav, mp3) => {
      // O pedaço antigo já saiu antes de o codificador começar.
      await expect(stat(mp3)).rejects.toThrow("ENOENT");
      await writeFile(mp3, MP3_10S);
    });
    expect(await filesOf(org)).toEqual([`${call}.attendant.mp3`]);
  });

  it("sem o WAV, o pedaço que sobrou não fica para sempre", async () => {
    const org = await organization("converte limpa pedaço");
    const call = await createCall(app, org, t0);
    await put(`${attendantMp3Path(dir, org, call)}.part`, Buffer.from("pedaço"), 1);
    await run(org, call, brokenEncoder);
    expect(await filesOf(org)).toEqual([]);
    expect(await eventsOf(app, call)).toEqual([]);
  });

  // Prazo, cota ou pedido do titular apagando enquanto o codificador roda.
  it("o WAV apagado durante a conversão não volta em MP3 e não gera evento", async () => {
    const org = await organization("converte apagada no meio");
    const call = await createCall(app, org, t0);
    await put(attendantRecordingPath(dir, org, call), WAV_10S, 1);
    await run(org, call, async (_wav, mp3) => {
      await removeAttendantRecordings(dir, org, [call]);
      await writeFile(mp3, MP3_10S);
    });
    expect(await filesOf(org)).toEqual([]);
    expect(await eventsOf(app, call)).toEqual([]);
  });

  it("codificador que falha porque a gravação foi apagada não vira falha de conversão", async () => {
    const org = await organization("converte apagada falha");
    const call = await createCall(app, org, t0);
    await put(attendantRecordingPath(dir, org, call), WAV_10S, 1);
    await run(org, call, async (wav, mp3) => {
      await rm(wav);
      await brokenEncoder(wav, mp3);
    });
    expect(await filesOf(org)).toEqual([]);
    expect(await eventsOf(app, call)).toEqual([]);
  });
});
