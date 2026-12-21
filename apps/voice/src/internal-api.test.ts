import { afterEach, describe, expect, it } from "vitest";
import { startInternalApi, type InternalApiHandlers } from "./internal-api";

const ORG = "0a000000-0000-4000-8000-000000000001";
const AGENT = "0b000000-0000-4000-8000-000000000002";
let close: (() => Promise<void>) | undefined;

afterEach(async () => {
  await close?.();
  close = undefined;
});

async function api(token: string | undefined, overrides: Partial<InternalApiHandlers> = {}) {
  const calls: Array<[string, unknown]> = [];
  const handlers: InternalApiHandlers = {
    health: async () => ({ asterisk: { status: "fail", detail: "Asterisk is not reachable." }, web: { status: "ok", detail: "Listening." }, trunks: [{ id: "t1", status: "ok", detail: "The provider answers." }] }),
    applyTrunks: async (input) => (calls.push(["applyTrunks", input]), { applied: true }),
    outbound: async (input) => (calls.push(["outbound", input]), { callId: "call-1" }),
    simulate: async (input) => (calls.push(["simulate", input]), { callId: "call-2" }),
    web: async (input) => (calls.push(["web", input]), { callId: "call-3", token: "tok", expiresInSeconds: 60 }),
    stopRecording: async (input) => (calls.push(["stopRecording", input]), { recording: "stopped" }),
    runAgentTest: async (input) => (calls.push(["runAgentTest", input]), { runId: "run-1" }),
    agentTestState: async (input) => (calls.push(["agentTestState", input]), { textMode: true, configHash: "abc" }),
    whatsappCalls: {
      state: async (input) => (calls.push(["whatsappCalls.state", input]), { session: null }),
      connect: async (input) => (calls.push(["whatsappCalls.connect", input]), { code: "wacalls_unreachable", message: "down" }),
      disconnect: async (input) => (calls.push(["whatsappCalls.disconnect", input]), { session: null }),
    },
    attendants: {
      claim: async (input) => (calls.push(["attendants.claim", input]), { ticket: "tk", expiresInSeconds: 60 }),
      hangup: async (input) => (calls.push(["attendants.hangup", input]), { ok: true as const }),
      state: async (input) => (calls.push(["attendants.state", input]), { callId: input.callId, status: "connected" as const, claimedBy: "u-1", endedReason: null }),
    },
    ...overrides,
  };
  const server = await startInternalApi({ port: 0, host: "127.0.0.1", token, handlers });
  close = server.close;
  const request = async (method: string, path: string, options: { token?: string; body?: unknown; raw?: string } = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
      method,
      headers: { "content-type": "application/json", ...(options.token !== undefined && { "x-internal-token": options.token }) },
      body: options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body)),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  return { request, calls };
}

describe("API interna", { timeout: 60_000 }, () => {
  it("sem token na requisição ou com token errado, recusa e não executa nada", async () => {
    const { request, calls } = await api("segredo-interno");
    const body = { organizationId: ORG, agentId: AGENT };
    expect(await request("POST", "/calls/simulate", { body })).toEqual({ status: 401, body: { code: "unauthorized", message: expect.any(String) } });
    for (const wrong of ["", "segredo-intern", "segredo-internoo", "SEGREDO-INTERNO", "x".repeat(4000)]) {
      expect((await request("POST", "/calls/simulate", { token: wrong, body })).status).toBe(401);
      expect((await request("POST", "/calls/outbound", { token: wrong, body: { ...body, toE164: "+5531999998888" } })).status).toBe(401);
      expect((await request("POST", "/trunks/apply", { token: wrong, body: { organizationId: ORG } })).status).toBe(401);
    }
    expect(calls).toEqual([]);
  });

  it("sem INTERNAL_TOKEN configurado recusa tudo, menos a saúde", async () => {
    for (const unset of [undefined, ""]) {
      const { request, calls } = await api(unset);
      expect(await request("POST", "/calls/simulate", { token: "", body: { organizationId: ORG, agentId: AGENT } })).toEqual({ status: 503, body: { code: "internal_token_missing", message: expect.any(String) } });
      expect((await request("POST", "/trunks/apply", { token: "qualquer", body: { organizationId: ORG } })).status).toBe(503);
      expect((await request("GET", "/health")).status).toBe(200);
      expect(calls).toEqual([]);
      await close?.();
    }
  });

  it("a saúde responde sem token, com o Asterisk e cada tronco separados", async () => {
    const { request } = await api("segredo-interno");
    expect(await request("GET", "/health")).toEqual({
      status: 200,
      body: { asterisk: { status: "fail", detail: "Asterisk is not reachable." }, web: { status: "ok", detail: "Listening." }, trunks: [{ id: "t1", status: "ok", detail: "The provider answers." }] },
    });
  });

  it("corpo inválido volta 400 dizendo o campo, sem executar", async () => {
    const { request, calls } = await api("segredo-interno");
    const token = "segredo-interno";
    const bad: Array<[string, { body?: unknown; raw?: string }]> = [
      ["/calls/simulate", { raw: "{ isto não é json" }],
      ["/calls/simulate", { body: { organizationId: ORG } }],
      ["/calls/simulate", { body: { organizationId: "não-é-uuid", agentId: AGENT } }],
      ["/calls/simulate", { body: { organizationId: ORG, agentId: AGENT, extra: true } }],
      ["/calls/simulate", { body: [ORG, AGENT] }],
      ["/calls/outbound", { body: { organizationId: ORG, agentId: AGENT } }],
      ["/calls/outbound", { body: { organizationId: ORG, agentId: AGENT, toE164: 5531 } }],
      ["/trunks/apply", { body: {} }],
      ["/trunks/apply", { raw: "" }],
    ];
    for (const [path, options] of bad) {
      const response = await request("POST", path, { token, ...options });
      expect(response, `${path} ${JSON.stringify(options)}`).toEqual({ status: 400, body: { code: "invalid_body", message: expect.any(String) } });
    }
    expect((await request("POST", "/calls/simulate", { token, body: { organizationId: ORG } })).body.message).toContain("agentId");
    expect((await request("POST", "/calls/simulate", { token, raw: JSON.stringify({ organizationId: ORG, agentId: AGENT, pad: "x".repeat(70_000) }) })).status).toBe(413);
    expect(calls).toEqual([]);
  });

  it("com token e corpo certos, chama o handler e devolve o que ele devolveu", async () => {
    const { request, calls } = await api("segredo-interno");
    const token = "segredo-interno";
    expect(await request("POST", "/calls/simulate", { token, body: { organizationId: ORG, agentId: AGENT } })).toEqual({ status: 200, body: { callId: "call-2" } });
    expect(await request("POST", "/calls/outbound", { token, body: { organizationId: ORG, agentId: AGENT, toE164: "+5531999998888" } })).toEqual({ status: 200, body: { callId: "call-1" } });
    expect(await request("POST", "/trunks/apply", { token, body: { organizationId: ORG } })).toEqual({ status: 200, body: { applied: true } });
    expect(calls).toEqual([
      ["simulate", { organizationId: ORG, agentId: AGENT }],
      ["outbound", { organizationId: ORG, agentId: AGENT, toE164: "+5531999998888", mode: "ai" }],
      ["applyTrunks", { organizationId: ORG }],
    ]);
  });

  it("recusa do handler vira 409 com código e mensagem; rota desconhecida 404; falha interna 500 sem vazar o erro", async () => {
    const { request } = await api("segredo-interno", {
      outbound: async () => ({ code: "outside_window", message: "Outbound calls are allowed from 09:00 to 20:00." }),
      simulate: async () => {
        throw new Error("connect ECONNREFUSED 10.0.0.7:5432");
      },
    });
    const token = "segredo-interno";
    expect(await request("POST", "/calls/outbound", { token, body: { organizationId: ORG, agentId: AGENT, toE164: "+5531999998888" } })).toEqual({
      status: 409,
      body: { code: "outside_window", message: "Outbound calls are allowed from 09:00 to 20:00." },
    });
    expect((await request("GET", "/calls/simulate", { token })).status).toBe(404);
    const failed = await request("POST", "/calls/simulate", { token, body: { organizationId: ORG, agentId: AGENT } });
    expect(failed.status).toBe(500);
    expect(JSON.stringify(failed.body)).not.toMatch(/ECONNREFUSED|10\.0\.0\.7/);
  });

  it("POST /calls/web: exige o token interno, valida o corpo, devolve o token da chamada e repassa a recusa como 409", async () => {
    const USER = "0c000000-0000-4000-8000-000000000003";
    const body = { organizationId: ORG, agentId: AGENT, userId: USER };
    const { request, calls } = await api("segredo-interno");
    expect((await request("POST", "/calls/web", { body })).status).toBe(401);
    expect((await request("POST", "/calls/web", { token: "errado", body })).status).toBe(401);
    for (const bad of [{ organizationId: ORG, agentId: AGENT }, { ...body, userId: "eu" }, { ...body, extra: 1 }]) {
      expect((await request("POST", "/calls/web", { token: "segredo-interno", body: bad })).status).toBe(400);
    }
    expect(calls).toEqual([]);
    expect(await request("POST", "/calls/web", { token: "segredo-interno", body })).toEqual({ status: 200, body: { callId: "call-3", token: "tok", expiresInSeconds: 60 } });
    expect(calls).toEqual([["web", body]]);
    await close?.();

    const refusing = await api("segredo-interno", { web: async () => ({ code: "engine_simulated", message: "Change the agent's voice engine." }) });
    expect(await refusing.request("POST", "/calls/web", { token: "segredo-interno", body })).toEqual({ status: 409, body: { code: "engine_simulated", message: "Change the agent's voice engine." } });
  });

  it("POST /calls/recording/stop: exige o token, valida o corpo, devolve o que a chamada respondeu e repassa a recusa como 409", async () => {
    const CALL = "0d000000-0000-4000-8000-000000000004";
    const USER = "0c000000-0000-4000-8000-000000000003";
    const body = { organizationId: ORG, callId: CALL, userId: USER, reason: "Pediu para não gravar" };
    const { request, calls } = await api("segredo-interno");
    expect((await request("POST", "/calls/recording/stop", { body })).status).toBe(401);
    for (const bad of [{ organizationId: ORG, callId: CALL, userId: USER }, { ...body, callId: "x" }, { ...body, reason: "x".repeat(301) }, { ...body, extra: 1 }]) {
      expect((await request("POST", "/calls/recording/stop", { token: "segredo-interno", body: bad })).status).toBe(400);
    }
    expect(calls).toEqual([]);
    expect(await request("POST", "/calls/recording/stop", { token: "segredo-interno", body: { ...body, reason: null } })).toEqual({ status: 200, body: { recording: "stopped" } });
    expect(calls).toEqual([["stopRecording", { ...body, reason: null }]]);
    await close?.();

    const ended = await api("segredo-interno", { stopRecording: async () => ({ code: "call_not_live", message: "This call is not in progress in the voice process." }) });
    expect(await ended.request("POST", "/calls/recording/stop", { token: "segredo-interno", body })).toEqual({ status: 409, body: { code: "call_not_live", message: expect.any(String) } });
  });

  it("POST /agent-tests/run: com token, passa o pedido e devolve a rodada; recusa vira 409; corpo fora da forma, 400", async () => {
    const TEST = "0c000000-0000-4000-8000-000000000003";
    const { request, calls } = await api("segredo-interno");
    const body = { organizationId: ORG, testId: TEST, requestedBy: null };
    expect((await request("POST", "/agent-tests/run", { body })).status).toBe(401);
    expect(await request("POST", "/agent-tests/run", { token: "segredo-interno", body })).toEqual({ status: 200, body: { runId: "run-1" } });
    expect(calls).toEqual([["runAgentTest", body]]);
    for (const wrong of [{ organizationId: ORG, testId: TEST }, { ...body, testId: "nao-e-uuid" }, { ...body, extra: 1 }]) {
      expect((await request("POST", "/agent-tests/run", { token: "segredo-interno", body: wrong })).status).toBe(400);
    }
    expect(calls).toHaveLength(1);
    await close?.();

    const busy = await api("segredo-interno", { runAgentTest: async () => ({ code: "test_run_busy", message: "busy" }) });
    expect(await busy.request("POST", "/agent-tests/run", { token: "segredo-interno", body })).toEqual({ status: 409, body: { code: "test_run_busy", message: "busy" } });
  });

  it("POST /agent-tests/state: com token, devolve o estado do agente; recusa vira 409; corpo fora da forma, 400", async () => {
    const { request, calls } = await api("segredo-interno");
    const body = { organizationId: ORG, agentId: AGENT };
    expect((await request("POST", "/agent-tests/state", { body })).status).toBe(401);
    expect(await request("POST", "/agent-tests/state", { token: "segredo-interno", body })).toEqual({ status: 200, body: { textMode: true, configHash: "abc" } });
    expect(calls).toEqual([["agentTestState", body]]);
    for (const wrong of [{ organizationId: ORG }, { ...body, agentId: "nao-e-uuid" }, { ...body, extra: 1 }]) {
      expect((await request("POST", "/agent-tests/state", { token: "segredo-interno", body: wrong })).status).toBe(400);
    }
    expect(calls).toHaveLength(1);
    await close?.();

    const missing = await api("segredo-interno", { agentTestState: async () => ({ code: "agent_not_found", message: "gone" }) });
    expect(await missing.request("POST", "/agent-tests/state", { token: "segredo-interno", body })).toEqual({ status: 409, body: { code: "agent_not_found", message: "gone" } });
  });

  it("claim, hangup e estado do atendente: validam o corpo e passam adiante", async () => {
    const { request, calls } = await api("segredo-interno");
    const CALL = "0d000000-0000-4000-8000-000000000003";
    expect(await request("POST", "/attendants/claim", { token: "segredo-interno", body: { organizationId: ORG, callId: CALL, userId: "u-1" } })).toEqual({ status: 200, body: { ticket: "tk", expiresInSeconds: 60 } });
    expect((await request("POST", "/attendants/claim", { token: "segredo-interno", body: { organizationId: ORG, callId: "x", userId: "u-1" } })).status).toBe(400);
    expect((await request("POST", "/attendants/claim", { token: "segredo-interno", body: { organizationId: ORG, callId: CALL, userId: "" } })).status).toBe(400);
    expect((await request("POST", "/attendants/claim", { token: "errado", body: { organizationId: ORG, callId: CALL, userId: "u-1" } })).status).toBe(401);
    expect(await request("POST", "/attendants/hangup", { token: "segredo-interno", body: { organizationId: ORG, callId: CALL } })).toEqual({ status: 200, body: { ok: true } });
    expect(await request("POST", "/attendants/state", { token: "segredo-interno", body: { organizationId: ORG, callId: CALL } })).toEqual({
      status: 200,
      body: { callId: CALL, status: "connected", claimedBy: "u-1", endedReason: null },
    });
    expect(calls).toEqual([
      ["attendants.claim", { organizationId: ORG, callId: CALL, userId: "u-1" }],
      ["attendants.hangup", { organizationId: ORG, callId: CALL }],
      ["attendants.state", { organizationId: ORG, callId: CALL }],
    ]);
  });

  it("recusa da sala vira 409 com o código", async () => {
    const refused = { code: "already_claimed", message: "x" };
    const { request } = await api("segredo-interno", {
      attendants: { claim: async () => refused, hangup: async () => ({ ok: true as const }), state: async () => ({ code: "call_not_found", message: "y" }) },
    });
    const body = { organizationId: ORG, callId: "0d000000-0000-4000-8000-000000000003" };
    expect(await request("POST", "/attendants/claim", { token: "segredo-interno", body: { ...body, userId: "u-1" } })).toEqual({ status: 409, body: refused });
    expect(await request("POST", "/attendants/state", { token: "segredo-interno", body })).toEqual({ status: 409, body: { code: "call_not_found", message: "y" } });
  });

  it("saída: modo attendant pede requestedBy; modo ai pede agentId; o padrão é ai", async () => {
    const { request, calls } = await api("segredo-interno");
    const base = { organizationId: ORG, toE164: "+5531999998888" };
    expect((await request("POST", "/calls/outbound", { token: "segredo-interno", body: { ...base, mode: "attendant" } })).status).toBe(400);
    expect((await request("POST", "/calls/outbound", { token: "segredo-interno", body: { ...base, mode: "ai" } })).status).toBe(400);
    expect((await request("POST", "/calls/outbound", { token: "segredo-interno", body: { ...base, mode: "fila", agentId: AGENT } })).status).toBe(400);
    expect((await request("POST", "/calls/outbound", { token: "segredo-interno", body: { ...base, mode: "attendant", requestedBy: "u-1" } })).status).toBe(200);
    expect((await request("POST", "/calls/outbound", { token: "segredo-interno", body: { ...base, agentId: AGENT } })).status).toBe(200);
    expect(calls).toEqual([
      ["outbound", { ...base, mode: "attendant", requestedBy: "u-1" }],
      ["outbound", { ...base, mode: "ai", agentId: AGENT }],
    ]);
  });

  it("saída: o contactRef do AU passa adiante (opcional, até 200 caracteres)", async () => {
    const { request, calls } = await api("segredo-interno");
    const base = { organizationId: ORG, toE164: "+5531999998888", mode: "attendant", requestedBy: "u-1" };
    expect((await request("POST", "/calls/outbound", { token: "segredo-interno", body: { ...base, contactRef: "c-1" } })).status).toBe(200);
    expect((await request("POST", "/calls/outbound", { token: "segredo-interno", body: { ...base, contactRef: "x".repeat(201) } })).status).toBe(400);
    expect(calls).toEqual([["outbound", { ...base, contactRef: "c-1" }]]);
  });
});
