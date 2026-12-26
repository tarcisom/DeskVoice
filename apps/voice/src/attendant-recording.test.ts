// A gravação do atendente sem banco: o aviso toca inteiro antes de qualquer coisa entrar no arquivo.
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { attendantRecordingPath, SPOKEN_LANGUAGES } from "@deskvoice/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ATTENDANT_FRAME_BYTES } from "./attendant-audio";
import { attendantRecordingNotice, NOTICE_TAIL_MS, openAttendantRecording, type AttendantRecordingOptions } from "./attendant-recording";
import { silentLogger } from "./log";
import { manualTime } from "./testing/helpers";
import { FRAME_BYTES, FRAME_MS } from "./transport";

const ORG = "0a000000-0000-4000-8000-000000000001";
const CALL = "0c000000-0000-4000-8000-000000000001";
const loud = (value: number): Buffer => Buffer.alloc(FRAME_BYTES, Buffer.from(new Int16Array([value]).buffer));

let dir: string;
beforeEach(async () => (dir = await mkdtemp(path.join(tmpdir(), "gravacao-atendente-"))));
afterEach(() => rm(dir, { recursive: true, force: true }));

function fakeLeg() {
  let tap: ((pcm: Buffer) => void) | null = null;
  const sent: Buffer[] = [];
  return { sent, cleared: 0, sendAudio: (pcm: Buffer) => void sent.push(pcm), clearAudio() { this.cleared += 1; }, tapAudio: (handler: ((pcm: Buffer) => void) | null) => void (tap = handler), hear: (pcm: Buffer) => tap?.(pcm) };
}

async function opened(options: Partial<AttendantRecordingOptions> = {}) {
  const time = manualTime();
  const notice = [loud(500), loud(600), loud(700)];
  const skipped: unknown[] = [];
  const recording = await openAttendantRecording({
    dir, organizationId: ORG, callId: CALL, notice, now: time.now, schedule: time.schedule, log: silentLogger, minFreeBytes: 0,
    onSkipped: (payload) => skipped.push(payload), onFailed: () => undefined, ...options,
  });
  return { time, notice, recording, skipped, noticeMs: notice.length * FRAME_MS + NOTICE_TAIL_MS };
}

describe("o aviso gravado", () => {
  it.each(SPOKEN_LANGUAGES)("existe em %s, em quadros inteiros, com 1 a 3 s de fala", async (language) => {
    const frames = await attendantRecordingNotice(language);
    expect(frames.every((frame) => frame.length === FRAME_BYTES)).toBe(true);
    expect(frames.length * FRAME_MS).toBeGreaterThan(1000);
    expect(frames.length * FRAME_MS).toBeLessThan(3000);
    expect(frames.some((frame) => frame.some((byte) => byte !== 0))).toBe(true);
  });
});

describe("a gravação da conversa com o atendente", () => {
  it("toca o aviso para os dois lados e só depois grava: quem ligou à esquerda, o atendente à direita", async () => {
    const { time, notice, recording, noticeMs } = await opened();
    if (!recording) throw new Error("not opened");
    const leg = fakeLeg();
    const heard: Buffer[] = [];
    let done = 0;
    recording.announce(leg, { sendAudio: (frame) => void heard.push(frame) }, () => void (done += 1));
    expect(leg.sent).toEqual(notice);
    // Um quadro na hora, os outros a cada 20 ms, mesmo com a linha muda; o que quem ligou diz não passa.
    expect(heard).toHaveLength(1);
    leg.hear(loud(9999));
    time.advance(FRAME_MS);
    expect(heard).toHaveLength(2);
    time.advance(FRAME_MS * 5);
    expect(heard).toHaveLength(notice.length);
    expect(heard[0]).toHaveLength(ATTENDANT_FRAME_BYTES);
    // Dito durante o aviso: não entra no arquivo.
    recording.caller(loud(9999));
    recording.attendant(loud(9999));
    time.advance(noticeMs - FRAME_MS * 6 - 1);
    expect([done, recording.announced()]).toEqual([0, false]);
    time.advance(1);
    expect([done, recording.announced()]).toEqual([1, true]);

    time.advance(FRAME_MS);
    recording.caller(loud(1000));
    recording.attendant(loud(2000));
    const saved = await recording.finish();
    const wav = await readFile(attendantRecordingPath(dir, ORG, CALL));
    expect(saved).toMatchObject({ bytes: wav.length });
    // 20 ms de quem ligou (de 0 a 20) e 20 ms do atendente (de 20 a 40): o relógio começa no fim do aviso.
    expect(wav.length).toBe(44 + 2 * FRAME_BYTES * 2);
    expect([wav.readInt16LE(44), wav.readInt16LE(46)]).toEqual([1000, 0]);
    expect([wav.readInt16LE(44 + FRAME_BYTES * 2), wav.readInt16LE(46 + FRAME_BYTES * 2)]).toEqual([0, 2000]);
  });

  it("o atendente cai no meio do aviso: ele para, e recomeça inteiro na volta", async () => {
    const { time, notice, recording, noticeMs } = await opened();
    if (!recording) throw new Error("not opened");
    const leg = fakeLeg();
    let done = 0;
    const attendant = { sendAudio: () => undefined };
    recording.announce(leg, attendant, () => void (done += 1));
    time.advance(50);
    recording.cancelNotice(leg);
    expect(leg.cleared).toBe(1);
    time.advance(noticeMs * 2);
    expect([done, recording.announced()]).toEqual([0, false]);
    recording.announce(leg, attendant, () => void (done += 1));
    expect(leg.sent).toHaveLength(notice.length * 2);
    time.advance(noticeMs);
    expect([done, recording.announced()]).toEqual([1, true]);
    // Depois do aviso, cair de novo não mexe em nada.
    recording.cancelNotice(leg);
    expect([leg.cleared, recording.announced()]).toEqual([1, true]);
    await recording.finish();
  });

  it("o processo engasgou: o que faltou do aviso sai antes de a conversa abrir", async () => {
    const { time, notice, recording, noticeMs } = await opened();
    if (!recording) throw new Error("not opened");
    let heard = 0;
    let heardAtDone = 0;
    recording.announce(fakeLeg(), { sendAudio: () => void (heard += 1) }, () => void (heardAtDone = heard));
    time.stall(noticeMs);
    expect([heard, heardAtDone]).toEqual([notice.length, notice.length]);
    await recording.finish();
  });

  it("o arquivo some antes de fechar: avisa a falha e não diz que salvou", async () => {
    const failures: string[] = [];
    const { time, recording, noticeMs } = await opened({ onFailed: (reason) => void failures.push(reason) });
    if (!recording) throw new Error("not opened");
    recording.announce(fakeLeg(), { sendAudio: () => undefined }, () => undefined);
    time.advance(noticeMs + FRAME_MS);
    recording.caller(loud(1000));
    // Uma pasta não vazia no lugar do `.wav`: o `rename` falha.
    await mkdir(path.join(attendantRecordingPath(dir, ORG, CALL), "dentro"), { recursive: true });
    expect(await recording.finish()).toBeNull();
    expect(failures).toEqual(["write_failed"]);
    expect(await readdir(path.join(dir, ORG))).toEqual([`${CALL}.attendant.wav`]);
  });

  it("a ligação acaba antes do fim do aviso: nenhum arquivo fica", async () => {
    const { time, recording, noticeMs } = await opened();
    if (!recording) throw new Error("not opened");
    let done = 0;
    recording.announce(fakeLeg(), { sendAudio: () => undefined }, () => void (done += 1));
    expect(await recording.finish()).toBeNull();
    time.advance(noticeMs);
    expect(done).toBe(0);
    expect(await readdir(path.join(dir, ORG))).toEqual([]);
  });

  it("sem espaço em disco não abre, e diz por quê: a ligação segue sem aviso", async () => {
    const { recording, skipped } = await opened({ minFreeBytes: Number.MAX_SAFE_INTEGER });
    expect(recording).toBeNull();
    expect(skipped).toEqual([expect.objectContaining({ reason: "low_disk" })]);
  });
});
