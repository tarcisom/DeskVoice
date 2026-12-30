import { WebSocketServer } from "ws";
import { ATTENDANT_RECORDING_SETTING, attendantRecordingOf, CONVERT_ATTENDANT_RECORDING_TASK, enqueueTask, queueAttendantEvent, recordEvent, scheduleAttendantPurge, VOICEMAIL_LANGUAGE_SETTING, voicemailLanguageOf, withOrg, type AttendantEventType, type AttendantOrigin, type Clock, type Db, type OrgQuery } from "@deskvoice/core";
import { busyTone, createBacklogGuard, fromAttendant, RING_OFF_MS, RING_ON_MS, ringToneCycle, toAttendant } from "./attendant-audio";
import { attendantRecordingNotice, openAttendantRecording, type AttendantRecording } from "./attendant-recording";
import { CLOSE_ATTENDANT_UNAUTHORIZED, createAttendantSocket, type AttendantEndStatus, type AttendantSocket } from "./attendant-socket";
import { ATTENDANT_TICKET_TTL_SECONDS, type AttendantTickets } from "./attendant-tickets";
import { messageOf, type Logger } from "./log";
import { FRAME_BYTES, type CallTransport, type Schedule } from "./transport";
import type { UpgradeRoute } from "./web-calls";

/**
 * A sala de espera dos atendentes do AU e a ponte de áudio com o navegador (Etapas 3 e 4, frente A).
 *
 * Quem ligou fica no AudioSocket que já está aberto (proibido bridge/externalMedia: deu silêncio). A
 * sala desvia o áudio dele (`tapAudio`), toca 425 Hz 1 s / 4 s (F6) e espera 30 s (F5). Quem pega
 * recebe um passe (`claim`) e conecta o navegador em `/voice-ws/atendente?ticket=` (§5.2). A ponte
 * reamostra quadro a quadro, 8 kHz ↔ 16 kHz. Cada passo vira `call_events` (linha do tempo) e evento na
 * caixa de saída para o AU (§5.3), na mesma transação.
 */
export const ATTENDANT_RING_TIMEOUT_MS = 30_000;
/**
 * O socket do atendente caiu sem `hangup` (§5.2): quem ligou ouve o sinal de espera e o mesmo atendente
 * pode pedir passe novo e voltar. Passado o prazo, a ligação termina com `attendant_lost`.
 */
export const ATTENDANT_GRACE_MS = 15_000;
const BUSY_TONE_MS = 3000;
const BACKLOG_MAX_MS = 200;
const MAX_MESSAGE_BYTES = 64 * 1024;

export type AttendantLeg = Pick<CallTransport, "sendAudio" | "clearAudio" | "onHangup" | "hangup"> & { tapAudio(handler: ((pcm: Buffer) => void) | null): void };
export type RingOutcome = "answered" | "unanswered" | "caller_left" | "hung_up";
export type ClaimResult = { ticket: string; expiresInSeconds: number } | { code: "call_not_found" | "already_claimed" | "call_ended" };
export interface AttendantCallState {
  callId: string;
  status: "ringing" | "claimed" | "connected" | "ended";
  claimedBy: string | null;
  endedReason: string | null;
}

export interface AttendantRoomDeps {
  db: Db;
  clock: Clock;
  schedule: Schedule;
  now: () => number;
  log: Logger;
  tickets: AttendantTickets;
  /** Pasta das gravações (`RECORDINGS_DIR`). Sem ela, a conversa com o atendente nunca é gravada. */
  recordingsDir?: string;
  /** Espaço livre mínimo para gravar (padrão `MIN_FREE_BYTES_TO_RECORD`). */
  recordingMinFreeBytes?: number;
  /** Desliga um canal da ARI (a saída que ainda não atendeu). */
  hangupChannel(channelId: string): Promise<void>;
}

export interface AttendantRoom {
  ring(input: { organizationId: string; callId: string; origin: "line" | "ai_transfer"; leg: AttendantLeg; signal?: AbortSignal }): Promise<RingOutcome>;
  claim(input: { organizationId: string; callId: string; userId: string }): Promise<ClaimResult>;
  hangup(input: { organizationId: string; callId: string }): Promise<{ ok: true } | { code: "call_not_found" }>;
  /** O canal sumiu sem o áudio ter conectado (`AsteriskCalls.channelDestroyed`). */
  gone(input: { organizationId: string; callId: string; cause?: string }): Promise<void>;
  /** O atendente pediu a saída (§5.1 outbound, modo attendant): o passe já vale; o navegador ouve `ringing` até atenderem. */
  expectOutbound(input: { organizationId: string; callId: string; userId: string }): { ticket: string; expiresInSeconds: number };
  /** A pessoa chamada atendeu: o AudioSocket da saída conectou. */
  answered(input: { callId: string; leg: AttendantLeg }): void;
  /** O estado para o AU (§5.1 `GET /voice/calls/{callId}`, desvio 6). `null`: não é chamada de atendente. */
  state(input: { organizationId: string; callId: string }): Promise<AttendantCallState | null>;
  upgrade: UpgradeRoute;
  close(): Promise<void>;
}

interface RoomCall {
  organizationId: string;
  callId: string;
  origin: AttendantOrigin;
  state: "ringing" | "dialing" | "bridged" | "ended";
  leg?: AttendantLeg;
  socket?: AttendantSocket;
  claimedBy?: string;
  /**
   * A saída que o atendente encerrou antes de atenderem (desligou, ou sumiu e não voltou): o `gone` que
   * vem depois diz o motivo.
   */
  endedBy?: "attendant_hangup" | "attendant_lost";
  /** O socket caiu sem `hangup`: o prazo para ele voltar (`ATTENDANT_GRACE_MS`) e o sinal de espera. */
  cancelGrace?: () => void;
  stopHold?: () => void;
  /** O aviso de gravação no idioma da organização, ou `null` com a gravação do atendente desligada. */
  notice: Promise<Buffer[] | null>;
  /** O arquivo da gravação ainda abre: o áudio espera por ele. */
  preparing?: boolean;
  recording?: AttendantRecording;
  /** O arquivo não abriu a tempo: a ligação seguiu sem gravar, e a abertura tardia é descartada. */
  recordingTooLate?: boolean;
  /** A gravação fechando: o `ended` espera por ela, para dizer ao AU se há áudio. */
  saving?: Promise<void>;
  cancelTimer: () => void;
  stopRing: () => void;
  settle: (outcome: RingOutcome) => void;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Quanto a ligação espera o arquivo da gravação abrir. Disco travado não pode deixar os dois no mudo. */
export const RECORDING_OPEN_TIMEOUT_MS = 2000;
/** Quanto o fim da ligação espera a gravação fechar antes de avisar o AU assim mesmo (sem áudio). */
export const RECORDING_CLOSE_TIMEOUT_MS = 5000;

const ENDED_STATUSES = new Set(["completed", "failed", "refused", "transferred"]);

/** O `cause_txt` do `ChannelDestroyed` de uma saída que não atendeu, no vocabulário do §5.2/§5.3. */
export function outboundStatusOf(cause?: string): "no_answer" | "busy" | "failed" {
  const text = (cause ?? "").toLowerCase();
  if (text.includes("busy")) return "busy";
  if (text.includes("no answer") || text.includes("no user responding") || text.includes("normal clearing")) return "no_answer";
  return "failed";
}

export function createAttendantRoom(deps: AttendantRoomDeps): AttendantRoom {
  const { db, clock, schedule, now, log, tickets } = deps;
  const live = new Map<string, RoomCall>();
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });

  const write = (call: { organizationId: string; callId: string }, what: string, fn: (q: OrgQuery) => Promise<unknown>): Promise<void> =>
    withOrg(db, call.organizationId, fn).then(
      () => undefined,
      (error: unknown) => log("error", `could not record ${what}`, { callId: call.callId, error: messageOf(error) }),
    );
  const queue = (q: OrgQuery, callId: string, type: AttendantEventType, extra: { userId?: string | null; reason?: string | null } = {}) =>
    queueAttendantEvent(q, { callId, type, ...extra }, clock.now());

  /** 425 Hz, 1 s sim e 4 s não, enquanto `active`. Devolve o que para o tom e limpa o que ficou na fila. */
  function playTone(leg: AttendantLeg, active: () => boolean): () => void {
    let cancel: () => void = () => undefined;
    let stopped = false;
    const cycle = (): void => {
      if (stopped || !active()) return;
      for (const frame of ringToneCycle()) leg.sendAudio(frame);
      cancel = schedule(cycle, RING_ON_MS + RING_OFF_MS);
    };
    cycle();
    return () => {
      stopped = true;
      cancel();
      leg.clearAudio();
    };
  }

  function startRing(call: RoomCall, leg: AttendantLeg): void {
    call.stopRing = playTone(leg, () => call.state === "ringing");
  }

  /** Fecha a chamada sem conversa (a linha, `line`, e a saída do atendente): `calls` e `call_ended`, uma vez. */
  async function closeLineCall(q: OrgQuery, callId: string, status: "completed" | "failed", reason: string): Promise<void> {
    const closed = await q.one<{ started_at: Date }>(
      "update calls set status = $2, end_reason = $3, ended_at = $4 where id = $1 and ended_at is null returning started_at",
      [callId, status, reason, clock.now()],
    );
    if (!closed) return;
    const seconds = Math.max(0, Math.round((clock.now().getTime() - closed.started_at.getTime()) / 1000));
    // Sem motor de voz: a sala não gasta com provedor.
    await recordEvent(q, callId, "call_ended", { status, reason, costCents: 0, seconds }, clock.now());
  }

  /** O aviso de gravação da organização, lido enquanto toca. Falha de leitura não segura a ligação: ela segue sem gravar. */
  async function noticeFor(organizationId: string, callId: string): Promise<Buffer[] | null> {
    if (!deps.recordingsDir) return null;
    try {
      const rows = await withOrg(db, organizationId, (q) =>
        q.many<{ key: string; value: unknown }>("select key, value from settings where key = any($1::text[])", [[ATTENDANT_RECORDING_SETTING, VOICEMAIL_LANGUAGE_SETTING]]),
      );
      const valueOf = (key: string): unknown => rows.find((row) => row.key === key)?.value;
      if (!attendantRecordingOf(valueOf(ATTENDANT_RECORDING_SETTING))) return null;
      return await attendantRecordingNotice(voicemailLanguageOf(valueOf(VOICEMAIL_LANGUAGE_SETTING)));
    } catch (error) {
      log("error", "could not read the attendant recording setting; the call goes on without recording", { callId, error: messageOf(error) });
      return null;
    }
  }

  // As gravações que ainda fecham: o encerramento do processo espera por elas.
  const closing = new Set<Promise<void>>();

  async function openRecording(call: RoomCall, dir: string): Promise<void> {
    const notice = await call.notice;
    if (!notice || call.state !== "bridged" || call.recordingTooLate) return;
    const event = (kind: "recording_skipped" | "recording_failed", payload: Record<string, unknown>): void =>
      void write(call, kind, (q) => recordEvent(q, call.callId, kind, { ...payload, attendant: true }, clock.now()));
    const opened = await openAttendantRecording({
      dir,
      organizationId: call.organizationId,
      callId: call.callId,
      notice,
      now,
      schedule,
      log,
      ...(deps.recordingMinFreeBytes !== undefined && { minFreeBytes: deps.recordingMinFreeBytes }),
      onSkipped: (payload) => event("recording_skipped", payload),
      onFailed: (reason, error) => event("recording_failed", { reason, error: error.message }),
    });
    if (!opened) return;
    if (call.recordingTooLate) return void (await opened.finish());
    call.recording = opened;
    // A ligação pode ter acabado enquanto o arquivo abria: fecha já, e o `.part` vazio some.
    if (live.get(call.callId) !== call) closeRecording(call);
  }

  function closeRecording(call: RoomCall): void {
    const recording = call.recording;
    if (!recording) return;
    recording.cancelNotice(call.leg);
    call.recording = undefined;
    const closed = recording.finish().then((saved) =>
      saved
        ? write(call, "recording_saved", async (q) => {
            await recordEvent(q, call.callId, "recording_saved", { bytes: saved.bytes, sha256: saved.sha256, attendant: true }, clock.now());
            // Nada lê este WAV depois daqui além de quem serve e de quem apaga: a conversão para MP3 pode entrar já.
            await enqueueTask(q, { kind: CONVERT_ATTENDANT_RECORDING_TASK, payload: {}, callId: call.callId, runAt: clock.now() });
            // A gravação pode ter sido desligada durante a conversa e a rotina diária, sem achar arquivo, parado.
            await scheduleAttendantPurge(q, new Date(clock.now().getTime() + DAY_MS));
          })
        : undefined,
    );
    track(closed);
    call.saving = within(closed, RECORDING_CLOSE_TIMEOUT_MS).then((inTime) => {
      if (!inTime) log("error", "the attendant recording did not close in time; the call ended without it", { callId: call.callId });
    });
  }

  function track(work: Promise<void>): void {
    closing.add(work);
    void work.finally(() => closing.delete(work));
  }

  /** `false`: `work` não acabou no prazo (e segue por conta própria). `work` não pode falhar. */
  function within(work: Promise<void>, ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      const cancel = schedule(() => resolve(false), ms);
      void work.then(() => {
        cancel();
        resolve(true);
      });
    });
  }

  /**
   * Liga o áudio da perna ao socket atual, depois do aviso de gravação quando ela está ligada. Na troca de
   * socket (novo claim do mesmo atendente), só isto roda de novo.
   */
  function wire(call: RoomCall): void {
    const { leg, socket, recording } = call;
    if (!leg || !socket || call.preparing) return;
    socket.connected();
    if (!recording || recording.announced()) return connect(leg, socket, recording);
    recording.announce(leg, socket, () => {
      void write(call, "attendant_recording_started", (q) => recordEvent(q, call.callId, "attendant_recording_started", {}, clock.now()));
      connect(leg, socket, recording);
    });
  }

  function connect(leg: AttendantLeg, socket: AttendantSocket, recording: AttendantRecording | undefined): void {
    const guard = createBacklogGuard(BACKLOG_MAX_MS);
    // O áudio de quem ligou chega na cadência do Asterisk (20 ms): cada quadro dele é o relógio da trava.
    leg.tapAudio((pcm) => {
      guard.played();
      if (pcm.length !== FRAME_BYTES) return;
      recording?.caller(pcm);
      socket.sendAudio(toAttendant(pcm));
    });
    socket.onAudio((frame) => {
      if (!guard.admit()) return;
      const pcm = fromAttendant(frame);
      recording?.attendant(pcm);
      leg.sendAudio(pcm);
    });
  }

  function bridge(call: RoomCall): void {
    if (!call.leg || !call.socket) return;
    call.cancelTimer();
    call.stopRing();
    call.state = "bridged";
    if (deps.recordingsDir) {
      call.preparing = true;
      const opening = openRecording(call, deps.recordingsDir).catch((error: unknown) =>
        log("error", "could not prepare the attendant recording", { callId: call.callId, error: messageOf(error) }),
      );
      track(opening);
      void within(opening, RECORDING_OPEN_TIMEOUT_MS).then((inTime) => {
        if (!inTime) {
          call.recordingTooLate = true;
          log("error", "the attendant recording took too long to open; the call goes on without it", { callId: call.callId });
          void write(call, "recording_skipped", (q) => recordEvent(q, call.callId, "recording_skipped", { reason: "unavailable", error: "timeout", attendant: true }, clock.now()));
        }
        call.preparing = false;
        if (call.state === "bridged") wire(call);
      });
    } else wire(call);
    void write(call, "attendant_connected", async (q) => {
      await recordEvent(q, call.callId, "attendant_connected", { userId: call.claimedBy ?? null }, clock.now());
      await queue(q, call.callId, "connected", { userId: call.claimedBy ?? null });
      if (call.origin !== "ai_transfer") await q.exec("update calls set status = 'in_progress', answered_at = coalesce(answered_at, $2) where id = $1 and status = 'ringing'", [call.callId, clock.now()]);
    });
    call.settle("answered");
  }

  /** O atendente voltou (socket novo) ou a ligação acabou: sem prazo e sem sinal de espera. */
  function recovered(call: RoomCall): void {
    call.cancelGrace?.();
    call.cancelGrace = undefined;
    call.stopHold?.();
    call.stopHold = undefined;
  }

  function forget(call: RoomCall): void {
    call.state = "ended";
    call.cancelTimer();
    call.stopRing();
    recovered(call);
    tickets.revoke(call.callId);
    live.delete(call.callId);
    closeRecording(call);
  }

  /** O sinal de espera para quem está na linha enquanto o atendente não volta. */
  function hold(call: RoomCall, leg: AttendantLeg): void {
    // O que quem ligou diz não vai a lugar nenhum até o atendente voltar.
    leg.tapAudio(() => undefined);
    call.stopHold?.();
    call.stopHold = playTone(leg, () => call.socket === undefined && call.state !== "ended");
  }

  /** O socket do atendente caiu sem `hangup` (§5.2): a ligação espera ele voltar, por `ATTENDANT_GRACE_MS`. */
  function attendantLost(call: RoomCall): void {
    call.socket = undefined;
    call.recording?.cancelNotice(call.leg);
    log("info", "attendant socket dropped; holding the call for the attendant to come back", { callId: call.callId, state: call.state });
    if (call.state === "bridged" && call.leg) hold(call, call.leg);
    call.cancelGrace?.();
    call.cancelGrace = schedule(() => void graceOver(call), ATTENDANT_GRACE_MS);
  }

  async function graceOver(call: RoomCall): Promise<void> {
    call.cancelGrace = undefined;
    if (call.socket || call.state === "ended") return;
    if (call.state === "bridged") return finishBridge(call, "completed", "attendant_lost");
    if (call.state === "ringing") return endRinging(call, "attendant_lost");
    // A saída ainda toca na outra ponta: derruba o canal; o `gone` dele fecha a chamada com o motivo.
    call.endedBy = "attendant_lost";
    await deps.hangupChannel(call.callId).catch((error: unknown) => log("error", "could not hang up the outbound channel", { callId: call.callId, error: messageOf(error) }));
  }

  /** Encerra uma chamada que toca (ninguém na ponte): avisa o AU, fecha `calls` e desliga quem está na linha. */
  async function endRinging(call: RoomCall, reason: "attendant_hangup" | "attendant_lost"): Promise<void> {
    forget(call);
    call.socket?.end("failed", reason);
    await write(call, `${reason} while ringing`, async (q) => {
      await queue(q, call.callId, "ended", { userId: call.claimedBy ?? null, reason });
      if (call.origin === "line" || call.origin === "attendant_outbound") await closeLineCall(q, call.callId, "failed", reason);
    });
    await call.leg?.hangup().catch((error: unknown) => log("error", "could not hang up a ringing call", { callId: call.callId, error: messageOf(error) }));
    call.settle("hung_up");
  }

  /** O fim da conversa com o atendente (ponte aberta). */
  function finishBridge(call: RoomCall, socketStatus: AttendantEndStatus, reason: string): void {
    if (call.state !== "bridged") return;
    forget(call);
    call.leg?.tapAudio(null);
    call.socket?.end(socketStatus, reason);
    if (reason !== "caller_hangup") void call.leg?.hangup().catch((error: unknown) => log("error", "could not hang up the caller after the attendant", { callId: call.callId, error: messageOf(error) }));
    const end = () =>
      write(call, "attendant_ended", async (q) => {
        await recordEvent(q, call.callId, "attendant_ended", { userId: call.claimedBy ?? null, reason }, clock.now());
        await queue(q, call.callId, "ended", { userId: call.claimedBy ?? null, reason });
        if (call.origin !== "ai_transfer") await closeLineCall(q, call.callId, "completed", reason);
      });
    // `track`: o encerramento do processo espera também este fim, que ainda pode estar esperando o arquivo.
    if (call.saving) track(call.saving.then(end));
    else void end();
  }

  async function unanswered(call: RoomCall): Promise<void> {
    if (call.state !== "ringing") return;
    forget(call);
    if (call.origin === "attendant_outbound") {
      // Atenderam, e o navegador do atendente não conectou no prazo do passe: a ligação cai.
      call.socket?.end("failed", "failed");
      await write(call, "attendant never connected", async (q) => {
        await queue(q, call.callId, "ended", { userId: call.claimedBy ?? null, reason: "failed" });
        await closeLineCall(q, call.callId, "failed", "attendants_unanswered");
      });
      await call.leg?.hangup().catch((error: unknown) => log("error", "could not hang up an outbound call nobody bridged", { callId: call.callId, error: messageOf(error) }));
      return;
    }
    call.socket?.end("no_answer", "no_answer");
    const leg = call.leg;
    if (call.origin === "line" && leg) {
      for (const frame of busyTone(BUSY_TONE_MS)) leg.sendAudio(frame);
      await write(call, "attendants_unanswered", async (q) => {
        await recordEvent(q, call.callId, "attendants_unanswered", { origin: call.origin, claimedBy: call.claimedBy ?? null }, clock.now());
        await queue(q, call.callId, "missed", { reason: "no_answer" });
        await closeLineCall(q, call.callId, "failed", "attendants_unanswered");
      });
      await leg.hangup().catch((error: unknown) => log("error", "could not hang up after the busy tone", { callId: call.callId, error: messageOf(error) }));
    } else {
      // Da IA: volta para ela (F5). O `transfer_returned` é o que a conversa de volta procura.
      leg?.tapAudio(null);
      await write(call, "attendants_unanswered", async (q) => {
        await recordEvent(q, call.callId, "attendants_unanswered", { origin: call.origin, claimedBy: call.claimedBy ?? null }, clock.now());
        await recordEvent(q, call.callId, "transfer_returned", { status: "NOANSWER" }, clock.now());
        await queue(q, call.callId, "returned_to_ai", { reason: "no_answer" });
      });
    }
    call.settle("unanswered");
  }

  function callerLeft(call: RoomCall): void {
    if (call.state === "bridged") return finishBridge(call, "caller_left", "caller_hangup");
    if (call.state !== "ringing") return;
    forget(call);
    call.socket?.end("caller_left", "caller_hangup");
    void write(call, "caller left the room", async (q) => {
      if (call.origin === "line") {
        await queue(q, call.callId, "missed", { reason: "caller_hangup" });
        await closeLineCall(q, call.callId, "failed", "caller_hangup");
      } else {
        await queue(q, call.callId, "ended", { userId: call.claimedBy ?? null, reason: "caller_hangup" });
        if (call.origin === "attendant_outbound") await closeLineCall(q, call.callId, "failed", "caller_hangup");
      }
    });
    call.settle("caller_left");
  }

  return {
    ring({ organizationId, callId, origin, leg, signal }) {
      // A conversa da IA já acabou (quem ligou desligou enquanto a chamada era aberta): não há o que tocar,
      // e o `onHangup` de um AudioSocket já fechado nunca avisaria.
      if (signal?.aborted) return Promise.resolve("caller_left");
      return new Promise<RingOutcome>((resolve) => {
        let settled = false;
        // O `signal` diz que a espera acabou sem ninguém (a conversa da IA encerrou enquanto tocava). Depois
        // do desfecho ele não vale mais: a conversa da IA fecha justamente quando a ponte abre (`answered`),
        // e esse fim não pode derrubar a ponte.
        const onAbort = (): void => callerLeft(call);
        const call: RoomCall = {
          organizationId,
          callId,
          origin,
          state: "ringing",
          leg,
          notice: noticeFor(organizationId, callId),
          cancelTimer: () => undefined,
          stopRing: () => undefined,
          settle: (outcome) => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener("abort", onAbort);
            resolve(outcome);
          },
        };
        live.set(callId, call);
        // Enquanto toca, o que quem ligou diz não vai a lugar nenhum (nem ao motor, já fechado).
        leg.tapAudio(() => undefined);
        leg.onHangup(() => callerLeft(call));
        signal?.addEventListener("abort", onAbort, { once: true });
        startRing(call, leg);
        call.cancelTimer = schedule(() => void unanswered(call), ATTENDANT_RING_TIMEOUT_MS);
        void write(call, "attendants_ringing", async (q) => {
          await recordEvent(q, callId, "attendants_ringing", { origin }, clock.now());
          await queue(q, callId, "ringing");
        });
      });
    },

    async claim({ organizationId, callId, userId }) {
      const call = live.get(callId);
      if (!call || call.organizationId !== organizationId) {
        // Fora da sala: acabou (a ligação, ou só a espera, como a que voltou para a IA) ou nunca existiu.
        const row = await withOrg(db, organizationId, (q) =>
          q.one<{ status: string; terminal_type: string | null }>(
            "select c.status, ac.terminal_type from calls c left join attendant_calls ac on ac.call_id = c.id where c.id = $1",
            [callId],
          ),
        );
        return { code: row && (ENDED_STATUSES.has(row.status) || row.terminal_type !== null) ? "call_ended" : "call_not_found" };
      }
      if (call.state === "ended") return { code: "call_ended" };
      // O mesmo atendente pode pedir de novo enquanto a chamada não terminou (recarregou a página, §5.1):
      // ganha passe novo, e o socket antigo sai com 4409 quando o novo conectar.
      if (call.claimedBy !== undefined && call.claimedBy !== userId) return { code: "already_claimed" };
      const first = call.claimedBy === undefined;
      // `terminal_type is null`: o fim (o prazo de 30 s, quem ligou desistiu) pode ter sido gravado enquanto
      // este pedido chegava. Quem chega depois do fim perde (`call_ended`) e não põe `claimed` na caixa.
      const outcome = await withOrg(db, organizationId, async (q): Promise<"won" | "taken" | "ended"> => {
        const row = await q.one<{ call_id: string }>(
          "update attendant_calls set claimed_by = $2, claimed_at = coalesce(claimed_at, $3) where call_id = $1 and terminal_type is null and (claimed_by is null or claimed_by = $2) returning call_id",
          [callId, userId, clock.now()],
        );
        if (!row) {
          const current = await q.one<{ terminal_type: string | null }>("select terminal_type from attendant_calls where call_id = $1", [callId]);
          return current?.terminal_type ? "ended" : "taken";
        }
        if (first) {
          await recordEvent(q, callId, "attendant_claimed", { userId }, clock.now());
          await queue(q, callId, "claimed", { userId });
        }
        return "won";
      });
      if (outcome === "ended") return { code: "call_ended" };
      if (outcome === "taken") return { code: "already_claimed" };
      // A chamada pode ter acabado durante a escrita acima (`forget` a tira da sala).
      if (live.get(callId) !== call) return { code: "call_ended" };
      call.claimedBy = userId;
      // Pegou: o prazo passa a ser o do passe. O navegador que não conectar a tempo é "ninguém atendeu".
      // Com a ponte aberta (novo claim do mesmo atendente), não há prazo: a conversa segue no socket antigo.
      if (call.state === "ringing") {
        call.cancelTimer();
        call.cancelTimer = schedule(() => void unanswered(call), ATTENDANT_TICKET_TTL_SECONDS * 1000);
      }
      return tickets.issue({ callId, organizationId, userId });
    },

    async hangup({ organizationId, callId }) {
      const call = live.get(callId);
      if (!call || call.organizationId !== organizationId) {
        const row = await withOrg(db, organizationId, (q) => q.one<{ status: string }>("select status from calls where id = $1", [callId]));
        return row && ENDED_STATUSES.has(row.status) ? { ok: true } : { code: "call_not_found" };
      }
      if (call.state === "dialing") {
        // A saída ainda toca na outra ponta: derruba o canal; o `gone` dele fecha a chamada. O canal que já
        // não existe (a ARI responde 404) acabou do mesmo jeito: o pedido continua idempotente.
        call.endedBy = "attendant_hangup";
        await deps.hangupChannel(callId).catch((error: unknown) => log("error", "could not hang up the outbound channel", { callId, error: messageOf(error) }));
        return { ok: true };
      }
      if (call.state === "bridged") {
        finishBridge(call, "completed", "attendant_hangup");
        return { ok: true };
      }
      // Desvio 11: desligar uma chamada que toca e ainda não tem dono encerra a ligação.
      if (call.state === "ringing") await endRinging(call, "attendant_hangup");
      return { ok: true };
    },

    expectOutbound({ organizationId, callId, userId }) {
      const call: RoomCall = {
        organizationId,
        callId,
        origin: "attendant_outbound",
        state: "dialing",
        claimedBy: userId,
        notice: noticeFor(organizationId, callId),
        cancelTimer: () => undefined,
        stopRing: () => undefined,
        settle: () => undefined,
      };
      live.set(callId, call);
      return tickets.issue({ callId, organizationId, userId });
    },

    answered({ callId, leg }) {
      const call = live.get(callId);
      if (!call || call.state !== "dialing") {
        void leg.hangup().catch((error: unknown) => log("error", "could not hang up an outbound call nobody expects", { callId, error: messageOf(error) }));
        return;
      }
      call.leg = leg;
      call.state = "ringing";
      leg.tapAudio(() => undefined);
      leg.onHangup(() => callerLeft(call));
      if (call.socket) return bridge(call);
      // O atendente sumiu enquanto tocava e ainda está no prazo de voltar: quem atendeu ouve o sinal de espera.
      if (call.cancelGrace) hold(call, leg);
      // Atenderam antes de o navegador conectar: espera o passe vencer, e desiste.
      call.cancelTimer = schedule(() => void unanswered(call), ATTENDANT_TICKET_TTL_SECONDS * 1000);
    },

    async gone({ organizationId, callId, cause }) {
      // O canal sumiu sem o áudio ter conectado: quem ligou desistiu (`line`), ou a saída não atendeu.
      const call = live.get(callId);
      const status = outboundStatusOf(cause);
      const endedBy = call?.endedBy;
      if (call) {
        forget(call);
        call.socket?.end(endedBy ? "completed" : status, endedBy ?? status);
      }
      await withOrg(db, organizationId, async (q) => {
        const row = await q.one<{ origin: AttendantOrigin; requested_by: string | null }>("select origin, requested_by from attendant_calls where call_id = $1", [callId]);
        if (row?.origin === "line") await queue(q, callId, "missed", { reason: "caller_hangup" });
        if (row?.origin === "attendant_outbound" && endedBy) {
          // Quem encerrou foi o atendente, não a outra ponta: `calls` diz o mesmo que o AU recebe (o canal
          // acabou de fechar a chamada como `no_answer`).
          await q.exec("update calls set end_reason = $2 where id = $1 and status = 'failed'", [callId, endedBy]);
        }
        if (row?.origin === "attendant_outbound") await queue(q, callId, "ended", { userId: row.requested_by, reason: endedBy ?? status });
        if (row?.origin === "ai_outbound") await queue(q, callId, "outbound_result", { userId: row.requested_by, reason: status });
      }).catch((error: unknown) => log("error", "could not record a gone attendant call", { callId, error: messageOf(error) }));
    },

    async state({ organizationId, callId }) {
      const call = live.get(callId);
      if (call && call.organizationId === organizationId && call.state !== "ended") {
        const status = call.state === "bridged" ? "connected" : call.state === "ringing" && call.claimedBy !== undefined ? "claimed" : "ringing";
        return { callId, status, claimedBy: call.claimedBy ?? null, endedReason: null };
      }
      const row = await withOrg(db, organizationId, (q) =>
        q.one<{ claimed_by: string | null; terminal_type: string | null; ended_reason: string | null; status: string; end_reason: string | null }>(
          // Na saída do atendente, o dono é quem pediu (`requested_by`), mesmo sem `claim`.
          `select coalesce(ac.claimed_by, case when ac.origin = 'attendant_outbound' then ac.requested_by end) as claimed_by,
                  ac.terminal_type, ac.ended_reason, c.status, c.end_reason
             from attendant_calls ac join calls c on c.id = ac.call_id where ac.call_id = $1`,
          [callId],
        ),
      );
      if (!row) return null;
      if (row.terminal_type !== null || ENDED_STATUSES.has(row.status)) {
        return { callId, status: "ended", claimedBy: row.claimed_by, endedReason: row.ended_reason ?? row.end_reason };
      }
      // Viva no banco e fora da sala: a saída da IA em andamento, ou a espera que o processo perdeu num reinício.
      return { callId, status: row.status === "in_progress" ? "connected" : "ringing", claimedBy: row.claimed_by, endedReason: null };
    },

    upgrade(request, socket, head, url) {
      const claim = tickets.redeem(url.searchParams.get("ticket") ?? "");
      wss.handleUpgrade(request, socket, head, (ws) => {
        if (!claim) return ws.close(CLOSE_ATTENDANT_UNAUTHORIZED);
        const attendant = createAttendantSocket(ws, { now, log, callId: claim.callId });
        const call = live.get(claim.callId);
        if (!call || call.state === "ended" || call.claimedBy !== claim.userId) return attendant.end("failed", "call_ended");
        // Novo socket do mesmo atendente: o antigo sai com 4409, sem contar como desligar nem sumir.
        call.socket?.supersede();
        call.socket = attendant;
        // Voltou dentro do prazo (o socket anterior caiu sem `hangup`): a ligação segue.
        recovered(call);
        attendant.onHangup(() => {
          if (call.socket !== attendant) return;
          if (call.state === "bridged") finishBridge(call, "completed", "attendant_hangup");
          else if (call.state === "dialing") {
            call.endedBy = "attendant_hangup";
            void deps.hangupChannel(call.callId).catch((error: unknown) => log("error", "could not hang up the outbound channel", { callId: call.callId, error: messageOf(error) }));
          }
        });
        // Caiu sem `hangup` (recarregou, rede): não desliga; espera ele voltar (§5.2).
        attendant.onLost(() => {
          if (call.socket !== attendant || call.state === "ended") return;
          attendantLost(call);
        });
        if (call.state === "bridged") wire(call);
        else if (call.state === "ringing") bridge(call);
        else attendant.ringing();
      });
    },

    async close() {
      for (const call of [...live.values()]) {
        const wasBridged = call.state === "bridged";
        forget(call);
        call.socket?.end("failed", "shutdown");
        await call.saving;
        await write(call, "shutdown", async (q) => {
          await queue(q, call.callId, "ended", { userId: call.claimedBy ?? null, reason: "shutdown" });
          if (call.origin === "line" || call.origin === "attendant_outbound") await closeLineCall(q, call.callId, wasBridged ? "completed" : "failed", "shutdown");
        });
        if (wasBridged || call.origin === "line" || call.origin === "attendant_outbound") await call.leg?.hangup().catch((error: unknown) => log("error", "could not hang up on shutdown", { callId: call.callId, error: messageOf(error) }));
        // A saída que ainda toca na outra ponta não tem perna: derruba o canal.
        if (!call.leg && call.origin === "attendant_outbound") {
          await deps.hangupChannel(call.callId).catch((error: unknown) => log("error", "could not hang up a dialing call on shutdown", { callId: call.callId, error: messageOf(error) }));
        }
        call.settle("caller_left");
      }
      while (closing.size > 0) {
        // Disco travado não prende o encerramento.
        if (!(await within(Promise.all(closing).then(() => undefined), RECORDING_CLOSE_TIMEOUT_MS))) break;
      }
      wss.close();
    },
  };
}
