import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { openTestDbs } from "../test/helpers";
import { FOUNDING_ORGANIZATION_KEY } from "./installation";
import { hashToken, verifyPassword } from "./password";
import { createServiceOrganization, suspendServiceOrganization } from "./service-organizations";
import { SSO_TICKET_SECONDS, consumeSsoTicket, issueSsoTicket } from "./sso-tickets";

// O passe de entrada única: o serviço integrado (o Atendimento Único) emite, o painel consome uma vez.
const { app, owner } = openTestDbs();

const now = new Date("2001-05-01T12:00:00Z");
const key = randomBytes(32);
const later = (ms: number) => new Date(now.getTime() + ms);
const email = (who: string) => `${who}-${randomUUID()}@exemplo.com`;

// As empresas criadas saem no fim: o banco é compartilhado e outros arquivos exigem que nenhuma fique em exclusão.
const created: string[] = [];
afterAll(async () => {
  await owner.pool.query("delete from organizations where id = any($1::uuid[])", [created.splice(0)]);
  await app.close();
  await owner.close();
});

const create = async () => {
  const { organizationId } = await createServiceOrganization(app, { name: "E", crmUrl: "http://app:3000", crmToken: "dsk_a_b" }, key, now);
  created.push(organizationId);
  return organizationId;
};
const ticketRow = async (ticket: string) =>
  (await owner.pool.query<{ token_hash: string; consumed_at: Date | null; expires_at: Date }>("select token_hash, consumed_at, expires_at from sso_tickets where token_hash = $1", [hashToken(ticket)]))
    .rows[0];
const membership = async (userId: string) =>
  (
    await owner.pool.query<{ organization_id: string; kind: string; name: string; role: string; email: string; disabled_at: Date | null; password_hash: string }>(
      "select u.organization_id, u.kind, u.name, u.role, u.email, u.disabled_at, a.password_hash from users u join accounts a on a.id = u.account_id where u.id = $1",
      [userId],
    )
  ).rows[0];

describe("passe de login", () => {
  it("vale uma vez e cria o vínculo da conta na empresa", async () => {
    const organizationId = await create();
    const ana = email("ana");
    const { ticket, expiresAt } = await issueSsoTicket(app, { organizationId, email: ana, name: "Ana", role: "admin" }, now);
    expect(expiresAt).toEqual(later(SSO_TICKET_SECONDS * 1000));
    // O banco guarda só o hash do passe.
    const row = await ticketRow(ticket);
    expect(row?.token_hash).not.toContain(ticket);
    expect(row?.consumed_at).toBeNull();

    const ok = await consumeSsoTicket(app, ticket, later(5_000));
    expect("userId" in ok && ok.organizationId).toBe(organizationId);
    if (!("userId" in ok)) throw new Error("unreachable");
    expect(await membership(ok.userId)).toMatchObject({ organization_id: organizationId, kind: "member", name: "Ana", role: "admin", email: ana, disabled_at: null });
    expect((await ticketRow(ticket))?.consumed_at).toEqual(later(5_000));

    expect(await consumeSsoTicket(app, ticket, later(6_000))).toEqual({ error: "used" });
  });

  it("a conta criada pelo passe não entra por senha", async () => {
    const organizationId = await create();
    const result = await consumeSsoTicket(app, (await issueSsoTicket(app, { organizationId, email: email("sem-senha"), name: "S", role: "operator" }, now)).ticket, now);
    if (!("userId" in result)) throw new Error("expected a user");
    const stored = (await membership(result.userId))?.password_hash ?? "";
    expect(stored).toMatch(/^sso:[0-9a-f]{32}$/);
    // Formato desconhecido: `verifyPassword` recusa qualquer senha, inclusive o próprio valor gravado.
    for (const attempt of [stored, stored.slice(4), "", "sso", "senha"]) expect(await verifyPassword(attempt, stored)).toBe(false);
  });

  it("vence em 60 segundos, e o vencido também queima", async () => {
    const organizationId = await create();
    const { ticket } = await issueSsoTicket(app, { organizationId, email: email("b"), name: "B", role: "admin" }, now);
    expect(await consumeSsoTicket(app, ticket, later(61_000))).toEqual({ error: "expired" });
    expect(await consumeSsoTicket(app, ticket, later(62_000))).toEqual({ error: "used" });

    const exact = await issueSsoTicket(app, { organizationId, email: email("b2"), name: "B", role: "admin" }, now);
    expect(await consumeSsoTicket(app, exact.ticket, later(SSO_TICKET_SECONDS * 1000))).toEqual({ error: "expired" });
  });

  it("passe inventado é inválido", async () => {
    expect(await consumeSsoTicket(app, "nao-existe", now)).toEqual({ error: "invalid" });
    expect(await consumeSsoTicket(app, "", now)).toEqual({ error: "invalid" });
  });

  it("empresa suspensa não entra, e a empresa com lápide também não", async () => {
    const organizationId = await create();
    const { ticket } = await issueSsoTicket(app, { organizationId, email: email("c"), name: "C", role: "admin" }, now);
    await suspendServiceOrganization(app, organizationId, now);
    expect(await consumeSsoTicket(app, ticket, now)).toEqual({ error: "organization_unavailable" });
    // O passe queimou: não volta a valer se a empresa for reativada.
    expect(await consumeSsoTicket(app, ticket, now)).toEqual({ error: "used" });
    // Emitir para a suspensa é recusado.
    await expect(issueSsoTicket(app, { organizationId, email: email("c2"), name: "C", role: "admin" }, now)).rejects.toThrow("organization_unavailable");

    const deleting = await create();
    const pending = await issueSsoTicket(app, { organizationId: deleting, email: email("c3"), name: "C", role: "admin" }, now);
    // A lápide à mão, sem acordar a rotina que termina a exclusão.
    await owner.pool.query("update organizations set deleting_at = $2 where id = $1", [deleting, now]);
    expect(await consumeSsoTicket(app, pending.ticket, now)).toEqual({ error: "organization_unavailable" });
    await expect(issueSsoTicket(app, { organizationId: deleting, email: email("c4"), name: "C", role: "admin" }, now)).rejects.toThrow("organization_unavailable");
  });

  it("empresa que não existe é recusada na emissão", async () => {
    await expect(issueSsoTicket(app, { organizationId: "00000000-0000-4000-8000-000000000000", email: email("x"), name: "X", role: "admin" }, now)).rejects.toThrow(
      "organization_unavailable",
    );
    await expect(issueSsoTicket(app, { organizationId: "nao-e-uuid", email: email("x"), name: "X", role: "admin" }, now)).rejects.toThrow("organization_unavailable");
  });

  it("recusa e-mail e nome vazios, e papel fora de admin e operator, sem gravar nada", async () => {
    const organizationId = await create();
    await expect(issueSsoTicket(app, { organizationId, email: "  ", name: "N", role: "admin" }, now)).rejects.toThrow("invalid_email");
    await expect(issueSsoTicket(app, { organizationId, email: email("n"), name: " ", role: "admin" }, now)).rejects.toThrow("invalid_name");
    await expect(issueSsoTicket(app, { organizationId, email: email("n"), name: "N", role: "owner" as "admin" }, now)).rejects.toThrow("invalid_role");
    expect((await owner.pool.query("select 1 from sso_tickets where organization_id = $1", [organizationId])).rowCount).toBe(0);
  });

  it("a fundadora fica fora do alcance do serviço: nem emite nem consome", async () => {
    const organizationId = await create();
    const { ticket } = await issueSsoTicket(app, { organizationId, email: email("f"), name: "F", role: "admin" }, now);
    const previous = (await owner.pool.query<{ value: unknown }>("select value from installation_settings where key = $1", [FOUNDING_ORGANIZATION_KEY])).rows[0];
    await owner.pool.query("insert into installation_settings (key, value) values ($1, to_jsonb($2::text)) on conflict (key) do update set value = excluded.value", [FOUNDING_ORGANIZATION_KEY, organizationId]);
    try {
      await expect(issueSsoTicket(app, { organizationId, email: email("f2"), name: "F", role: "admin" }, now)).rejects.toThrow("organization_unavailable");
      expect(await consumeSsoTicket(app, ticket, now)).toEqual({ error: "organization_unavailable" });
      expect((await owner.pool.query("select 1 from users where organization_id = $1", [organizationId])).rowCount).toBe(0);
    } finally {
      if (previous) await owner.pool.query("update installation_settings set value = $2 where key = $1", [FOUNDING_ORGANIZATION_KEY, JSON.stringify(previous.value)]);
      else await owner.pool.query("delete from installation_settings where key = $1", [FOUNDING_ORGANIZATION_KEY]);
    }
  });

  it("segundo acesso da mesma pessoa reaproveita a conta e atualiza o papel", async () => {
    const organizationId = await create();
    const d = email("d");
    const a = await consumeSsoTicket(app, (await issueSsoTicket(app, { organizationId, email: d, name: "D", role: "admin" }, now)).ticket, now);
    if (!("userId" in a)) throw new Error("expected a user");
    // Desativado no painel: o próximo passe do serviço reativa.
    await owner.pool.query("update users set disabled_at = $2 where id = $1", [a.userId, now]);
    const b = await consumeSsoTicket(app, (await issueSsoTicket(app, { organizationId, email: d.toUpperCase(), name: "Dora", role: "operator" }, now)).ticket, now);
    expect("userId" in a && "userId" in b && a.userId === b.userId).toBe(true);
    expect(await membership(a.userId)).toMatchObject({ role: "operator", name: "Dora", disabled_at: null });
    expect((await owner.pool.query("select 1 from accounts where email = $1", [d])).rowCount).toBe(1);
  });

  it("o vínculo de dono continua dono", async () => {
    const organizationId = await create();
    const o = email("o");
    const a = await consumeSsoTicket(app, (await issueSsoTicket(app, { organizationId, email: o, name: "O", role: "admin" }, now)).ticket, now);
    if (!("userId" in a)) throw new Error("expected a user");
    await owner.pool.query("update users set role = 'owner' where id = $1", [a.userId]);
    const b = await consumeSsoTicket(app, (await issueSsoTicket(app, { organizationId, email: o, name: "Otto", role: "operator" }, now)).ticket, now);
    expect(b).toEqual({ userId: a.userId, organizationId });
    expect(await membership(a.userId)).toMatchObject({ role: "owner", name: "Otto" });
  });

  it("a conta só do serviço, com vínculo em outra empresa do serviço, é reaproveitada", async () => {
    const first = await create();
    const second = await create();
    const e = email("e");
    const a = await consumeSsoTicket(app, (await issueSsoTicket(app, { organizationId: first, email: e, name: "E", role: "admin" }, now)).ticket, now);
    if (!("userId" in a)) throw new Error("expected a user");
    const b = await consumeSsoTicket(app, (await issueSsoTicket(app, { organizationId: second, email: e, name: "E", role: "operator" }, now)).ticket, now);
    if (!("userId" in b)) throw new Error("expected a user");
    expect(b.organizationId).toBe(second);
    expect(b.userId).not.toBe(a.userId);
    expect((await membership(b.userId))?.password_hash).toBe((await membership(a.userId))?.password_hash);
  });

  const refused = async (organizationId: string, who: string) => {
    const { ticket } = await issueSsoTicket(app, { organizationId, email: who, name: "R", role: "admin" }, now);
    expect(await consumeSsoTicket(app, ticket, now)).toEqual({ error: "account_unavailable" });
    // O passe queimou mesmo recusado.
    expect((await ticketRow(ticket))?.consumed_at).toEqual(now);
    expect(await consumeSsoTicket(app, ticket, now)).toEqual({ error: "used" });
    expect((await owner.pool.query("select 1 from users u join accounts a on a.id = u.account_id where u.organization_id = $1 and a.email = $2 and u.kind = 'member'", [organizationId, who])).rowCount).toBe(0);
  };

  it("a conta com senha não é reaproveitada: account_unavailable, e a senha não muda", async () => {
    const organizationId = await create();
    const e = email("senha");
    await owner.pool.query("insert into accounts (email, password_hash) values ($1, 'scrypt:mantida')", [e]);
    await refused(organizationId, e);
    expect((await owner.pool.query<{ password_hash: string }>("select password_hash from accounts where email = $1", [e])).rows[0]?.password_hash).toBe("scrypt:mantida");
  });

  it("a conta de quem administra a instalação não é reaproveitada, mesmo com hash sso", async () => {
    const organizationId = await create();
    const e = email("admin");
    await owner.pool.query("insert into accounts (email, password_hash, installation_admin_at) values ($1, 'sso:abc', $2)", [e, now]);
    await refused(organizationId, e);
  });

  it("a conta com vínculo na fundadora não é reaproveitada", async () => {
    const founding = await create();
    const organizationId = await create();
    const e = email("fundadora");
    const a = await consumeSsoTicket(app, (await issueSsoTicket(app, { organizationId: founding, email: e, name: "F", role: "admin" }, now)).ticket, now);
    if (!("userId" in a)) throw new Error("expected a user");
    const previous = (await owner.pool.query<{ value: unknown }>("select value from installation_settings where key = $1", [FOUNDING_ORGANIZATION_KEY])).rows[0];
    await owner.pool.query("insert into installation_settings (key, value) values ($1, to_jsonb($2::text)) on conflict (key) do update set value = excluded.value", [FOUNDING_ORGANIZATION_KEY, founding]);
    try {
      await refused(organizationId, e);
    } finally {
      if (previous) await owner.pool.query("update installation_settings set value = $2 where key = $1", [FOUNDING_ORGANIZATION_KEY, JSON.stringify(previous.value)]);
      else await owner.pool.query("delete from installation_settings where key = $1", [FOUNDING_ORGANIZATION_KEY]);
    }
  });

  it("a conta que está na empresa por acesso de suporte: account_unavailable, e o vínculo de suporte fica como estava", async () => {
    const organizationId = await create();
    const e = email("suporte");
    const account = (await owner.pool.query<{ id: string }>("insert into accounts (email, password_hash) values ($1, 'sso:abc') returning id", [e])).rows[0]?.id;
    await owner.pool.query("insert into users (organization_id, account_id, kind, email, name, role) values ($1, $2, 'support', $3, 'Suporte', 'admin')", [organizationId, account, e]);
    await refused(organizationId, e);
    expect((await owner.pool.query("select kind, name from users where organization_id = $1 and account_id = $2", [organizationId, account])).rows).toEqual([{ kind: "support", name: "Suporte" }]);
  });
});
