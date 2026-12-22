import { openAttendantCall, recordEvent, toE164, withOrg, type Clock, type Db } from "@deskvoice/core";
import { dialString, type AriClient } from "./ari";
import type { AsteriskCalls } from "./asterisk-transport";
import { messageOf, type Logger } from "./log";
import { LINE_DIALING_COLUMNS, lineDialing, type LineDialingRow } from "./dial-number";
import { checkOutboundAllowed } from "./outbound-policy";

export interface OutboundDeps {
  db: Db;
  ari: AriClient;
  clock: Clock;
  calls: AsteriskCalls;
  log: Logger;
}

export type OutboundResult = { callId: string } | { code: string; message: string };

/**
 * O pedido de ligação de saída. Com `agentId`, a IA conversa (o painel, a religação e a saída da IA
 * pedida pelo AU, que traz `requestedBy`). Com `mode: "attendant"`, quem fala é o atendente do AU, pelo
 * navegador (Etapas 3 e 4, §5.1): a chamada nasce sem agente e a sala dos atendentes a recebe.
 */
export type OutboundInput =
  | { organizationId: string; toE164: string; agentId: string; callBackOf?: string; requestedBy?: string; contactRef?: string }
  | { organizationId: string; toE164: string; mode: "attendant"; requestedBy: string; contactRef?: string };

/**
 * Origina uma ligação do agente para `toE164`. Só depois de `checkOutboundAllowed`: não existe
 * outro caminho que origine chamada. A recusa da política também fica gravada, como chamada
 * `refused` com o evento `call_refused`, para quem audita ver o que foi tentado.
 *
 * `callBackOf` é a religação da ligação que caiu (desenho 2026-11-16-follow-up-da-ligacao-que-caiu,
 * seção 3.6): a chamada nasce com `calls.call_back_of` no mesmo insert, e a política é conferida aqui,
 * na hora de discar, como em qualquer ligação de saída. Só o processo de voz passa o campo
 * (`call-backs.ts`); a API interna não o aceita.
 */
export interface OutboundHooks {
  /**
   * A chamada foi criada e a política deixou: roda antes do `originate`. A sala dos atendentes registra
   * a saída do atendente aqui, para o canal que cai ou atende logo de cara já a encontrar (o
   * `ChannelDestroyed` e o AudioSocket podem chegar antes da resposta do `originate`). Se o `originate`
   * falhar, o `channelDestroyed` abaixo a tira da sala e invalida o passe.
   */
  beforeDial?(callId: string): void;
}

export async function startOutboundCall(deps: OutboundDeps, input: OutboundInput, hooks: OutboundHooks = {}): Promise<OutboundResult> {
  const { db, ari, clock, log } = deps;
  const attendant = "mode" in input ? input : null;
  const agentId = "agentId" in input ? input.agentId : null;
  const callBackOf = "callBackOf" in input ? (input.callBackOf ?? null) : null;
  const to = toE164(input.toE164);
  if (!to) return { code: "invalid_number", message: "The destination is not a valid phone number." };

  type Line = { id: string; caller_id_e164: string | null; outbound_host: string | null } & LineDialingRow;
  const prepared = await withOrg(db, input.organizationId, async (q): Promise<{ callId: string; trunk: Line } | { code: string; message: string }> => {
    if (agentId !== null) {
      const agent = await q.one<{ enabled: boolean }>("select enabled from agents where id = $1", [agentId]);
      if (!agent) return { code: "agent_not_found", message: "This agent does not exist in this organization." };
      if (!agent.enabled) return { code: "agent_disabled", message: "This agent is turned off." };
    }
    // A linha de saída é a do número do agente; sem número, a única linha da organização. Para o
    // atendente, a do número que toca para os atendentes; sem esse número, também a única.
    const trunks = attendant
      ? await q.many<Line>(
          `select t.id, t.caller_id_e164, t.outbound_host, ${LINE_DIALING_COLUMNS} from trunks t
            where exists (select 1 from phone_numbers p where p.trunk_id = t.id and p.mode = 'attendants')
               or not exists (select 1 from phone_numbers p where p.mode = 'attendants')
            order by t.id limit 2`,
        )
      : await q.many<Line>(
          `select t.id, t.caller_id_e164, t.outbound_host, ${LINE_DIALING_COLUMNS} from trunks t
            where exists (select 1 from phone_numbers p where p.trunk_id = t.id and p.agent_id = $1)
               or not exists (select 1 from phone_numbers p where p.agent_id = $1)
            order by t.id limit 2`,
          [agentId],
        );
    const trunk = trunks.length === 1 ? trunks[0] : undefined;
    if (!trunk) {
      return {
        code: "no_line",
        message: attendant
          ? "There is no single phone line to call from. Mark one number as answered by the attendants."
          : "There is no single phone line for this agent to call from. Give the agent a number in the phone line settings.",
      };
    }

    const decision = await checkOutboundAllowed(q, to, clock, { id: trunk.id, e164: trunk.caller_id_e164 });
    const call = await q.one<{ id: string }>(
      `insert into calls (organization_id, agent_id, direction, channel, trunk_id, from_e164, to_e164, status, end_reason, started_at, ended_at, call_back_of)
       values ($1, $2, 'outbound', 'phone', $3, $4, $5, $6, $7, $8, $9, $10) returning id`,
      [input.organizationId, agentId, trunk.id, trunk.caller_id_e164, to, decision.allowed ? "ringing" : "refused", decision.allowed ? null : decision.code, clock.now(), decision.allowed ? null : clock.now(), callBackOf],
    );
    if (!call) throw new Error("Outbound call was not created");
    if (!decision.allowed) {
      await recordEvent(q, call.id, "call_refused", { reason: decision.code, message: decision.message, to }, clock.now());
      return { code: decision.code, message: decision.message };
    }
    // Pedida pelo AU: a chamada é de atendente, e cada passo vai para a caixa de saída (§5.3), com o `contactRef` do
    // pedido. É por ele que o AU acha o pedido quando a resposta deste originate se perdeu (M3).
    const contactRef = input.contactRef ?? null;
    if (attendant) await openAttendantCall(q, { callId: call.id, origin: "attendant_outbound", requestedBy: attendant.requestedBy, contactRef }, clock.now());
    else if (input.requestedBy) await openAttendantCall(q, { callId: call.id, origin: "ai_outbound", requestedBy: input.requestedBy, contactRef }, clock.now());
    return { callId: call.id, trunk };
  });
  if (!("callId" in prepared)) return prepared;

  const { callId, trunk } = prepared;
  // O id do canal é o da chamada, escolhido antes de originar: quando o AudioSocket conectar, a
  // chamada já é esperada.
  deps.calls.expect({
    callId,
    channelId: callId,
    organizationId: input.organizationId,
    agentId,
    trunkId: trunk.id,
    ...(attendant
      ? { attendant: { origin: "attendant_outbound" as const, userId: attendant.requestedBy } }
      : input.requestedBy
        ? { attendant: { origin: "ai_outbound" as const } }
        : {}),
  });
  hooks.beforeDial?.(callId);
  try {
    await ari.originate({
      // A linha com endereço de saída (a da Twilio) disca o E.164 com `+` (#675); a que passa por uma central
      // (PABX) leva o código e o formato que ela pede.
      endpoint: dialString(to, trunk.id, { keepPlus: Boolean(trunk.outbound_host?.trim()), ...lineDialing(trunk) }),
      context: "deskvoice-audio",
      extension: "s",
      channelId: callId,
      callerId: trunk.caller_id_e164 ?? undefined,
      variables: { AUDIOSOCKET_UUID: callId },
    });
  } catch (error) {
    log("error", "could not originate the outbound call", { callId, error: messageOf(error) });
    // Fecha a chamada como falha (o canal não chegou a existir).
    await deps.calls.channelDestroyed(callId, messageOf(error));
    return { code: "originate_failed", message: `The telephony server could not place the call: ${messageOf(error)}` };
  }
  return { callId };
}
