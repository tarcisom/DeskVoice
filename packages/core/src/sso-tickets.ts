import { randomBytes } from "node:crypto";
import { createAccount, addMembership } from "./accounts";
import { FOUNDING_ORGANIZATION_KEY } from "./installation";
import { hashToken } from "./password";
import type { Db, OrgQuery } from "./types";
import { withSystem } from "./with-org";

/**
 * O passe de entrada única do serviço integrado (o Atendimento Único): o serviço pede um passe para
 * uma pessoa numa organização que ele criou, e o painel o troca, uma vez só, pelo vínculo `member`
 * dela ali. Quem confere que o pedido de emissão veio mesmo do serviço é a rota que chama.
 *
 * - O banco guarda só o hash do passe (`hashToken`); o passe em claro sai só de `issueSsoTicket`.
 * - O passe vale `SSO_TICKET_SECONDS` e queima no primeiro uso, mesmo vencido ou recusado.
 * - A organização FUNDADORA fica fora do alcance do serviço, como em `service-organizations.ts`: a
 *   emissão lança `organization_unavailable` e o consumo devolve `organization_unavailable`. Também
 *   a organização suspensa, com lápide ou que não existe.
 * - A conta que o passe cria recebe um hash de senha inutilizável (`sso:<hex>`): `verifyPassword` só
 *   aceita `scrypt:` e recusa formato desconhecido, então ela nunca entra por senha.
 * - O passe só reaproveita conta que ele mesmo criou e que continua só do serviço: hash `sso:`, sem
 *   a marca de quem administra a instalação e sem vínculo (de qualquer `kind`) na fundadora. A sessão
 *   é da CONTA: reaproveitar uma conta com senha ou da administração levaria o serviço às outras
 *   organizações dela (`switchOrganization`) e à administração da instalação. Fora disso, o consumo
 *   devolve `account_unavailable`.
 */

export const SSO_TICKET_SECONDS = 60;

export type SsoRole = "admin" | "operator";

export interface SsoTicketInput {
  organizationId: string;
  email: string;
  name: string;
  role: SsoRole;
}

export type SsoTicketResult = { userId: string; organizationId: string } | { error: "invalid" | "expired" | "used" | "organization_unavailable" | "account_unavailable" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROLES: readonly string[] = ["admin", "operator"];

/**
 * A organização pode receber gente pelo passe? Existe, está ativa, sem lápide e não é a fundadora.
 * Trava a linha em `share`: a suspensão e a lápide (`for no key update`/`for update`) esperam o fim.
 * `q` tem de ser de `withSystem`.
 */
async function available(q: OrgQuery, organizationId: string): Promise<boolean> {
  const row = await q.one<{ ok: boolean }>(
    `select (o.suspended_at is null and o.deleting_at is null
             and not exists (select 1 from installation_settings s where s.key = $2 and s.value #>> '{}' = o.id::text)) as ok
       from organizations o where o.id = $1 for share of o`,
    [organizationId, FOUNDING_ORGANIZATION_KEY],
  );
  return row?.ok === true;
}

/**
 * Emite o passe. Lança `invalid_email`, `invalid_name` ou `invalid_role` para entrada vazia ou papel
 * fora de `admin`/`operator`, e `organization_unavailable` para a organização que não pode receber
 * gente (veja o comentário do arquivo), sem gravar nada.
 */
export async function issueSsoTicket(db: Db, input: SsoTicketInput, now: Date): Promise<{ ticket: string; expiresAt: Date }> {
  const email = input.email.trim();
  const name = input.name.trim();
  if (email === "") throw new Error("invalid_email");
  if (name === "") throw new Error("invalid_name");
  if (!ROLES.includes(input.role)) throw new Error("invalid_role");
  if (!UUID.test(input.organizationId)) throw new Error("organization_unavailable");
  const ticket = randomBytes(32).toString("base64url");
  const expiresAt = new Date(now.getTime() + SSO_TICKET_SECONDS * 1000);
  await withSystem(db, async (q) => {
    if (!(await available(q, input.organizationId))) throw new Error("organization_unavailable");
    await q.exec("insert into sso_tickets (organization_id, token_hash, email, name, role, expires_at, created_at) values ($1, $2, $3, $4, $5, $6, $7)", [
      input.organizationId,
      hashToken(ticket),
      email,
      name,
      input.role,
      expiresAt,
      now,
    ]);
  });
  return { ticket, expiresAt };
}

/**
 * Consome o passe e devolve o vínculo `member` da pessoa na organização: cria a conta se o e-mail não
 * tem, cria o vínculo se ela não tem nesta organização, e senão atualiza o nome, reativa o vínculo
 * desativado e troca o papel (o `owner` continua `owner`: o passe nunca rebaixa o dono).
 *
 * A marca de consumo é gravada antes de qualquer conferência, de propósito: o passe vencido ou
 * recusado também queima. Todo erro volta na união, sem lançar, para a transação confirmar a marca.
 * `account_unavailable`: a conta do e-mail não pode ser reaproveitada (veja o comentário do arquivo),
 * ela já está nesta organização por um acesso de suporte (só `support-access.ts` mexe nesse vínculo),
 * ou outra transação criou a conta do mesmo e-mail ao mesmo tempo.
 */
export function consumeSsoTicket(db: Db, ticket: string, now: Date): Promise<SsoTicketResult> {
  return withSystem(db, async (q): Promise<SsoTicketResult> => {
    const t = await q.one<{ id: string; organization_id: string; email: string; name: string; role: SsoRole; expires_at: Date; consumed_at: Date | null }>(
      "select id, organization_id, email::text as email, name, role, expires_at, consumed_at from sso_tickets where token_hash = $1 for update",
      [hashToken(ticket)],
    );
    if (!t) return { error: "invalid" };
    if (t.consumed_at) return { error: "used" };
    await q.exec("update sso_tickets set consumed_at = $2 where id = $1", [t.id, now]);
    if (t.expires_at.getTime() <= now.getTime()) return { error: "expired" };
    if (!(await available(q, t.organization_id))) return { error: "organization_unavailable" };

    // A conta travada: dois passes da mesma pessoa não criam o vínculo duas vezes.
    const existing = await q.one<{ id: string; reusable: boolean }>(
      `select a.id,
              (a.password_hash like 'sso:%' and a.installation_admin_at is null
               and not exists (select 1 from users u join installation_settings s on s.key = $2 and s.value #>> '{}' = u.organization_id::text
                                where u.account_id = a.id)) as reusable
         from accounts a where a.email = $1 for update of a`,
      [t.email, FOUNDING_ORGANIZATION_KEY],
    );
    if (existing && !existing.reusable) return { error: "account_unavailable" };
    // Conta sem senha utilizável: só entra por passe. Nenhuma senha produz um hash `sso:`.
    // `null` = outra transação criou a conta deste e-mail agora mesmo.
    const accountId = existing?.id ?? (await createAccount(q, { email: t.email, passwordHash: `sso:${randomBytes(16).toString("hex")}` }));
    if (!accountId) return { error: "account_unavailable" };

    const link = await q.one<{ id: string; kind: string; role: string }>("select id, kind, role from users where organization_id = $1 and account_id = $2", [
      t.organization_id,
      accountId,
    ]);
    if (link && link.kind !== "member") return { error: "account_unavailable" };
    if (!link) {
      const userId = await addMembership(q, { organizationId: t.organization_id, accountId, name: t.name, role: t.role });
      return { userId, organizationId: t.organization_id };
    }
    await q.exec("update users set role = case when role = 'owner' then role else $2 end, name = $3, disabled_at = null where id = $1", [link.id, t.role, t.name]);
    return { userId: link.id, organizationId: t.organization_id };
  });
}
