// A entrada por passe: o navegador chega com `?ticket=` e sai com a sessão e um 303, ou com um 303
// para o login e sem cookie.
import { addMembership, createServiceOrganization, hashToken, issueSsoTicket, switchOrganization as switchCore, withSystem } from "@deskvoice/core";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { NOW, SECRET_KEY, call, createOrganization, createUser, startPanel } from "../../../../test/kit";
import { SESSION_COOKIE, SSO_SESSION_HOURS, findSession, readCookie } from "../../../server/context";
import { GET as listOrganizations } from "./auth/organizations/route";
import { POST as switchOrganization } from "./auth/switch/route";
import { GET as enter } from "./auth/sso/route";

const panel = startPanel();
afterAll(() => panel.close());
afterEach(() => {
  vi.unstubAllEnvs();
  panel.clock.at = NOW;
});

const create = async (): Promise<string> =>
  (await createServiceOrganization(panel.app, { name: "Empresa do AU", crmUrl: "http://app:3000", crmToken: "dsk_a_b" }, SECRET_KEY, panel.clock.at)).organizationId;
const issue = async (organizationId: string, email = `ana-${crypto.randomUUID()}@exemplo.com`, now = panel.clock.at): Promise<{ ticket: string; email: string }> => ({
  ticket: (await issueSsoTicket(panel.app, { organizationId, email, name: "Ana", role: "admin" }, now)).ticket,
  email,
});
const open = (ticket: string | null): Promise<Response> => enter(new Request(`https://panel.test/api/v1/auth/sso${ticket === null ? "" : `?ticket=${encodeURIComponent(ticket)}`}`));
const refusal = (res: Response): [number, string | null, string | null] => [res.status, res.headers.get("location"), res.headers.get("set-cookie")];

describe("GET /api/v1/auth/sso", () => {
  it("opens a session, remembers the organization and redirects to the calls", async () => {
    const organizationId = await create();
    const { ticket, email } = await issue(organizationId);
    const res = await open(ticket);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toMatch(/\/calls$/);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(/^dv_session=/);
    expect(cookie).toContain("HttpOnly");
    expect(res.headers.get("location")).not.toContain(ticket);

    // A sessão vale: é do vínculo da pessoa na organização do passe.
    const session = await findSession(panel.deps, readCookie(new Request("https://panel.test", { headers: { cookie: cookie.split(";")[0] ?? "" } }), SESSION_COOKIE));
    expect(session).toMatchObject({ organizationId, email, role: "admin", name: "Ana", support: false });
    const account = await withSystem(panel.app, (q) => q.one<{ last: string | null }>("select last_organization_id as last from accounts where email = $1", [email]));
    expect(account?.last).toBe(organizationId);
  });

  it("sends a used ticket back to the login, without a cookie", async () => {
    const { ticket } = await issue(await create());
    expect((await open(ticket)).status).toBe(303);
    expect(refusal(await open(ticket))).toEqual([303, "/login?sso=used", null]);
  });

  it("sends an expired, unknown, empty or missing ticket back to the login, without a cookie", async () => {
    const organizationId = await create();
    const old = await issue(organizationId, undefined, new Date(panel.clock.at.getTime() - 120_000));
    expect(refusal(await open(old.ticket))).toEqual([303, "/login?sso=expired", null]);
    expect(refusal(await open("nao-existe"))).toEqual([303, "/login?sso=invalid", null]);
    expect(refusal(await open(""))).toEqual([303, "/login?sso=invalid", null]);
    expect(refusal(await open(null))).toEqual([303, "/login?sso=invalid", null]);
    expect(refusal(await open("x".repeat(500)))).toEqual([303, "/login?sso=invalid", null]);
  });

  it("refuses the organization that was suspended after the ticket was issued", async () => {
    const organizationId = await create();
    const { ticket } = await issue(organizationId);
    await withSystem(panel.app, (q) => q.exec("update organizations set suspended_at = $2 where id = $1", [organizationId, panel.clock.at]));
    expect(refusal(await open(ticket))).toEqual([303, "/login?sso=organization_unavailable", null]);
  });

  it("does not reveal that the account cannot be reused", async () => {
    const organizationId = await create();
    const email = `senha-${crypto.randomUUID()}@exemplo.com`;
    await withSystem(panel.app, (q) => q.exec("insert into accounts (email, password_hash) values ($1, 'scrypt:x')", [email]));
    const { ticket } = await issue(organizationId, email);
    expect(refusal(await open(ticket))).toEqual([303, "/login?sso=organization_unavailable", null]);
  });

  it("under a base path, both the session and the refusal stay inside it", async () => {
    vi.stubEnv("NEXT_PUBLIC_PANEL_BASE_PATH", "/voz");
    const { ticket } = await issue(await create());
    const res = await open(ticket);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/voz/calls");
    // O cookie vale só no caminho do painel: o resto do site que o embute não o recebe.
    expect(res.headers.get("set-cookie")).toContain("; Path=/voz;");
    expect(refusal(await open(ticket))).toEqual([303, "/voz/login?sso=used", null]);
    expect(refusal(await open(null))).toEqual([303, "/voz/login?sso=invalid", null]);
  });

  it("without a base path, the cookie stays on the whole site, as before", async () => {
    const res = await open((await issue(await create())).ticket);
    expect(res.headers.get("location")).toBe("/calls");
    expect(res.headers.get("set-cookie")).toContain("; Path=/;");
  });
});

// Quem o serviço integrado remove ou rebaixa tem de ficar de fora no próximo acesso: a sessão de passe
// é curta e não sai da organização do passe.
describe("a session opened by a ticket", () => {
  const HOUR = 3_600_000;
  const cookieOf = (res: Response): string => (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const sessionOf = (cookie: string) => findSession(panel.deps, readCookie(new Request("https://panel.test", { headers: { cookie } }), SESSION_COOKIE));
  const enterAs = async (organizationId: string, email: string): Promise<string> => cookieOf(await open((await issue(organizationId, email)).ticket));

  it(`lasts ${SSO_SESSION_HOURS} hours from the entry, with no renewal`, async () => {
    expect(SSO_SESSION_HOURS).toBe(8);
    const res = await open((await issue(await create())).ticket);
    expect(res.headers.get("set-cookie")).toContain(`; Max-Age=${SSO_SESSION_HOURS * 3600};`);
    const cookie = cookieOf(res);
    const token = cookie.slice(`${SESSION_COOKIE}=`.length);
    const row = await withSystem(panel.app, (q) => q.one<{ expiresAt: Date }>(`select expires_at as "expiresAt" from sessions where token_hash = $1`, [hashToken(token)]));
    expect(row?.expiresAt.getTime()).toBe(NOW.getTime() + SSO_SESSION_HOURS * HOUR);

    // Usar a sessão não a estende: ela vale até a oitava hora e acaba nela.
    panel.clock.at = new Date(NOW.getTime() + SSO_SESSION_HOURS * HOUR - 1000);
    expect(await sessionOf(cookie)).toMatchObject({ sso: true });
    panel.clock.at = new Date(NOW.getTime() + SSO_SESSION_HOURS * HOUR);
    expect(await sessionOf(cookie)).toBeNull();
  });

  it("does not accept a ticket account's session that outlives the ticket limit", async () => {
    // A sessão aberta antes do prazo curto (30 dias) não vale: a pessoa volta pelo serviço.
    const organizationId = await create();
    const email = `antiga-${crypto.randomUUID()}@exemplo.com`;
    await enterAs(organizationId, email);
    const token = crypto.randomUUID();
    await withSystem(panel.app, (q) =>
      q.exec(
        "insert into sessions (organization_id, user_id, account_id, token_hash, expires_at) select organization_id, id, account_id, $3, $4 from users where organization_id = $1 and email = $2",
        [organizationId, email, hashToken(token), new Date(NOW.getTime() + 30 * 24 * HOUR)],
      ),
    );
    expect(await sessionOf(`${SESSION_COOKIE}=${token}`)).toBeNull();
  });

  it("cannot switch to another organization of the same account, and the selector lists only its own", async () => {
    const a = await create();
    const b = await create();
    const email = `duas-${crypto.randomUUID()}@exemplo.com`;
    const inA = await enterAs(a, email);
    const inB = await enterAs(b, email);

    const refused = await call(switchOrganization, { method: "POST", cookie: inB, body: { organizationId: a } });
    expect([refused.status, refused.code]).toEqual([403, "sso_session_forbidden"]);
    expect(await sessionOf(inB)).toMatchObject({ organizationId: b });
    expect((await call(listOrganizations, { cookie: inB })).data).toEqual([{ organizationId: b, organizationName: "Empresa do AU", current: true }]);
    expect((await call(listOrganizations, { cookie: inA })).data).toEqual([{ organizationId: a, organizationName: "Empresa do AU", current: true }]);

    // O núcleo também recusa, para quem o chamar por outro caminho.
    const session = await sessionOf(inB);
    const account = await withSystem(panel.app, (q) => q.one<{ id: string }>("select id from accounts where email = $1", [email]));
    expect(await switchCore(panel.app, session?.id ?? "", account?.id ?? "", a)).toBe(false);
    expect(await sessionOf(inB)).toMatchObject({ organizationId: b });
  });

  it("leaves the password login session as before: 30 days, switch and full list", async () => {
    const a = await createOrganization(panel.app, "sso comum A");
    const b = await createOrganization(panel.app, "sso comum B");
    const person = await createUser(panel.app, a, "owner");
    await withSystem(panel.app, async (q) => {
      const account = await q.one<{ id: string }>("select id from accounts where email = $1", [person.email]);
      await addMembership(q, { organizationId: b, accountId: account?.id ?? "", name: "Vínculo B", role: "admin" });
    });
    panel.clock.at = new Date(NOW.getTime() + 29 * 24 * HOUR);
    expect(await sessionOf(person.cookie)).toMatchObject({ sso: false, organizationId: a });
    expect(((await call(listOrganizations, { cookie: person.cookie })).data as unknown[]).length).toBe(2);
    expect((await call(switchOrganization, { method: "POST", cookie: person.cookie, body: { organizationId: b } })).status).toBe(200);
    expect(await sessionOf(person.cookie)).toMatchObject({ organizationId: b });
  });
});
