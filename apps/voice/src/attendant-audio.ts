import { resample } from "@deskvoice/voice-engine";
import { FRAME_BYTES, FRAME_MS, SAMPLE_RATE } from "./transport";

/**
 * O áudio da perna do atendente: o navegador fala PCM16 LE 16 kHz em quadros de 20 ms (contrato §5.2);
 * o AudioSocket fala PCM16 8 kHz em quadros de 20 ms. A conversão é quadro a quadro, como em
 * `whatsapp-transport.ts`. Os tons da sala de espera nascem em 8 kHz, porque vão para quem ligou.
 */
export const ATTENDANT_SAMPLE_RATE = 16000;
export const ATTENDANT_FRAME_MS = FRAME_MS;
export const ATTENDANT_FRAME_BYTES = (ATTENDANT_SAMPLE_RATE / 1000) * ATTENDANT_FRAME_MS * 2;

export const RING_HZ = 425;
export const RING_ON_MS = 1000;
export const RING_OFF_MS = 4000;
const BUSY_SLICE_MS = 250;
const TONE_AMPLITUDE = 6000;

export function toAttendant(frame8k: Buffer): Buffer {
  if (frame8k.length !== FRAME_BYTES) throw new Error(`Expected a ${FRAME_BYTES}-byte frame from the call, got ${frame8k.length}.`);
  return resample(frame8k, SAMPLE_RATE, ATTENDANT_SAMPLE_RATE);
}

export function fromAttendant(frame16k: Buffer): Buffer {
  if (frame16k.length !== ATTENDANT_FRAME_BYTES) throw new Error(`Expected a ${ATTENDANT_FRAME_BYTES}-byte frame from the attendant, got ${frame16k.length}.`);
  return resample(frame16k, ATTENDANT_SAMPLE_RATE, SAMPLE_RATE);
}

function toneFrames(ms: number, startSample: number): Buffer[] {
  const samplesPerFrame = FRAME_BYTES / 2;
  const frames: Buffer[] = [];
  for (let f = 0; f < ms / FRAME_MS; f++) {
    const frame = Buffer.alloc(FRAME_BYTES);
    for (let i = 0; i < samplesPerFrame; i++) {
      const n = startSample + f * samplesPerFrame + i;
      frame.writeInt16LE(Math.round(TONE_AMPLITUDE * Math.sin((2 * Math.PI * RING_HZ * n) / SAMPLE_RATE)), i * 2);
    }
    frames.push(frame);
  }
  return frames;
}

const silence = (ms: number): Buffer[] => Array.from({ length: ms / FRAME_MS }, () => Buffer.alloc(FRAME_BYTES));

/** Um ciclo do tom de chamada (F6): 1 s de 425 Hz e 4 s de silêncio, 250 quadros de 8 kHz. */
export function ringToneCycle(): Buffer[] {
  return [...toneFrames(RING_ON_MS, 0), ...silence(RING_OFF_MS)];
}

/** O tom de ocupado tocado no áudio (desvio 8): 425 Hz, 250 ms ligado e 250 ms desligado. */
export function busyTone(totalMs: number): Buffer[] {
  const frames: Buffer[] = [];
  for (let at = 0; at < totalMs; at += 2 * BUSY_SLICE_MS) frames.push(...toneFrames(BUSY_SLICE_MS, 0), ...silence(BUSY_SLICE_MS));
  return frames.slice(0, totalMs / FRAME_MS);
}

/**
 * Teto de atraso acumulado na perna do navegador. Cada quadro admitido conta 20 ms; `played()` desconta
 * um quadro quando o relógio de 20 ms do lado que recebe avança. Passou do teto: descarta (melhor
 * perder 20 ms que acumular segundos de atraso na conversa).
 */
export function createBacklogGuard(maxMs: number): { admit(): boolean; played(): void; reset(): void } {
  let queuedMs = 0;
  return {
    admit() {
      if (queuedMs + FRAME_MS > maxMs) return false;
      queuedMs += FRAME_MS;
      return true;
    },
    played() {
      queuedMs = Math.max(0, queuedMs - FRAME_MS);
    },
    reset() {
      queuedMs = 0;
    },
  };
}
