import { WHATSAPP_CONNECTOR_KEY } from "./caller-message";
import { CRM_CALL_NOTE_SETTING } from "./crm-call-note";
import { recordOrgEvent } from "./events";
import { FOUNDING_ORGANIZATION_KEY, ORGANIZATION_STATE_LOCK_SQL, recordInstallationEvent } from "./installation";
import { insertNewOrganization, recordOrgEventFor } from "./organizations";
import { wakeTaskRunner } from "./queue";
import { encryptSecret } from "./secrets";
import { cancelQueuedOnSuspension } from "./suspension";
import type { Db, OrgQuery } from "./types";
import { withOrg, withSystem } from "./with-org";

/**
 * O ciclo de vida de uma organização pedido pelo SERVIÇO que a integra (o Atendimento Único), e não
 * pela administração da instalação: criar, suspender, reativar e pedir a exclusão.
 *
 * Diferenças deliberadas para `addOrganization`, `suspendOrganization`, `reactivateOrganization` e
 * `requestOrganizationDeletion`:
 * - não há conta-ator: as auditorias gravam `actor_account_id`/`actor_user_id` nulos e
 *   `actor: "service"` no payload;
 * - suspender a ÚLTIMA organização ativa é permitido, e excluir a última sem lápide também (cada
 *   Atendimento Único costuma ter uma só);
 * - a exclusão não pede o nome digitado nem o motivo (o serviço já confirmou do lado dele), mas
 *   continua exigindo a organização suspensa;
 * - criar não mexe na lista de quem administra a instalação.
 *
 * A organização FUNDADORA (`installation.founding_organization_id`) fica fora do alcance do serviço:
 * suspender, reativar e excluir respondem `not_found` para ela. Excluí-la levaria quem administra a
 * instalação (a lista implícita sai da fundadora) e `executeOrganizationDeletion` apagaria as contas.
 *
 * Quem confere que o pedido veio mesmo do serviço é a rota que chama.
 */

const SERVICE = "service";
export const SERVICE_SUSPENSION_REASON = "Desligado pelo Atendimento Único";
export const SERVICE_DELETION_REASON = "Empresa excluída no Atendimento Único";

export interface ServiceOrganizationInput {
  name: string;
  /** O endereço do CRM (http ou https). Vai em `url` e em `crmUrl` do conector `deskcomm`. */
  crmUrl: string;
  /** O token do CRM, em claro. Gravado só cifrado. */
  crmToken: string;
  /**
   * O id que o serviço dá à empresa (1 a 200 caracteres, sem NUL), guardado em
   * `organizations.external_id`, único no banco. Com ele, criar de novo devolve a mesma organização.
   */
  externalId?: string;
}

const EXTERNAL_ID_MAX = 200;
const externalIdLock = "select pg_advisory_xact_lock(hashtextextended('deskvoice:service.external_id:' || $1, 0))";

/** A organização é a fundadora da instalação? `q` tem de ser de `withSystem`. */
async function isFounding(q: OrgQuery, organizationId: string): Promise<boolean> {
  return (await q.one("select 1 from installation_settings where key = $1 and value #>> '{}' = $2", [FOUNDING_ORGANIZATION_KEY, organizationId])) !== null;
}

const foundingOrganization = (db: Db, organizationId: string): Promise<boolean> => withSystem(db, (q) => isFounding(q, organizationId));

function checkCrmUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("invalid_crm_url");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("invalid_crm_url");
  return value;
}

/**
 * Cria a organização numa transação só: o mesmo nascimento da tela (`insertNewOrganization`), o
 * conector `deskcomm` apontando para o CRM com o token cifrado (`settings.secret = true`), a nota da
 * ligação no CRM ligada (`deskcomm.call_note = true`) e `organization_created` nas duas auditorias.
 * Lança `invalid_name`, `invalid_crm_url`, `invalid_crm_token` ou `invalid_external_id` sem gravar nada.
 *
 * Com `externalId`, a criação é idempotente (`created: false` na repetição): se já há organização com
 * esse id, ela volta como está (nome e suspensão não mudam; só a reativação religa), com o conector
 * `deskcomm` regravado com o endereço e o token novos e a nota da ligação ligada de novo, sem
 * auditoria nova. Dois pedidos simultâneos com o mesmo id passam um de cada vez pela trava do id, e o
 * índice único de `organizations.external_id` garante uma organização só mesmo sem a trava. Lança
 * `organization_deleting` se ela está em exclusão, e `external_id_unavailable` se ela é a fundadora
 * (só por SQL: o serviço nunca cria a fundadora), sem gravar nada. Responder como inexistente não
 * serviria: criar outra com o mesmo id bateria no índice.
 */
export function createServiceOrganization(
  db: Db,
  input: ServiceOrganizationInput,
  secretKey: Buffer,
  now: Date,
): Promise<{ organizationId: string; created: boolean }> {
  const name = input.name.trim();
  if (name === "") return Promise.reject(new Error("invalid_name"));
  const crmToken = input.crmToken.trim();
  if (crmToken === "") return Promise.reject(new Error("invalid_crm_token"));
  let crmUrl: string;
  try {
    crmUrl = checkCrmUrl(input.crmUrl);
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
  const externalId = input.externalId;
  if (externalId !== undefined && (externalId.length === 0 || externalId.length > EXTERNAL_ID_MAX || externalId.includes("\u0000"))) {
    return Promise.reject(new Error("invalid_external_id"));
  }
  const connector = JSON.stringify({ type: "deskcomm", url: crmUrl, crmUrl, token: encryptSecret(crmToken, secretKey) });
  return withSystem(db, async (q) => {
    if (externalId !== undefined) {
      await q.exec(externalIdLock, [externalId]);
      // `no key update`, como a suspensão: o pedido de exclusão (`for update`) espera esta transação.
      const existing = await q.one<{ id: string; deleting: boolean }>(
        "select id, deleting_at is not null as deleting from organizations where external_id = $1 for no key update",
        [externalId],
      );
      if (existing) {
        if (await isFounding(q, existing.id)) throw new Error("external_id_unavailable");
        if (existing.deleting) throw new Error("organization_deleting");
        await writeCrmSettings(q, existing.id, connector, now, true);
        return { organizationId: existing.id, created: false };
      }
    }
    const organizationId = await insertNewOrganization(q, name, now);
    if (externalId !== undefined) await q.exec("update organizations set external_id = $2 where id = $1", [organizationId, externalId]);
    await writeCrmSettings(q, organizationId, connector, now, false);
    await recordInstallationEvent(q, now, "organization_created", { actorAccountId: null, organizationId, payload: { name, actor: SERVICE } });
    await recordOrgEventFor(q, organizationId, "organization_created", { name, actor: SERVICE }, now);
    return { organizationId, created: true };
  });
}

/** O conector `deskcomm` (cifrado) e a nota da ligação ligada. `replace`: regrava o que já existe. */
async function writeCrmSettings(q: OrgQuery, organizationId: string, connector: string, now: Date, replace: boolean): Promise<void> {
  const conflict = replace ? " on conflict (organization_id, key) do update set value = excluded.value, secret = excluded.secret, updated_at = excluded.updated_at" : "";
  await q.exec(`insert into settings (organization_id, key, value, secret, updated_at) values ($1, $2, $3, true, $5), ($1, $4, 'true'::jsonb, false, $5)${conflict}`, [
    organizationId,
    WHATSAPP_CONNECTOR_KEY,
    connector,
    CRM_CALL_NOTE_SETTING,
    now,
  ]);
}

/**
 * Suspende a organização, como `suspendOrganization` (mesma trava, mesmo cancelamento das tarefas
 * `queued` canceláveis, as duas auditorias), mas sem conta-ator e sem recusar a última ativa. O motivo
 * gravado é `SERVICE_SUSPENSION_REASON`.
 * Na mesma transação, solta a sessão do WaCalls que a organização adotou (`whatsapp_call_adoptions`).
 */
export async function suspendServiceOrganization(db: Db, organizationId: string, now: Date): Promise<"suspended" | "already_suspended" | "not_found"> {
  if (await foundingOrganization(db, organizationId)) return "not_found";
  return withOrg(db, organizationId, async (q) => {
    await q.exec(ORGANIZATION_STATE_LOCK_SQL);
    // `no key update`: o evento da instalação (outra conexão, logo abaixo) pede `key share` nesta linha.
    const current = await q.one<{ suspended: boolean }>("select suspended_at is not null as suspended from organizations where id = $1 for no key update", [organizationId]);
    if (!current) return "not_found" as const;
    if (current.suspended) return "already_suspended" as const;
    await q.exec("update organizations set suspended_at = $2, suspended_reason = $3 where id = $1", [organizationId, now, SERVICE_SUSPENSION_REASON]);
    // Solta a sessão do WaCalls adotada de outro sistema (`whatsapp-adoption.ts`): o motor para de atendê-la.
    await q.exec("delete from whatsapp_call_adoptions");
    const canceledTasks = await cancelQueuedOnSuspension(q);
    const payload = { reason: SERVICE_SUSPENSION_REASON, canceled_tasks: canceledTasks, actor: SERVICE };
    await recordOrgEvent(q, "organization_suspended", payload, now);
    await withSystem(db, (system) => recordInstallationEvent(system, now, "organization_suspended", { actorAccountId: null, organizationId, payload }));
    return "suspended" as const;
  });
}

/**
 * Reativa a organização e troca o token do conector `deskcomm` pelo novo (o serviço revoga o token ao
 * desligar e manda outro ao religar), numa transação só, por `withOrg` dela. A organização já ativa
 * só tem o token trocado (e `organization_reactivated` com `was_active: true`). A que tem lápide
 * devolve `deleting` e nada muda; a fundadora devolve `not_found`.
 *
 * Se a organização não tem mais o conector `deskcomm` (o operador o trocou no painel), o token não é
 * gravado em lugar nenhum: a reativação segue, e o payload da auditoria diz `token_updated: false`.
 */
export function reactivateServiceOrganization(
  db: Db,
  organizationId: string,
  now: Date,
  crm: { crmToken: string; secretKey: Buffer },
): Promise<"active" | "deleting" | "not_found"> {
  const crmToken = crm.crmToken.trim();
  if (crmToken === "") return Promise.reject(new Error("invalid_crm_token"));
  const token = encryptSecret(crmToken, crm.secretKey);
  return foundingOrganization(db, organizationId).then((founding) => (founding ? ("not_found" as const) : reactivate(db, organizationId, now, token)));
}

function reactivate(db: Db, organizationId: string, now: Date, token: string): Promise<"active" | "deleting" | "not_found"> {
  return withOrg(db, organizationId, async (q) => {
    const current = await q.one<{ suspended: boolean; deleting: boolean }>(
      "select suspended_at is not null as suspended, deleting_at is not null as deleting from organizations where id = $1 for no key update",
      [organizationId],
    );
    if (!current) return "not_found" as const;
    if (current.deleting) return "deleting" as const;
    const tokenUpdated =
      (await q.exec("update settings set value = jsonb_set(value, '{token}', to_jsonb($2::text)), updated_at = $3 where key = $1 and value->>'type' = 'deskcomm'", [
        WHATSAPP_CONNECTOR_KEY,
        token,
        now,
      ])) === 1;
    if (!current.suspended) {
      // Já ativa: só o token mudou. Fica na auditoria (sem o token), com `was_active`.
      const payload = { canceled_tasks: 0, token_updated: tokenUpdated, was_active: true, actor: SERVICE };
      await recordOrgEvent(q, "organization_reactivated", payload, now);
      await withSystem(db, (system) => recordInstallationEvent(system, now, "organization_reactivated", { actorAccountId: null, organizationId, payload }));
      return "active" as const;
    }
    // Cancela antes de reativar, como `reactivateOrganization`: o que entrou durante a suspensão não roda.
    const canceledTasks = await cancelQueuedOnSuspension(q);
    await q.exec("update organizations set suspended_at = null, suspended_reason = null where id = $1", [organizationId]);
    const payload = { canceled_tasks: canceledTasks, token_updated: tokenUpdated, actor: SERVICE };
    await recordOrgEvent(q, "organization_reactivated", payload, now);
    await withSystem(db, (system) => recordInstallationEvent(system, now, "organization_reactivated", { actorAccountId: null, organizationId, payload }));
    return "active" as const;
  });
}

/**
 * Pede a exclusão da organização: grava a lápide (`deleting_at`, `deleting_reason` =
 * `SERVICE_DELETION_REASON`, `deleting_by` nulo) e `organization_deletion_started` na auditoria da
 * instalação, com a mesma trava da suspensão, e acorda a rotina que termina a exclusão
 * (`executeOrganizationDeletion`). Repetir devolve `deleting` sem mudar nada.
 * Na mesma transação, solta a sessão do WaCalls adotada (`whatsapp_call_adoptions`).
 *
 * Lança `organization_not_suspended` se a organização está ativa, e `update_request_open` se ela tem
 * pedido de atualização `requested` ou `running` (como `requestOrganizationDeletion`), sem gravar nada.
 */
export function requestServiceOrganizationDeletion(db: Db, organizationId: string, now: Date): Promise<"deleting" | "not_found"> {
  return withSystem(db, async (q) => {
    await q.exec(ORGANIZATION_STATE_LOCK_SQL);
    const current = await q.one<{ name: string; suspended: boolean; deleting: boolean }>(
      "select name, suspended_at is not null as suspended, deleting_at is not null as deleting from organizations where id = $1 for update",
      [organizationId],
    );
    if (!current || (await isFounding(q, organizationId))) return "not_found" as const;
    if (current.deleting) return "deleting" as const;
    if (!current.suspended) throw new Error("organization_not_suspended");
    if (await q.one("select 1 from update_requests where organization_id = $1 and status in ('requested', 'running') limit 1", [organizationId])) {
      throw new Error("update_request_open");
    }
    await q.exec("update organizations set deleting_at = $2, deleting_reason = $3, deleting_by = null where id = $1", [organizationId, now, SERVICE_DELETION_REASON]);
    // Solta a sessão do WaCalls adotada (regravada por SQL durante a suspensão, ou de antes desta versão).
    await q.exec("delete from whatsapp_call_adoptions where organization_id = $1", [organizationId]);
    await recordInstallationEvent(q, now, "organization_deletion_started", {
      actorAccountId: null,
      organizationId,
      payload: { name: current.name, reason: SERVICE_DELETION_REASON, actor: SERVICE },
    });
    await wakeTaskRunner(q);
    return "deleting" as const;
  });
}
