import type { Db } from "./types";
import { withSystem } from "./with-org";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface InboundRoute {
  organizationId: string;
  trunkId: string;
  /** O modo da linha: a de registro grava de onde vieram as ligações (`inbound-seen.ts` no processo de voz). */
  authMode: "register" | "ip";
  phoneNumberId: string | null;
  agentId: string | null;
}

/**
 * Decide para quem vai uma chamada recebida. Quem define a organização é o tronco por onde ela
 * chegou; o número discado só é procurado dentro dessa organização, nunca em outra.
 *
 * Devolve `null` se o tronco não existe. Devolve a rota com `phoneNumberId` e `agentId` nulos
 * quando não dá para saber o número: quem chama deve recusar a ligação. Sem número discado
 * (tronco que manda "s"), vale se o tronco tiver exatamente um número, ou se todos os números dele
 * tocam para os atendentes: aí o destino é o mesmo seja qual for a linha discada (o PABX que junta
 * várias linhas num ramal só). A chamada fica no número principal, o que a linha mostra ao ligar ou,
 * sem ele, o primeiro: por qual das linhas ela entrou, a central não tem como saber.
 */
export async function resolveInboundRoute(db: Db, trunkId: string, dialedE164: string | null): Promise<InboundRoute | null> {
  return withSystem(db, async (q) => {
    // Id que não é uuid faria a consulta lançar erro de conversão; para o roteamento é só "não existe".
    if (!UUID.test(trunkId)) return null;
    const trunk = await q.one<{ organization_id: string; auth_mode: "register" | "ip"; caller_id_e164: string | null }>("select organization_id, auth_mode, caller_id_e164 from trunks where id = $1", [trunkId]);
    if (!trunk) return null;

    const numbers =
      dialedE164 === null
        ? // Uma linha só se há um número, ou se todos vão para os atendentes; senão, nenhuma.
          await q.many<{ id: string; agent_id: string | null }>(
            `select id, agent_id from (
               select id, agent_id, e164, count(*) over () as total, bool_and(mode = 'attendants') over () as all_attendants
                 from phone_numbers where organization_id = $1 and trunk_id = $2) n
              where total = 1 or all_attendants
              order by (e164 = $3) desc nulls last, e164 limit 1`,
            [trunk.organization_id, trunkId, trunk.caller_id_e164],
          )
        : await q.many<{ id: string; agent_id: string | null }>(
            "select id, agent_id from phone_numbers where organization_id = $1 and e164 = $2",
            [trunk.organization_id, dialedE164],
          );
    const number = numbers.length === 1 ? numbers[0] : undefined;
    return { organizationId: trunk.organization_id, trunkId, authMode: trunk.auth_mode, phoneNumberId: number?.id ?? null, agentId: number?.agent_id ?? null };
  });
}

/**
 * Alguma organização pediu o serviço de ligação pelo WhatsApp, ou adotou a sessão do WaCalls de outro
 * sistema da mesma instalação (`whatsapp-adoption.ts`; só a organização ativa conta). O processo de
 * voz pergunta isto na partida e de minuto em minuto, para ouvir o WaCalls: é por ele que as ligações
 * chegam. Só um sim ou não, sem dado de organização nenhuma.
 */
export async function whatsappCallsWanted(db: Db): Promise<boolean> {
  return withSystem(
    db,
    async (q) =>
      (await q.one(
        `select 1 as wanted where exists (select from whatsapp_call_sessions where service_wanted)
            or exists (select from whatsapp_call_adoptions a join organizations o on o.id = a.organization_id where o.suspended_at is null and o.deleting_at is null)`,
      )) !== null,
  );
}
