import type WebSocket from "ws";
import { ATTENDANT_FRAME_BYTES, ATTENDANT_SAMPLE_RATE } from "./attendant-audio";
import { messageOf, type Logger } from "./log";

/**
 * O WebSocket do navegador do atendente (contrato §5.2). Binário: PCM16 LE 16 kHz, quadros de 20 ms
 * (640 bytes), nos dois sentidos. Texto: `{type:"hangup"}` e `{type:"mute",on}` vêm do navegador;
 * `{type:"ringing"}`, `{type:"connected"}` e `{type:"ended",status,reason}` vão para ele.
 * Teto de fluxo: 2× o tempo real, com 5 s de rajada (como `web-calls.ts`, na taxa de 16 kHz).
 *
 * Só a mensagem `hangup` é "o atendente desligou" (`onHangup`). O socket que cai sem ela (página
 * recarregada, rede, ou o 4400 de quem quebrou o protocolo) é "o atendente sumiu" (`onLost`): a sala
 * segura a ligação por um tempo, à espera de ele voltar (§5.2).
 */
export const CLOSE_ATTENDANT_BAD_REQUEST = 4400;
export const CLOSE_ATTENDANT_UNAUTHORIZED = 4401;
/** O mesmo atendente pediu o passe de novo (recarregou a página): o socket antigo sai (§5.1). */
export const CLOSE_ATTENDANT_REPLACED = 4409;
const BYTES_PER_SECOND = ATTENDANT_SAMPLE_RATE * 2;
const FLOOD_FACTOR = 2;
const FLOOD_BURST_SECONDS = 5;
const MAX_TEXT_BYTES = 4 * 1024;

export type AttendantEndStatus = "completed" | "no_answer" | "busy" | "failed" | "caller_left";

export interface AttendantSocket {
  onAudio(handler: (frame16k: Buffer) => void): void;
  sendAudio(frame16k: Buffer): void;
  /** O atendente mandou `{type:"hangup"}`. */
  onHangup(handler: () => void): void;
  /** O socket caiu sem `hangup` (nem `end`/`supersede` daqui). */
  onLost(handler: () => void): void;
  muted(): boolean;
  ringing(): void;
  connected(): void;
  end(status: AttendantEndStatus, reason: string): void;
  /** Fecha com 4409 sem avisar `onHangup` nem `onLost`: outro socket do mesmo atendente assume a chamada. */
  supersede(): void;
}

export function createAttendantSocket(socket: WebSocket, options: { now: () => number; log: Logger; callId: string }): AttendantSocket {
  let audioHandler: ((frame: Buffer) => void) | undefined;
  const handlers = { hangup: [] as Array<() => void>, lost: [] as Array<() => void> };
  let mute = false;
  // O que o socket já anunciou (uma vez só): desligou, sumiu, ou foi substituído (nenhum dos dois).
  let announced: "hangup" | "lost" | "superseded" | null = null;
  let ended = false;
  const openedAt = options.now();
  let received = 0;
  const open = (): boolean => !ended && socket.readyState === socket.OPEN;
  const text = (message: object): void => {
    if (open()) socket.send(JSON.stringify(message));
  };
  const announce = (what: "hangup" | "lost"): void => {
    if (announced !== null) return;
    announced = what;
    for (const handler of handlers[what]) handler();
  };
  const reject = (why: string): void => {
    options.log("error", "attendant socket closed for breaking the protocol", { callId: options.callId, why });
    ended = true;
    socket.close(CLOSE_ATTENDANT_BAD_REQUEST);
    announce("lost");
  };

  socket.on("message", (data: Buffer, isBinary: boolean) => {
    if (ended) return;
    if (isBinary) {
      received += data.length;
      const allowed = ((options.now() - openedAt) / 1000 + FLOOD_BURST_SECONDS) * BYTES_PER_SECOND * FLOOD_FACTOR;
      if (received > allowed) return reject("audio far above real time");
      if (data.length !== ATTENDANT_FRAME_BYTES) return reject(`frame of ${data.length} bytes, expected ${ATTENDANT_FRAME_BYTES}`);
      audioHandler?.(mute ? Buffer.alloc(ATTENDANT_FRAME_BYTES) : data);
      return;
    }
    if (data.length > MAX_TEXT_BYTES) return reject("text message over 4 KB");
    let message: unknown;
    try {
      message = JSON.parse(data.toString("utf8"));
    } catch (error) {
      return reject(`text that is not JSON (${messageOf(error)})`);
    }
    if (typeof message !== "object" || message === null || !("type" in message)) return;
    if (message.type === "hangup") return announce("hangup");
    if (message.type === "mute" && "on" in message && typeof message.on === "boolean") mute = message.on;
    // Outros tipos: ignorados, para o navegador poder ganhar mensagens sem quebrar um motor antigo.
  });
  // Fechado daqui (`end`, `supersede`, `reject`), o fechamento não é notícia.
  socket.on("close", () => {
    if (!ended) announce("lost");
  });
  socket.on("error", (error) => options.log("error", "attendant socket error", { callId: options.callId, error: error.message }));

  return {
    onAudio(handler) {
      audioHandler = handler;
    },
    sendAudio(frame) {
      if (open()) socket.send(frame, { binary: true });
    },
    onHangup(handler) {
      handlers.hangup.push(handler);
      if (announced === "hangup") handler();
    },
    onLost(handler) {
      handlers.lost.push(handler);
      if (announced === "lost") handler();
    },
    muted: () => mute,
    ringing: () => text({ type: "ringing" }),
    connected: () => text({ type: "connected" }),
    end(status, reason) {
      if (ended) return;
      text({ type: "ended", status, reason });
      ended = true;
      if (socket.readyState === socket.OPEN) socket.close(1000);
    },
    supersede() {
      if (ended) return;
      ended = true;
      // Antes do `close`: o evento de fechamento não vira "o atendente desligou" nem "sumiu".
      announced ??= "superseded";
      if (socket.readyState === socket.OPEN) socket.close(CLOSE_ATTENDANT_REPLACED);
    },
  };
}
