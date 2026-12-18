// A entrada por passe: o navegador chega com `?ticket=` e sai com a sessão e um 303, ou com um 303
// para o login e sem cookie.
import { createServiceOrganization, issueSsoTicket, withSystem } from "@deskvoice/core";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { SECRET_KEY, startPanel } from "../../../../test/kit";
import { SESSION_COOKIE, findSession, readCookie } from "../../../server/context";
import { GET as enter } from "./auth/sso/route";

const panel = startPanel();
afterAll(() => panel.close());
afterEach(() => {
  vi.unstubAllEnvs();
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
