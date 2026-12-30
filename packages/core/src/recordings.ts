import { readdir, rm, stat } from "node:fs/promises";
import path from "node:path";

/** Pasta das gravações de chamada: a voz grava, o painel lê e as rotinas apagam pelo prazo de guarda. */
export const DEFAULT_RECORDINGS_DIR = "/recordings";

/**
 * Gravação ligada, por organização (chave `calls.recording_enabled` em `settings`, registro 0016).
 * Ausente é desligada, de fábrica: quem atualiza não passa a gravar sem decidir. Só `true` liga.
 */
export const CALL_RECORDING_SETTING = "calls.recording_enabled";
export const callRecordingOf = (stored: unknown): boolean => stored === true;

/**
 * Gravação da conversa com o ATENDENTE humano (Atendimento Único), em chave própria: a de cima liga
 * junto a gravação da IA e a caixa postal, que são outra decisão. Só `true` liga.
 */
export const ATTENDANT_RECORDING_SETTING = "calls.attendant_recording_enabled";
export const attendantRecordingOf = (stored: unknown): boolean => stored === true;
/** Prazo fixo de guarda da gravação do atendente (`purge_attendant_recordings`). */
export const ATTENDANT_RECORDING_RETENTION_DAYS = 15;
export const PURGE_ATTENDANT_RECORDINGS_TASK = "purge_attendant_recordings";
const ATTENDANT_SUFFIX = ".attendant.wav";
/** A mesma conversa depois de convertida (`convert_attendant_recording`). */
const ATTENDANT_MP3_SUFFIX = ".attendant.mp3";
const isAttendantName = (name: string): boolean => name.endsWith(ATTENDANT_SUFFIX) || name.endsWith(ATTENDANT_MP3_SUFFIX);
/**
 * O que o prazo de guarda alcança: as gravações e o `.part` de uma conversão que morreu no meio, que também é
 * áudio da conversa. O `.part` fica fora do uso e da cota. O `.wav.part` é do processo de voz, que o apaga ao subir.
 */
const expiresWithAttendant = (name: string): boolean => isAttendantName(name) || name.endsWith(`${ATTENDANT_MP3_SUFFIX}.part`);

/**
 * O MP3 da conversa com o atendente: taxa constante de 32 kbit/s, estéreo (quem ligou à esquerda, o
 * atendente à direita), 16 kHz. Constante para a duração sair do tamanho do arquivo, sem abrir o áudio:
 * 32 000 bits/s são 4 000 bytes/s, 14,4 MB por hora, contra 115,2 MB por hora do WAV.
 */
export const ATTENDANT_MP3_BITRATE = 32_000;
export const ATTENDANT_MP3_SAMPLE_RATE = 16_000;
/** O WAV do atendente é sempre PCM16 estéreo a 8 kHz (`openAttendantRecording` não passa outra taxa). */
const ATTENDANT_WAV_BYTES_PER_SECOND = 8000 * 2 * 2;
const ATTENDANT_WAV_HEADER_BYTES = 44;

/**
 * Limite de horas guardadas por organização (chave em `settings`), gravado pelo Atendimento Único pela
 * rota de serviço. Ausente é sem limite: vale só o prazo em dias. Passou do limite, saem as mais antigas.
 */
export const ATTENDANT_RECORDING_QUOTA_SETTING = "calls.attendant_recording_quota_hours";
export const MAX_ATTENDANT_QUOTA_HOURS = 10_000;
export const attendantQuotaOf = (stored: unknown): number | null =>
  typeof stored === "number" && Number.isFinite(stored) && stored > 0 && stored <= MAX_ATTENDANT_QUOTA_HOURS ? stored : null;

/** A tarefa que troca o WAV do atendente pelo MP3, enfileirada quando o arquivo fecha. */
export const CONVERT_ATTENDANT_RECORDING_TASK = "convert_attendant_recording";

/** Segundos de conversa num arquivo do atendente, pelo nome e pelo tamanho. O que não é dele conta zero. */
export function attendantRecordingSeconds(name: string, bytes: number): number {
  if (name.endsWith(ATTENDANT_MP3_SUFFIX)) return (bytes * 8) / ATTENDANT_MP3_BITRATE;
  if (name.endsWith(ATTENDANT_SUFFIX)) return Math.max(0, bytes - ATTENDANT_WAV_HEADER_BYTES) / ATTENDANT_WAV_BYTES_PER_SECOND;
  return 0;
}

/** Onde fica a gravação de uma chamada: uma pasta por organização, um WAV por chamada. */
export function recordingPath(dir: string, organizationId: string, callId: string): string {
  return path.join(dir, organizationId, `${callId}.wav`);
}

/**
 * A conversa com o atendente tem arquivo próprio: na ligação que a IA transferiu, `<chamada>.wav` já é
 * a conversa com ela.
 */
export function attendantRecordingPath(dir: string, organizationId: string, callId: string): string {
  return path.join(dir, organizationId, `${callId}${ATTENDANT_SUFFIX}`);
}

/** A conversa com o atendente em MP3: é para onde o WAV vai quando a conversão dá certo. */
export function attendantMp3Path(dir: string, organizationId: string, callId: string): string {
  return path.join(dir, organizationId, `${callId}${ATTENDANT_MP3_SUFFIX}`);
}

/**
 * Onde procurar o áudio da conversa com o atendente, na ordem: o MP3 e, se não houver, o WAV
 * (gravação de antes da conversão, ou conversão que falhou). Quem serve usa o tipo do arquivo achado.
 */
export const attendantRecordingCandidates = (dir: string, organizationId: string, callId: string): Array<{ file: string; contentType: "audio/mpeg" | "audio/wav" }> => [
  { file: attendantMp3Path(dir, organizationId, callId), contentType: "audio/mpeg" },
  { file: attendantRecordingPath(dir, organizationId, callId), contentType: "audio/wav" },
];

/** Todos os arquivos que uma chamada pode ter deixado: quem apaga ou conta gravação passa por aqui. */
export const recordingFiles = (dir: string, organizationId: string, callId: string): string[] => [
  recordingPath(dir, organizationId, callId),
  attendantRecordingPath(dir, organizationId, callId),
  attendantMp3Path(dir, organizationId, callId),
];

/** Há alguma gravação de atendente desta organização no disco, ou pedaço de conversão? A corrente do expurgo segue enquanto houver. */
export async function hasAttendantRecordings(dir: string, organizationId: string): Promise<boolean> {
  return (await recordingNames(dir, organizationId)).some(expiresWithAttendant);
}

/** O prazo da gravação do atendente: apaga as desta organização gravadas antes de `before`, em WAV, MP3 ou `.part` de conversão. */
export const purgeAttendantRecordings = (dir: string, organizationId: string, before: Date): Promise<number> => purgeFiles(dir, organizationId, before, expiresWithAttendant);

/**
 * Apaga a gravação do atendente de cada chamada pedida. O `.part` sai antes do `.wav`, pelo mesmo motivo
 * de `removeErasedRecordings`. A falha numa chamada não impede as outras: volta em `failed`, para repetir.
 */
export async function removeAttendantRecordings(dir: string, organizationId: string, callIds: readonly string[]): Promise<{ removed: number; failed: string[] }> {
  let removed = 0;
  const failed = new Set<string>();
  for (const callId of callIds) {
    if (!UUID.test(callId)) throw new Error("removeAttendantRecordings needs call ids");
    const wav = attendantRecordingPath(dir, organizationId, callId);
    const mp3 = attendantMp3Path(dir, organizationId, callId);
    for (const target of [`${wav}.part`, wav, `${mp3}.part`, mp3]) {
      const gone = await rm(target).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") failed.add(callId);
          return false;
        },
      );
      if (gone) removed += 1;
    }
  }
  return { removed, failed: [...failed] };
}

const UUID = /^[0-9a-f-]{36}$/i;

async function recordingNames(dir: string, organizationId: string): Promise<string[]> {
  if (!UUID.test(organizationId)) throw new Error("the recordings folder needs one organization id");
  return readdir(path.join(dir, organizationId)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
}

/**
 * Prazo de guarda das gravações: apaga as de UMA organização gravadas antes de `before` e devolve
 * quantas saíram. A data é a do arquivo, escrito quando a chamada termina. Sem pasta (nenhuma
 * chamada gravada ainda), não há o que apagar. A conversa com o atendente fica de fora: o prazo dela é
 * outro (`purgeAttendantRecordings`).
 */
export const purgeRecordings = (dir: string, organizationId: string, before: Date): Promise<number> => purgeFiles(dir, organizationId, before, (name) => name.endsWith(".wav") && !isAttendantName(name));

async function purgeFiles(dir: string, organizationId: string, before: Date, matches: (name: string) => boolean): Promise<number> {
  let removed = 0;
  for (const name of await recordingNames(dir, organizationId)) {
    if (!matches(name)) continue;
    const file = path.join(dir, organizationId, name);
    const info = await stat(file).catch(() => null);
    if (!info || info.mtime >= before) continue;
    await rm(file, { force: true });
    removed += 1;
  }
  return removed;
}

interface AttendantFile {
  file: string;
  seconds: number;
  mtimeMs: number;
}

/** Os arquivos do atendente de UMA organização, com a duração de cada um. O que some no meio da leitura fica de fora. */
async function attendantFiles(dir: string, organizationId: string): Promise<AttendantFile[]> {
  const files: AttendantFile[] = [];
  for (const name of await recordingNames(dir, organizationId)) {
    if (!isAttendantName(name)) continue;
    const file = path.join(dir, organizationId, name);
    const info = await stat(file).catch(() => null);
    if (info) files.push({ file, seconds: attendantRecordingSeconds(name, info.size), mtimeMs: info.mtimeMs });
  }
  return files;
}

/** Quanto a organização tem gravado de conversa com atendente, em segundos. Só lê: serve ao painel, de volume só leitura. */
export async function attendantRecordingUsage(dir: string, organizationId: string): Promise<{ seconds: number; files: number }> {
  const files = await attendantFiles(dir, organizationId);
  return { seconds: Math.round(files.reduce((sum, file) => sum + file.seconds, 0)), files: files.length };
}

/**
 * A cota de horas: enquanto o total passar de `quotaHours`, apaga a gravação mais antiga (pela data do
 * arquivo, que é a do fim da ligação). Devolve quantas saíram e quantos segundos ficaram.
 */
export async function enforceAttendantQuota(dir: string, organizationId: string, quotaHours: number): Promise<{ removed: number; seconds: number }> {
  if (!(quotaHours > 0)) throw new Error("enforceAttendantQuota needs a positive number of hours");
  const files = (await attendantFiles(dir, organizationId)).sort((a, b) => a.mtimeMs - b.mtimeMs || a.file.localeCompare(b.file));
  let seconds = files.reduce((sum, file) => sum + file.seconds, 0);
  let removed = 0;
  for (const file of files) {
    if (seconds <= quotaHours * 3600) break;
    await rm(file.file, { force: true });
    seconds -= file.seconds;
    removed += 1;
  }
  return { removed, seconds: Math.round(seconds) };
}

/** As chamadas que ainda têm o WAV do atendente no disco: gravação de antes da conversão, ou tarefa que se perdeu. */
export async function attendantWavCallIds(dir: string, organizationId: string): Promise<string[]> {
  return (await recordingNames(dir, organizationId))
    .filter((name) => name.endsWith(ATTENDANT_SUFFIX))
    .map((name) => name.slice(0, -ATTENDANT_SUFFIX.length))
    .filter((callId) => UUID.test(callId))
    .sort();
}
