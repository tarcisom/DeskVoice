import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ATTENDANT_MP3_BITRATE,
  ATTENDANT_RECORDING_RETENTION_DAYS,
  attendantMp3Path,
  attendantQuotaOf,
  attendantRecordingCandidates,
  attendantRecordingPath,
  attendantRecordingSeconds,
  attendantRecordingUsage,
  attendantWavCallIds,
  enforceAttendantQuota,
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

  // O processo das rotinas morreu no meio da conversão: o pedaço é áudio da conversa e segue o mesmo prazo.
  it("o .part que sobrou de uma conversão sai pelo prazo, e só depois de vencido", async () => {
    await put(`${attendantMp3Path(dir, ORG, id(1))}.part`, OLD);
    await put(`${attendantMp3Path(dir, ORG, id(2))}.part`, NEW);
    expect(await hasAttendantRecordings(dir, ORG)).toBe(true);
    expect(await purgeRecordings(dir, ORG, CUT)).toBe(0);
    expect(await purgeAttendantRecordings(dir, ORG, CUT)).toBe(1);
    expect(await readdir(path.join(dir, ORG))).toEqual([`${id(2)}.attendant.mp3.part`]);
    // Só o pedaço na pasta ainda segura a corrente do expurgo: sem ela, ninguém o apagaria.
    expect(await hasAttendantRecordings(dir, ORG)).toBe(true);
  });
});

describe("o uso e a cota de horas da gravação do atendente", () => {
  // 20 s de MP3 a 32 kbit/s são 80 000 bytes; 10 s de WAV estéreo a 8 kHz são 44 + 320 000 bytes.
  const MP3_20S = 80_000;
  const WAV_10S = 44 + 320_000;
  const sized = async (file: string, bytes: number, at: Date): Promise<void> => {
    await writeFile(file, Buffer.alloc(bytes));
    await utimes(file, at, at);
  };
  const day = (n: number): Date => new Date(`2026-06-0${n}T00:00:00Z`);

  it("a duração sai do tamanho: MP3 pela taxa fixa, WAV pelo PCM estéreo de 8 kHz", () => {
    expect(ATTENDANT_MP3_BITRATE).toBe(32_000);
    expect(attendantRecordingSeconds("x.attendant.mp3", MP3_20S)).toBe(20);
    expect(attendantRecordingSeconds("x.attendant.wav", WAV_10S)).toBe(10);
    expect(attendantRecordingSeconds("x.attendant.wav", 10)).toBe(0);
    // A gravação da conversa com a IA e o .part não entram na conta.
    expect(attendantRecordingSeconds("x.wav", WAV_10S)).toBe(0);
    expect(attendantRecordingSeconds("x.attendant.wav.part", WAV_10S)).toBe(0);
  });

  it("o uso soma MP3 e WAV do atendente, e só eles", async () => {
    await sized(attendantMp3Path(dir, ORG, id(1)), MP3_20S, day(1));
    await sized(attendantRecordingPath(dir, ORG, id(2)), WAV_10S, day(2));
    await sized(recordingPath(dir, ORG, id(3)), WAV_10S, day(3));
    expect(await attendantRecordingUsage(dir, ORG)).toEqual({ seconds: 30, files: 2 });
  });

  it("o .part da conversão não entra no uso nem na cota", async () => {
    await sized(`${attendantMp3Path(dir, ORG, id(1))}.part`, MP3_20S * 10, day(1));
    await sized(attendantMp3Path(dir, ORG, id(2)), MP3_20S, day(2));
    expect(await attendantRecordingUsage(dir, ORG)).toEqual({ seconds: 20, files: 1 });
    expect(await enforceAttendantQuota(dir, ORG, 0.01)).toEqual({ removed: 0, seconds: 20 });
    expect((await readdir(path.join(dir, ORG))).sort()).toEqual([`${id(1)}.attendant.mp3.part`, `${id(2)}.attendant.mp3`]);
  });

  it("sem pasta, o uso é zero", async () => {
    expect(await attendantRecordingUsage(dir, "0a000000-0000-4000-8000-0000000000ff")).toEqual({ seconds: 0, files: 0 });
  });

  it("acima da cota, apaga as mais antigas até caber, e não toca na gravação da IA", async () => {
    await sized(attendantMp3Path(dir, ORG, id(1)), MP3_20S, day(1));
    await sized(attendantMp3Path(dir, ORG, id(2)), MP3_20S, day(2));
    await sized(attendantMp3Path(dir, ORG, id(3)), MP3_20S, day(3));
    await sized(recordingPath(dir, ORG, id(4)), WAV_10S, day(1));
    // 0,01 h são 36 s: 60 s gravados, saem as duas mais antigas e ficam 20 s.
    expect(await enforceAttendantQuota(dir, ORG, 0.01)).toEqual({ removed: 2, seconds: 20 });
    expect((await readdir(path.join(dir, ORG))).sort()).toEqual([`${id(3)}.attendant.mp3`, `${id(4)}.wav`]);
  });

  it("dentro da cota, nada sai; cota que não é positiva é erro de quem chamou", async () => {
    await sized(attendantMp3Path(dir, ORG, id(1)), MP3_20S, day(1));
    expect(await enforceAttendantQuota(dir, ORG, 60)).toEqual({ removed: 0, seconds: 20 });
    await expect(enforceAttendantQuota(dir, ORG, 0)).rejects.toThrow(/positive/);
  });

  it("a cota gravada só vale se for número positivo até o teto", () => {
    expect(attendantQuotaOf(60)).toBe(60);
    expect(attendantQuotaOf(0.5)).toBe(0.5);
    for (const invalid of [0, -1, 10_001, "60", null, undefined, Number.NaN, true]) expect(attendantQuotaOf(invalid)).toBeNull();
  });

  it("lista as chamadas que ainda têm o WAV do atendente", async () => {
    await sized(attendantRecordingPath(dir, ORG, id(1)), WAV_10S, day(1));
    await sized(attendantMp3Path(dir, ORG, id(2)), MP3_20S, day(1));
    await sized(recordingPath(dir, ORG, id(3)), WAV_10S, day(1));
    await sized(path.join(dir, ORG, "nao-e-chamada.attendant.wav"), 10, day(1));
    expect(await attendantWavCallIds(dir, ORG)).toEqual([id(1)]);
  });
});
