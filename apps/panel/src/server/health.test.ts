import { describe, expect, it } from "vitest";
import en from "../i18n/en/health";
import es from "../i18n/es/health";
import ptBR from "../i18n/pt-BR/health";
import { agentLine, anonymousEngineLine, crmAgendaLine, databaseLine, engineLine, healthReport, routinesLine, telephonyLine, trunkLine, voiceLine, whatsappCallsLine, whatsappLine, type EngineKeys, type HealthCheck, type RefusedTrunk } from "./health";
import type { KeyCheckView } from "./engine-key";
import type { VoiceHealth } from "./voice";
import type { WhatsAppView } from "./whatsapp";
import type { WhatsAppCallsView } from "./whatsapp-calls";

const now = new Date("2026-03-01T15:00:00.000Z");
const ago = (minutes: number, seconds = 0): Date => new Date(now.getTime() - minutes * 60_000 - seconds * 1000);
const voice = (asterisk: "ok" | "fail", trunks: Array<"ok" | "warn" | "fail"> = []): VoiceHealth => ({
  asterisk: { status: asterisk, detail: "x" },
  trunks: trunks.map((status, index) => ({ id: String(index), status, detail: "x" })),
});
const view = (service: WhatsAppView["service"], status: WhatsAppView["status"] = "disconnected", available = true): WhatsAppView => ({
  available,
  service,
  serviceReason: null,
  serviceWarning: null,
  disk: null,
  agent: "responding",
  status,
  failure: null,
  phone: null,
  connectedAt: null,
  qr: null,
  replaces: null,
});
const brief = (line: HealthCheck): string => `${line.status} ${line.reason}`;
const keys = (count: number, checks: EngineKeys["checks"] = []): EngineKeys => ({ keys: count, checks });

describe("phone line: calls refused by the line filter (T2)", () => {
  const refusedAt = (hours: number): string => new Date(now.getTime() - hours * 3_600_000).toISOString();
  const trunk = (name: string, inboundAllowed: string[], inboundRefused: Record<string, { at: string; calls: number }>): RefusedTrunk => ({ name, inboundAllowed, inboundRefused });
  const outside = [
    trunk("Operadora A", ["203.0.113.9"], { "198.51.100.7": { at: refusedAt(3), calls: 1 } }),
    trunk("Operadora B", [], { "192.0.2.10": { at: refusedAt(1), calls: 4 }, "192.0.2.11": { at: refusedAt(5), calls: 1 } }),
  ];

  it("a refusal outside the list in the last 24 hours warns, with the most recent case", () => {
    const line = trunkLine(voice("ok", ["ok", "ok"]), { trunks: outside, now });
    expect(brief(line)).toBe("warn trunk_refused");
    expect(line.params).toEqual({ line: "Operadora B", address: "192.0.2.10", when: refusedAt(1) });
    expect(line.action).toBe("trunk_refused");
  });

  it("a line with a problem wins over the refusal", () => {
    expect(brief(trunkLine(voice("ok", ["ok", "warn"]), { trunks: outside, now }))).toBe("warn trunk_down");
    expect(brief(trunkLine(voice("ok", ["fail", "ok"]), { trunks: outside, now }))).toBe("fail trunk_down");
  });

  it("an address already on the list, or a refusal more than 24 hours old, does not warn", () => {
    const one = (inboundAllowed: string[], hours: number) => brief(trunkLine(voice("ok", ["ok"]), { trunks: [trunk("A", inboundAllowed, { "198.51.100.7": { at: refusedAt(hours), calls: 1 } })], now }));
    expect([one(["198.51.100.0/24"], 1), one([], 25), one([], 23.9), one([], 24 + 1 / 60)]).toEqual(["ok trunk_ok", "ok trunk_ok", "warn trunk_refused", "ok trunk_ok"]);
  });

  it("without the second argument the line is the same as before", () => {
    expect([trunkLine(voice("ok", ["ok"])), trunkLine(voice("ok", ["ok"]), { trunks: [], now }), trunkLine(voice("ok"), { trunks: outside, now }), trunkLine(null, { trunks: outside, now })].map(brief)).toEqual([
      "ok trunk_ok",
      "ok trunk_ok",
      "warn trunk_none",
      "warn needs_voice",
    ]);
  });

  it("the reason and the action exist in the three languages, with the same placeholders", () => {
    for (const dictionary of [ptBR, en, es]) {
      expect(dictionary.reasons.trunk_refused).toMatch(/\{line\}.*\{address\}.*\{when\}/);
      expect(dictionary.actions.trunk_refused.length).toBeGreaterThan(0);
    }
  });
});

describe("routines line", () => {
  const queue = (oldestDueAt: Date | null, listeners = 1) => routinesLine({ listeners, oldestDueAt }, now);

  it("fails when no process listens to the queue, even with nothing waiting", () => {
    expect(brief(queue(null, 0))).toBe("fail routines_not_listening");
    expect(brief(queue(ago(30), 0))).toBe("fail routines_not_listening");
  });

  it("is ok up to 2 minutes of wait, late from 2, and stuck from 10", () => {
    expect(brief(queue(null))).toBe("ok routines_ok");
    expect(brief(queue(ago(1, 59)))).toBe("ok routines_ok");
    expect(brief(queue(ago(2)))).toBe("warn routines_late");
    expect(brief(queue(ago(9, 59)))).toBe("warn routines_late");
    expect(queue(ago(10))).toEqual({ status: "fail", reason: "routines_stuck", params: { when: ago(10).toISOString() }, action: "routines_stuck" });
  });

  it("says why it could not check when the database is down", () => {
    expect(brief(routinesLine(null, now))).toBe("warn needs_database");
  });
});

describe("update agent line", () => {
  it("is ok while the agent talks, and silent once its last word is older than 5 minutes", () => {
    expect(agentLine({ lastSeenAt: ago(0, 30) }, now)).toEqual({ status: "ok", reason: "agent_ok", params: { when: ago(0, 30).toISOString() }, action: null });
    expect(brief(agentLine({ lastSeenAt: ago(5) }, now))).toBe("ok agent_ok");
    expect(agentLine({ lastSeenAt: ago(5, 1) }, now)).toEqual({ status: "warn", reason: "agent_silent", params: { when: ago(5, 1).toISOString() }, action: "agent_silent" });
    expect(brief(agentLine({ lastSeenAt: ago(60 * 24 * 30) }, now))).toBe("warn agent_silent");
  });

  it("says not installed when it never talked, and is never a failure", () => {
    expect(brief(agentLine({ lastSeenAt: null }, now))).toBe("warn agent_never");
    expect(brief(agentLine(null, now))).toBe("warn needs_database");
  });
});

describe("whatsapp line", () => {
  it("not installed is ok; installed and down is a warning", () => {
    expect(brief(whatsappLine(view("absent")))).toBe("ok whatsapp_absent");
    expect(brief(whatsappLine(view("absent", "disconnected", false)))).toBe("ok whatsapp_absent");
    expect(brief(whatsappLine(view("removing")))).toBe("ok whatsapp_absent");
    expect(brief(whatsappLine(view("preparing")))).toBe("ok whatsapp_preparing");
    expect(brief(whatsappLine(view("running", "connected")))).toBe("ok whatsapp_connected");
    expect(brief(whatsappLine("down"))).toBe("warn whatsapp_service_down");
    expect(brief(whatsappLine(view("failed")))).toBe("warn whatsapp_service_failed");
    expect(brief(whatsappLine(view("running", "failed")))).toBe("warn whatsapp_dropped");
    expect(brief(whatsappLine(view("running", "qr")))).toBe("warn whatsapp_no_number");
    expect(brief(whatsappLine(view("running", "connected", false)))).toBe("warn whatsapp_unavailable");
    expect(brief(whatsappLine(null))).toBe("warn needs_database");
  });
});

describe("whatsapp calls line: the last answered call without sound from the caller", () => {
  const calls = (agentId: string | null): WhatsAppCallsView => ({
    available: true,
    service: "running",
    serviceReason: null,
    serviceWarning: null,
    disk: null,
    agent: "responding",
    status: "connected",
    failure: null,
    phone: "+5531988887777",
    connectedAt: ago(60),
    agentId,
    qr: null,
    messagesPhone: null,
    adoptedSessionName: null,
  });
  const lastCallAt = ago(5);

  it("warns, never fails, with the time of that call", () => {
    const line = whatsappCallsLine(calls("agent"), lastCallAt, { at: ago(5), callerAudioMissing: true });
    expect(line).toEqual({ status: "warn", reason: "whatsapp_calls_no_caller_audio", params: { when: ago(5).toISOString() }, action: "whatsapp_calls_no_caller_audio" });
  });

  it("an answered call with sound keeps the line ok, as before", () => {
    expect(brief(whatsappCallsLine(calls("agent"), lastCallAt, { at: ago(5), callerAudioMissing: false }))).toBe("ok whatsapp_calls_connected");
    expect(brief(whatsappCallsLine(calls("agent"), lastCallAt, null))).toBe("ok whatsapp_calls_connected");
  });

  it("no agent comes first: nobody answers, so that is what the line says", () => {
    expect(brief(whatsappCallsLine(calls(null), lastCallAt, { at: ago(5), callerAudioMissing: true }))).toBe("warn whatsapp_calls_no_agent");
  });

  it("not installed or without a number, the warning never shows", () => {
    const missing = { at: ago(5), callerAudioMissing: true };
    expect(brief(whatsappCallsLine({ ...calls("agent"), service: "absent" }, lastCallAt, missing))).toBe("ok whatsapp_calls_absent");
    expect(brief(whatsappCallsLine({ ...calls("agent"), status: "disconnected" }, lastCallAt, missing))).toBe("warn whatsapp_calls_no_number");
  });

  it("adopted from the integrated system: the own service and number do not count, only the agent does", () => {
    const adopted = (agentId: string | null, service: WhatsAppCallsView["service"]): WhatsAppCallsView => ({ ...calls(agentId), service, status: "disconnected", connectedAt: null, adoptedSessionName: "org_a" });
    for (const service of ["absent", "failed", "running"] as const) {
      expect(brief(whatsappCallsLine(adopted("agent", service))), service).toBe("ok whatsapp_calls_adopted");
      expect(brief(whatsappCallsLine(adopted(null, service))), service).toBe("warn whatsapp_calls_no_agent");
    }
    expect(brief(whatsappCallsLine("down"))).toBe("warn whatsapp_calls_service_down");
  });
});

describe("panel, voice and the lines that ask the voice process", () => {
  it("separates the voice process from its link to Asterisk", () => {
    expect([databaseLine(true), databaseLine(false)].map(brief)).toEqual(["ok database_ok", "fail database_down"]);
    expect([voiceLine(voice("ok")), voiceLine(null)].map(brief)).toEqual(["ok voice_ok", "fail voice_down"]);
    expect([telephonyLine(voice("ok")), telephonyLine(voice("fail")), telephonyLine(null)].map(brief)).toEqual(["ok telephony_ok", "fail telephony_down", "warn needs_voice"]);
  });

  it("phone line and voice engine keep their meaning", () => {
    expect([trunkLine(voice("ok")), trunkLine(voice("ok", ["ok"])), trunkLine(voice("ok", ["ok", "warn"])), trunkLine(voice("ok", ["fail", "ok"])), trunkLine(null)].map(brief)).toEqual([
      "warn trunk_none",
      "ok trunk_ok",
      "warn trunk_down",
      "fail trunk_down",
      "warn needs_voice",
    ]);
    expect(trunkLine(voice("ok", ["fail", "ok"])).params).toEqual({ down: 1, total: 2 });
    expect([engineLine(keys(1)), engineLine(keys(0)), engineLine(null)].map(brief)).toEqual(["ok engine_ok", "warn engine_none", "warn needs_database"]);
  });

  it("voice engine uses the last stored key test: rejected is a failure with what to do; never tested stays as before", () => {
    const tested = (result: KeyCheckView["result"], at = "2026-03-01T14:00:00.000Z") => ({ engine: "Gemini Live (Google)", check: { result, model: "modelo-x", checkedAt: at } });
    expect(
      [
        engineLine(keys(1, [tested("accepted")])),
        engineLine(keys(2, [tested("accepted")])),
        engineLine(keys(1, [tested("rejected")])),
        engineLine(keys(2, [tested("accepted"), tested("model_unavailable")])),
        engineLine(keys(1, [tested("no_credit")])),
        engineLine(keys(1, [tested("unreachable")])),
        engineLine(keys(2, [tested("rate_limited"), tested("rejected")])),
        engineLine(keys(1, [tested("region_unavailable")])),
      ].map(brief),
    ).toEqual([
      "ok engine_key_accepted",
      "ok engine_ok",
      "fail engine_key_rejected",
      "fail engine_model_unavailable",
      "fail engine_no_credit",
      "warn engine_check_inconclusive",
      "fail engine_key_rejected",
      "fail engine_region_unavailable",
    ]);
    const rejected = engineLine(keys(1, [tested("rejected")]));
    expect(rejected.action).toBe("engine_key_rejected");
    expect(rejected.params).toEqual({ engine: "Gemini Live (Google)", when: "2026-03-01T14:00:00.000Z", model: "modelo-x" });
    // A frase do terminal (`install/healthcheck.sh` só lê esta) já diz o que fazer.
    expect(healthReport({ engine: rejected }).checks[0]?.detail).toMatch(/^a chave de Gemini Live \(Google\) foi recusada .*Cadastre uma chave válida em Configurações/);
    expect(engineLine(keys(1, [tested("region_unavailable")])).action).toBe("engine_region_unavailable");
    // Duas chaves aceitas: vale a data do teste mais antigo.
    expect(engineLine(keys(2, [tested("accepted", "2026-03-01T14:00:00.000Z"), tested("accepted", "2026-02-01T10:00:00.000Z")])).params.when).toBe("2026-02-01T10:00:00.000Z");
  });
});

describe("the public voice engine line", () => {
  it("keeps the state and what to do, never the provider, the model or the date", () => {
    const tested = (result: KeyCheckView["result"]) => engineLine(keys(1, [{ engine: "OpenAI Realtime", check: { result, model: "gpt-realtime-2.1", checkedAt: "2026-03-01T14:00:00.000Z" } }]));
    const lines = (["rejected", "model_unavailable", "no_credit", "region_unavailable", "unreachable", "accepted"] as const).map((result) => anonymousEngineLine(tested(result)));
    expect(lines.map(brief)).toEqual(["fail engine_key_problem", "fail engine_key_problem", "fail engine_key_problem", "fail engine_key_problem", "warn engine_key_problem", "ok engine_ok"]);
    for (const line of lines) expect(line.params).toEqual({});
    expect(lines[0]?.action).toBe("engine_key_problem");
    // O que não tem detalhe de organização passa como está.
    expect([anonymousEngineLine(engineLine(keys(0))), anonymousEngineLine(engineLine(null)), anonymousEngineLine(engineLine(keys(1)))].map(brief)).toEqual(["warn engine_none", "warn needs_database", "ok engine_ok"]);
  });
});

describe("the report", () => {
  it("orders the lines from the outside in, whatever order they were measured in, and names the worst state", () => {
    const report = healthReport({ engine: engineLine(keys(0)), routines: routinesLine({ listeners: 0, oldestDueAt: null }, now), database: databaseLine(true), panel: { status: "ok", reason: "panel_ok", params: {}, action: null } });
    expect(report.checks.map((line) => line.id)).toEqual(["panel", "database", "routines", "engine"]);
    expect(report.worst).toBe("fail");
    expect(healthReport({ engine: engineLine(keys(0)) }).worst).toBe("warn");
    expect(healthReport({ engine: engineLine(keys(1)) }).worst).toBe("ok");
  });

  it("gives the terminal the pt-BR sentence, with the values filled in", () => {
    const [line] = healthReport({ trunk: trunkLine(voice("ok", ["fail", "ok"])) }).checks;
    expect(line?.detail).toBe("1 de 2 linha(s) com problema");
  });

  it("every failing line says what to do, in the three languages", () => {
    const failing = [
      databaseLine(false),
      voiceLine(null),
      telephonyLine(voice("fail")),
      routinesLine({ listeners: 0, oldestDueAt: null }, now),
      routinesLine({ listeners: 1, oldestDueAt: ago(10) }, now),
      trunkLine(voice("ok", ["fail"])),
    ];
    for (const line of failing) {
      expect(line.status).toBe("fail");
      expect(line.action).not.toBeNull();
      for (const t of [ptBR, en, es]) expect(t.actions[line.action ?? "needs_voice"].length).toBeGreaterThan(10);
    }
  });
});

describe("CRM schedule line (slice 1b of issue 330, decision 0023)", () => {
  it("a readable token is ok; one that does not open is a warning with a step to fix it", () => {
    expect(brief(crmAgendaLine("ready"))).toBe("ok crm_agenda_ready");
    const unreadable = crmAgendaLine("unreadable");
    expect(brief(unreadable)).toBe("warn crm_agenda_unreadable");
    expect(unreadable.action).toBe("crm_agenda_unreadable");
  });
});
