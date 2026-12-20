import {
  claimDueAttendantEvents,
  listenAttendantEvents,
  nextAttendantEventAt,
  settleAttendantEvent,
  withOrg,
  type Clock,
  type Db,
  type DueAttendantEvent,
} from "@deskvoice/core";
import { loadWhatsAppConnector, postCallEventToDeskcomm, type SafeFetchOptions } from "@deskvoice/tools";
import { messageOf, type Logger } from "./log";
import type { Schedule } from "./transport";

/** Piso da espera até o próximo ciclo: mesmo um prazo já vencido não faz o despachante girar sem pausa. */
const MIN_WAIT_MS = 50;

export interface AttendantDispatchDeps {
  db: Db;
  clock: Clock;
  schedule: Schedule;
  secretKey: Buffer;
  log: Logger;
  /** Só os testes passam: `fetch` e `lookup` falsos. */
  net?: SafeFetchOptions;
}

/**
 * Esvazia a caixa de saída dos eventos para o AU. Acorda pelo NOTIFY (quem enfileira avisa, inclusive a
 * rotina `summarize_call`, de outro processo) e pelo próximo `next_at` (a espera entre as tentativas).
 * Um ciclo por vez: o aviso que chega durante o ciclo marca `again`, e o ciclo roda de novo ao terminar.
 */
export async function startAttendantDispatch(deps: AttendantDispatchDeps): Promise<{ wake(): void; close(): Promise<void> }> {
  const { db, clock, schedule, log } = deps;
  let running = false;
  let again = false;
  let closed = false;
  let cancelTimer: () => void = () => undefined;

  async function deliverOne(due: DueAttendantEvent): Promise<void> {
    const connector = await withOrg(db, due.organizationId, (q) => loadWhatsAppConnector(q, deps.secretKey)).catch((error: unknown) => {
      log("error", "could not read the connector for an attendant event", { callId: due.body.callId, error: messageOf(error) });
      return null;
    });
    const result = await postCallEventToDeskcomm(connector, due.body, deps.net);
    const error = result.ok ? "" : result.status !== undefined ? `${result.reason} ${result.status}` : result.reason;
    const settled = await settleAttendantEvent(db, due, result.ok ? { delivered: true } : { delivered: false, error, retry: result.retry }, clock.now());
    if (settled === "dropped") log("error", "attendant event dropped after its attempts", { callId: due.body.callId, seq: due.body.seq, type: due.body.type, error });
  }

  async function cycle(): Promise<void> {
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      do {
        again = false;
        const due = await claimDueAttendantEvents(db, clock.now());
        await Promise.all(
          due.map((one) => deliverOne(one).catch((error: unknown) => log("error", "could not deliver an attendant event", { callId: one.body.callId, error: messageOf(error) }))),
        );
        if (due.length > 0) again = true;
      } while (again && !closed);
      const next = await nextAttendantEventAt(db);
      cancelTimer();
      if (next && !closed) cancelTimer = schedule(wake, Math.max(MIN_WAIT_MS, next.getTime() - clock.now().getTime()));
    } finally {
      running = false;
    }
    // Um aviso chegou enquanto o ciclo lia o próximo prazo: roda de novo, para ele não se perder.
    if (again && !closed) wake();
  }

  function wake(): void {
    if (closed) return;
    void cycle().catch((error: unknown) => log("error", "attendant event cycle failed", { error: messageOf(error) }));
  }

  const unlisten = await listenAttendantEvents(db, wake, (error) => log("error", "attendant event listener dropped", { error: error.message }));
  wake();
  return {
    wake,
    async close() {
      closed = true;
      cancelTimer();
      await unlisten();
    },
  };
}
