import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ATTENDANT_RECORDING_RETENTION_DAYS,
  attendantMp3Path,
  attendantRecordingCandidates,
  attendantRecordingPath,
  hasAttendantRecordings,
  purgeAttendantRecordings,
  purgeRecordings,
  recordingFiles,
  recordingPath,
  removeAttendantRecordings,
} from "./recordings";

const ORG = "0a000000-0000-4000-8000-000000000001";
const id = (n: number): string => `0c000000-0000-4000-8000-00000000000${n}`;
const CUT = new Date("2026-06-01T00:00:00Z");
const OLD = new Date("2026-05-01T00:00:00Z");
const NEW = new Date("2026-07-01T00:00:00Z");
let dir: string;
const put = async (file: string, at: Date): Promise<void> => {
  await writeFile(file, "x");
  await utimes(file, at, at);
};
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "gravacoes-"));
  await mkdir(path.join(dir, ORG));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("as gravações do atendente", () => {
  it("o prazo delas só apaga as delas, e só as vencidas", async () => {
    await put(recordingPath(dir, ORG, id(1)), OLD);
    await put(attendantRecordingPath(dir, ORG, id(1)), OLD);
    await put(attendantRecordingPath(dir, ORG, id(2)), NEW);
    expect(await purgeAttendantRecordings(dir, ORG, CUT)).toBe(1);
    expect((await readdir(path.join(dir, ORG))).sort()).toEqual([`${id(1)}.wav`, `${id(2)}.attendant.wav`]);
  });

  it("o prazo da transcrição leva só a conversa com a IA", async () => {
    await put(recordingPath(dir, ORG, id(1)), OLD);
    await put(attendantRecordingPath(dir, ORG, id(1)), OLD);
    expect(await purgeRecordings(dir, ORG, CUT)).toBe(1);
    expect(await readdir(path.join(dir, ORG))).toEqual([`${id(1)}.attendant.wav`]);
  });

  it("apagar por chamada: tira o .wav e o .part dela, e o que não existe não é erro", async () => {
    await put(attendantRecordingPath(dir, ORG, id(1)), NEW);
    await put(`${attendantRecordingPath(dir, ORG, id(2))}.part`, NEW);
    await put(attendantRecordingPath(dir, ORG, id(3)), NEW);
    expect(await removeAttendantRecordings(dir, ORG, [id(1), id(2), id(4)])).toEqual({ removed: 2, failed: [] });
    expect(await readdir(path.join(dir, ORG))).toEqual([`${id(3)}.attendant.wav`]);
    await expect(removeAttendantRecordings(dir, ORG, ["../fora"])).rejects.toThrow();
  });

  it("uma que não sai não impede as outras, e volta em failed", async () => {
    // Uma pasta não vazia no lugar do arquivo: o `rm` sem `recursive` recusa.
    await mkdir(path.join(attendantRecordingPath(dir, ORG, id(1)), "dentro"), { recursive: true });
    await put(attendantRecordingPath(dir, ORG, id(2)), NEW);
    expect(await removeAttendantRecordings(dir, ORG, [id(1), id(2)])).toEqual({ removed: 1, failed: [id(1)] });
  });

  it("sabe se ainda há alguma, e organização sem pasta não tem", async () => {
    expect(await hasAttendantRecordings(dir, ORG)).toBe(false);
    await put(recordingPath(dir, ORG, id(1)), NEW);
    expect(await hasAttendantRecordings(dir, ORG)).toBe(false);
    await put(attendantRecordingPath(dir, ORG, id(1)), NEW);
    expect(await hasAttendantRecordings(dir, ORG)).toBe(true);
    expect(await hasAttendantRecordings(dir, "0a000000-0000-4000-8000-000000000009")).toBe(false);
  });
});

describe("a gravação do atendente em MP3", () => {
  it("o prazo de guarda é de 15 dias", () => {
    expect(ATTENDANT_RECORDING_RETENTION_DAYS).toBe(15);
  });

  it("o MP3 tem nome próprio, vem antes do WAV na hora de servir e entra na lista de arquivos da chamada", () => {
    expect(path.basename(attendantMp3Path(dir, ORG, id(1)))).toBe(`${id(1)}.attendant.mp3`);
    expect(attendantRecordingCandidates(dir, ORG, id(1)).map((c) => [path.basename(c.file), c.contentType])).toEqual([
      [`${id(1)}.attendant.mp3`, "audio/mpeg"],
      [`${id(1)}.attendant.wav`, "audio/wav"],
    ]);
    expect(recordingFiles(dir, ORG, id(1)).map((file) => path.basename(file))).toEqual([`${id(1)}.wav`, `${id(1)}.attendant.wav`, `${id(1)}.attendant.mp3`]);
  });

  it("o prazo do atendente leva o MP3 e o WAV vencidos; o da transcrição não toca em nenhum dos dois", async () => {
    await put(attendantMp3Path(dir, ORG, id(1)), OLD);
    await put(attendantRecordingPath(dir, ORG, id(2)), OLD);
    await put(attendantMp3Path(dir, ORG, id(3)), NEW);
    await put(recordingPath(dir, ORG, id(4)), OLD);
    expect(await purgeRecordings(dir, ORG, CUT)).toBe(1);
    expect(await hasAttendantRecordings(dir, ORG)).toBe(true);
    expect(await purgeAttendantRecordings(dir, ORG, CUT)).toBe(2);
    expect(await readdir(path.join(dir, ORG))).toEqual([`${id(3)}.attendant.mp3`]);
  });

  it("só MP3 na pasta ainda conta como gravação de atendente", async () => {
    await put(attendantMp3Path(dir, ORG, id(1)), NEW);
    expect(await hasAttendantRecordings(dir, ORG)).toBe(true);
  });

  it("apagar por chamada tira também o MP3 e o .part dele", async () => {
    await put(attendantMp3Path(dir, ORG, id(1)), NEW);
    await put(`${attendantMp3Path(dir, ORG, id(1))}.part`, NEW);
    expect(await removeAttendantRecordings(dir, ORG, [id(1)])).toEqual({ removed: 2, failed: [] });
    expect(await readdir(path.join(dir, ORG))).toEqual([]);
  });
});
