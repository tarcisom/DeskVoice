// A rota `service/organizations/[id]/whatsapp-adoption`: o serviço integrado (o Atendimento Único)
// pede que a organização adote, pelo nome, a sessão do WaCalls que ele pareou, e a solta. Contrato C1
// de `docs/plans/2026-12-20-whatsapp-adotado.md`.
import { randomBytes } from "node:crypto";
import { withOrg, withSystem } from "@deskvoice/core";
import { afterAll, describe, expect, it } from "vitest";
import { SERVICE_TOKEN, call, createUser, startPanel, type Result } from "../../../../../test/kit";
import { POST as suspend } from "./organizations/[id]/suspension/route";
import { DELETE as release, GET as read, PUT as adopt } from "./organizations/[id]/whatsapp-adoption/route";
import { POST as createOrganization } from "./organizations/route";

const panel = startPanel();
const created: string[] = [];
afterAll(async () => {
  await withSystem(panel.app, (q) => q.exec("delete from organizations where id = any($1::uuid[])", [created.splice(0)]));
  await panel.close();
});

type Handler = Parameters<typeof call>[0];
const AUTH = { authorization: `Bearer ${SERVICE_TOKEN}` };
const UNKNOWN = "00000000-0000-4000-8000-000000000000";
// O nome adotado é único no banco, e o banco fica entre execuções.
const run = randomBytes(6).toString("hex");
const nome = (base: string): string => `${base}_${run}`;

const send = (handler: Handler, method: string, options: { id: string; body?: unknown; headers?: Record<string, string>; cookie?: string }): Promise<Result> =>
  call(handler, {
    method,
    headers: options.headers ?? AUTH,
    params: { id: options.id },
    // Só o PUT tem corpo: um `Request` GET com corpo nem chega a existir.
    ...(options.body !== undefined && method === "PUT" && { body: options.body }),
    ...(options.cookie !== undefined && { cookie: options.cookie }),
  });
const refusal = (result: Result): [number, string | undefined] => [result.status, result.code];

async function create(): Promise<string> {
  const result = await call(createOrganization, { method: "POST", headers: AUTH, body: { name: "Empresa com WhatsApp", crmUrl: "http://app:3000", crmToken: "dsk_a_b_token" } });
  expect(result.status).toBe(201);
  const id = (result.data as { organizationId: string }).organizationId;
  created.push(id);
  return id;
}
/** O agente escolhido no bloco "Ligação pelo WhatsApp", como a tela grava. */
const chooseAgent = (id: string) =>
  withOrg(panel.app, id, async (q) => {
    const agent = await q.one<{ id: string }>("insert into agents (organization_id, name, engine) values ($1, 'Recepção', 'simulated') returning id", [id]);
    await q.exec("insert into whatsapp_call_sessions (organization_id, session_name, agent_id) values ($1, $2, $3)", [id, `deskvoice_${id}`, agent?.id]);
  });

describe("the WhatsApp adoption service route", () => {
  it("refuses without the right token", async () => {
    for (const [handler, method] of [[read, "GET"], [adopt, "PUT"], [release, "DELETE"]] as const) {
      expect(refusal(await send(handler, method, { id: UNKNOWN, headers: {}, body: { sessionName: "org_x" } }))).toEqual([401, "unauthenticated"]);
    }
  });

  it("adopts, reads, refuses a second organization and releases", async () => {
    const id = await create();
    expect(await send(read, "GET", { id })).toMatchObject({ status: 200, data: { adopted: false, sessionName: null, adoptedAt: null, agentReady: false, agentName: null } });
    // Sem agente escolhido: recusa.
    expect(refusal(await send(adopt, "PUT", { id, body: { sessionName: nome("org_x") } }))).toEqual([409, "whatsapp_agent_not_ready"]);

    await chooseAgent(id);
    const adopted = await send(adopt, "PUT", { id, body: { sessionName: nome("org_x") } });
    expect([adopted.status, adopted.data]).toEqual([200, { status: "adopted", sessionName: nome("org_x"), agentReady: true }]);
    // Idempotente.
    expect(await send(adopt, "PUT", { id, body: { sessionName: nome("org_x") } })).toMatchObject({ status: 200, data: { status: "adopted" } });
    expect(await send(read, "GET", { id })).toMatchObject({
      status: 200,
      data: { adopted: true, sessionName: nome("org_x"), adoptedAt: panel.clock.at.toISOString(), agentReady: true, agentName: "Recepção" },
    });

    const other = await create();
    await chooseAgent(other);
    expect(refusal(await send(adopt, "PUT", { id: other, body: { sessionName: nome("org_x") } }))).toEqual([409, "session_adopted_elsewhere"]);

    expect(await send(release, "DELETE", { id })).toMatchObject({ status: 200, data: { status: "released" } });
    expect(await send(release, "DELETE", { id })).toMatchObject({ status: 200, data: { status: "not_adopted" } });
  });

  it("refuses bad names and bodies with 400", async () => {
    const id = await create();
    await chooseAgent(id);
    expect(refusal(await send(adopt, "PUT", { id, body: { sessionName: "deskvoice_00000000-0000-4000-8000-000000000000" } }))).toEqual([400, "invalid_session_name"]);
    expect(refusal(await send(adopt, "PUT", { id, body: { sessionName: "a b" } }))).toEqual([400, "invalid_session_name"]);
    expect(refusal(await send(adopt, "PUT", { id, body: { sessionName: nome("org_y"), extra: 1 } }))).toEqual([400, "validation_error"]);
    expect(refusal(await send(adopt, "PUT", { id, body: {} }))).toEqual([400, "validation_error"]);
  });

  it("refuses an organization with its own paired session", async () => {
    const id = await create();
    await chooseAgent(id);
    await withOrg(panel.app, id, (q) => q.exec("update whatsapp_call_sessions set wacalls_session_id = 'wc-1', status = 'connected'"));
    expect(refusal(await send(adopt, "PUT", { id, body: { sessionName: nome("org_z") } }))).toEqual([409, "own_whatsapp_session_exists"]);
  });

  it("a suspended organization does not adopt, but still answers GET and DELETE", async () => {
    const id = await create();
    await chooseAgent(id);
    await send(adopt, "PUT", { id, body: { sessionName: nome("org_s") } });
    expect((await call(suspend, { method: "POST", headers: AUTH, params: { id } })).status).toBe(200);
    expect(await send(read, "GET", { id })).toMatchObject({ status: 200, data: { adopted: false } });
    expect(await send(release, "DELETE", { id })).toMatchObject({ status: 200, data: { status: "not_adopted" } });
    expect(refusal(await send(adopt, "PUT", { id, body: { sessionName: nome("org_s") } }))).toEqual([404, "organization_unavailable"]);
  });

  it("answers 404 for an unknown id, and for a non-UUID id without touching the database", async () => {
    expect(refusal(await send(read, "GET", { id: UNKNOWN }))).toEqual([404, "organization_unavailable"]);
    expect(refusal(await send(adopt, "PUT", { id: UNKNOWN, body: { sessionName: nome("org_u") } }))).toEqual([404, "organization_unavailable"]);
    expect(refusal(await send(release, "DELETE", { id: UNKNOWN }))).toEqual([404, "organization_unavailable"]);
    for (const [handler, method] of [[read, "GET"], [adopt, "PUT"], [release, "DELETE"]] as const) {
      expect((await send(handler, method, { id: "not-a-uuid", body: { sessionName: "org_x" } })).status).toBe(404);
    }
  });

  it("refuses a team session cookie without the token", async () => {
    const id = await create();
    const member = await createUser(panel.app, id, "admin");
    expect(refusal(await send(adopt, "PUT", { id, headers: {}, cookie: member.cookie, body: { sessionName: nome("org_c") } }))).toEqual([401, "unauthenticated"]);
  });
});
