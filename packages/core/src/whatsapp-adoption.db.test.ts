import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { openTestDbs } from "../test/helpers";
import { createServiceOrganization, suspendServiceOrganization } from "./service-organizations";
import { adoptWhatsAppSession, isAdoptedSession, organizationOfAdoptedSession, readWhatsAppAdoption, releaseWhatsAppSession } from "./whatsapp-adoption";
import { withOrg } from "./with-org";

// A sessão do WaCalls de outro sistema (o Atendimento Único) que a organização adota pelo nome.
const { app, owner } = openTestDbs();
const now = new Date("2001-05-01T12:00:00Z");
const key = randomBytes(32);

// As empresas criadas saem no fim: o banco é compartilhado e outros arquivos exigem que nenhuma
// empresa fique em exclusão. O nome adotado é único no banco, e o banco fica entre execuções: cada
// teste usa nomes com um sufixo desta execução.
const created: string[] = [];
const run = randomBytes(6).toString("hex");
const nome = (base: string): string => `${base}_${run}`;
afterAll(async () => {
  await owner.pool.query("delete from organizations where id = any($1::uuid[])", [created.splice(0)]);
  await app.close();
  await owner.close();
});

async function novaEmpresa(): Promise<string> {
  const { organizationId } = await createServiceOrganization(app, { name: "Empresa com WhatsApp", crmUrl: "http://app:3000", crmToken: "dsk_x_y" }, key, now);
  created.push(organizationId);
  return organizationId;
}
/** O agente escolhido no bloco "Ligação pelo WhatsApp", como a tela grava. */
async function escolherAgente(organizationId: string, { enabled }: { enabled: boolean }): Promise<string> {
  const agent = await owner.pool.query<{ id: string }>("insert into agents (organization_id, name, engine, enabled) values ($1, 'Recepção', 'simulated', $2) returning id", [organizationId, enabled]);
  const agentId = agent.rows[0]?.id;
  await owner.pool.query(
    "insert into whatsapp_call_sessions (organization_id, session_name, agent_id) values ($1, $2, $3) on conflict (organization_id) do update set agent_id = excluded.agent_id",
    [organizationId, `deskvoice_${organizationId}`, agentId],
  );
  return agentId ?? "";
}
async function empresaComAgente(): Promise<string> {
  const organizationId = await novaEmpresa();
  await escolherAgente(organizationId, { enabled: true });
  return organizationId;
}
const sessaoPropria = (organizationId: string, wacallsSessionId: string) =>
  owner.pool.query("update whatsapp_call_sessions set wacalls_session_id = $2, status = 'connected' where organization_id = $1", [organizationId, wacallsSessionId]);

describe("adoção de sessão do WaCalls", () => {
  it("sem agente escolhido, recusa", async () => {
    const org = await novaEmpresa();
    await expect(adoptWhatsAppSession(app, org, nome("org_aaaa"), now)).rejects.toThrow("whatsapp_agent_not_ready");
  });

  it("com agente desligado, recusa", async () => {
    const org = await novaEmpresa();
    await escolherAgente(org, { enabled: false });
    await expect(adoptWhatsAppSession(app, org, nome("org_aaaa"), now)).rejects.toThrow("whatsapp_agent_not_ready");
    expect((await readWhatsAppAdoption(app, org))?.adopted).toBe(false);
  });

  it("adota, é idempotente e troca o nome", async () => {
    const org = await empresaComAgente();
    expect(await adoptWhatsAppSession(app, org, nome("org_aaaa"), now)).toEqual({ status: "adopted", sessionName: nome("org_aaaa"), agentReady: true });
    expect(await adoptWhatsAppSession(app, org, nome("org_aaaa"), new Date(now.getTime() + 1000))).toMatchObject({ status: "adopted" });
    expect(await readWhatsAppAdoption(app, org)).toEqual({ adopted: true, sessionName: nome("org_aaaa"), adoptedAt: now, agentReady: true, agentName: "Recepção" });
    await adoptWhatsAppSession(app, org, nome("org_bbbb"), now);
    expect((await readWhatsAppAdoption(app, org))?.sessionName).toBe(nome("org_bbbb"));
    // O nome antigo ficou livre.
    expect(await organizationOfAdoptedSession(app, nome("org_aaaa"))).toBeNull();
  });

  it("o mesmo nome não serve a duas empresas", async () => {
    const a = await empresaComAgente();
    const b = await empresaComAgente();
    await adoptWhatsAppSession(app, a, nome("org_cccc"), now);
    await expect(adoptWhatsAppSession(app, b, nome("org_cccc"), now)).rejects.toThrow("session_adopted_elsewhere");
    expect((await readWhatsAppAdoption(app, b))?.adopted).toBe(false);
    expect(await organizationOfAdoptedSession(app, nome("org_cccc"))).toBe(a);
  });

  it("nome próprio da instalação ou fora da forma é recusado", async () => {
    const org = await empresaComAgente();
    for (const invalido of [
      "deskvoice_00000000-0000-4000-8000-000000000000",
      `DeskVoice_${org}`,
      `DESKVOICE_${org}`,
      "",
      "a b",
      "x".repeat(101),
      "org/../x",
    ]) {
      await expect(adoptWhatsAppSession(app, org, invalido, now)).rejects.toThrow("invalid_session_name");
    }
    // O banco também recusa, mesmo sem passar pela função.
    for (const proprio of ["deskvoice_x", "DeskVoice_x", "DESKVOICE_x"]) {
      await expect(owner.pool.query("insert into whatsapp_call_adoptions (organization_id, session_name, adopted_at) values ($1, $2, $3)", [org, proprio, now])).rejects.toThrow(/check/);
    }
  });

  it("empresa com sessão própria não adota", async () => {
    const org = await empresaComAgente();
    await sessaoPropria(org, "wc-1");
    await expect(adoptWhatsAppSession(app, org, nome("org_dddd"), now)).rejects.toThrow("own_whatsapp_session_exists");
  });

  it("suspensa: não adota, mas solta; e o motor não a acha", async () => {
    const org = await empresaComAgente();
    await adoptWhatsAppSession(app, org, nome("org_eeee"), now);
    await suspendServiceOrganization(app, org, now);
    expect(await organizationOfAdoptedSession(app, nome("org_eeee"))).toBeNull();
    expect(await releaseWhatsAppSession(app, org)).toBe("not_adopted");
    await expect(adoptWhatsAppSession(app, org, nome("org_eeee"), now)).rejects.toThrow("organization_unavailable");
  });

  it("suspensa à mão com a adoção: o motor não a acha, e o serviço ainda solta", async () => {
    const org = await empresaComAgente();
    await adoptWhatsAppSession(app, org, nome("org_eeef"), now);
    await owner.pool.query("update organizations set suspended_at = $2 where id = $1", [org, now]);
    expect(await organizationOfAdoptedSession(app, nome("org_eeef"))).toBeNull();
    expect((await readWhatsAppAdoption(app, org))?.adopted).toBe(true);
    expect(await releaseWhatsAppSession(app, org)).toBe("released");
  });

  it("o motor acha a empresa ativa pelo nome e nada mais", async () => {
    const org = await empresaComAgente();
    await adoptWhatsAppSession(app, org, nome("org_ffff"), now);
    expect(await organizationOfAdoptedSession(app, nome("org_ffff"))).toBe(org);
    expect(await organizationOfAdoptedSession(app, nome("org_zzzz"))).toBeNull();
    expect(await organizationOfAdoptedSession(app, `deskvoice_${org}`)).toBeNull();
  });

  it("a sessão adotada é reconhecida em qualquer estado da empresa, para nunca ser despareada", async () => {
    const org = await empresaComAgente();
    await adoptWhatsAppSession(app, org, nome("org_jjjj"), now);
    await owner.pool.query("update organizations set suspended_at = $2, deleting_at = $2 where id = $1", [org, now]);
    try {
      expect(await isAdoptedSession(app, nome("org_jjjj"))).toBe(true);
      expect(await isAdoptedSession(app, nome("org_kkkk"))).toBe(false);
      expect(await isAdoptedSession(app, `deskvoice_${org}`)).toBe(false);
    } finally {
      await owner.pool.query("update organizations set deleting_at = null where id = $1", [org]);
    }
  });

  it("isolamento: uma empresa não lê a adoção da outra por withOrg", async () => {
    const a = await empresaComAgente();
    const b = await empresaComAgente();
    await adoptWhatsAppSession(app, a, nome("org_gggg"), now);
    const visto = await withOrg(app, b, (q) => q.many("select session_name from whatsapp_call_adoptions"));
    expect(visto).toEqual([]);
  });

  it("solta e confere", async () => {
    const org = await empresaComAgente();
    await adoptWhatsAppSession(app, org, nome("org_hhhh"), now);
    expect(await releaseWhatsAppSession(app, org)).toBe("released");
    expect(await releaseWhatsAppSession(app, org)).toBe("not_adopted");
    expect(await readWhatsAppAdoption(app, org)).toEqual({ adopted: false, sessionName: null, adoptedAt: null, agentReady: true, agentName: "Recepção" });
  });

  it("empresa inexistente: read null, release not_found, adopt organization_unavailable", async () => {
    const id = "00000000-0000-4000-8000-000000000000";
    expect(await readWhatsAppAdoption(app, id)).toBeNull();
    expect(await releaseWhatsAppSession(app, id)).toBe("not_found");
    await expect(adoptWhatsAppSession(app, id, nome("org_iiii"), now)).rejects.toThrow("organization_unavailable");
  });
});
