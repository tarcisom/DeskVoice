import { randomBytes } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { openTestDbs } from "../test/helpers";
import { CRM_CALL_NOTE_SETTING } from "./crm-call-note";
import { WHATSAPP_CONNECTOR_KEY } from "./caller-message";
import { enqueueTask } from "./queue";
import { FOUNDING_ORGANIZATION_KEY } from "./installation";
import { decryptSecret } from "./secrets";
import { createServiceOrganization, reactivateServiceOrganization, requestServiceOrganizationDeletion, suspendServiceOrganization } from "./service-organizations";
import { withOrg } from "./with-org";

// A empresa criada, suspensa, reativada e excluída pelo serviço (o Atendimento Único), sem conta-ator.
const { app, owner } = openTestDbs();

// A fila é uma só para o banco inteiro. Como em `suspension.db.test.ts`, as tarefas destes testes
// vivem em 2001 e as sobras são apagadas.
const now = new Date("2001-04-01T12:00:00Z");
const key = randomBytes(32);

beforeEach(async () => {
  await owner.pool.query("delete from tasks where run_at < '2002-01-01'");
});
afterAll(async () => {
  await owner.pool.query("delete from tasks where run_at < '2002-01-01'");
  await app.close();
  await owner.close();
});

const create = (name: string, crmToken = "dsk_x_y") => createServiceOrganization(app, { name, crmUrl: "http://app:3000", crmToken }, key, now);
const settingsOf = async (organizationId: string) =>
  (await owner.pool.query<{ key: string; value: unknown; secret: boolean }>("select key, value, secret from settings where organization_id = $1 order by key", [organizationId])).rows;
const connectorOf = async (organizationId: string) =>
  (await settingsOf(organizationId)).find((row) => row.key === WHATSAPP_CONNECTOR_KEY)?.value as { type: string; url: string; crmUrl: string; token: string };
const orgRow = async (organizationId: string) =>
  (
    await owner.pool.query<{ suspended_at: Date | null; suspended_reason: string | null; deleting_at: Date | null; deleting_by: string | null }>(
      "select suspended_at, suspended_reason, deleting_at, deleting_by from organizations where id = $1",
      [organizationId],
    )
  ).rows[0];
const installationEvents = async (organizationId: string) =>
  (await owner.pool.query<{ kind: string; actor_account_id: string | null; payload: Record<string, unknown> }>("select kind, actor_account_id, payload from installation_events where organization_id = $1 order by id", [organizationId]))
    .rows;
const orgEvents = async (organizationId: string) =>
  (await owner.pool.query<{ kind: string; payload: Record<string, unknown> }>("select kind, payload from organization_events where organization_id = $1 order by id", [organizationId])).rows;

/** Suspende, à mão e só durante `fn`, toda organização ativa fora de `keep`, e devolve o banco como estava. */
async function withOnlyActive<T>(keep: string[], fn: () => Promise<T>): Promise<T> {
  const { rows } = await owner.pool.query<{ id: string }>("update organizations set suspended_at = $2 where suspended_at is null and not (id = any($1::uuid[])) returning id", [keep, now]);
  try {
    return await fn();
  } finally {
    await owner.pool.query("update organizations set suspended_at = null where id = any($1::uuid[])", [rows.map((row) => row.id)]);
  }
}

describe("empresa criada pelo serviço", () => {
  it("nasce com o conector do CRM cifrado e a nota da ligação ligada", async () => {
    const { organizationId } = await create("Empresa AU", "dsk_abc_def");
    const settings = await settingsOf(organizationId);
    const connector = await connectorOf(organizationId);
    expect(connector.type).toBe("deskcomm");
    expect(connector.url).toBe("http://app:3000");
    expect(connector.crmUrl).toBe("http://app:3000");
    expect(connector.token).not.toContain("dsk_abc_def");
    expect(decryptSecret(connector.token, key)).toBe("dsk_abc_def");
    expect(settings.find((row) => row.key === WHATSAPP_CONNECTOR_KEY)?.secret).toBe(true);
    expect(settings.find((row) => row.key === CRM_CALL_NOTE_SETTING)?.value).toBe(true);

    // O mesmo nascimento da tela: a política de saída e os limites existem.
    expect((await owner.pool.query("select 1 from outbound_policy where organization_id = $1", [organizationId])).rowCount).toBe(1);
    expect((await owner.pool.query("select 1 from organization_limits where organization_id = $1", [organizationId])).rowCount).toBe(1);
    // Quem criou foi o serviço: sem conta-ator, com `actor: service`, e sem o token na auditoria.
    expect(await installationEvents(organizationId)).toEqual([{ kind: "organization_created", actor_account_id: null, payload: { name: "Empresa AU", actor: "service" } }]);
    expect(await orgEvents(organizationId)).toEqual([{ kind: "organization_created", payload: { name: "Empresa AU", actor: "service" } }]);
  });

  it("recusa nome vazio e endereço do CRM que não é http(s)", async () => {
    await expect(createServiceOrganization(app, { name: "  ", crmUrl: "http://app:3000", crmToken: "t" }, key, now)).rejects.toThrow("invalid_name");
    await expect(createServiceOrganization(app, { name: "X", crmUrl: "ftp://app", crmToken: "t" }, key, now)).rejects.toThrow("invalid_crm_url");
    await expect(createServiceOrganization(app, { name: "X", crmUrl: "http://app:3000", crmToken: "" }, key, now)).rejects.toThrow("invalid_crm_token");
    await expect(createServiceOrganization(app, { name: "X", crmUrl: "http://app:3000", crmToken: "   " }, key, now)).rejects.toThrow("invalid_crm_token");
    const { organizationId } = await create("Token com espaços", "dsk_a");
    await expect(reactivateServiceOrganization(app, organizationId, now, { crmToken: " \t ", secretKey: key })).rejects.toThrow("invalid_crm_token");
    expect(decryptSecret((await connectorOf(organizationId)).token, key)).toBe("dsk_a");
  });

  it("suspende a única empresa ativa, cancela as tarefas canceláveis, e reativa com o token novo do CRM", async () => {
    const { organizationId } = await create("Só ela", "dsk_velho");
    const taskId = await withOrg(app, organizationId, (q) => enqueueTask(q, { kind: "follow_up", payload: {}, runAt: new Date(now.getTime() - 60_000) }));

    expect(await withOnlyActive([organizationId], () => suspendServiceOrganization(app, organizationId, now))).toBe("suspended");
    expect(await suspendServiceOrganization(app, organizationId, now)).toBe("already_suspended");
    const suspended = await orgRow(organizationId);
    expect(suspended?.suspended_at).toEqual(now);
    expect(suspended?.suspended_reason).toBe("Desligado pelo Atendimento Único");
    expect((await owner.pool.query("select status, last_error from tasks where id = $1", [taskId])).rows[0]).toEqual({ status: "canceled", last_error: "organization_suspended" });

    expect(await reactivateServiceOrganization(app, organizationId, now, { crmToken: "dsk_novo", secretKey: key })).toBe("active");
    expect((await orgRow(organizationId))?.suspended_at).toBeNull();
    const connector = await connectorOf(organizationId);
    expect(decryptSecret(connector.token, key)).toBe("dsk_novo");
    expect(connector.crmUrl).toBe("http://app:3000");
    // Reativar o que já está ativo só troca o token.
    expect(await reactivateServiceOrganization(app, organizationId, now, { crmToken: "dsk_outro", secretKey: key })).toBe("active");
    expect(decryptSecret((await connectorOf(organizationId)).token, key)).toBe("dsk_outro");

    const kinds = (await installationEvents(organizationId)).map((event) => [event.kind, event.actor_account_id, event.payload.actor, event.payload.token_updated, event.payload.was_active]);
    expect(kinds).toEqual([
      ["organization_created", null, "service", undefined, undefined],
      ["organization_suspended", null, "service", undefined, undefined],
      ["organization_reactivated", null, "service", true, undefined],
      // A troca do token com a empresa já ativa também fica na auditoria.
      ["organization_reactivated", null, "service", true, true],
    ]);
    expect((await orgEvents(organizationId)).filter((event) => event.kind === "organization_reactivated").map((event) => event.payload.token_updated)).toEqual([true, true]);
    expect(JSON.stringify(await installationEvents(organizationId))).not.toContain("dsk_");
    expect(JSON.stringify(await orgEvents(organizationId))).not.toContain("dsk_");
  });

  it("exclusão exige empresa suspensa e marca a lápide, mesmo sendo a última", async () => {
    const { organizationId } = await create("Apagar");
    await expect(requestServiceOrganizationDeletion(app, organizationId, now)).rejects.toThrow("organization_not_suspended");
    expect((await orgRow(organizationId))?.deleting_at).toBeNull();
    await suspendServiceOrganization(app, organizationId, now);

    // Todas as outras com lápide (à mão, só durante a chamada): a última sem lápide também sai.
    const { rows } = await owner.pool.query<{ id: string }>("update organizations set deleting_at = $2 where deleting_at is null and id <> $1 returning id", [organizationId, now]);
    try {
      expect(await requestServiceOrganizationDeletion(app, organizationId, now)).toBe("deleting");
    } finally {
      await owner.pool.query("update organizations set deleting_at = null where id = any($1::uuid[])", [rows.map((row) => row.id)]);
    }
    const row = await orgRow(organizationId);
    expect(row?.deleting_at).toEqual(now);
    expect(row?.deleting_by).toBeNull();
    // Repetir não muda nada; reativar é recusado.
    expect(await requestServiceOrganizationDeletion(app, organizationId, new Date(now.getTime() + 1000))).toBe("deleting");
    expect((await orgRow(organizationId))?.deleting_at).toEqual(now);
    expect(await reactivateServiceOrganization(app, organizationId, now, { crmToken: "dsk_z", secretKey: key })).toBe("deleting");
    expect((await installationEvents(organizationId)).filter((event) => event.kind === "organization_deletion_started")).toEqual([
      { kind: "organization_deletion_started", actor_account_id: null, payload: { name: "Apagar", reason: "Empresa excluída no Atendimento Único", actor: "service" } },
    ]);
  });

  it("a fundadora fica fora do alcance do serviço: not_found nas três, e nada muda", async () => {
    const { organizationId } = await create("Fundadora de teste", "dsk_fundadora");
    // Faz desta a fundadora só durante o teste, e devolve a de antes.
    const previous = (await owner.pool.query<{ value: unknown }>("select value from installation_settings where key = $1", [FOUNDING_ORGANIZATION_KEY])).rows[0];
    await owner.pool.query("insert into installation_settings (key, value) values ($1, to_jsonb($2::text)) on conflict (key) do update set value = excluded.value", [FOUNDING_ORGANIZATION_KEY, organizationId]);
    try {
      expect(await suspendServiceOrganization(app, organizationId, now)).toBe("not_found");
      expect((await orgRow(organizationId))?.suspended_at).toBeNull();
      // Suspensa à mão, para a exclusão não parar na recusa de empresa ativa.
      await owner.pool.query("update organizations set suspended_at = $2 where id = $1", [organizationId, now]);
      expect(await requestServiceOrganizationDeletion(app, organizationId, now)).toBe("not_found");
      expect((await orgRow(organizationId))?.deleting_at).toBeNull();
      expect(await reactivateServiceOrganization(app, organizationId, now, { crmToken: "dsk_outro", secretKey: key })).toBe("not_found");
      expect((await orgRow(organizationId))?.suspended_at).toEqual(now);
      expect(decryptSecret((await connectorOf(organizationId)).token, key)).toBe("dsk_fundadora");
      expect((await installationEvents(organizationId)).map((event) => event.kind)).toEqual(["organization_created"]);
    } finally {
      if (previous) await owner.pool.query("update installation_settings set value = $2 where key = $1", [FOUNDING_ORGANIZATION_KEY, JSON.stringify(previous.value)]);
      else await owner.pool.query("delete from installation_settings where key = $1", [FOUNDING_ORGANIZATION_KEY]);
    }
  });

  it("id desconhecido devolve not_found", async () => {
    const id = "00000000-0000-4000-8000-000000000000";
    expect(await suspendServiceOrganization(app, id, now)).toBe("not_found");
    expect(await reactivateServiceOrganization(app, id, now, { crmToken: "dsk_z", secretKey: key })).toBe("not_found");
    expect(await requestServiceOrganizationDeletion(app, id, now)).toBe("not_found");
  });
});
