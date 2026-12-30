import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { rename, rm, stat, utimes } from "node:fs/promises";
import {
  CONVERT_ATTENDANT_RECORDING_TASK,
  MAX_TASK_ATTEMPTS,
  attendantMp3Path,
  attendantRecordingPath,
  attendantRecordingQuota,
  enforceAttendantQuota,
  recordEvent,
  recordOrgEvent,
  withOrg,
} from "@deskvoice/core";
import { encodeMp3 } from "../mp3";
import type { Routine } from "../types";

/** A impressão digital por stream: o arquivo não vai inteiro para a memória. */
async function sha256Of(file: string): Promise<string> {
  const digest = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    createReadStream(file)
      .on("data", (chunk) => digest.update(chunk))
      .on("error", reject)
      .on("end", resolve);
  });
  return digest.digest("hex");
}

/** Apaga o arquivo e diz se ele ainda estava lá. */
async function removeIfThere(file: string): Promise<boolean> {
  try {
    await rm(file);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

/**
 * Troca o WAV da conversa com o atendente pelo MP3 (cerca de 8 vezes menor) e aplica o limite de horas da
 * organização. Quem enfileira é o processo de voz, quando o arquivo fecha, e a passagem diária do expurgo,
 * para o WAV que sobrou. Nada lê esse WAV depois do fim da ligação além de quem serve e de quem apaga.
 *
 * A conversão escreve num `.part`, confere que saiu áudio, copia a data do WAV (o prazo em dias e a ordem
 * da cota contam por ela) e só então troca um pelo outro. Se o codificador falha, o `.part` some, o WAV
 * fica audível e a tarefa volta à fila; na última tentativa, a falha vira `recording_conversion_failed` na
 * linha do tempo e a tarefa termina.
 *
 * O prazo, a cota ou o pedido do titular podem apagar o WAV enquanto o codificador roda: gravação apagada
 * não volta em MP3. E o `.part` de uma conversão interrompida sai no começo da passagem seguinte.
 */
const routine: Routine = {
  kind: CONVERT_ATTENDANT_RECORDING_TASK,
  async run(task, deps) {
    const dir = deps.recordingsDir;
    const { organizationId, callId } = task;
    if (!dir || callId === null) return;
    const now = deps.clock.now();
    const wav = attendantRecordingPath(dir, organizationId, callId);
    const mp3 = attendantMp3Path(dir, organizationId, callId);
    const part = `${mp3}.part`;

    let converted: { bytes: number; fromBytes: number; sha256: string | null } | null = null;
    let failure: string | null = null;
    // Sobra de um processo que morreu no meio: sai agora, haja ou não o que converter.
    await rm(part, { force: true });
    // Sem o WAV não há o que converter: a tarefa repetida, ou a gravação que já saiu pelo prazo.
    const source = await stat(wav).catch(() => null);
    if (source) {
      try {
        await (deps.encodeMp3 ?? encodeMp3)(wav, part);
        const encoded = await stat(part);
        if (encoded.size === 0) throw new Error("the encoder wrote an empty file");
        await utimes(part, source.atime, source.mtime);
        await rename(part, mp3);
        // Sem `force`: se o WAV já não está, apagaram a gravação no meio, e o MP3 sai junto. Quem apaga
        // tira o WAV antes do MP3, então não sobra janela entre conferir e trocar.
        if (await removeIfThere(wav)) converted = { bytes: encoded.size, fromBytes: source.size, sha256: await sha256Of(mp3).catch(() => null) };
        else await rm(mp3, { force: true });
      } catch (error) {
        await rm(part, { force: true });
        // Falhou porque o WAV sumiu no meio: não há o que repetir nem o que registrar.
        if (await stat(wav).catch(() => null)) {
          if (task.attempts < MAX_TASK_ATTEMPTS) throw error;
          failure = error instanceof Error ? error.message : String(error);
        }
      }
    }
    if (converted) {
      const payload = { ...converted, attendant: true };
      await withOrg(deps.db, organizationId, (q) => recordEvent(q, callId, "recording_converted", payload, now));
    }
    if (failure !== null) {
      const payload = { reason: "encoder_failed", error: failure, attempts: task.attempts, attendant: true };
      await withOrg(deps.db, organizationId, (q) => recordEvent(q, callId, "recording_conversion_failed", payload, now));
    }

    // A cota vale também quando a conversão falhou: o WAV que ficou conta pela duração dele.
    const quota = await withOrg(deps.db, organizationId, attendantRecordingQuota);
    if (quota === null) return;
    const trimmed = await enforceAttendantQuota(dir, organizationId, quota);
    if (trimmed.removed > 0) {
      await withOrg(deps.db, organizationId, (q) => recordOrgEvent(q, "attendant_recordings_purged", { count: trimmed.removed, quotaHours: quota, seconds: trimmed.seconds }, now));
    }
  },
};

export default routine;
