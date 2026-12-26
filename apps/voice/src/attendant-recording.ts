import { attendantRecordingPath, type SpokenLanguage } from "@deskvoice/core";
import { toAttendant } from "./attendant-audio";
import { messageOf, type Logger } from "./log";
import { readRecordedSpeech } from "./recorded-speech";
import { MIN_FREE_BYTES_TO_RECORD, freeBytes, startRecording, type Recording, type RecordingFailureReason, type RecordingOutcome } from "./recording";
import { FRAME_BYTES, FRAME_MS, type CallTransport, type Schedule } from "./transport";

/**
 * A gravação da conversa com o atendente humano. Antes dela, os dois lados ouvem "Esta ligação será
 * gravada."; enquanto o aviso toca, ninguém ouve o outro, e nada do que se diz é gravado. Se o
 * navegador do atendente cai no meio do aviso, ele toca de novo na volta: sem aviso até o fim, não há
 * gravação.
 *
 * Quem ligou fica no canal esquerdo e o atendente no direito, como na conversa com a IA.
 */
const NOTICE_DIR = new URL("../assets/attendant-recording-notice/", import.meta.url);
/** Folga depois do último quadro do aviso: a fila do transporte pode estar uns quadros atrás do relógio. */
export const NOTICE_TAIL_MS = 200;

/** O aviso gravado, em quadros de 20 ms a 8 kHz (o último completado com silêncio). */
export async function attendantRecordingNotice(language: SpokenLanguage): Promise<Buffer[]> {
  const pcm = await readRecordedSpeech(NOTICE_DIR, "attendant recording notice", language);
  const frames: Buffer[] = [];
  for (let at = 0; at < pcm.length; at += FRAME_BYTES) {
    const frame = Buffer.alloc(FRAME_BYTES);
    pcm.copy(frame, 0, at, at + FRAME_BYTES);
    frames.push(frame);
  }
  return frames;
}

export type NoticeLeg = Pick<CallTransport, "sendAudio" | "clearAudio"> & { tapAudio(handler: ((pcm: Buffer) => void) | null): void };

export interface AttendantRecordingOptions {
  dir: string;
  organizationId: string;
  callId: string;
  notice: Buffer[];
  now: () => number;
  schedule: Schedule;
  log: Logger;
  minFreeBytes?: number;
  /** A ligação segue sem gravar, e sem aviso: não há o que avisar. */
  onSkipped(payload: Record<string, unknown>): void;
  onFailed(reason: RecordingFailureReason, error: Error): void;
}

export interface AttendantRecording {
  /** O aviso já tocou até o fim: o áudio pode passar e ser gravado. */
  announced(): boolean;
  /** Toca o aviso para os dois lados e chama `done` no fim. Chamar de novo recomeça do zero (socket novo). */
  announce(leg: NoticeLeg, attendant: { sendAudio(frame16k: Buffer): void }, done: () => void): void;
  /** Para o aviso no meio (o atendente caiu, a ligação acabou). Depois do fim dele, não faz nada. */
  cancelNotice(leg?: NoticeLeg): void;
  caller(pcm: Buffer): void;
  attendant(pcm: Buffer): void;
  /** Fecha o arquivo. `null`: nada foi gravado, ou a gravação falhou (já avisado em `onFailed`). */
  finish(): Promise<RecordingOutcome | null>;
}

/** Abre o arquivo antes do aviso: ninguém ouve "será gravada" numa ligação que não vai ser. */
export async function openAttendantRecording(options: AttendantRecordingOptions): Promise<AttendantRecording | null> {
  const { dir, organizationId, callId, notice, now, schedule, log } = options;
  const minFreeBytes = options.minFreeBytes ?? MIN_FREE_BYTES_TO_RECORD;
  // O relógio da gravação começa no fim do aviso, e não na abertura do arquivo.
  let since: number | undefined;
  let failed = false;
  let file: Recording;
  try {
    const free = await freeBytes(dir);
    if (free < minFreeBytes) {
      options.onSkipped({ reason: "low_disk", freeBytes: free, minFreeBytes });
      return null;
    }
    file = await startRecording(attendantRecordingPath(dir, organizationId, callId), () => (since === undefined ? 0 : now() - since), {
      onFailure: (reason, error) => {
        failed = true;
        log("error", "the attendant recording failed; the call goes on without it", { callId, reason, error: error.message });
        options.onFailed(reason, error);
      },
    });
  } catch (error) {
    log("error", "could not start the attendant recording", { callId, error: messageOf(error) });
    options.onSkipped({ reason: "unavailable", error: messageOf(error) });
    return null;
  }

  let cancelTimer: (() => void) | undefined;
  const cancelNotice = (leg?: NoticeLeg): void => {
    if (!cancelTimer) return;
    cancelTimer();
    cancelTimer = undefined;
    leg?.clearAudio();
  };
  return {
    announced: () => since !== undefined,
    announce(leg, attendant, done) {
      cancelNotice(leg);
      for (const frame of notice) leg.sendAudio(frame);
      // O que quem ligou diz por cima do aviso não vai a lugar nenhum.
      leg.tapAudio(() => undefined);
      // Para o atendente, um quadro a cada 20 ms do nosso relógio. O áudio de quem ligou não serve de
      // relógio: há linha que só manda áudio depois de ouvir, e o atendente ficaria sem o aviso.
      const startedAt = now();
      let next = 0;
      const sendUpTo = (count: number): void => {
        for (; next < Math.min(count, notice.length); next++) attendant.sendAudio(toAttendant(notice[next] as Buffer));
      };
      let cancelTick: () => void = () => undefined;
      const tick = (): void => {
        sendUpTo(Math.floor((now() - startedAt) / FRAME_MS) + 1);
        if (next < notice.length) cancelTick = schedule(tick, FRAME_MS);
      };
      tick();
      const cancelEnd = schedule(() => {
        cancelTick();
        cancelTimer = undefined;
        // O processo engasgou: o que faltou do aviso sai antes de a conversa abrir.
        sendUpTo(notice.length);
        since = now();
        done();
      }, notice.length * FRAME_MS + NOTICE_TAIL_MS);
      cancelTimer = () => {
        cancelTick();
        cancelEnd();
      };
    },
    cancelNotice,
    caller(pcm) {
      if (since !== undefined) file.caller(pcm);
    },
    attendant(pcm) {
      if (since !== undefined) file.agent(pcm);
    },
    async finish() {
      cancelNotice();
      try {
        return (await file.finish()) || null;
      } catch (error) {
        log("error", "the attendant recording was discarded", { callId, error: messageOf(error) });
        // Fechar ou renomear falhou no fim: `onFailure` é só da escrita durante a chamada.
        if (!failed) options.onFailed("write_failed", error instanceof Error ? error : new Error(String(error)));
        return null;
      }
    },
  };
}
