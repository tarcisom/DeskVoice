import { FOUNDING_ORGANIZATION_KEY } from "./installation";
import type { Db } from "./types";
import { withOrg, withSystem } from "./with-org";

/**
 * A sessão do WaCalls de OUTRO sistema da mesma instalação (o Atendimento Único) que uma organização
 * adota pelo nome: o motor passa a atender as ligações dela com o agente escolhido no bloco "Ligação
 * pelo WhatsApp", e nunca a despareia nem a apaga (o aparelho é do outro sistema). Desenho:
 * `docs/plans/2026-12-20-whatsapp-adotado.md`.
 *
 * Quem pede é o serviço integrado (`PUT/DELETE /api/v1/service/organizations/{id}/whatsapp-adoption`).
 * A fundadora fica fora do alcance dele, como em `service-organizations.ts`: responde como inexistente.
 */

/** O nome que se pode adotar. Além disto, nunca `deskvoice_*`: essas são as sessões próprias da instalação. */
export const ADOPTABLE_SESSION_NAME = /^[A-Za-z0-9_-]{1,100}$/;
// Em qualquer caixa: `DeskVoice_<id>` não pode passar por sessão própria de outra organização.
const OWN_SESSION_PREFIX = /^deskvoice_/i;

export interface WhatsAppAdoption {
  adopted: boolean;
  sessionName: string | null;
  adoptedAt: Date | null;
  /** Há agente escolhido no bloco "Ligação pelo WhatsApp" e ele está ligado. */
  agentReady: boolean;
  agentName: string | null;
}

const UNIQUE_VIOLATION = "23505";

const isFounding = (db: Db, organizationId: string): Promise<boolean> =>
  withSystem(db, async (q) => (await q.one("select 1 from installation_settings where key = $1 and value #>> '{}' = $2", [FOUNDING_ORGANIZATION_KEY, organizationId])) !== null);

/** O nome tem a forma de uma sessão adotável: `ADOPTABLE_SESSION_NAME` e sem o prefixo próprio, em qualquer caixa. */
export const isAdoptableSessionName = (sessionName: string): boolean => ADOPTABLE_SESSION_NAME.test(sessionName) && !OWN_SESSION_PREFIX.test(sessionName);
const adoptable = isAdoptableSessionName;

/**
 * Adota a sessão `sessionName` para a organização. Idempotente: adotar de novo o mesmo nome não muda
 * nada; outro nome troca o nome (e a data). Lança `invalid_session_name`, `organization_unavailable`
 * (inexistente, suspensa, em exclusão ou fundadora), `whatsapp_agent_not_ready` (sem agente escolhido,
 * ou agente desligado), `own_whatsapp_session_exists` (a organização pareou uma sessão própria) ou
 * `session_adopted_elsewhere` (o nome é de outra organização), sem gravar nada.
 *
 * A linha da organização fica presa (`for no key update`, como a suspensão) do começo ao fim: a
 * suspensão e o pedido de exclusão pelo serviço, que soltam a adoção, esperam esta transação.
 */
export async function adoptWhatsAppSession(db: Db, organizationId: string, sessionName: string, now: Date): Promise<{ status: "adopted"; sessionName: string; agentReady: true }> {
  if (!adoptable(sessionName)) throw new Error("invalid_session_name");
  if (await isFounding(db, organizationId)) throw new Error("organization_unavailable");
  try {
    return await withOrg(db, organizationId, async (q) => {
      const organization = await q.one<{ available: boolean }>(
        "select suspended_at is null and deleting_at is null as available from organizations where id = $1 for no key update",
        [organizationId],
      );
      if (!organization?.available) throw new Error("organization_unavailable");
      const session = await q.one<{ agent_enabled: boolean | null; paired: boolean }>(
        "select a.enabled as agent_enabled, s.wacalls_session_id is not null as paired from whatsapp_call_sessions s left join agents a on a.id = s.agent_id",
      );
      if (session?.agent_enabled !== true) throw new Error("whatsapp_agent_not_ready");
      if (session.paired) throw new Error("own_whatsapp_session_exists");
      await q.exec(
        `insert into whatsapp_call_adoptions (organization_id, session_name, adopted_at) values ($1, $2, $3)
         on conflict (organization_id) do update set session_name = excluded.session_name,
           adopted_at = case when whatsapp_call_adoptions.session_name = excluded.session_name then whatsapp_call_adoptions.adopted_at else excluded.adopted_at end`,
        [organizationId, sessionName, now],
      );
      return { status: "adopted" as const, sessionName, agentReady: true as const };
    });
  } catch (error) {
    // A unicidade de `session_name` é do banco: o mesmo nome nunca serve a duas organizações.
    if ((error as { code?: unknown }).code === UNIQUE_VIOLATION) throw new Error("session_adopted_elsewhere");
    throw error;
  }
}

/**
 * Solta a sessão adotada. Vale para a organização ativa, suspensa ou em exclusão: `released` se havia
 * adoção, `not_adopted` se não havia, `not_found` se a organização não existe ou é a fundadora.
 */
export async function releaseWhatsAppSession(db: Db, organizationId: string): Promise<"released" | "not_adopted" | "not_found"> {
  if (await isFounding(db, organizationId)) return "not_found";
  return withOrg(db, organizationId, async (q) => {
    if (!(await q.one("select 1 from organizations where id = $1", [organizationId]))) return "not_found" as const;
    return (await q.exec("delete from whatsapp_call_adoptions")) > 0 ? ("released" as const) : ("not_adopted" as const);
  });
}

/**
 * O que a organização adotou, e se o agente que atende está pronto. `null`: a organização não existe
 * (ou é a fundadora). A suspensa e a em exclusão respondem normalmente, para o serviço conferir que soltou.
 */
export async function readWhatsAppAdoption(db: Db, organizationId: string): Promise<WhatsAppAdoption | null> {
  if (await isFounding(db, organizationId)) return null;
  return withOrg(db, organizationId, async (q) => {
    if (!(await q.one("select 1 from organizations where id = $1", [organizationId]))) return null;
    const adoption = await q.one<{ session_name: string; adopted_at: Date }>("select session_name, adopted_at from whatsapp_call_adoptions");
    const agent = await q.one<{ name: string; enabled: boolean }>("select a.name, a.enabled from whatsapp_call_sessions s join agents a on a.id = s.agent_id");
    return {
      adopted: adoption !== null,
      sessionName: adoption?.session_name ?? null,
      adoptedAt: adoption?.adopted_at ?? null,
      agentReady: agent?.enabled === true,
      agentName: agent?.name ?? null,
    };
  });
}

/**
 * Para o motor: a organização ATIVA (nem suspensa, nem em exclusão) que adotou a sessão com este
 * nome, ou `null`. Atravessa organizações: o motor só sabe o nome da sessão que tocou.
 */
export async function organizationOfAdoptedSession(db: Db, sessionName: string): Promise<string | null> {
  if (!adoptable(sessionName)) return null;
  const row = await withSystem(db, (q) =>
    q.one<{ organization_id: string }>(
      `select a.organization_id from whatsapp_call_adoptions a join organizations o on o.id = a.organization_id
        where a.session_name = $1 and o.suspended_at is null and o.deleting_at is null`,
      [sessionName],
    ),
  );
  return row?.organization_id ?? null;
}

/**
 * A sessão com este nome foi adotada por alguma organização, em qualquer estado (ativa, suspensa ou em
 * exclusão). Defesa do motor antes de despareá-la ou apagá-la no WaCalls: a adotada é do outro sistema.
 */
export async function isAdoptedSession(db: Db, sessionName: string): Promise<boolean> {
  return withSystem(db, async (q) => (await q.one("select 1 from whatsapp_call_adoptions where session_name = $1", [sessionName])) !== null);
}
