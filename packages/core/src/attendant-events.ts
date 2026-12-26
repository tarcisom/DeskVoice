import { listen } from "./db";
import { recordEvent } from "./events";
import type { Db, OrgQuery } from "./types";
import { withOrg, withSystem } from "./with-org";

/**
 * Os eventos de chamada com atendente que o AU recebe (contrato §5.3): `POST {AU}/api/v1/voz/eventos-chamada`,
 * idempotente por (callId, type, seq). A fila `tasks` não serve: ela espera 30 s e 2 min entre as
 * tentativas, e roda em outro processo. Aqui a caixa de saída é própria, o despachante mora no processo
 * de voz (`apps/voice/src/attendant-dispatch.ts`) e acorda por NOTIFY.
 *
 * Entrega em ordem por chamada: o evento seguinte só sai depois de o anterior ser entregue ou
 * abandonado. O que foi entregue some. `from`, `to` e `summary` são lidos de `calls` na hora do envio:
 * a caixa não guarda cópia de dado pessoal.
 */
export const ATTENDANT_EVENTS_CHANNEL = "attendant_call_events";
/**
 * Entrega imediata e mais 3 tentativas (§5.3): a espera depois da 1ª, da 2ª e da 3ª falha. A 4ª falha
 * abandona o evento e deixa `attendant_event_failed` na linha do tempo.
 */
export const ATTENDANT_EVENT_DELAYS_MS = [1_000, 5_000, 30_000] as const;
export const ATTENDANT_EVENT_MAX_ATTEMPTS = 1 + ATTENDANT_EVENT_DELAYS_MS.length;
/** Quanto um evento reivindicado fica fora da vez enquanto o pedido está em voo. */
const LEASE_MS = 2 * 60 * 1000;

export type AttendantOrigin = "line" | "ai_transfer" | "attendant_outbound" | "ai_outbound";
export type AttendantEventType = "ringing" | "claimed" | "connected" | "returned_to_ai" | "missed" | "ended" | "outbound_result";
const TERMINAL: ReadonlySet<AttendantEventType> = new Set(["missed", "ended", "returned_to_ai", "outbound_result"]);

export interface AttendantEventBody {
  callId: string;
  seq: number;
  type: AttendantEventType;
  at: string;
  direction: "inbound" | "outbound";
  /** O telefone em E.164 ou, sem ele, o que a linha informou (o ramal do PABX, o número sem DDD). */
  from: string | null;
  to: string | null;
  origin: AttendantOrigin;
  userId: string | null;
  reason: string | null;
  summary: string | null;
  /** O `contactRef` do pedido de saída do AU (§5.1), devolvido em todo evento da chamada; nulo quando o AU não pediu. */
  contactRef: string | null;
  /** A conversa com o atendente foi gravada até o fim (só faz sentido no `ended`; antes dele, falso). */
  recorded: boolean;
}

export interface DueAttendantEvent {
  organizationId: string;
  attempts: number;
  body: AttendantEventBody;
}

/**
 * Abre a chamada de atendente. Já aberta, nada muda, com uma exceção (emenda do contrato §5): o `returned_to_ai`
 * fecha só aquela tentativa. A IA que transfere a mesma ligação de novo reabre a chamada (sem fim e sem dono), e o
 * `next_seq` segue de onde parou: o AU deduplica por (callId, type, seq), e um seq reusado seria descartado lá. A
 * origem e o `created_at` ficam os da primeira vez. Qualquer outro fim (`missed`, `ended`) continua final.
 */
export async function openAttendantCall(
  q: OrgQuery,
  input: { callId: string; origin: AttendantOrigin; requestedBy?: string | null; contactRef?: string | null; callerText?: string | null },
  at: Date,
): Promise<void> {
  await q.exec(
    `insert into attendant_calls (organization_id, call_id, origin, requested_by, created_at, contact_ref, caller_text) values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (call_id) do update set terminal_type = null, ended_reason = null, claimed_by = null, claimed_at = null
      where attendant_calls.terminal_type = 'returned_to_ai' and excluded.origin = 'ai_transfer'`,
    [q.organizationId, input.callId, input.origin, input.requestedBy ?? null, at, input.contactRef || null, input.callerText || null],
  );
}

/**
 * Põe um evento na caixa, na mesma transação de quem chama. Devolve o `seq`, ou `null` quando a
 * chamada não é de atendente ou o fim (evento terminal) já foi posto.
 *
 * Depois do fim, nada mais entra: nem outro fim, nem um evento do meio (um `claimed` ou `connected` que
 * perdeu a corrida para o `missed`/`ended` chegaria ao AU depois dele e reabriria a chamada lá). Só uma nova
 * transferência da IA reabre, e só depois de `returned_to_ai` (`openAttendantCall`). O
 * `outbound_result` da saída da IA (`ai_outbound`) tem cadeado próprio (`result_queued`): a IA pode ter
 * passado a ligação aos atendentes, e o resultado da saída (posto pela `summarize_call` quando a parte
 * da IA acaba, em geral com a ponte ainda aberta) não impede o fim da ponte, nem o fim da ponte o impede.
 */
export async function queueAttendantEvent(
  q: OrgQuery,
  input: { callId: string; type: AttendantEventType; userId?: string | null; reason?: string | null },
  at: Date,
): Promise<number | null> {
  const terminal = TERMINAL.has(input.type);
  if (input.type === "outbound_result") {
    const locked = await q.exec("update attendant_calls set result_queued = true where call_id = $1 and not result_queued", [input.callId]);
    if (locked === 0) return null;
  } else if (terminal) {
    const locked = await q.exec("update attendant_calls set terminal_type = $2, ended_reason = $3 where call_id = $1 and terminal_type is null", [input.callId, input.type, input.reason ?? null]);
    if (locked === 0) return null;
  }
  const row = await q.one<{ seq: number }>(
    "update attendant_calls set next_seq = next_seq + 1 where call_id = $1 and ($2 or terminal_type is null) returning next_seq - 1 as seq",
    [input.callId, terminal],
  );
  if (!row) return null;
  await q.exec(
    "insert into attendant_call_events (organization_id, call_id, seq, type, at, user_id, reason, next_at) values ($1, $2, $3, $4, $5, $6, $7, $5)",
    [q.organizationId, input.callId, row.seq, input.type, at, input.userId ?? null, input.reason ?? null],
  );
  await q.exec("select pg_notify($1, '')", [ATTENDANT_EVENTS_CHANNEL]);
  return row.seq;
}

interface DueRow {
  organization_id: string;
  call_id: string;
  seq: number;
  type: AttendantEventType;
  at: Date;
  user_id: string | null;
  reason: string | null;
  attempts: number;
  direction: "inbound" | "outbound";
  from_text: string | null;
  to_e164: string | null;
  origin: AttendantOrigin;
  summary: string | null;
  contact_ref: string | null;
  recorded: boolean;
}

/** Para a instalação inteira: o despachante é um só por processo de voz. */
export async function claimDueAttendantEvents(db: Db, now: Date, limit = 20): Promise<DueAttendantEvent[]> {
  const rows = await withSystem(db, (q) =>
    q.many<DueRow>(
      `with due as (
         select e.call_id, e.seq from attendant_call_events e
          where e.next_at <= $1
            and not exists (select 1 from attendant_call_events p where p.call_id = e.call_id and p.seq < e.seq)
          order by e.next_at
          limit $2
          for update skip locked
       ), claimed as (
         update attendant_call_events e set attempts = e.attempts + 1, next_at = $3
           from due where e.call_id = due.call_id and e.seq = due.seq
         returning e.*
       )
       select c.organization_id, c.call_id, c.seq, c.type, c.at, c.user_id, c.reason, c.attempts,
              calls.direction, coalesce(calls.from_e164, ac.caller_text) as from_text, calls.to_e164,
              -- Na saída da IA, só o resultado é dela: o resto é a IA passando a ligação aos atendentes.
              case when ac.origin = 'ai_outbound' and c.type <> 'outbound_result' then 'ai_transfer' else ac.origin end as origin,
              case when c.type = 'outbound_result' then calls.summary end as summary,
              ac.contact_ref,
              c.type = 'ended'
                and exists (select 1 from call_events s where s.call_id = c.call_id and s.kind = 'attendant_recording_started')
                and not exists (select 1 from call_events f where f.call_id = c.call_id and f.kind = 'recording_failed' and f.payload ->> 'attendant' = 'true') as recorded
         from claimed c
         join calls on calls.id = c.call_id
         join attendant_calls ac on ac.call_id = c.call_id
        order by c.call_id, c.seq`,
      [now, limit, new Date(now.getTime() + LEASE_MS)],
    ),
  );
  return rows.map((row) => ({
    organizationId: row.organization_id,
    attempts: row.attempts,
    body: {
      callId: row.call_id,
      seq: row.seq,
      type: row.type,
      at: row.at.toISOString(),
      direction: row.direction,
      from: row.from_text,
      to: row.to_e164,
      origin: row.origin,
      userId: row.user_id,
      reason: row.reason,
      summary: row.summary,
      contactRef: row.contact_ref,
      recorded: row.recorded,
    },
  }));
}

export async function settleAttendantEvent(
  db: Db,
  due: DueAttendantEvent,
  result: { delivered: true } | { delivered: false; error: string; retry: boolean },
  now: Date,
): Promise<"delivered" | "retry" | "dropped"> {
  const { callId, seq, type } = due.body;
  return withOrg(db, due.organizationId, async (q) => {
    if (result.delivered) {
      await q.exec("delete from attendant_call_events where call_id = $1 and seq = $2", [callId, seq]);
      // O próximo da mesma chamada esperava este.
      await q.exec("select pg_notify($1, '')", [ATTENDANT_EVENTS_CHANNEL]);
      return "delivered";
    }
    if (result.retry && due.attempts < ATTENDANT_EVENT_MAX_ATTEMPTS) {
      const wait = ATTENDANT_EVENT_DELAYS_MS[Math.max(0, due.attempts - 1)] ?? ATTENDANT_EVENT_DELAYS_MS[2];
      await q.exec("update attendant_call_events set next_at = $3 where call_id = $1 and seq = $2", [callId, seq, new Date(now.getTime() + wait)]);
      await q.exec("select pg_notify($1, '')", [ATTENDANT_EVENTS_CHANNEL]);
      return "retry";
    }
    await q.exec("delete from attendant_call_events where call_id = $1 and seq = $2", [callId, seq]);
    await recordEvent(q, callId, "attendant_event_failed", { seq, type, attempts: due.attempts, error: result.error }, now);
    await q.exec("select pg_notify($1, '')", [ATTENDANT_EVENTS_CHANNEL]);
    return "dropped";
  });
}

/**
 * Quando o próximo evento pode sair. Só conta o primeiro da fila de cada chamada, o mesmo critério de
 * `claimDueAttendantEvents`: o evento que espera um anterior (em voo, ou aguardando nova tentativa) não
 * está pronto, mesmo com `next_at` vencido, e contá-lo faria o despachante acordar sem parar.
 */
export async function nextAttendantEventAt(db: Db): Promise<Date | null> {
  const row = await withSystem(db, (q) =>
    q.one<{ next_at: Date | null }>(
      `select min(e.next_at) as next_at from attendant_call_events e
        where not exists (select 1 from attendant_call_events p where p.call_id = e.call_id and p.seq < e.seq)`,
    ),
  );
  return row?.next_at ?? null;
}

export function listenAttendantEvents(db: Db, onWake: () => void, onError?: (error: Error) => void): Promise<() => Promise<void>> {
  return listen(db, ATTENDANT_EVENTS_CHANNEL, () => onWake(), onError);
}
