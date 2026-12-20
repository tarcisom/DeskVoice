// As rotas `service/**`: o serviço integrado (o Atendimento Único) cria, suspende, reativa e exclui a
// organização dele e pede o passe de entrada de uma pessoa, sem sessão, com o `SERVICE_TOKEN`.
import { randomUUID } from "node:crypto";
import { FOUNDING_ORGANIZATION_KEY, decryptSecret, withOrg, withSystem } from "@deskvoice/core";
import { afterAll, describe, expect, it } from "vitest";
import { clearInstallationState, openTestDbs } from "../../../../../../packages/core/test/helpers";
import { SECRET_KEY, SERVICE_TOKEN, call, startPanel, type Result } from "../../../../test/kit";
import { DELETE as deleteOrganization } from "./service/organizations/[id]/route";
import { DELETE as reactivate, POST as suspend } from "./service/organizations/[id]/suspension/route";
import { POST as issueTicket } from "./service/organizations/[id]/tickets/route";
import { POST as createOrganization } from "./service/organizations/route";

const panel = startPanel();
// O dono do schema, só para devolver a instalação ao começo em volta do teste da fundadora.
const { app: spare, owner } = openTestDbs();
// As empresas criadas pelas rotas saem no fim: o banco é compartilhado e outros arquivos exigem que
// nenhuma fique em exclusão.
const created: string[] = [];
afterAll(async () => {
  await withSystem(panel.app, (q) => q.exec("delete from organizations where id = any($1::uuid[])", [created.splice(0)]));
  await spare.close();
  await owner.close();
  await panel.close();
});

type Handler = Parameters<typeof call>[0];
const AUTH = { authorization: `Bearer ${SERVICE_TOKEN}` };
const UNKNOWN = "00000000-0000-4000-8000-000000000000";

const send = async (handler: Handler, method: string, options: { id?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Result> => {
  const result = await call(handler, { method, headers: options.headers ?? AUTH, ...(options.id !== undefined && { params: { id: options.id } }), ...(options.body !== undefined && { body: options.body }) });
  const organizationId = (result.data as { organizationId?: unknown } | undefined)?.organizationId;
  if (result.status === 201 && typeof organizationId === "string") created.push(organizationId);
  return result;
};
const refusal = (result: Result): [number, string | undefined] => [result.status, result.code];

const create = async (name = "Empresa do AU", crmToken = "dsk_a_b_token"): Promise<string> => {
  const result = await send(createOrganization, "POST", { body: { name, crmUrl: "http://app:3000", crmToken } });
  expect([result.status, result.code]).toEqual([201, undefined]);
  return (result.data as { organizationId: string }).organizationId;
};
const connectorToken = async (organizationId: string): Promise<string> => {
  const row = await withSystem(panel.app, (q) => q.one<{ value: { token: string } }>("select value from settings where organization_id = $1 and key = 'whatsapp.connector'", [organizationId]));
  return decryptSecret(row?.value.token ?? "", SECRET_KEY);
};
const organization = (id: string) =>
  withSystem(panel.app, (q) =>
    q.one<{ suspended: boolean; deleting: boolean }>("select suspended_at is not null as suspended, deleting_at is not null as deleting from organizations where id = $1", [id]),
  );

describe("the service API", () => {
  it("refuses without the right token, and answers 503 when the panel has none", async () => {
    const body = { name: "X", crmUrl: "http://app:3000", crmToken: "dsk_a_b_token" };
    expect(refusal(await send(createOrganization, "POST", { body, headers: {} }))).toEqual([401, "unauthenticated"]);
    expect(refusal(await send(createOrganization, "POST", { body, headers: { authorization: "Bearer wrong" } }))).toEqual([401, "unauthenticated"]);
    expect(refusal(await send(createOrganization, "POST", { body, headers: { authorization: SERVICE_TOKEN } }))).toEqual([401, "unauthenticated"]);
    // Sem o segredo, o corpo errado não é nem lido: quem não tem o token não aprende o formato.
    expect(refusal(await send(createOrganization, "POST", { body: { nope: true }, headers: {} }))).toEqual([401, "unauthenticated"]);
    expect(refusal(await send(suspend, "POST", { id: UNKNOWN, headers: {} }))).toEqual([401, "unauthenticated"]);
    expect(refusal(await send(issueTicket, "POST", { id: "not-a-uuid", headers: {} }))).toEqual([401, "unauthenticated"]);

    panel.deps.serviceToken = "";
    try {
      expect(refusal(await send(createOrganization, "POST", { body }))).toEqual([503, "service_token_missing"]);
      expect(refusal(await send(deleteOrganization, "DELETE", { id: UNKNOWN }))).toEqual([503, "service_token_missing"]);
    } finally {
      panel.deps.serviceToken = SERVICE_TOKEN;
    }
  });

  it("creates, issues a ticket, suspends, reactivates with a new CRM token and asks for the deletion", async () => {
    const id = await create();
    expect(await connectorToken(id)).toBe("dsk_a_b_token");

    const ticket = await send(issueTicket, "POST", { id, body: { email: "A@X.com", name: "A", role: "admin" } });
    expect([ticket.status, ticket.code]).toEqual([201, undefined]);
    const data = ticket.data as { ticket: string; expiresAt: string };
    expect(typeof data.ticket).toBe("string");
    expect(data.expiresAt).toBe(new Date(panel.clock.at.getTime() + 60_000).toISOString());

    // Ativa não se exclui.
    expect(refusal(await send(deleteOrganization, "DELETE", { id }))).toEqual([409, "organization_not_suspended"]);

    expect(await send(suspend, "POST", { id })).toMatchObject({ status: 200, data: { status: "suspended" } });
    expect(await send(suspend, "POST", { id })).toMatchObject({ status: 200, data: { status: "already_suspended" } });
    expect(refusal(await send(issueTicket, "POST", { id, body: { email: "a@x.com", name: "A", role: "operator" } }))).toEqual([404, "organization_unavailable"]);

    // Religar sempre traz o token novo do CRM.
    expect(refusal(await send(reactivate, "DELETE", { id }))).toEqual([400, "invalid_json"]);
    expect(refusal(await send(reactivate, "DELETE", { id, body: {} }))).toEqual([400, "validation_error"]);
    expect(await send(reactivate, "DELETE", { id, body: { crmToken: "dsk_novo_token" } })).toMatchObject({ status: 200, data: { status: "active" } });
    expect(await connectorToken(id)).toBe("dsk_novo_token");
    expect(await organization(id)).toEqual({ suspended: false, deleting: false });

    await send(suspend, "POST", { id });
    expect(await send(deleteOrganization, "DELETE", { id })).toMatchObject({ status: 202, data: { status: "deleting" } });
    expect(await send(deleteOrganization, "DELETE", { id })).toMatchObject({ status: 202, data: { status: "deleting" } });
    expect(refusal(await send(reactivate, "DELETE", { id, body: { crmToken: "dsk_outro_token" } }))).toEqual([409, "organization_deleting"]);
    expect(await connectorToken(id)).toBe("dsk_novo_token");
    expect(await organization(id)).toEqual({ suspended: true, deleting: true });
  });

  it("creates once per externalId: 201 the first time, 200 with the same organization and the new token after", async () => {
    const externalId = `au-${randomUUID()}`;
    const body = (crmToken: string) => ({ name: "Empresa com id", crmUrl: "http://app:3000", crmToken, externalId });
    const first = await send(createOrganization, "POST", { body: body("dsk_primeiro_token") });
    expect([first.status, first.code]).toEqual([201, undefined]);
    const id = (first.data as { organizationId: string }).organizationId;
    expect(first.data).toEqual({ organizationId: id });

    const again = await send(createOrganization, "POST", { body: body("dsk_segundo_token") });
    expect([again.status, again.code, again.data]).toEqual([200, undefined, { organizationId: id }]);
    expect(await connectorToken(id)).toBe("dsk_segundo_token");

    // Em exclusão, a repetição é recusada: o serviço não ganha de volta uma empresa que está saindo.
    await send(suspend, "POST", { id });
    expect(await send(deleteOrganization, "DELETE", { id })).toMatchObject({ status: 202 });
    expect(refusal(await send(createOrganization, "POST", { body: body("dsk_terceiro_token") }))).toEqual([409, "organization_deleting"]);
    expect(await connectorToken(id)).toBe("dsk_segundo_token");
  });

  it("refuses bad input with 400, before writing anything", async () => {
    const bad = async (body: unknown): Promise<[number, string | undefined]> => refusal(await send(createOrganization, "POST", { body }));
    expect(await bad({ name: "X", crmUrl: "ftp://app", crmToken: "dsk_a_b_token" })).toEqual([400, "validation_error"]);
    expect(await bad({ name: "X", crmUrl: "não é url", crmToken: "dsk_a_b_token" })).toEqual([400, "validation_error"]);
    expect(await bad({ name: "X", crmUrl: "http://app:3000", crmToken: "curto" })).toEqual([400, "validation_error"]);
    expect(await bad({ name: "   ", crmUrl: "http://app:3000", crmToken: "dsk_a_b_token" })).toEqual([400, "validation_error"]);
    expect(await bad({ name: "X", crmUrl: "http://app:3000", crmToken: "dsk_a_b_token", extra: 1 })).toEqual([400, "validation_error"]);
    expect(await bad({ name: "X", crmUrl: "http://app:3000", crmToken: "dsk_a_b_token", externalId: "" })).toEqual([400, "validation_error"]);
    expect(await bad({ name: "X", crmUrl: "http://app:3000", crmToken: "dsk_a_b_token", externalId: "x".repeat(201) })).toEqual([400, "validation_error"]);
    expect(await bad({ name: "X", crmUrl: "http://app:3000", crmToken: "dsk_a_b_token", externalId: "a\u0000b" })).toEqual([400, "validation_error"]);
    expect(await bad({ name: "X", crmUrl: "http://app:3000", crmToken: "dsk_a_b_token", externalId: 42 })).toEqual([400, "validation_error"]);

    const id = await create("Entrada ruim");
    const ticket = async (body: unknown): Promise<[number, string | undefined]> => refusal(await send(issueTicket, "POST", { id, body }));
    expect(await ticket({ email: "a@x.com", name: "A", role: "owner" })).toEqual([400, "validation_error"]);
    expect(await ticket({ email: "não-é-email", name: "A", role: "admin" })).toEqual([400, "validation_error"]);
    expect(await ticket({ email: "a@x.com", name: "", role: "admin" })).toEqual([400, "validation_error"]);
    expect(await withSystem(panel.app, (q) => q.one<{ n: number }>("select count(*)::int as n from sso_tickets where organization_id = $1", [id]))).toEqual({ n: 0 });
  });

  it("answers 404 for an id that is not a UUID or does not exist, without touching the database", async () => {
    for (const id of ["not-a-uuid", "1; drop table organizations", UNKNOWN]) {
      expect(refusal(await send(suspend, "POST", { id }))).toEqual([404, "not_found"]);
      expect(refusal(await send(reactivate, "DELETE", { id, body: { crmToken: "dsk_novo_token" } }))).toEqual([404, "not_found"]);
      expect(refusal(await send(deleteOrganization, "DELETE", { id }))).toEqual([404, "not_found"]);
    }
    expect(refusal(await send(issueTicket, "POST", { id: "not-a-uuid", body: { email: "a@x.com", name: "A", role: "admin" } }))).toEqual([404, "not_found"]);
    // A que não existe responde como a suspensa: o serviço não distingue uma da outra.
    expect(refusal(await send(issueTicket, "POST", { id: UNKNOWN, body: { email: "a@x.com", name: "A", role: "admin" } }))).toEqual([404, "organization_unavailable"]);
  });

  it("asks to try again later while an update is open", async () => {
    const id = await create("Atualizando");
    await send(suspend, "POST", { id });
    await withOrg(panel.app, id, (q) => q.exec("insert into update_requests (organization_id, from_version, target_version) values ($1, '0.1.0', '0.2.0')", [id]));
    try {
      expect(refusal(await send(deleteOrganization, "DELETE", { id }))).toEqual([409, "update_request_open"]);
      expect(await organization(id)).toEqual({ suspended: true, deleting: false });
    } finally {
      await withOrg(panel.app, id, (q) => q.exec("delete from update_requests where organization_id = $1", [id]));
    }
  });

  it("keeps the founding organization out of reach, answering like one that does not exist", async () => {
    const id = await create("Fundadora de teste", "dsk_fundadora_token");
    await clearInstallationState(owner);
    await withSystem(panel.app, (q) => q.exec("insert into installation_settings (key, value) values ($1, to_jsonb($2::text))", [FOUNDING_ORGANIZATION_KEY, id]));
    try {
      expect(refusal(await send(suspend, "POST", { id }))).toEqual([404, "not_found"]);
      await withOrg(panel.app, id, (q) => q.exec("update organizations set suspended_at = $2 where id = $1", [id, panel.clock.at]));
      expect(refusal(await send(deleteOrganization, "DELETE", { id }))).toEqual([404, "not_found"]);
      expect(refusal(await send(reactivate, "DELETE", { id, body: { crmToken: "dsk_outro_token" } }))).toEqual([404, "not_found"]);
      expect(refusal(await send(issueTicket, "POST", { id, body: { email: `${randomUUID()}@x.com`, name: "A", role: "admin" } }))).toEqual([404, "organization_unavailable"]);
      expect(await organization(id)).toEqual({ suspended: true, deleting: false });
      expect(await connectorToken(id)).toBe("dsk_fundadora_token");
    } finally {
      await clearInstallationState(owner);
    }
  });
});
