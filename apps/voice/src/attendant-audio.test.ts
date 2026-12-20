import { describe, expect, it } from "vitest";
import {
  ATTENDANT_FRAME_BYTES,
  RING_HZ,
  busyTone,
  createBacklogGuard,
  fromAttendant,
  ringToneCycle,
  toAttendant,
} from "./attendant-audio";
import { FRAME_BYTES, SAMPLE_RATE } from "./transport";

const tone = (hz: number, rate: number, samples: number): Buffer => {
  const out = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) out.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * hz * i) / rate)), i * 2);
  return out;
};
const energy = (frame: Buffer): number => {
  let sum = 0;
  for (let i = 0; i < frame.length; i += 2) sum += Math.abs(frame.readInt16LE(i));
  return sum / (frame.length / 2);
};
/** Zero crossings per second: about 2× the frequency of a pure tone. */
const crossingsPerSecond = (frame: Buffer, rate: number): number => {
  let crossings = 0;
  for (let i = 2; i < frame.length; i += 2) if (Math.sign(frame.readInt16LE(i)) !== Math.sign(frame.readInt16LE(i - 2))) crossings++;
  return (crossings * rate) / (frame.length / 2);
};

describe("áudio do atendente", () => {
  it("20 ms de 8 kHz viram 20 ms de 16 kHz e voltam, sem perder o tom", () => {
    const frame8k = tone(440, SAMPLE_RATE, FRAME_BYTES / 2);
    const up = toAttendant(frame8k);
    expect(up.length).toBe(ATTENDANT_FRAME_BYTES);
    expect(crossingsPerSecond(up, 16000)).toBeGreaterThan(800);
    expect(crossingsPerSecond(up, 16000)).toBeLessThan(960);
    const down = fromAttendant(up);
    expect(down.length).toBe(FRAME_BYTES);
  });

  it("recusa quadro do navegador com tamanho errado", () => {
    expect(() => fromAttendant(Buffer.alloc(641))).toThrow(/640/);
  });

  it("o ciclo do tom de chamada é 1 s de 425 Hz e 4 s de silêncio", () => {
    const cycle = ringToneCycle();
    expect(cycle).toHaveLength(250);
    expect(cycle.every((frame) => frame.length === FRAME_BYTES)).toBe(true);
    const on = Buffer.concat(cycle.slice(0, 50));
    // ±10%: a amostra que cai exatamente em zero (a cada 160 amostras, em 425 Hz a 8 kHz) conta dois cruzamentos.
    expect(crossingsPerSecond(on, SAMPLE_RATE)).toBeGreaterThan(2 * RING_HZ * 0.9);
    expect(crossingsPerSecond(on, SAMPLE_RATE)).toBeLessThan(2 * RING_HZ * 1.1);
    expect(cycle.slice(50).every((frame) => energy(frame) === 0)).toBe(true);
  });

  it("o ocupado alterna 250 ms de tom e 250 ms de silêncio", () => {
    const frames = busyTone(1000);
    expect(frames).toHaveLength(50);
    expect(energy(Buffer.concat(frames.slice(0, 12)))).toBeGreaterThan(1000);
    expect(energy(Buffer.concat(frames.slice(13, 25)))).toBe(0);
  });

  it("a trava de atraso descarta quadro quando o acumulado passa do teto", () => {
    const guard = createBacklogGuard(200);
    for (let i = 0; i < 10; i++) expect(guard.admit()).toBe(true);
    expect(guard.admit()).toBe(false);
    guard.played();
    expect(guard.admit()).toBe(true);
  });
});
