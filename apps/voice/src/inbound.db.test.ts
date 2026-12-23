import { afterAll, describe, expect, it } from "vitest";
import {
  CALL_RECORDING_SETTING,
  DEFAULT_INBOUND_LIMIT,
  INBOUND_LIMIT_SETTING,
  VOICEMAIL_ENABLED_SETTING,
  VOICEMAIL_LANGUAGE_SETTING,
  VOICEMAIL_MAX_SECONDS_SETTING,
  withSystem,
  type Clock,
} from "@deskvoice/core";
import { openTestDbs } from "../../../packages/core/test/helpers";
import { notificationsOf, putSetting } from "../../../packages/tools/test/helpers";
import type { AriChannel } from "./ari";
import { AsteriskCalls, type ExpectedCall } from "./asterisk-transport";
import { handleInbound, SPEND_CAP_NOTICE } from "./inbound";
import { callsOf, createAgent, createCall, createOrganization, createPhoneNumber, createTrunk, eventsOf, fakeAri, fakeClock, t0, type FakeAri } from "./testing/db";

const { app, owner } = openTestDbs();
afterAll(async () => {
  await app.close();
  await owner.close();
});

const NUMBER = "+553133334444";
const channel = (trunkId: string, exten: string, id = "canal-1", caller = "31999998888"): AriChannel => ({ id, name: `PJSIP/trunk-${trunkId}-0000002a`, dialplan: { exten }, caller: { number: caller } });

async function receive(incoming: AriChannel, clock: Clock = fakeClock()): Promise<{ ari: FakeAri; expected: ExpectedCall[] }> {
  const ari = fakeAri();
  const expected: ExpectedCall[] = [];
  const calls = new AsteriskCalls({ ari, db: app, clock, log: () => undefined });
  calls.expect = (call) => void expected.push(call);
  await handleInbound({ db: app, ari, clock, calls, log: () => undefined }, incoming);
  return { ari, expected };
}

async function line(label: string, options: { agent?: "none" | "disabled"; numbers?: string[] } = {}) {
  const organizationId = await createOrganization(app, label);
  const agentId = options.agent === "none" ? null : await createAgent(app, organizationId, { enabled: options.agent !== "disabled" });
  const trunkId = await createTrunk(app, organizationId);
  for (const number of options.numbers ?? [NUMBER]) await createPhoneNumber(app, organizationId, trunkId, number, agentId);
  return { organizationId, agentId, trunkId };
}

describe("chamada recebida", { timeout: 120_000 }, () => {
  it("roteia pelo tronco: cria a chamada, define o UUID do áudio e manda o canal para o AudioSocket", async () => {
    const { organizationId, agentId, trunkId } = await line("inbound-route");
    const { ari, expected } = await receive(channel(trunkId, "553133334444"));

    const calls = await callsOf(app, organizationId);
    expect(calls).toMatchObject([{ status: "ringing", direction: "inbound", agent_id: agentId, from_e164: "+5531999998888", to_e164: NUMBER, end_reason: null, ended_at: null }]);
    const callId = calls[0]?.id;
    expect(ari.log).toEqual([`set canal-1 AUDIOSOCKET_UUID=${callId}`, "continue canal-1 deskvoice-audio,s"]);
    expect(expected).toEqual([{ callId, channelId: "canal-1", organizationId, agentId, trunkId }]);
  });

  it("aceita o número discado nos formatos que as operadoras mandam", async () => {
    const { organizationId, trunkId } = await line("inbound-formats");
    for (const exten of ["3133334444", "03133334444", "+553133334444"]) {
      const { ari } = await receive(channel(trunkId, exten));
      expect(ari.log.at(-1), exten).toBe("continue canal-1 deskvoice-audio,s");
    }
    expect(await callsOf(app, organizationId)).toHaveLength(3);
  });

  it("duas organizações com o mesmo número: cada tronco entrega à sua, nunca à outra", async () => {
    const first = await line("inbound-same-a");
    const second = await line("inbound-same-b");
    await receive(channel(second.trunkId, "553133334444"));
    expect(await callsOf(app, first.organizationId)).toEqual([]);
    expect(await callsOf(app, second.organizationId)).toMatchObject([{ agent_id: second.agentId, status: "ringing" }]);
    await receive(channel(first.trunkId, "553133334444"));
    expect(await callsOf(app, first.organizationId)).toMatchObject([{ agent_id: first.agentId, status: "ringing" }]);
    expect(await callsOf(app, second.organizationId)).toHaveLength(1);
  });

  it("tronco desconhecido: recusa desligando o canal, sem criar nada", async () => {
    const { organizationId } = await line("inbound-unknown");
    for (const name of ["PJSIP/trunk-11111111-2222-4333-8444-555555555555-00000001", "PJSIP/ramal-100-00000001", "PJSIP/trunk-x'; drop table calls;--", undefined]) {
      const { ari, expected } = await receive({ id: "canal-9", name, dialplan: { exten: "553133334444" } });
      expect(ari.log, String(name)).toEqual(["hangup canal-9"]);
      expect(expected).toEqual([]);
    }
    expect(await callsOf(app, organizationId)).toEqual([]);
  });

  it("número sem agente: recusa, com a chamada gravada como recusada, o evento e o aviso no painel", async () => {
    const { organizationId, trunkId } = await line("inbound-no-agent", { agent: "none" });
    const { ari, expected } = await receive(channel(trunkId, "553133334444"));
    expect(ari.log).toEqual(["hangup canal-1"]);
    expect(expected).toEqual([]);

    const calls = await callsOf(app, organizationId);
    expect(calls).toMatchObject([{ status: "refused", end_reason: "no_agent", agent_id: null, to_e164: NUMBER, ended_at: expect.any(Date) }]);
    expect(await eventsOf(app, calls[0]?.id ?? "")).toEqual([{ kind: "call_refused", payload: { reason: "no_agent", from: "+5531999998888", to: NUMBER, dialed: "553133334444" } }]);
    const notices = await notificationsOf(app, organizationId);
    expect(notices).toMatchObject([{ channel: "panel", call_id: calls[0]?.id }]);
    expect(notices[0]?.body).toMatch(/\+553133334444.*nenhum agente/);
  });

  it("número que o tronco não tem: recusa com evento, sem atender por engano", async () => {
    const { organizationId, trunkId } = await line("inbound-wrong-number", { numbers: [NUMBER, "+553144445555"] });
    const { ari } = await receive(channel(trunkId, "553122221111"));
    expect(ari.log).toEqual(["hangup canal-1"]);
    expect(await callsOf(app, organizationId)).toMatchObject([{ status: "refused", end_reason: "no_agent", to_e164: "+553122221111" }]);
  });

  it("agente desligado: recusa com o motivo próprio", async () => {
    const { organizationId, agentId, trunkId } = await line("inbound-disabled", { agent: "disabled" });
    const { ari } = await receive(channel(trunkId, "553133334444"));
    expect(ari.log).toEqual(["hangup canal-1"]);
    const calls = await callsOf(app, organizationId);
    expect(calls).toMatchObject([{ status: "refused", end_reason: "agent_disabled", agent_id: agentId }]);
    expect((await eventsOf(app, calls[0]?.id ?? ""))[0]).toMatchObject({ kind: "call_refused", payload: { reason: "agent_disabled" } });
    expect((await notificationsOf(app, organizationId))[0]?.body).toMatch(/agente desse número está desligado/);
  });

  it("`s` em tronco de número único vale como o número dele; com dois números, recusa", async () => {
    const single = await line("inbound-s-single");
    const { ari } = await receive(channel(single.trunkId, "s"));
    expect(ari.log.at(-1)).toBe("continue canal-1 deskvoice-audio,s");
    expect(await callsOf(app, single.organizationId)).toMatchObject([{ status: "ringing", to_e164: NUMBER, agent_id: single.agentId }]);

    const double = await line("inbound-s-double", { numbers: [NUMBER, "+553144445555"] });
    const refused = await receive(channel(double.trunkId, "s"));
    expect(refused.ari.log).toEqual(["hangup canal-1"]);
    expect(await callsOf(app, double.organizationId)).toMatchObject([{ status: "refused", end_reason: "no_agent", to_e164: null }]);
  });

  it("PABX com várias linhas no mesmo ramal: `s` toca para os atendentes quando todos os números vão para eles", async () => {
    const group = await line("inbound-s-group", { agent: "none", numbers: [NUMBER, "+553144445555"] });
    await withSystem(app, (q) => q.exec("update phone_numbers set mode = 'attendants' where organization_id = $1", [group.organizationId]));
    const { ari, expected } = await receive(channel(group.trunkId, "s"));
    expect(ari.log.at(-1)).toBe("continue canal-1 deskvoice-audio,s");
    expect(expected).toMatchObject([{ agentId: null, attendant: { origin: "line" } }]);
    expect(await callsOf(app, group.organizationId)).toMatchObject([{ status: "ringing", to_e164: NUMBER, agent_id: null, end_reason: null }]);
  });

  it("ligação de um ramal do PABX: o telefone fica nulo, e o ramal vai no evento para os atendentes", async () => {
    for (const [number, caller] of [["22", "22"], ["anonymous", null]] as const) {
      const { organizationId, trunkId } = await line(`inbound-ramal-${number}`, { agent: "none" });
      await withSystem(app, (q) => q.exec("update phone_numbers set mode = 'attendants' where organization_id = $1", [organizationId]));
      await receive({ ...channel(trunkId, "s"), caller: { number } });
      expect(await callsOf(app, organizationId)).toMatchObject([{ status: "ringing", from_e164: null }]);
      const opened = await withSystem(app, (q) => q.many("select caller_text from attendant_calls where organization_id = $1", [organizationId]));
      expect(opened).toEqual([{ caller_text: caller }]);
    }
  });

  it("destino que não é número (DESA-544): um número atende pelo agente dele; dois recusam, e o aviso mostra o destino como texto", async () => {
    const single = await line("inbound-text-single");
    const { ari } = await receive(channel(single.trunkId, "abc"));
    expect(ari.log.at(-1)).toBe("continue canal-1 deskvoice-audio,s");
    expect(await callsOf(app, single.organizationId)).toMatchObject([{ status: "ringing", to_e164: NUMBER, agent_id: single.agentId }]);

    const double = await line("inbound-text-double", { numbers: [NUMBER, "+553144445555"] });
    const refused = await receive(channel(double.trunkId, "abc"));
    expect(refused.ari.log).toEqual(["hangup canal-1"]);
    const calls = await callsOf(app, double.organizationId);
    expect(calls).toMatchObject([{ status: "refused", end_reason: "no_agent", to_e164: null }]);
    expect(await eventsOf(app, calls[0]?.id ?? "")).toEqual([{ kind: "call_refused", payload: { reason: "no_agent", from: "+5531999998888", to: null, dialed: "abc" } }]);
    const body = (await notificationsOf(app, double.organizationId))[0]?.body ?? "";
    expect(body).toBe("Uma ligação para “abc” foi recusada porque nenhum agente atende esse número. Escolha o agente do número em Linha telefônica.");

    // O destino vai como veio, sem virar marcação, e cortado no teto de uma extensão do Asterisk.
    const long = `<b>${"x".repeat(200)}`;
    await receive(channel(double.trunkId, long, "canal-2"));
    const latest = (await notificationsOf(app, double.organizationId)).map((notice) => notice.body).find((text) => text.includes("<b>")) ?? "";
    expect(latest).toContain(`“<b>${"x".repeat(77)}”`);
    expect(latest).not.toContain("x".repeat(78));

    // O "s" continua com a frase de sempre.
    await receive(channel(double.trunkId, "s", "canal-3"));
    expect((await notificationsOf(app, double.organizationId)).some((notice) => notice.body.includes("um número que este tronco não informou"))).toBe(true);
  });

  it("se o Asterisk não aceita o comando, o canal é desligado em vez de ficar pendurado", async () => {
    const { trunkId } = await line("inbound-ari-down");
    const ari = fakeAri();
    const clock = fakeClock();
    const calls = new AsteriskCalls({ ari, db: app, clock, log: () => undefined });
    let attempts = 0;
    ari.setVariable = async () => {
      attempts += 1;
      throw new Error("ARI is down");
    };
    await handleInbound({ db: app, ari, clock, calls, log: () => undefined }, channel(trunkId, "s"));
    expect(attempts).toBe(1);
    expect(ari.log).toEqual(["hangup canal-1"]);
  });
});

describe("teto de gasto do mês: o aviso mostra o destino que não é número (DESA-615)", { timeout: 120_000 }, () => {
  /** O teto de gasto gravado e já atingido no mês de `t0`, numa chamada antiga da organização. */
  async function capReached(organizationId: string): Promise<void> {
    await withSystem(app, async (q) => {
      await q.exec("insert into organization_limits (organization_id, monthly_spend_cap_cents) values ($1, 100)", [organizationId]);
      const old = await q.one<{ id: string }>(
        "insert into calls (organization_id, direction, channel, status, started_at, ended_at) values ($1, 'inbound', 'simulated', 'completed', $2, $2) returning id",
        [organizationId, new Date(t0.getTime() - 3_600_000)],
      );
      await q.exec("insert into usage_ledger (organization_id, call_id, engine, cost_cents, cost_microcents, at) values ($1, $2, 'simulated', 100, 100000000, $3)", [
        organizationId,
        old?.id,
        new Date(t0.getTime() - 3_600_000),
      ]);
    });
  }

  async function refusedAtCap(label: string, numbers: string[], exten: string): Promise<{ status: string; end_reason: string | null; body: string }> {
    const { organizationId, trunkId } = await line(label, { numbers });
    await capReached(organizationId);
    const { ari } = await receive(channel(trunkId, exten));
    expect(ari.log.at(-1)).toBe("continue canal-1 deskvoice-audio,s");
    const calls = (await callsOf(app, organizationId)).filter((call) => call.status !== "completed");
    expect(calls).toHaveLength(1);
    const notices = (await notificationsOf(app, organizationId)).filter((notice) => notice.channel === "panel");
    expect(notices).toHaveLength(1);
    return { status: calls[0]?.status ?? "", end_reason: calls[0]?.end_reason ?? null, body: notices[0]?.body ?? "" };
  }

  it("T1: linha de dois números, destino `abc`: a chamada é recusada pelo teto, e o aviso traz “abc”, não “não informou”", async () => {
    const refused = await refusedAtCap("cap-text-double", [NUMBER, "+553144445555"], "abc");
    expect(refused).toMatchObject({ status: "refused", end_reason: "spend_cap_reached" });
    expect(refused.body).toBe(SPEND_CAP_NOTICE("“abc”", 100));
    expect(refused.body).toContain("“abc”");
    expect(refused.body).not.toContain("não informou");
  });

  it("T2 (controle): linha de dois números, destino `s`: o aviso segue com a frase de sempre", async () => {
    const refused = await refusedAtCap("cap-s-double", [NUMBER, "+553144445555"], "s");
    expect(refused).toMatchObject({ status: "refused", end_reason: "spend_cap_reached" });
    expect(refused.body).toContain("um número que este tronco não informou");
  });

  it("T3 (controle): linha de um número, destino `abc`: o aviso traz o E.164 da linha, não “abc”", async () => {
    const refused = await refusedAtCap("cap-text-single", [NUMBER], "abc");
    expect(refused).toMatchObject({ status: "refused", end_reason: "spend_cap_reached" });
    expect(refused.body).toBe(SPEND_CAP_NOTICE(NUMBER, 100));
    expect(refused.body).not.toContain("“abc”");
  });
});

describe("teto de ligações recebidas ao mesmo tempo", { timeout: 120_000 }, () => {
  const ACCEPTED = "continue canal-1 deskvoice-audio,s";
  const BUSY = ["hangup canal-1 busy"];
  const incoming = (trunkId: string): AriChannel => channel(trunkId, "553133334444");
  const setLimit = (organizationId: string, value: unknown): Promise<void> => putSetting(app, organizationId, INBOUND_LIMIT_SETTING, value, false);
  const statusesOf = async (organizationId: string): Promise<string[]> => (await callsOf(app, organizationId)).map((call) => call.status).sort();

  it("abaixo do teto de fábrica aceita; no teto recusa com ocupado, evento e aviso, sem entregar a chamada ao áudio", async () => {
    const { organizationId, agentId, trunkId } = await line("inbound-limit-default");
    const clock = fakeClock();
    for (let n = 0; n < DEFAULT_INBOUND_LIMIT; n += 1) expect((await receive(incoming(trunkId), clock)).ari.log.at(-1), `ligação ${n + 1}`).toBe(ACCEPTED);

    const { ari, expected } = await receive(incoming(trunkId), clock);
    expect(ari.log).toEqual(BUSY);
    expect(expected).toEqual([]);
    const refused = (await callsOf(app, organizationId)).filter((call) => call.status === "refused");
    expect(refused).toMatchObject([{ end_reason: "inbound_limit_reached", agent_id: agentId, to_e164: NUMBER, engine: null, cost_cents: 0, ended_at: expect.any(Date) }]);
    expect(await eventsOf(app, refused[0]?.id ?? "")).toEqual([
      { kind: "call_refused", payload: { reason: "inbound_limit_reached", from: "+5531999998888", to: NUMBER, dialed: "553133334444", limit: DEFAULT_INBOUND_LIMIT } },
    ]);
    const notices = await notificationsOf(app, organizationId);
    expect(notices).toMatchObject([{ channel: "panel", call_id: refused[0]?.id }]);
    expect(notices[0]?.body).toMatch(/\+553133334444.*ocupado.*5 ligações/);

    // Rajada: cada recusa fica no histórico, mas o aviso sai uma vez por janela.
    expect((await receive(incoming(trunkId), clock)).ari.log).toEqual(BUSY);
    expect(await notificationsOf(app, organizationId)).toHaveLength(1);
    clock.advance(11 * 60 * 1000);
    expect((await receive(incoming(trunkId), clock)).ari.log).toEqual(BUSY);
    expect(await notificationsOf(app, organizationId)).toHaveLength(2);
    expect(await statusesOf(organizationId)).toEqual([...Array<string>(3).fill("refused"), ...Array<string>(DEFAULT_INBOUND_LIMIT).fill("ringing")]);
  });

  it("vale o teto que o operador gravou; valor fora da faixa cai no de fábrica", async () => {
    const { organizationId, trunkId } = await line("inbound-limit-setting");
    await setLimit(organizationId, 2);
    expect((await receive(incoming(trunkId))).ari.log.at(-1)).toBe(ACCEPTED);
    expect((await receive(incoming(trunkId))).ari.log.at(-1)).toBe(ACCEPTED);
    expect((await receive(incoming(trunkId))).ari.log).toEqual(BUSY);

    await withSystem(app, (q) => q.exec("delete from settings where organization_id = $1 and key = $2", [organizationId, INBOUND_LIMIT_SETTING]));
    await setLimit(organizationId, 0);
    for (let n = 2; n < DEFAULT_INBOUND_LIMIT; n += 1) expect((await receive(incoming(trunkId))).ari.log.at(-1)).toBe(ACCEPTED);
    expect((await receive(incoming(trunkId))).ari.log).toEqual(BUSY);
  });

  it("chamada presa além do tempo máximo dos agentes não segura vaga", async () => {
    const { organizationId, trunkId } = await line("inbound-limit-stuck");
    await setLimit(organizationId, 1);
    const clock = fakeClock();
    expect((await receive(incoming(trunkId), clock)).ari.log.at(-1)).toBe(ACCEPTED);
    const [first] = await callsOf(app, organizationId);
    await withSystem(app, (q) => q.exec("update calls set status = 'in_progress' where id = $1", [first?.id]));

    clock.advance((600 + 119) * 1000); // tempo máximo de fábrica do agente mais a folga, menos um segundo
    expect((await receive(incoming(trunkId), clock)).ari.log).toEqual(BUSY);
    clock.advance(2000);
    expect((await receive(incoming(trunkId), clock)).ari.log.at(-1)).toBe(ACCEPTED);
  });

  it("chamada que termina libera a vaga, em andamento continua ocupando", async () => {
    const { organizationId, trunkId } = await line("inbound-limit-release");
    await setLimit(organizationId, 1);
    expect((await receive(incoming(trunkId))).ari.log.at(-1)).toBe(ACCEPTED);
    const [first] = await callsOf(app, organizationId);
    await withSystem(app, (q) => q.exec("update calls set status = 'in_progress' where id = $1", [first?.id]));
    expect((await receive(incoming(trunkId))).ari.log).toEqual(BUSY);

    await withSystem(app, (q) => q.exec("update calls set status = 'completed', ended_at = started_at where id = $1", [first?.id]));
    expect((await receive(incoming(trunkId))).ari.log.at(-1)).toBe(ACCEPTED);
  });

  it("organização cheia não tira vaga de outra", async () => {
    const full = await line("inbound-limit-full");
    const other = await line("inbound-limit-other");
    await setLimit(full.organizationId, 1);
    await setLimit(other.organizationId, 1);
    expect((await receive(incoming(full.trunkId))).ari.log.at(-1)).toBe(ACCEPTED);
    expect((await receive(incoming(full.trunkId))).ari.log).toEqual(BUSY);

    expect((await receive(incoming(other.trunkId))).ari.log.at(-1)).toBe(ACCEPTED);
    expect(await statusesOf(other.organizationId)).toEqual(["ringing"]);
    expect(await notificationsOf(app, other.organizationId)).toEqual([]);
  });

  it("chamada pelo navegador e ligação de saída não ocupam vaga", async () => {
    const { organizationId, agentId, trunkId } = await line("inbound-limit-other-kinds");
    await setLimit(organizationId, 1);
    // A chamada pelo navegador nasce como `web-calls.ts` a cria: `inbound`, sem número de destino.
    await createCall(app, organizationId, agentId ?? "", fakeClock().now());
    await withSystem(app, (q) =>
      q.exec("insert into calls (organization_id, agent_id, direction, channel, from_e164, to_e164, status, started_at) values ($1, $2, 'outbound', 'phone', $3, '+5531988887777', 'in_progress', $4)", [organizationId, agentId, NUMBER, fakeClock().now()]),
    );
    expect((await receive(incoming(trunkId))).ari.log.at(-1)).toBe(ACCEPTED);
    expect((await receive(incoming(trunkId))).ari.log).toEqual(BUSY);
  });

  it("ligações que chegam juntas na última vaga: só uma passa", async () => {
    const { organizationId, trunkId } = await line("inbound-limit-race");
    await setLimit(organizationId, 2);
    expect((await receive(incoming(trunkId))).ari.log.at(-1)).toBe(ACCEPTED);

    // O teste segura a linha da organização até as seis estarem paradas na conferência do teto:
    // assim todas chegam com a mesma contagem, e é a trava, não a sorte, que decide quem passa.
    let release = (): void => undefined;
    const released = new Promise<void>((resolve) => (release = resolve));
    let holding = (): void => undefined;
    const held = new Promise<void>((resolve) => (holding = resolve));
    const holder = withSystem(app, async (q) => {
      await q.one("select 1 as locked from organizations where id = $1 for no key update", [organizationId]);
      holding();
      await released;
    });
    await held;

    const clock = fakeClock();
    let settled = 0;
    const arriving = Array.from({ length: 6 }, () => receive(incoming(trunkId), clock).finally(() => (settled += 1)));
    const waitingOnLock = async (): Promise<number> => (await withSystem(app, (q) => q.one<{ count: number }>("select count(*)::int as count from pg_locks where not granted")))?.count ?? 0;
    const deadline = performance.now() + 20_000;
    // Sem a trava no código ninguém espera: as seis terminam, e as contas abaixo reprovam.
    try {
      while (settled < 6 && (await waitingOnLock()) < 6) {
        if (performance.now() > deadline) throw new Error("Timed out waiting for the six calls to reach the limit check");
      }
    } finally {
      // Sempre solta: uma espera que estoura não pode deixar a transação e as seis penduradas.
      release();
    }
    await holder;
    const together = await Promise.all(arriving);

    expect(together.filter(({ ari }) => ari.log.at(-1) === ACCEPTED)).toHaveLength(1);
    expect(together.filter(({ ari }) => ari.log.join() === BUSY.join())).toHaveLength(5);
    expect(await statusesOf(organizationId)).toEqual([...Array<string>(5).fill("refused"), "ringing", "ringing"]);
    expect(await notificationsOf(app, organizationId)).toHaveLength(1);
  });
});

describe("caixa postal quando ninguém pode atender", { timeout: 120_000 }, () => {
  const ACCEPTED = "continue canal-1 deskvoice-audio,s";
  const BUSY = ["hangup canal-1 busy"];
  const incoming = (trunkId: string, exten = "553133334444"): AriChannel => channel(trunkId, exten);
  /** A caixa postal só atende com ela e a gravação da organização ligadas (escolha 5A). */
  const voicemailOn = async (organizationId: string, options: { maxSeconds?: number; language?: string; recording?: boolean } = {}): Promise<void> => {
    await putSetting(app, organizationId, VOICEMAIL_ENABLED_SETTING, true, false);
    if (options.recording !== false) await putSetting(app, organizationId, CALL_RECORDING_SETTING, true, false);
    if (options.maxSeconds !== undefined) await putSetting(app, organizationId, VOICEMAIL_MAX_SECONDS_SETTING, options.maxSeconds, false);
    if (options.language !== undefined) await putSetting(app, organizationId, VOICEMAIL_LANGUAGE_SETTING, options.language, false);
  };

  it("número sem agente: atende, manda o áudio e a chamada nasce aceita e marcada como recado", async () => {
    const { organizationId, trunkId } = await line("voicemail-no-agent", { agent: "none" });
    await voicemailOn(organizationId);

    const { ari, expected } = await receive(incoming(trunkId));

    expect(ari.log).toEqual([expect.stringMatching(/^set canal-1 AUDIOSOCKET_UUID=/), ACCEPTED]);
    const calls = await callsOf(app, organizationId);
    expect(calls).toMatchObject([{ status: "ringing", end_reason: null, agent_id: null, to_e164: NUMBER, ended_at: null }]);
    expect(await withSystem(app, (q) => q.one("select voicemail from calls where id = $1", [calls[0]?.id]))).toEqual({ voicemail: true });
    expect(await eventsOf(app, calls[0]?.id ?? "")).toEqual([]);
    expect(await notificationsOf(app, organizationId)).toEqual([]);
    expect(expected).toEqual([{ callId: calls[0]?.id, channelId: "canal-1", organizationId, agentId: null, trunkId, voicemail: { reason: "no_agent", maxSeconds: 60, language: "pt-BR" } }]);
  });

  it("agente desligado: atende pelo recado, com o motivo próprio, o teto e o idioma que o operador gravou", async () => {
    const { organizationId, agentId, trunkId } = await line("voicemail-disabled", { agent: "disabled" });
    await voicemailOn(organizationId, { maxSeconds: 45, language: "es" });

    const { ari, expected } = await receive(incoming(trunkId));

    expect(ari.log.at(-1)).toBe(ACCEPTED);
    expect(await callsOf(app, organizationId)).toMatchObject([{ status: "ringing", end_reason: null, agent_id: agentId }]);
    expect(expected[0]?.voicemail).toEqual({ reason: "agent_disabled", maxSeconds: 45, language: "es" });
  });

  it("gravação da organização desligada: não há caixa postal, e a ligação é recusada como hoje", async () => {
    const { organizationId, trunkId } = await line("voicemail-no-recording", { agent: "none" });
    await voicemailOn(organizationId, { recording: false });

    const { ari, expected } = await receive(incoming(trunkId));

    expect(ari.log).toEqual(["hangup canal-1"]);
    expect(expected).toEqual([]);
    const calls = await callsOf(app, organizationId);
    expect(calls).toMatchObject([{ status: "refused", end_reason: "no_agent" }]);
    expect((await eventsOf(app, calls[0]?.id ?? "")).map((event) => event.kind)).toEqual(["call_refused"]);
    expect((await notificationsOf(app, organizationId))[0]?.body).toMatch(/nenhum agente/);
  });

  it("recados têm teto próprio: no limite, o recado seguinte recebe ocupado, e a conversa com agente continua cabendo", async () => {
    const organizationId = await createOrganization(app, "voicemail-limit");
    const agentId = await createAgent(app, organizationId);
    const trunkId = await createTrunk(app, organizationId);
    await createPhoneNumber(app, organizationId, trunkId, NUMBER, null);
    await createPhoneNumber(app, organizationId, trunkId, "+553144445555", agentId);
    await voicemailOn(organizationId);
    await putSetting(app, organizationId, INBOUND_LIMIT_SETTING, 1, false);

    // Um recado em curso ocupa a única vaga dos recados.
    expect((await receive(incoming(trunkId))).ari.log.at(-1)).toBe(ACCEPTED);
    const [inProgress] = await callsOf(app, organizationId);
    await withSystem(app, (q) => q.exec("update calls set status = 'in_progress' where id = $1", [inProgress?.id]));

    const second = await receive(incoming(trunkId));
    expect(second.ari.log).toEqual(BUSY);
    expect(second.expected).toEqual([]);
    const refused = (await callsOf(app, organizationId)).filter((call) => call.status === "refused");
    expect(refused).toMatchObject([{ end_reason: "inbound_limit_reached", agent_id: null, ended_at: expect.any(Date) }]);
    expect(await eventsOf(app, refused[0]?.id ?? "")).toEqual([
      { kind: "call_refused", payload: { reason: "inbound_limit_reached", from: "+5531999998888", to: NUMBER, dialed: "553133334444", limit: 1, voicemail: true } },
    ]);
    expect((await notificationsOf(app, organizationId))[0]?.body).toMatch(/\+553133334444.*ocupado.*1 recados sendo gravados/);

    // O recado não tira a vaga da conversa: o número com agente ainda atende.
    const conversation = await receive(incoming(trunkId, "553144445555"));
    expect(conversation.ari.log.at(-1)).toBe(ACCEPTED);
    expect(conversation.expected).toMatchObject([{ agentId }]);
    expect(conversation.expected[0]?.voicemail).toBeUndefined();
  });

  it("a vida do recado vem do próprio recado: com agentes de 60 s, um recado de 5 minutos atrás ainda ocupa a vaga", async () => {
    const organizationId = await createOrganization(app, "voicemail-limit-window");
    await createAgent(app, organizationId, { maxCallSeconds: 60 });
    const trunkId = await createTrunk(app, organizationId);
    await createPhoneNumber(app, organizationId, trunkId, NUMBER, null);
    await voicemailOn(organizationId);
    await putSetting(app, organizationId, INBOUND_LIMIT_SETTING, 1, false);
    const clock = fakeClock();

    expect((await receive(incoming(trunkId), clock)).ari.log.at(-1)).toBe(ACCEPTED);
    const [inProgress] = await callsOf(app, organizationId);
    await withSystem(app, (q) => q.exec("update calls set status = 'in_progress' where id = $1", [inProgress?.id]));

    // 300 s: além da janela das conversas (60 s do agente mais a folga de 120 s), dentro da vida de
    // um recado (20 s de atendimento e aviso, até 300 s de recado, mais a folga).
    clock.advance(300 * 1000);
    expect((await receive(incoming(trunkId), clock)).ari.log).toEqual(BUSY);
    // Passada a vida máxima do recado, a linha presa deixa de segurar a vaga.
    clock.advance((20 + 300 + 120 - 300 + 1) * 1000);
    expect((await receive(incoming(trunkId), clock)).ari.log.at(-1)).toBe(ACCEPTED);
  });

  it("caixa postal desligada, que é o padrão, mantém a recusa de hoje", async () => {
    const { organizationId, trunkId } = await line("voicemail-off", { agent: "none" });
    await putSetting(app, organizationId, CALL_RECORDING_SETTING, true, false);

    const { ari, expected } = await receive(incoming(trunkId));

    expect(ari.log).toEqual(["hangup canal-1"]);
    expect(expected).toEqual([]);
    const calls = await callsOf(app, organizationId);
    expect(calls).toMatchObject([{ status: "refused", end_reason: "no_agent" }]);
    expect((await eventsOf(app, calls[0]?.id ?? "")).map((event) => event.kind)).toEqual(["call_refused"]);
  });
});
