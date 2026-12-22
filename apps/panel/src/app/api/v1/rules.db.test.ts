import { decryptSecret, withOrg, withSystem } from "@deskvoice/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NOW, SECRET_KEY, call, createCall, createOrganization, createUser, insert, startPanel } from "../../../../test/kit";
import { DELETE as deleteAgent, PATCH as patchAgent } from "./agents/[id]/route";
import { POST as createAgent } from "./agents/route";
import { POST as decide } from "./approvals/[id]/decide/route";
import { POST as simulate } from "./calls/simulate/route";
import { POST as webCall } from "./calls/web/route";
import { DELETE as removeDoNotCall, GET as listDoNotCall, POST as addDoNotCall } from "./do-not-call/route";
import { GET as listEngines } from "./engines/route";
import { GET as getPolicy, PUT as putPolicy } from "./outbound-policy/route";
import { GET as getMe, PATCH as patchMe } from "./auth/me/route";
import { DELETE as deleteNumber, PATCH as patchNumber } from "./phone-numbers/[id]/route";
import { GET as listNumbers, POST as createNumber } from "./phone-numbers/route";
import { GET as getSetting, PUT as putSetting } from "./settings/[key]/route";
import { GET as costs } from "./system/costs/route";
import { GET as health } from "./system/health/route";
import { POST as checkTrunk } from "./trunks/[id]/check/route";
import { PATCH as switchTrunkFilter } from "./trunks/[id]/inbound-filter/route";
import { DELETE as deleteTrunk, PATCH as patchTrunk } from "./trunks/[id]/route";
import { GET as listTrunks, POST as createTrunk } from "./trunks/route";
import { trunkOverlapLimiter } from "./trunks/store";

const panel = startPanel();
let org: string;
let owner: string;
let operator: Awaited<ReturnType<typeof createUser>>;

beforeAll(async () => {
  org = await createOrganization(panel.app, "rules");
  owner = (await createUser(panel.app, org, "owner")).cookie;
  operator = await createUser(panel.app, org, "operator");
  // O aviso de faixa sobreposta (R8, fatia 10) olha as linhas da instalação inteira. As que outros
  // arquivos deixaram no banco descartável, de outras organizações, fariam as linhas por IP daqui
  // pedirem confirmação conforme a ordem dos arquivos. O aviso tem teste próprio.
  await withSystem(panel.app, (q) => q.exec("delete from trunks where organization_id <> $1", [org]));
});
// O limite por minuto da conferência de faixa é do processo, por organização, e o relógio de teste
// é fixo: este arquivo cria e edita dezenas de linhas na mesma organização no mesmo "minuto". Cada
// teste começa com o limite zerado. O limite tem teste próprio (`trunk-overlap.db.test.ts`).
beforeEach(() => trunkOverlapLimiter.clear());
afterAll(() => panel.close());

const stored = <T>(sql: string, params: unknown[] = []) => withOrg(panel.app, org, (q) => q.one<Record<string, T>>(sql, params));
const refusalOf = (result: { status: number; code?: string }) => [result.status, result.code];
const newAgent = async (name: string): Promise<string> =>
  ((await call(createAgent, { method: "POST", cookie: owner, body: { name, engine: "simulated" } })).data as { id: string }).id;

describe("roles", () => {
  it("an operator reads but cannot change configuration, on every configuration route", async () => {
    const agent = await newAgent("Guarded");
    const as = { cookie: operator.cookie };
    const attempts = [
      call(createAgent, { ...as, method: "POST", body: { name: "Nope", engine: "simulated" } }),
      call(patchAgent, { ...as, method: "PATCH", params: { id: agent }, body: { enabled: false } }),
      call(deleteAgent, { ...as, method: "DELETE", params: { id: agent } }),
      call(createTrunk, { ...as, method: "POST", body: { name: "T", host: "203.0.113.60", authMode: "ip" } }),
      call(putSetting, { ...as, method: "PUT", params: { key: "recording_notice.text" }, body: { value: "x" } }),
      call(putPolicy, { ...as, method: "PUT", body: { dailyCapPerLine: 2000 } }),
      call(addDoNotCall, { ...as, method: "POST", body: { numbers: ["31999998888"] } }),
    ];
    for (const result of await Promise.all(attempts)) expect([result.status, result.code]).toEqual([403, "forbidden"]);
    expect((await call(getPolicy, as)).status).toBe(200);
    expect(await stored("select enabled from agents where id = $1", [agent])).toEqual({ enabled: true });
  });
});

describe("agents", () => {
  it("normalizes the transfer number typed freely and refuses one that is not a phone", async () => {
    const created = await call(createAgent, { method: "POST", cookie: owner, body: { name: "Recepção", engine: "simulated", transferTo: "(31) 99999-8888" } });
    expect(created.data).toMatchObject({ transferTo: "+5531999998888", maxCallSeconds: 600, costCeilingCents: 500, enabled: true, tools: [] });

    const id = (created.data as { id: string }).id;
    const patched = await call(patchAgent, { method: "PATCH", cookie: owner, params: { id }, body: { transferTo: "031988887777", greeting: "" } });
    expect(patched.data).toMatchObject({ name: "Recepção", transferTo: "+5531988887777", greeting: null });

    const invalid = await call(patchAgent, { method: "PATCH", cookie: owner, params: { id }, body: { transferTo: "abc" } });
    expect([invalid.status, invalid.code]).toEqual([400, "validation_error"]);
    const unknownEngine = await call(createAgent, { method: "POST", cookie: owner, body: { name: "X", engine: "made-up" } });
    expect(unknownEngine.message).toMatch(/engine/);
  });

  it("keeps the vocabulary: empty by default, trimmed on save, and refused with the reason when a term breaks the rule", async () => {
    const created = await call(createAgent, { method: "POST", cookie: owner, body: { name: "Vocabulário", engine: "simulated" } });
    expect(created.data).toMatchObject({ vocabulary: [] });
    const id = (created.data as { id: string }).id;

    const saved = await call(patchAgent, { method: "PATCH", cookie: owner, params: { id }, body: { vocabulary: [" Melgaço ", "DeskVoice"] } });
    expect(saved.data).toMatchObject({ vocabulary: ["Melgaço", "DeskVoice"] });
    expect(await stored("select vocabulary from agents where id = $1", [id])).toEqual({ vocabulary: ["Melgaço", "DeskVoice"] });
    // Mudar outro campo não mexe nos termos.
    expect((await call(patchAgent, { method: "PATCH", cookie: owner, params: { id }, body: { enabled: false } })).data).toMatchObject({ vocabulary: ["Melgaço", "DeskVoice"] });

    const refusals: [unknown, string][] = [
      [["Melgaço", "melgaço"], 'vocabulary: term 2 repeats "melgaço"'],
      [["dois\ntermos"], "vocabulary: term 1 cannot contain line breaks, control characters, '<' or '>'"],
      [["<script>"], "vocabulary: term 1 cannot contain line breaks, control characters, '<' or '>'"],
      [["  "], "vocabulary: term 1 is empty"],
      [["x".repeat(61)], "vocabulary: term 1 has 61 characters; the limit is 60"],
      [Array.from({ length: 51 }, (_, index) => `t${index}`), "vocabulary: at most 50 terms (got 51)"],
    ];
    for (const [vocabulary, message] of refusals) {
      const refused = await call(patchAgent, { method: "PATCH", cookie: owner, params: { id }, body: { vocabulary } });
      expect([refused.status, refused.code, refused.message]).toEqual([400, "validation_error", message]);
    }
    const refusedOnCreate = await call(createAgent, { method: "POST", cookie: owner, body: { name: "Y", engine: "simulated", vocabulary: ["a>b"] } });
    expect([refusedOnCreate.status, refusedOnCreate.code]).toEqual([400, "validation_error"]);
    expect(await stored("select vocabulary from agents where id = $1", [id])).toEqual({ vocabulary: ["Melgaço", "DeskVoice"] });

    const emptied = await call(patchAgent, { method: "PATCH", cookie: owner, params: { id }, body: { vocabulary: [] } });
    expect([emptied.status, emptied.data]).toMatchObject([200, { vocabulary: [] }]);
  });

  it("keeps the listening environment: normal when absent, noisy when chosen, and refuses any other value", async () => {
    const created = await call(createAgent, { method: "POST", cookie: owner, body: { name: "Ambiente", engine: "simulated" } });
    expect(created.data).toMatchObject({ listeningEnvironment: "normal" });
    const id = (created.data as { id: string }).id;
    expect(await stored("select listening_environment from agents where id = $1", [id])).toEqual({ listening_environment: "normal" });

    const noisy = await call(patchAgent, { method: "PATCH", cookie: owner, params: { id }, body: { listeningEnvironment: "noisy" } });
    expect([noisy.status, noisy.data]).toMatchObject([200, { listeningEnvironment: "noisy" }]);
    expect(await stored("select listening_environment from agents where id = $1", [id])).toEqual({ listening_environment: "noisy" });
    // Mudar outro campo não mexe no ambiente.
    expect((await call(patchAgent, { method: "PATCH", cookie: owner, params: { id }, body: { enabled: false } })).data).toMatchObject({ listeningEnvironment: "noisy" });

    for (const listeningEnvironment of ["loud", "NOISY", "", null, 1]) {
      const refused = await call(patchAgent, { method: "PATCH", cookie: owner, params: { id }, body: { listeningEnvironment } });
      expect([refused.status, refused.code, refused.message]).toEqual([400, "validation_error", expect.stringMatching(/listeningEnvironment/)]);
    }
    const refusedOnCreate = await call(createAgent, { method: "POST", cookie: owner, body: { name: "Z", engine: "simulated", listeningEnvironment: "loud" } });
    expect([refusedOnCreate.status, refusedOnCreate.code]).toEqual([400, "validation_error"]);
    expect(await stored("select listening_environment from agents where id = $1", [id])).toEqual({ listening_environment: "noisy" });

    const createdNoisy = await call(createAgent, { method: "POST", cookie: owner, body: { name: "Obra", engine: "simulated", listeningEnvironment: "noisy" } });
    expect(createdNoisy.data).toMatchObject({ listeningEnvironment: "noisy" });
    const back = await call(patchAgent, { method: "PATCH", cookie: owner, params: { id }, body: { listeningEnvironment: "normal" } });
    expect([back.status, back.data]).toMatchObject([200, { listeningEnvironment: "normal" }]);
  });

  it("keeps the return of an unanswered transfer: on when absent, off when chosen, and untouched by saving another field", async () => {
    const created = await call(createAgent, { method: "POST", cookie: owner, body: { name: "Volta", engine: "simulated" } });
    expect(created.data).toMatchObject({ transferReturnsToAgent: true });
    const id = (created.data as { id: string }).id;
    expect(await stored("select transfer_returns_to_agent from agents where id = $1", [id])).toEqual({ transfer_returns_to_agent: true });

    const off = await call(patchAgent, { method: "PATCH", cookie: owner, params: { id }, body: { transferReturnsToAgent: false } });
    expect([off.status, off.data]).toMatchObject([200, { transferReturnsToAgent: false }]);
    expect(await stored("select transfer_returns_to_agent from agents where id = $1", [id])).toEqual({ transfer_returns_to_agent: false });
    // Mudar outro campo não liga a chave de novo.
    expect((await call(patchAgent, { method: "PATCH", cookie: owner, params: { id }, body: { enabled: false } })).data).toMatchObject({ transferReturnsToAgent: false });
    for (const transferReturnsToAgent of ["true", null, 1]) {
      const refused = await call(patchAgent, { method: "PATCH", cookie: owner, params: { id }, body: { transferReturnsToAgent } });
      expect([refused.status, refused.code, refused.message]).toEqual([400, "validation_error", expect.stringMatching(/transferReturnsToAgent/)]);
    }
    const createdOff = await call(createAgent, { method: "POST", cookie: owner, body: { name: "Sem volta", engine: "simulated", transferReturnsToAgent: false } });
    expect(createdOff.data).toMatchObject({ transferReturnsToAgent: false });
  });

  it("keeps where the transfer goes: the number by default, or the Atendimento Único attendants", async () => {
    const created = await call(createAgent, { method: "POST", cookie: owner, body: { name: "Atendentes", engine: "simulated", transferTarget: "attendants" } });
    expect(created.data).toMatchObject({ transferTarget: "attendants" });
    const id = (created.data as { id: string }).id;
    expect(await stored("select transfer_target from agents where id = $1", [id])).toEqual({ transfer_target: "attendants" });
    // Mudar outro campo não troca o destino.
    expect((await call(patchAgent, { method: "PATCH", cookie: owner, params: { id }, body: { enabled: false } })).data).toMatchObject({ transferTarget: "attendants" });
    const back = await call(patchAgent, { method: "PATCH", cookie: owner, params: { id }, body: { transferTarget: "e164" } });
    expect([back.status, back.data]).toMatchObject([200, { transferTarget: "e164" }]);
    expect((await call(createAgent, { method: "POST", cookie: owner, body: { name: "Padrão", engine: "simulated" } })).data).toMatchObject({ transferTarget: "e164" });
    const refused = await call(createAgent, { method: "POST", cookie: owner, body: { name: "Fila", engine: "simulated", transferTarget: "fila" } });
    expect([refused.status, refused.code]).toEqual([400, "validation_error"]);
  });

  it("keeps the \"are you still there?\" switch: on when absent, off when chosen, and untouched by saving another field", async () => {
    const created = await call(createAgent, { method: "POST", cookie: owner, body: { name: "Calado", engine: "simulated" } });
    expect(created.data).toMatchObject({ callerIdleGuard: true });
    const id = (created.data as { id: string }).id;
    expect(await stored("select caller_idle_guard from agents where id = $1", [id])).toEqual({ caller_idle_guard: true });

    const off = await call(patchAgent, { method: "PATCH", cookie: owner, params: { id }, body: { callerIdleGuard: false } });
    expect([off.status, off.data]).toMatchObject([200, { callerIdleGuard: false }]);
    expect(await stored("select caller_idle_guard from agents where id = $1", [id])).toEqual({ caller_idle_guard: false });
    // Mudar outro campo não liga a chave de novo.
    expect((await call(patchAgent, { method: "PATCH", cookie: owner, params: { id }, body: { enabled: false } })).data).toMatchObject({ callerIdleGuard: false });
    const on = await call(patchAgent, { method: "PATCH", cookie: owner, params: { id }, body: { callerIdleGuard: true } });
    expect([on.status, on.data]).toMatchObject([200, { callerIdleGuard: true }]);
    expect(await stored("select caller_idle_guard from agents where id = $1", [id])).toEqual({ caller_idle_guard: true });
    for (const callerIdleGuard of ["false", null, 0]) {
      const refused = await call(patchAgent, { method: "PATCH", cookie: owner, params: { id }, body: { callerIdleGuard } });
      expect([refused.status, refused.code, refused.message]).toEqual([400, "validation_error", expect.stringMatching(/callerIdleGuard/)]);
    }
    const createdOff = await call(createAgent, { method: "POST", cookie: owner, body: { name: "Sem lembrete", engine: "simulated", callerIdleGuard: false } });
    expect(createdOff.data).toMatchObject({ callerIdleGuard: false });
  });

  it("keeps what happens when the call drops: off when absent, task when chosen, and refuses the modes this slice has no path for", async () => {
    const created = await call(createAgent, { method: "POST", cookie: owner, body: { name: "Queda", engine: "simulated" } });
    expect(created.data).toMatchObject({ dropFollowUp: "off" });
    const id = (created.data as { id: string }).id;
    expect(await stored("select drop_follow_up from agents where id = $1", [id])).toEqual({ drop_follow_up: "off" });

    const task = await call(patchAgent, { method: "PATCH", cookie: owner, params: { id }, body: { dropFollowUp: "task" } });
    expect([task.status, task.data]).toMatchObject([200, { dropFollowUp: "task" }]);
    expect(await stored("select drop_follow_up from agents where id = $1", [id])).toEqual({ drop_follow_up: "task" });
    // Mudar outro campo não mexe no modo.
    expect((await call(patchAgent, { method: "PATCH", cookie: owner, params: { id }, body: { enabled: false } })).data).toMatchObject({ dropFollowUp: "task" });

    // O WhatsApp e a religação têm o teste próprio, abaixo.
    for (const dropFollowUp of ["TASK", "", null, 1]) {
      const refused = await call(patchAgent, { method: "PATCH", cookie: owner, params: { id }, body: { dropFollowUp } });
      expect([refused.status, refused.code, refused.message]).toEqual([400, "validation_error", expect.stringMatching(/dropFollowUp/)]);
    }
    const refusedOnCreate = await call(createAgent, { method: "POST", cookie: owner, body: { name: "Z", engine: "simulated", dropFollowUp: "callback" } });
    expect([refusedOnCreate.status, refusedOnCreate.code]).toEqual([400, "validation_error"]);
    expect(await stored("select drop_follow_up from agents where id = $1", [id])).toEqual({ drop_follow_up: "task" });

    const back = await call(patchAgent, { method: "PATCH", cookie: owner, params: { id }, body: { dropFollowUp: "off" } });
    expect([back.status, back.data]).toMatchObject([200, { dropFollowUp: "off" }]);
  });
});

describe("agents: a mensagem no WhatsApp para quem ligou (R2, fatia 2)", () => {
  it("refuses whatsapp without a connector or without trusting the caller id, with the reason, and accepts it with both", async () => {
    const own = await createOrganization(panel.app, "drop whatsapp");
    const cookie = (await createUser(panel.app, own, "owner")).cookie;
    const read = (id: string) => withOrg(panel.app, own, (q) => q.one("select drop_follow_up, drop_follow_up_message from agents where id = $1", [id]));
    const created = await call(createAgent, { method: "POST", cookie, body: { name: "Queda WA", engine: "simulated" } });
    expect(created.data).toMatchObject({ dropFollowUp: "off", dropFollowUpMessage: null });
    const id = (created.data as { id: string }).id;
    const choose = (body: object) => call(patchAgent, { method: "PATCH", cookie, params: { id }, body });

    const noConnector = await choose({ dropFollowUp: "whatsapp" });
    expect([noConnector.status, noConnector.code]).toEqual([400, "drop_follow_up_whatsapp_not_connected"]);
    const onCreate = await call(createAgent, { method: "POST", cookie, body: { name: "Z", engine: "simulated", dropFollowUp: "whatsapp" } });
    expect([onCreate.status, onCreate.code]).toEqual([400, "drop_follow_up_whatsapp_not_connected"]);

    await call(putSetting, { method: "PUT", cookie, params: { key: "whatsapp.connector" }, body: { value: { type: "webhook", url: "https://hooks.example.test/wa", token: "t" } } });
    const untrusted = await choose({ dropFollowUp: "whatsapp" });
    expect([untrusted.status, untrusted.code]).toEqual([400, "drop_follow_up_caller_id_not_trusted"]);
    await call(putSetting, { method: "PUT", cookie, params: { key: "whatsapp.trust_caller_id" }, body: { value: false } });
    expect((await choose({ dropFollowUp: "whatsapp" })).code).toBe("drop_follow_up_caller_id_not_trusted");
    expect(await read(id)).toEqual({ drop_follow_up: "off", drop_follow_up_message: null });

    await call(putSetting, { method: "PUT", cookie, params: { key: "whatsapp.trust_caller_id" }, body: { value: true } });
    const chosen = await choose({ dropFollowUp: "whatsapp", dropFollowUpMessage: "  Sua ligação caiu. Ligue de novo.  " });
    expect([chosen.status, chosen.data]).toMatchObject([200, { dropFollowUp: "whatsapp", dropFollowUpMessage: "Sua ligação caiu. Ligue de novo." }]);
    expect(await read(id)).toEqual({ drop_follow_up: "whatsapp", drop_follow_up_message: "Sua ligação caiu. Ligue de novo." });

    // O ajuste desligado depois: a rota não deixa escolher de novo, mas os outros campos continuam salvando
    // (a revisão é que grava mode_unavailable e abre a pendência).
    await call(putSetting, { method: "PUT", cookie, params: { key: "whatsapp.trust_caller_id" }, body: { value: false } });
    expect((await choose({ dropFollowUp: "whatsapp" })).code).toBe("drop_follow_up_caller_id_not_trusted");
    expect((await choose({ enabled: false })).data).toMatchObject({ enabled: false, dropFollowUp: "whatsapp" });
    expect((await choose({ dropFollowUp: "task" })).data).toMatchObject({ dropFollowUp: "task" });
  });

  it("keeps the message text up to 300 characters, empty as null, and never more", async () => {
    const id = await newAgent("Queda texto");
    const patch = (dropFollowUpMessage: unknown) => call(patchAgent, { method: "PATCH", cookie: owner, params: { id }, body: { dropFollowUpMessage } });
    expect((await patch("x".repeat(300))).status).toBe(200);
    const tooLong = await patch("x".repeat(301));
    expect([tooLong.status, tooLong.code, tooLong.message]).toEqual([400, "validation_error", expect.stringMatching(/dropFollowUpMessage/)]);
    expect(await stored("select char_length(drop_follow_up_message) as n from agents where id = $1", [id])).toEqual({ n: 300 });
    expect((await patch("   ")).data).toMatchObject({ dropFollowUpMessage: null });
    expect((await patch(null)).data).toMatchObject({ dropFollowUpMessage: null });
    // O banco confere o mesmo teto, para o texto gravado fora da rota.
    await expect(withOrg(panel.app, org, (q) => q.exec("update agents set drop_follow_up_message = $2 where id = $1", [id, "x".repeat(301)]))).rejects.toThrow(/check/);
  });
});

describe("agents: a religação (R2, fatia 4)", () => {
  it("refuses call_back while outbound calls are off, even called directly, and accepts it once they are on", async () => {
    const own = await createOrganization(panel.app, "drop call back");
    const cookie = (await createUser(panel.app, own, "owner")).cookie;
    const read = (id: string) => withOrg(panel.app, own, (q) => q.one("select drop_follow_up from agents where id = $1", [id]));
    const created = await call(createAgent, { method: "POST", cookie, body: { name: "Queda religação", engine: "simulated" } });
    const id = (created.data as { id: string }).id;
    const choose = (body: object) => call(patchAgent, { method: "PATCH", cookie, params: { id }, body });

    // A organização nasce com a política desligada: a rota recusa com o código próprio, na criação e na edição.
    const off = await choose({ dropFollowUp: "call_back" });
    expect([off.status, off.code]).toEqual([400, "drop_follow_up_outbound_disabled"]);
    const onCreate = await call(createAgent, { method: "POST", cookie, body: { name: "Z", engine: "simulated", dropFollowUp: "call_back" } });
    expect([onCreate.status, onCreate.code]).toEqual([400, "drop_follow_up_outbound_disabled"]);
    expect(await read(id)).toEqual({ drop_follow_up: "off" });
    // Sem linha em `outbound_policy` (instalação antiga), vale a padrão: desligada.
    await withOrg(panel.app, own, (q) => q.exec("delete from outbound_policy"));
    expect((await choose({ dropFollowUp: "call_back" })).code).toBe("drop_follow_up_outbound_disabled");

    const on = await call(putPolicy, { method: "PUT", cookie, body: { enabled: true, purpose: "Retornar ligações que caíram", legalBasis: "Legítimo interesse" } });
    expect(on.status).toBe(200);
    const chosen = await choose({ dropFollowUp: "call_back" });
    expect([chosen.status, chosen.data]).toMatchObject([200, { dropFollowUp: "call_back" }]);
    expect(await read(id)).toEqual({ drop_follow_up: "call_back" });
    const createdOn = await call(createAgent, { method: "POST", cookie, body: { name: "Queda religação 2", engine: "simulated", dropFollowUp: "call_back" } });
    expect(createdOn.data).toMatchObject({ dropFollowUp: "call_back" });
    // A política ligada desta organização não vale para outra, que continua com a dela desligada.
    const elsewhere = await newAgent("Queda religação de outra");
    expect((await stored<boolean>("select enabled from outbound_policy"))?.enabled ?? false).toBe(false);
    expect((await call(patchAgent, { method: "PATCH", cookie: owner, params: { id: elsewhere }, body: { dropFollowUp: "call_back" } })).code).toBe("drop_follow_up_outbound_disabled");

    // A política desligada depois: a rota não deixa escolher de novo, mas os outros campos continuam
    // salvando (a revisão é que grava mode_unavailable e abre a pendência, fatia 3).
    await call(putPolicy, { method: "PUT", cookie, body: { enabled: false } });
    expect((await choose({ dropFollowUp: "call_back" })).code).toBe("drop_follow_up_outbound_disabled");
    expect((await choose({ enabled: false })).data).toMatchObject({ enabled: false, dropFollowUp: "call_back" });
    expect((await choose({ dropFollowUp: "task" })).data).toMatchObject({ dropFollowUp: "task" });
  });
});

describe("secrets", () => {
  it("stores an engine key encrypted and never sends it back", async () => {
    const key = "sk-test-do-not-leak-1234567890";
    const params = { key: "engine.openai-realtime.api_key" };
    const saved = await call(putSetting, { method: "PUT", cookie: owner, params, body: { value: key } });
    const read = await call(getSetting, { cookie: owner, params });
    const engines = await call(listEngines, { cookie: owner });
    // Gravar testa a chave; aqui o provedor não responde (o `fetch` do teste recusa tudo).
    expect(saved.data).toEqual({ key: params.key, value: { configured: true }, check: expect.objectContaining({ result: "unreachable" }) });
    expect(read.data).toEqual({ key: params.key, value: { configured: true } });
    for (const response of [saved, read, engines]) expect(response.text).not.toContain(key);
    expect(engines.data).toContainEqual(expect.objectContaining({ id: "openai-realtime", requiresKey: true, keyConfigured: true }));
    expect(engines.data).toContainEqual(expect.objectContaining({ id: "simulated", requiresKey: false }));
    // A tela escolhe a voz pela lista do motor; o simulado não oferece escolha.
    expect(engines.data).toContainEqual(expect.objectContaining({ id: "openai-realtime", defaultVoice: "marin", voices: expect.arrayContaining([{ id: "cedar", recommended: true }]) }));
    expect(engines.data).toContainEqual(expect.objectContaining({ id: "simulated", voices: [], defaultVoice: null }));
    // Onde o áudio é processado chega à tela como o motor declara.
    expect(engines.data).toContainEqual(expect.objectContaining({ id: "simulated", provider: "none", processingLocation: { kind: "this-server" } }));
    expect(engines.data).toContainEqual(expect.objectContaining({ id: "openai-realtime", provider: "openai", processingLocation: { kind: "undeclared" } }));

    const row = await stored<unknown>("select value, secret from settings where key = $1", [params.key]);
    expect(row?.secret).toBe(true);
    expect(JSON.stringify(row?.value)).not.toContain(key);
    expect(decryptSecret(String(row?.value), SECRET_KEY)).toBe(key);

    await call(putSetting, { method: "PUT", cookie: owner, params, body: { value: null } });
    expect((await call(getSetting, { cookie: owner, params })).data).toEqual({ key: params.key, value: null });
  });

  it("keeps the WhatsApp connector token out of the answer and keeps it when the form sends none", async () => {
    const params = { key: "whatsapp.connector" };
    const token = "connector-token-do-not-leak";
    const saved = await call(putSetting, { method: "PUT", cookie: owner, params, body: { value: { type: "webhook", url: "https://hooks.example.test/wa", token } } });
    expect(saved.data).toEqual({ key: params.key, value: { type: "webhook", url: "https://hooks.example.test/wa", token: { configured: true } } });
    expect(saved.text).not.toContain(token);

    // Mesmo endereço e mesmo tipo, sem token: o gravado continua.
    const same = await call(putSetting, { method: "PUT", cookie: owner, params, body: { value: { type: "webhook", url: "https://hooks.example.test/wa" } } });
    expect(same.status).toBe(200);
    const row = () => stored<{ type: string; url: string; token: string }>("select value from settings where key = $1", [params.key]);
    expect(decryptSecret((await row())?.value?.token ?? "", SECRET_KEY)).toBe(token);
  });

  it("never carries the WhatsApp token to another address or another connector type", async () => {
    const params = { key: "whatsapp.connector" };
    const token = "connector-token-stays-home";
    const put = (value: unknown) => call(putSetting, { method: "PUT", cookie: owner, params, body: { value } });
    await put({ type: "webhook", url: "https://hooks.example.test/wa", token });
    const before = await stored<unknown>("select value from settings where key = $1", [params.key]);

    for (const value of [{ type: "webhook", url: "https://attacker.example.test/collect" }, { type: "deskcomm", url: "https://hooks.example.test/wa" }]) {
      const moved = await put(value);
      expect([moved.status, moved.code]).toEqual([400, "token_required"]);
    }
    expect(await stored<unknown>("select value from settings where key = $1", [params.key])).toEqual(before);

    const replaced = await put({ type: "webhook", url: "https://new.example.test/wa", token: "brand-new-token" });
    expect(replaced.status).toBe(200);
    const row = await stored<{ url: string; token: string }>("select value from settings where key = $1", [params.key]);
    expect([row?.value?.url, decryptSecret(row?.value?.token ?? "", SECRET_KEY)]).toEqual(["https://new.example.test/wa", "brand-new-token"]);
  });

  it("the deskcomm connector with the CRM address keeps the address and the channel, and the token stays with the same CRM", async () => {
    const params = { key: "whatsapp.connector" };
    const token = "dsk_token-do-crm";
    const put = (value: unknown) => call(putSetting, { method: "PUT", cookie: owner, params, body: { value } });
    const row = () => stored<Record<string, string>>("select value from settings where key = $1", [params.key]);
    const crmUrl = "https://crm.example.test";
    const channel = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c77";

    // Com o endereço do CRM, a `url` gravada é o mesmo endereço, sem a barra final.
    const saved = await put({ type: "deskcomm", url: `${crmUrl}/`, crmUrl: `${crmUrl}/`, token });
    expect(saved.data).toEqual({ key: params.key, value: { type: "deskcomm", url: crmUrl, crmUrl, token: { configured: true } } });
    expect(saved.text).not.toContain(token);

    // Escolher o canal no mesmo CRM, sem token: o gravado continua, e o canal volta na leitura.
    const withChannel = await put({ type: "deskcomm", url: crmUrl, crmUrl, channelSessionId: channel, channelLabel: "Número da loja" });
    expect(withChannel.data).toEqual({ key: params.key, value: { type: "deskcomm", url: crmUrl, crmUrl, channelSessionId: channel, channelLabel: "Número da loja", token: { configured: true } } });
    expect(decryptSecret((await row())?.value?.token ?? "", SECRET_KEY)).toBe(token);

    // Voltar à regra do CRM tira o canal e mantém o token.
    await put({ type: "deskcomm", url: crmUrl, crmUrl });
    expect(await row()).toMatchObject({ value: { type: "deskcomm", url: crmUrl, crmUrl } });
    expect((await row())?.value).not.toHaveProperty("channelSessionId");
    expect(decryptSecret((await row())?.value?.token ?? "", SECRET_KEY)).toBe(token);
  });

  it("never carries the token to another CRM, nor between the old format and the CRM contract on the same address", async () => {
    const params = { key: "whatsapp.connector" };
    const put = (value: unknown) => call(putSetting, { method: "PUT", cookie: owner, params, body: { value } });
    const before = async () => stored<unknown>("select value from settings where key = $1", [params.key]);

    await put({ type: "deskcomm", url: "https://crm.example.test", token: "legado" });
    const legacy = await before();
    // O mesmo endereço passando a ser lido como CRM: o token foi dado a um intermediário, e não ao CRM.
    expect(refusalOf(await put({ type: "deskcomm", url: "https://crm.example.test", crmUrl: "https://crm.example.test" }))).toEqual([400, "token_required"]);
    expect(await before()).toEqual(legacy);

    await put({ type: "deskcomm", url: "https://crm.example.test", crmUrl: "https://crm.example.test", token: "do-crm" });
    const crm = await before();
    for (const value of [
      { type: "deskcomm", url: "https://outro-crm.example.test", crmUrl: "https://outro-crm.example.test" },
      { type: "deskcomm", url: "https://crm.example.test" },
    ]) {
      expect(refusalOf(await put(value))).toEqual([400, "token_required"]);
    }
    expect(await before()).toEqual(crm);
  });

  it("refuses the CRM fields where they do not belong", async () => {
    const params = { key: "whatsapp.connector" };
    const put = (value: unknown) => call(putSetting, { method: "PUT", cookie: owner, params, body: { value } });
    const channel = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c77";
    for (const value of [
      { type: "webhook", url: "https://hooks.example.test/wa", crmUrl: "https://hooks.example.test", token: "t" },
      { type: "deskcomm", url: "https://crm.example.test", channelSessionId: channel, token: "t" },
      { type: "deskcomm", url: "https://crm.example.test", crmUrl: "https://crm.example.test", channelLabel: "sem canal", token: "t" },
      { type: "deskcomm", url: "https://crm.example.test", crmUrl: "https://crm.example.test", channelSessionId: "não-é-uuid", token: "t" },
      { type: "deskcomm", url: "https://crm.example.test", crmUrl: "ftp://crm.example.test", token: "t" },
    ]) {
      expect(refusalOf(await put(value))).toEqual([400, "validation_error"]);
    }
  });

  it("keeps a webhook token only for the item whose name and address are both unchanged", async () => {
    const params = { key: "webhooks.allowed" };
    const put = (value: unknown) => call(putSetting, { method: "PUT", cookie: owner, params, body: { value } });
    const tokens = async (): Promise<Record<string, string | undefined>> => {
      const row = await stored<Array<{ name: string; token?: string }>>("select value from settings where key = $1", [params.key]);
      return Object.fromEntries((row?.value ?? []).map((hook) => [hook.name, hook.token === undefined ? undefined : decryptSecret(hook.token, SECRET_KEY)]));
    };
    const original = [
      { name: "crm", url: "https://crm.example.test/hook", token: "crm-token" },
      { name: "erp", url: "https://erp.example.test/hook", token: "erp-token" },
      { name: "agenda", url: "https://agenda.example.test/hook", token: "agenda-token" },
    ];
    await put(original);

    const changed = await put([
      { name: "crm", url: "https://crm.example.test/hook" }, // igual: mantém
      { name: "erp", url: "https://attacker.example.test/collect" }, // endereço trocado, mesmo nome: perde
      { name: "agenda-renamed", url: "https://agenda.example.test/hook" }, // renomeado, mesmo endereço: perde
    ]);
    expect(changed.data).toEqual({
      key: params.key,
      value: [
        { name: "crm", url: "https://crm.example.test/hook", token: { configured: true }, timeoutSeconds: 10, events: [] },
        { name: "erp", url: "https://attacker.example.test/collect", token: { configured: false }, timeoutSeconds: 10, events: [] },
        { name: "agenda-renamed", url: "https://agenda.example.test/hook", token: { configured: false }, timeoutSeconds: 10, events: [] },
      ],
    });
    expect(await tokens()).toEqual({ crm: "crm-token", erp: undefined, "agenda-renamed": undefined });
    expect(changed.text).not.toMatch(/crm-token|erp-token|agenda-token/);
  });

  it("does not send the stored line password to a different provider address or user", async () => {
    const password = "trunk-password-stays-home";
    const created = await call(createTrunk, { method: "POST", cookie: owner, body: { name: "Segura", host: "sip.example.test", username: "5531", password, authMode: "register" } });
    const id = (created.data as { id: string }).id;
    const row = () => stored<string | null>("select name, host, username, auth_mode, secret_enc from trunks where id = $1", [id]);
    const patch = (body: unknown) => call(patchTrunk, { method: "PATCH", cookie: owner, params: { id }, body });
    const before = await row();

    for (const body of [{ host: "attacker.example.test" }, { username: "someone-else" }]) {
      const refused = await patch(body);
      expect([refused.status, refused.code]).toEqual([400, "password_required"]);
    }
    expect(await row()).toEqual(before);

    // Só o nome: o destino é o mesmo, a senha fica.
    expect((await patch({ name: "Segura 2", host: "sip.example.test" })).status).toBe(200);
    expect(decryptSecret((await row())?.secret_enc ?? "", SECRET_KEY)).toBe(password);

    expect((await patch({ host: "sip2.example.test", password: "new-password" })).status).toBe(200);
    const moved = await row();
    expect([moved?.host, decryptSecret(moved?.secret_enc ?? "", SECRET_KEY)]).toEqual(["sip2.example.test", "new-password"]);

    // Autenticação por IP não tem senha: a antiga é apagada, não reaproveitada.
    expect((await patch({ authMode: "ip", host: "203.0.113.61" })).data).toMatchObject({ secret: { configured: false } });
    expect((await row())?.secret_enc).toBeNull();
  });

  it("stores the line password encrypted and answers only that it is configured", async () => {
    const password = "trunk-password-do-not-leak";
    const created = await call(createTrunk, { method: "POST", cookie: owner, body: { name: "Operadora", host: "sip.example.test:5060", username: "5531", password, authMode: "register", callerId: "31 3333-4444" } });
    expect(created.data).toMatchObject({ secret: { configured: true }, callerId: "+553133334444", status: "unverified", applied: false });
    const id = (created.data as { id: string }).id;
    const patched = await call(patchTrunk, { method: "PATCH", cookie: owner, params: { id }, body: { name: "Operadora X" } });
    const listed = await call(listTrunks, { cookie: owner });
    for (const response of [created, patched, listed]) {
      expect(response.text).not.toContain(password);
      expect(response.text).not.toContain("secret_enc");
    }
    const row = await stored<string>("select secret_enc from trunks where id = $1", [id]);
    expect(row?.secret_enc).not.toContain(password);
    expect(decryptSecret(row?.secret_enc ?? "", SECRET_KEY)).toBe(password);

    const injected = await call(patchTrunk, { method: "PATCH", cookie: owner, params: { id }, body: { host: "sip.example.test\n[evil]" } });
    expect(injected.code).toBe("validation_error");
  });
});

describe("settings", () => {
  it("refuses a key outside the known list, on read and on write", async () => {
    const params = { key: "feature.flags" };
    const write = await call(putSetting, { method: "PUT", cookie: owner, params, body: { value: true } });
    const read = await call(getSetting, { cookie: owner, params });
    expect([write.status, write.code, read.status, read.code]).toEqual([400, "unknown_setting", 400, "unknown_setting"]);
    expect(await stored("select key from settings where key = $1", [params.key])).toBeNull();
  });

  it("saves a text with U+0000 and a lone surrogate (the jsonb refuses both), without them", async () => {
    const write = await call(putSetting, { method: "PUT", cookie: owner, params: { key: "recording_notice.text" }, body: { value: "Esta ligação\u0000 é gravada\uD83D." } });
    expect(write.status).toBe(200);
    expect(await stored("select value from settings where key = 'recording_notice.text'")).toEqual({ value: "Esta ligação é gravada\uFFFD." });
  });

  it("validates each known key with its own schema", async () => {
    const put = (key: string, value: unknown) => call(putSetting, { method: "PUT", cookie: owner, params: { key }, body: { value } });
    expect((await put("network.public_ip", "not an ip")).code).toBe("validation_error");
    expect((await put("engine.default", "made-up")).code).toBe("validation_error");
    expect((await put("webhooks.allowed", [{ name: "crm", url: "ftp://example.test" }])).code).toBe("validation_error");
    expect((await put("network.public_ip", "203.0.113.10")).data).toEqual({ key: "network.public_ip", value: "203.0.113.10" });
    expect((await put("engine.default", "gemini-live")).status).toBe(200);
    const hooks = await put("webhooks.allowed", [{ name: "crm", url: "https://crm.example.test/hook", token: "hook-token" }]);
    expect(hooks.data).toEqual({ key: "webhooks.allowed", value: [{ name: "crm", url: "https://crm.example.test/hook", token: { configured: true }, timeoutSeconds: 10, events: [] }] });
  });

  it("keeps a webhook timeout as a whole number from 1 to 30 seconds, and reads an old list without it as 10", async () => {
    const params = { key: "webhooks.allowed" };
    const put = (value: unknown) => call(putSetting, { method: "PUT", cookie: owner, params, body: { value } });
    const hook = (timeoutSeconds: unknown) => [{ name: "crm", url: "https://crm.example.test/hook", timeoutSeconds }];
    await put([{ name: "crm", url: "https://crm.example.test/hook" }]);
    const before = await stored<unknown>("select value from settings where key = $1", [params.key]);

    for (const bad of [0, 31, 2.5, -1, "15", null]) expect((await put(hook(bad))).code, JSON.stringify(bad)).toBe("validation_error");
    expect(await stored<unknown>("select value from settings where key = $1", [params.key])).toEqual(before);

    // A lista antiga, gravada sem o campo: a leitura diz o prazo que vale.
    await withOrg(panel.app, org, (q) => q.exec("update settings set value = $2 where key = $1", [params.key, JSON.stringify([{ name: "crm", url: "https://crm.example.test/hook" }])]));
    expect((await call(getSetting, { cookie: owner, params })).data).toEqual({ key: params.key, value: [{ name: "crm", url: "https://crm.example.test/hook", token: { configured: false }, timeoutSeconds: 10, events: [] }] });

    for (const good of [1, 30, 15]) expect((await put(hook(good))).data).toEqual({ key: params.key, value: [{ name: "crm", url: "https://crm.example.test/hook", token: { configured: false }, timeoutSeconds: good, events: [] }] });
    expect((await stored<Array<{ timeoutSeconds?: number }>>("select value from settings where key = $1", [params.key]))?.value?.[0]?.timeoutSeconds).toBe(15);
  });

  it("keeps the events a webhook asks for: only call.report, none by default, and an empty list is not stored", async () => {
    const params = { key: "webhooks.allowed" };
    const put = (value: unknown) => call(putSetting, { method: "PUT", cookie: owner, params, body: { value } });
    const hook = (events: unknown) => [{ name: "crm", url: "https://crm.example.test/hook", events }];
    await put([{ name: "crm", url: "https://crm.example.test/hook" }]);
    const before = await stored<unknown>("select value from settings where key = $1", [params.key]);

    for (const bad of [["call.started"], ["call.report", "call.report"], "call.report", [1], null]) expect((await put(hook(bad))).code, JSON.stringify(bad)).toBe("validation_error");
    expect(await stored<unknown>("select value from settings where key = $1", [params.key])).toEqual(before);

    const asked = await put(hook(["call.report"]));
    expect(asked.data).toEqual({ key: params.key, value: [{ name: "crm", url: "https://crm.example.test/hook", token: { configured: false }, timeoutSeconds: 10, events: ["call.report"] }] });
    expect((await stored<Array<{ events?: string[] }>>("select value from settings where key = $1", [params.key]))?.value?.[0]?.events).toEqual(["call.report"]);

    // Desmarcar é a lista vazia, e ela não fica gravada: volta a ser o de fábrica.
    expect((await put(hook([]))).data).toEqual({ key: params.key, value: [{ name: "crm", url: "https://crm.example.test/hook", token: { configured: false }, timeoutSeconds: 10, events: [] }] });
    expect((await stored<Array<Record<string, unknown>>>("select value from settings where key = $1", [params.key]))?.value?.[0]).not.toHaveProperty("events");
  });

  it("keeps inbound.max_concurrent_calls as a whole number from 1 to 50 that shows the factory value until saved", async () => {
    const params = { key: "inbound.max_concurrent_calls" };
    const put = (value: unknown, cookie = owner) => call(putSetting, { method: "PUT", cookie, params, body: { value } });
    expect((await call(getSetting, { cookie: owner, params })).data).toEqual({ key: params.key, value: 5 });

    for (const bad of [0, 51, 2.5, -1, "5", true]) expect((await put(bad)).code, JSON.stringify(bad)).toBe("validation_error");
    expect((await put(10, operator.cookie)).status).toBe(403);
    expect(await stored("select value from settings where key = $1", [params.key])).toBeNull();

    for (const good of [1, 50, 12]) expect((await put(good)).data).toEqual({ key: params.key, value: good });
    expect(await stored("select value, secret from settings where key = $1", [params.key])).toEqual({ value: 12, secret: false });
    expect((await call(getSetting, { cookie: owner, params })).data).toEqual({ key: params.key, value: 12 });
  });

  it.each(["calls.outcome_enabled", "calls.analysis_enabled", "calls.auto_transcription_enabled"])("keeps %s off until an owner or admin turns it on, and an operator cannot", async (key) => {
    const params = { key };
    const put = (value: unknown, cookie = owner) => call(putSetting, { method: "PUT", cookie, params, body: { value } });
    expect((await call(getSetting, { cookie: owner, params })).data).toEqual({ key: params.key, value: false });

    for (const bad of ["true", 1, { enabled: true }]) expect((await put(bad)).code, JSON.stringify(bad)).toBe("validation_error");
    expect((await put(true, operator.cookie)).status).toBe(403);
    expect(await stored("select value from settings where key = $1", [params.key])).toBeNull();

    expect((await put(true)).data).toEqual({ key: params.key, value: true });
    expect(await stored("select value, secret from settings where key = $1", [params.key])).toEqual({ value: true, secret: false });
    expect((await put(null)).data).toEqual({ key: params.key, value: null });
    expect((await call(getSetting, { cookie: owner, params })).data).toEqual({ key: params.key, value: false });
  });

  it.each(["whatsapp.trust_caller_id", "whatsapp.notify_owner_on_call_end"])("keeps %s as a plain boolean that starts unset, and an operator cannot change it", async (key) => {
    const params = { key };
    const put = (value: unknown, cookie = owner) => call(putSetting, { method: "PUT", cookie, params, body: { value } });
    // Sem linha gravada quem lê entende desligado: enviar para quem ligou pede confirmação, e o
    // aviso de fim de ligação pelo WhatsApp não sai.
    expect((await call(getSetting, { cookie: owner, params })).data).toEqual({ key: params.key, value: null });

    for (const bad of ["true", 1, { enabled: true }]) expect((await put(bad)).code, JSON.stringify(bad)).toBe("validation_error");
    expect((await put(true, operator.cookie)).status).toBe(403);
    expect(await stored("select value from settings where key = $1", [params.key])).toBeNull();

    expect((await put(true)).data).toEqual({ key: params.key, value: true });
    expect(await stored("select value, secret from settings where key = $1", [params.key])).toEqual({ value: true, secret: false });
    expect((await put(false)).data).toEqual({ key: params.key, value: false });
    expect(await stored("select value from settings where key = $1", [params.key])).toEqual({ value: false });
  });
});

describe("approvals", () => {
  const pendingApproval = async (expiresAt: Date): Promise<string> => {
    const callId = await createCall(panel.app, org, NOW);
    return insert(panel.app, org, "insert into approvals (organization_id, call_id, question, default_on_timeout, expires_at) values ($1, $2, 'Pode remarcar?', 'denied', $3) returning id", [
      org,
      callId,
      expiresAt,
    ]);
  };

  it("an operator decides a pending request once; the second decision is refused and changes nothing", async () => {
    const id = await pendingApproval(new Date(NOW.getTime() + 60_000));
    const first = await call(decide, { method: "POST", cookie: operator.cookie, params: { id }, body: { decision: "approved" } });
    expect(first.data).toMatchObject({ id, status: "approved" });

    const second = await call(decide, { method: "POST", cookie: owner, params: { id }, body: { decision: "denied" } });
    expect([second.status, second.code]).toEqual([409, "already_decided"]);
    expect(await stored("select status, decided_by from approvals where id = $1", [id])).toEqual({ status: "approved", decided_by: operator.id });
  });

  it("of two simultaneous decisions, exactly one wins", async () => {
    const id = await pendingApproval(new Date(NOW.getTime() + 60_000));
    const results = await Promise.all(["approved", "denied"].map((decision) => call(decide, { method: "POST", cookie: owner, params: { id }, body: { decision } })));
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
  });

  it("refuses a decision after the deadline, even if the request is still marked pending", async () => {
    const id = await pendingApproval(new Date(NOW.getTime() - 1000));
    const late = await call(decide, { method: "POST", cookie: owner, params: { id }, body: { decision: "approved" } });
    expect([late.status, late.code]).toEqual([409, "approval_expired"]);
    expect(await stored("select status from approvals where id = $1", [id])).toEqual({ status: "pending" });
  });
});

describe("outbound policy", () => {
  it("starts off, and does not turn on without purpose and legal basis", async () => {
    expect((await call(getPolicy, { cookie: owner })).data).toMatchObject({ enabled: false, dailyCapPerLine: 200, windowStart: "09:00", windowEnd: "20:00" });

    for (const body of [{ enabled: true }, { enabled: true, purpose: "Confirmar consultas" }, { enabled: true, purpose: "  ", legalBasis: "Consentimento" }]) {
      const refused = await call(putPolicy, { method: "PUT", cookie: owner, body });
      expect([refused.status, refused.code]).toEqual([400, "purpose_required"]);
    }
    expect(await stored("select enabled from outbound_policy")).toBeNull();

    const on = await call(putPolicy, { method: "PUT", cookie: owner, body: { enabled: true, purpose: "Confirmar consultas", legalBasis: "Consentimento do paciente", windowEnd: "18:30" } });
    expect(on.data).toMatchObject({ enabled: true, windowEnd: "18:30", maxAttemptsPerContact: 3 });
    // Apagar a finalidade com a política ligada também é recusado.
    expect((await call(putPolicy, { method: "PUT", cookie: owner, body: { purpose: null } })).code).toBe("purpose_required");
  });

  it("normalizes pasted numbers for the do-not-call list and refuses the whole batch if one is invalid", async () => {
    const bad = await call(addDoNotCall, { method: "POST", cookie: owner, body: { numbers: ["(31) 99999-8888", "abc"] } });
    expect([bad.status, bad.code, bad.message]).toEqual([400, "invalid_numbers", "abc"]);
    expect((await call(listDoNotCall, { cookie: owner })).data).toEqual([]);

    const added = await call(addDoNotCall, { method: "POST", cookie: owner, body: { numbers: ["(31) 99999-8888", "031999998888", "+55 31 98888 7777"], reason: "Pediu" } });
    expect(added.data).toEqual({ added: 2 });
    const list = (await call(listDoNotCall, { cookie: owner })).data as Array<{ e164: string }>;
    expect(list.map((entry) => entry.e164).sort()).toEqual(["+5531988887777", "+5531999998888"]);

    await call(removeDoNotCall, { method: "DELETE", cookie: owner, body: { number: "31 99999-8888" } });
    expect(((await call(listDoNotCall, { cookie: owner })).data as unknown[]).length).toBe(1);
  });
});

describe("phone numbers", () => {
  it("normalizes the number and refuses one already registered as a validation error", async () => {
    const trunk = ((await call(createTrunk, { method: "POST", cookie: owner, body: { name: "Linha", host: "203.0.113.62", authMode: "ip" } })).data as { id: string }).id;
    const created = await call(createNumber, { method: "POST", cookie: owner, body: { trunkId: trunk, number: "(31) 3222-1100" } });
    expect(created.data).toMatchObject({ e164: "+553132221100", trunkId: trunk, agentId: null });

    const repeated = await call(createNumber, { method: "POST", cookie: owner, body: { trunkId: trunk, number: "+55 31 3222 1100" } });
    expect([repeated.status, repeated.code]).toEqual([400, "number_already_registered"]);
    const noTrunk = await call(createNumber, { method: "POST", cookie: owner, body: { number: "(31) 3222-1101" } });
    expect(noTrunk.code).toBe("validation_error");
  });
});

describe("removing and correcting lines and numbers", () => {
  const newTrunk = async (name: string): Promise<string> =>
    ((await call(createTrunk, { method: "POST", cookie: owner, body: { name, host: "203.0.113.63", authMode: "ip" } })).data as { id: string }).id;
  const newNumber = async (trunkId: string, number: string): Promise<string> =>
    ((await call(createNumber, { method: "POST", cookie: owner, body: { trunkId, number } })).data as { id: string }).id;

  it("corrects a mistyped number, keeps the agent, and refuses a number that already exists", async () => {
    const trunk = await newTrunk("Correção");
    const agent = await newAgent("Atende");
    const id = await newNumber(trunk, "(31) 3555-0001");
    await newNumber(trunk, "(31) 3555-0002");
    await call(patchNumber, { method: "PATCH", cookie: owner, params: { id }, body: { agentId: agent } });

    const fixed = await call(patchNumber, { method: "PATCH", cookie: owner, params: { id }, body: { number: "31 3555-0009" } });
    expect(fixed.data).toMatchObject({ id, e164: "+553135550009", agentId: agent });

    const repeated = await call(patchNumber, { method: "PATCH", cookie: owner, params: { id }, body: { number: "(31) 3555-0002" } });
    expect([repeated.status, repeated.code]).toEqual([400, "number_already_registered"]);
    const invalid = await call(patchNumber, { method: "PATCH", cookie: owner, params: { id }, body: { number: "abc" } });
    expect(invalid.code).toBe("validation_error");
    expect(await stored("select e164, agent_id from phone_numbers where id = $1", [id])).toEqual({ e164: "+553135550009", agent_id: agent });
  });

  it("refuses to remove a line that still has numbers, saying how many, then removes it once they are gone", async () => {
    const trunk = await newTrunk("Com números");
    const numbers = [await newNumber(trunk, "(31) 3666-0001"), await newNumber(trunk, "(31) 3666-0002")];
    panel.voice.requests.length = 0;
    panel.voice.respond = () => Response.json({ applied: true, detail: "1 line(s) written, reloaded and listed by the telephony server.", skipped: [] });

    const refused = await call(deleteTrunk, { method: "DELETE", cookie: owner, params: { id: trunk } });
    expect([refused.status, refused.code]).toEqual([409, "trunk_has_numbers"]);
    expect(refused.message).toContain("2 number");
    expect(await stored("select id from trunks where id = $1", [trunk])).toEqual({ id: trunk });
    expect(panel.voice.requests).toEqual([]);

    for (const id of numbers) expect((await call(deleteNumber, { method: "DELETE", cookie: owner, params: { id } })).status).toBe(200);
    expect((await call(deleteNumber, { method: "DELETE", cookie: owner, params: { id: numbers[0] ?? "" } })).status).toBe(404);
    const listed = (await call(listNumbers, { cookie: owner })).text;
    for (const id of numbers) expect(listed).not.toContain(id);

    const removed = await call(deleteTrunk, { method: "DELETE", cookie: owner, params: { id: trunk } });
    expect(removed.data).toEqual({ applied: true, detail: "1 line(s) written, reloaded and listed by the telephony server." });
    expect(await stored("select id from trunks where id = $1", [trunk])).toBeNull();
    // A linha saiu do banco: o processo de voz é chamado para tirá-la também do servidor de telefonia.
    expect(panel.voice.requests).toEqual([{ url: "http://voice.test/trunks/apply", body: { organizationId: org } }]);
  });

  it("does not claim a line was applied when the voice process says the telephony server did not load it", async () => {
    // O processo de voz responde 200 nos dois casos; o que diz se carregou é o corpo.
    const detail = "The lines were written, but the telephony server did not reload them: connect ECONNREFUSED";
    panel.voice.respond = () => Response.json({ applied: false, detail, skipped: [] });

    const created = await call(createTrunk, { method: "POST", cookie: owner, body: { name: "Asterisk fora", host: "203.0.113.40", authMode: "ip" } });
    expect(created.status).toBe(200);
    expect(created.data).toMatchObject({ applied: false, detail });

    const id = (created.data as { id: string }).id;
    const checked = await call(checkTrunk, { method: "POST", cookie: owner, params: { id } });
    const steps = (checked.data as { steps: Array<{ step: string; status: string; detail: string }> }).steps;
    expect(steps[0]).toEqual({ step: "apply", status: "fail", detail });

    panel.voice.respond = () => Response.json({ applied: true, detail: "1 line(s) written, reloaded and listed by the telephony server.", skipped: [] });
    const renamed = await call(patchTrunk, { method: "PATCH", cookie: owner, params: { id }, body: { name: "Asterisk de volta" } });
    expect(renamed.data).toMatchObject({ applied: true });
  });

  it("treats an answer it cannot read as not applied", async () => {
    panel.voice.respond = () => Response.json({ unexpected: true });
    const created = await call(createTrunk, { method: "POST", cookie: owner, body: { name: "Resposta estranha", host: "203.0.113.41", authMode: "ip" } });
    expect(created.status).toBe(200);
    expect((created.data as { applied: boolean }).applied).toBe(false);
  });

  it("an operator cannot remove or correct anything", async () => {
    const trunk = await newTrunk("Guardada");
    const number = await newNumber(trunk, "(31) 3777-0001");
    const as = { cookie: operator.cookie };
    const attempts = await Promise.all([
      call(deleteNumber, { ...as, method: "DELETE", params: { id: number } }),
      call(patchNumber, { ...as, method: "PATCH", params: { id: number }, body: { number: "(31) 3777-0002" } }),
      call(deleteTrunk, { ...as, method: "DELETE", params: { id: trunk } }),
    ]);
    for (const result of attempts) expect([result.status, result.code]).toEqual([403, "forbidden"]);
    expect(await stored("select e164 from phone_numbers where id = $1", [number])).toEqual({ e164: "+553137770001" });
  });

  it("accepts the provider addresses the voice process supports and refuses anything that could break the configuration", async () => {
    const create = (host: string) => call(createTrunk, { method: "POST", cookie: owner, body: { name: "Host", host, authMode: "ip" } });
    for (const host of ["203.0.113.0/24", "[2001:db8::1]:5060", "2001:db8::1", "100.64.0.0/16", "3fff::/32"]) expect([host, (await create(host)).status]).toEqual([host, 200]);
    for (const host of ["sip.example.test;x", "[evil]", "sip.example.test\n[evil]", "203.0.113.0/99"]) expect([host, (await create(host)).code]).toEqual([host, "validation_error"]);
  });

  it("stores more than one inbound block and an outbound name; extra addresses also in a line that registers, the outbound address only by IP", async () => {
    // Os dois primeiros blocos que a Twilio publica para sinalização; a fonte está no PR.
    const blocks = ["54.172.60.0/30", "54.244.51.0/30"];
    const created = await call(createTrunk, {
      method: "POST",
      cookie: owner,
      body: { name: "Twilio", host: blocks[0], matchExtra: blocks.slice(1), outboundHost: "conta.pstn.twilio.com", authMode: "ip" },
    });
    expect(created.status).toBe(200);
    // O primeiro bloco fica no `host`; os outros entram na lista, na ordem digitada.
    expect(created.data).toMatchObject({ matchExtra: blocks.slice(1), outboundHost: "conta.pstn.twilio.com" });
    const id = (created.data as { id: string }).id;
    const row = await withOrg(panel.app, org, (q) => q.one<{ match_extra: string[]; outbound_host: string | null }>("select match_extra, outbound_host from trunks where id = $1", [id]));
    expect(row).toEqual({ match_extra: blocks.slice(1), outbound_host: "conta.pstn.twilio.com" });
    const listed = (await call(listTrunks, { cookie: owner })).data as Array<{ id: string; matchExtra: string[]; outboundHost: string | null }>;
    expect(listed.find((entry) => entry.id === id)).toMatchObject({ matchExtra: blocks.slice(1), outboundHost: "conta.pstn.twilio.com" });

    // O conjunto liberado é do processo de voz: o painel só devolve o que está gravado (aqui, nada ainda).
    expect(created.data).toMatchObject({ inboundAllowed: [], inboundResolvedAt: null });

    // Na linha por registro, os extras liberam a entrada da operadora que entrega por outro servidor
    // (R14); continuam numéricos. O destino de saída segue só da linha por IP.
    const register = { name: "Registro", host: "sip.example.test", username: "5531", password: "senha-longa", authMode: "register" };
    const registered = await call(createTrunk, { method: "POST", cookie: owner, body: { ...register, matchExtra: blocks } });
    expect(registered.status).toBe(200);
    expect(registered.data).toMatchObject({ authMode: "register", host: "sip.example.test", matchExtra: blocks });
    const registeredName = await call(createTrunk, { method: "POST", cookie: owner, body: { ...register, matchExtra: ["outro.example.test"] } });
    expect([registeredName.status, registeredName.code]).toEqual([400, "trunk_inbound_name"]);
    expect(registeredName.message ?? "").not.toContain("outro.example.test");
    const registeredWide = await call(createTrunk, { method: "POST", cookie: owner, body: { ...register, matchExtra: ["10.0.0.0/8"] } });
    expect([registeredWide.status, registeredWide.code]).toEqual([400, "trunk_block_too_wide"]);
    const registeredOutbound = await call(createTrunk, { method: "POST", cookie: owner, body: { ...register, outboundHost: "conta.pstn.twilio.com" } });
    expect([registeredOutbound.status, registeredOutbound.code]).toEqual([400, "validation_error"]);
    const movedToRegister = await call(patchTrunk, { method: "PATCH", cookie: owner, params: { id }, body: { authMode: "register", username: "5531", password: "senha-longa" } });
    expect([movedToRegister.status, movedToRegister.code]).toEqual([400, "validation_error"]);

    // Campo vazio limpa o destino de saída; a lista vazia volta a linha ao caso de um endereço só.
    const cleared = await call(patchTrunk, { method: "PATCH", cookie: owner, params: { id }, body: { outboundHost: "", matchExtra: [] } });
    expect(cleared.data).toMatchObject({ matchExtra: [], outboundHost: null });

    // Item que não é nome, IP nem bloco é recusado na entrada.
    const invalid = await call(createTrunk, { method: "POST", cookie: owner, body: { name: "Host", host: "203.0.113.0/24", matchExtra: ["[evil]"], authMode: "ip" } });
    expect([invalid.status, invalid.code]).toEqual([400, "validation_error"]);
  });

  it("stores the PBX route code and the dialed number format, defaults to international, and refuses anything else", async () => {
    const created = await call(createTrunk, { method: "POST", cookie: owner, body: { name: "CIP 850", host: "203.0.113.85", authMode: "ip" } });
    expect(created.status).toBe(200);
    expect(created.data).toMatchObject({ dialPrefix: null, numberFormat: "international" });
    const id = (created.data as { id: string }).id;
    const patched = await call(patchTrunk, { method: "PATCH", cookie: owner, params: { id }, body: { dialPrefix: "0", numberFormat: "local" } });
    expect(patched.data).toMatchObject({ dialPrefix: "0", numberFormat: "local" });
    const row = await withOrg(panel.app, org, (q) => q.one<{ dial_prefix: string | null; number_format: string }>("select dial_prefix, number_format from trunks where id = $1", [id]));
    expect(row).toEqual({ dial_prefix: "0", number_format: "local" });
    // Outro campo não mexe no código nem no formato; o campo vazio limpa o código.
    expect((await call(patchTrunk, { method: "PATCH", cookie: owner, params: { id }, body: { name: "CIP" } })).data).toMatchObject({ dialPrefix: "0", numberFormat: "local" });
    expect((await call(patchTrunk, { method: "PATCH", cookie: owner, params: { id }, body: { dialPrefix: "" } })).data).toMatchObject({ dialPrefix: null });
    for (const body of [{ dialPrefix: "0a" }, { dialPrefix: "1234567" }, { dialPrefix: "0\n[evil]" }, { numberFormat: "e164" }]) {
      const refused = await call(patchTrunk, { method: "PATCH", cookie: owner, params: { id }, body });
      expect([refused.status, refused.code]).toEqual([400, "validation_error"]);
    }
  });

  it("the allowed addresses and where the calls came from are zeroed only when the host or the mode changes, in the same write; changing only the extras or asking the filter route keeps them (R14, contract 7; T5)", async () => {
    const register = { name: "Por nome", host: "sip.zera.example.test", username: "5532", password: "senha-longa", authMode: "register" };
    const created = await call(createTrunk, { method: "POST", cookie: owner, body: register });
    expect(created.status).toBe(200);
    const id = (created.data as { id: string }).id;
    // O que o processo de voz teria gravado das ligações recebidas pela linha.
    const CALLS_SEEN = { "203.0.113.7": { at: "2026-11-29T12:00:00.000Z", calls: 41 } };
    // E das que o filtro da linha recusou (DESA-544, fatia 2a): zeram juntas.
    const CALLS_REFUSED = { "198.51.100.66": { at: "2026-11-30T03:00:00.000Z", calls: 2 } };
    const columns = () =>
      withOrg(panel.app, org, (q) =>
        q.one<{ inbound_from_name: string[]; seen: object; inbound_allowed: string[]; resolved: boolean; calls_seen: object; calls_refused: object; inbound_warning: string | null }>(
          "select inbound_from_name, inbound_from_name_seen as seen, inbound_allowed, inbound_resolved_at is not null as resolved, inbound_seen as calls_seen, inbound_refused as calls_refused, inbound_warning from trunks where id = $1",
          [id],
        ),
      );
    // O aviso do conjunto que o processo de voz teria gravado (#737): sai junto ao trocar o destino.
    const WARNING = "Until the name sip.zera.example.test resolves, the exchange accepts this line's calls only from Extra addresses.";
    // O que o processo de voz teria gravado depois de resolver o nome.
    const resolved = async (): Promise<void> => {
      await withOrg(panel.app, org, (q) =>
        q.exec("update trunks set inbound_from_name = '{203.0.113.7}', inbound_from_name_seen = '{\"203.0.113.7\": \"2026-11-16T12:00:00.000Z\"}', inbound_allowed = '{203.0.113.7,198.51.100.1}', inbound_resolved_at = now(), inbound_seen = $2::jsonb, inbound_refused = $4::jsonb, inbound_warning = $3 where id = $1", [id, JSON.stringify(CALLS_SEEN), WARNING, JSON.stringify(CALLS_REFUSED)]),
      );
    };
    const kept = { inbound_from_name: ["203.0.113.7"], seen: { "203.0.113.7": "2026-11-16T12:00:00.000Z" }, inbound_allowed: ["203.0.113.7", "198.51.100.1"], resolved: true, calls_seen: CALLS_SEEN, calls_refused: CALLS_REFUSED, inbound_warning: WARNING };
    const zeroed = { inbound_from_name: [], seen: {}, inbound_allowed: [], resolved: false, calls_seen: {}, calls_refused: {}, inbound_warning: null };
    await resolved();
    const patch = (body: object) => call(patchTrunk, { method: "PATCH", cookie: owner, params: { id }, body });

    expect((await patch({ matchExtra: ["198.51.100.2"] })).status).toBe(200);
    expect(await columns()).toEqual(kept);
    expect((await patch({ name: "Outro nome", callerId: null })).status).toBe(200);
    expect(await columns()).toEqual(kept);
    // O mesmo host, regravado igual, também não zera.
    expect((await patch({ host: register.host })).status).toBe(200);
    expect(await columns()).toEqual(kept);
    // O pedido à rota do filtro (recusado para desligar, sem gravação para ligar) também não.
    for (const [enabled, status] of [[false, 409], [true, 200]] as const) {
      const switched = await call(switchTrunkFilter, { method: "PATCH", cookie: owner, params: { id }, body: { enabled } });
      expect(switched.status).toBe(status);
      if (enabled) expect(switched.data).toMatchObject({ inboundSeen: CALLS_SEEN, inboundRefused: CALLS_REFUSED });
      expect(await columns()).toEqual(kept);
    }

    const moved = await patch({ host: "sip.outra.example.test", password: "senha-longa" });
    expect(moved.status).toBe(200);
    expect(moved.data).toMatchObject({ inboundAllowed: [], inboundResolvedAt: null, inboundSeen: {}, inboundRefused: {}, inboundWarning: null });
    expect(await columns()).toEqual(zeroed);

    await resolved();
    expect((await patch({ authMode: "ip", host: "203.0.113.70", username: null })).status).toBe(200);
    expect(await columns()).toEqual(zeroed);
  });

  it("the filter is always on (R14, contract 11): turning it off is refused with 409 for every line, turning it on answers the line without writing", async () => {
    const created = await call(createTrunk, { method: "POST", cookie: owner, body: { name: "Filtro", host: "sip.filtro.example.test", username: "5533", password: "senha-longa", authMode: "register" } });
    expect(created.status).toBe(200);
    const id = (created.data as { id: string }).id;
    expect(created.data).toMatchObject({ inboundFilter: true });
    const filter = async (): Promise<unknown> => (await stored("select inbound_filter from trunks where id = $1", [id]))?.inbound_filter;
    // O que o processo de voz teria gravado: a rota não mexe nisso, nem no estado da linha.
    await withOrg(panel.app, org, (q) => q.exec("update trunks set inbound_allowed = '{203.0.113.9}', status = 'ok', last_error = null where id = $1", [id]));
    const everything = () => stored("select name, host, username, auth_mode, match_extra, inbound_allowed, inbound_filter, status, last_error, secret_enc is not null as secret from trunks where id = $1", [id]);
    const before = await everything();
    const button = (enabled: unknown, cookie = owner, target = id) => call(switchTrunkFilter, { method: "PATCH", cookie, params: { id: target }, body: { enabled } });

    const off = await button(false);
    expect([off.status, off.code]).toEqual([409, "filter_always_on"]);
    expect(await everything()).toEqual(before);
    // O cliente antigo que pede para ligar recebe a linha como está, sem gravação.
    const on = await button(true);
    expect(on.status).toBe(200);
    expect(on.data).toMatchObject({ id, inboundFilter: true, inboundAllowed: ["203.0.113.9"] });
    expect(await everything()).toEqual(before);
    // Quem não configura continua recusado, e um corpo que não é sim ou não também.
    expect((await button(true, operator.cookie)).status).toBe(403);
    expect((await button(false, operator.cookie)).status).toBe(403);
    expect((await button("yes")).code).toBe("validation_error");

    // Mesmo com a coluna desligada (quem voltou a uma versão anterior), a API diz ligado: nenhum
    // caminho lê a coluna.
    await withOrg(panel.app, org, (q) => q.exec("update trunks set inbound_filter = false where id = $1", [id]));
    expect((await call(listTrunks, { cookie: owner })).data).toEqual(expect.arrayContaining([expect.objectContaining({ id, inboundFilter: true })]));
    expect((await call(patchTrunk, { method: "PATCH", cookie: owner, params: { id }, body: { name: "Filtro de novo" } })).data).toMatchObject({ inboundFilter: true });
    expect(await filter()).toBe(false);
    expect((await button(true)).data).toMatchObject({ inboundFilter: true });
    expect(await filter()).toBe(false);

    // A linha por IP: o mesmo 409.
    const ipLine = await call(createTrunk, { method: "POST", cookie: owner, body: { name: "Por IP com filtro", host: "203.0.113.72", authMode: "ip" } });
    expect(ipLine.data).toMatchObject({ inboundFilter: true });
    const refused = await button(false, owner, (ipLine.data as { id: string }).id);
    expect([refused.status, refused.code]).toEqual([409, "filter_always_on"]);
    // Linha que não existe: 404, antes de olhar o pedido.
    expect((await button(false, owner, "00000000-0000-4000-8000-000000000000")).status).toBe(404);
  });

  it("in a line recognized by IP, the inbound addresses are numeric and the block has a floor; a name only goes in the outbound address", async () => {
    const create = (body: object) => call(createTrunk, { method: "POST", cookie: owner, body: { name: "Por IP", host: "203.0.113.0/24", authMode: "ip", ...body } });
    const refused = async (result: ReturnType<typeof call>, code: string, value: string): Promise<void> => {
      const answer = await result;
      expect([value, answer.status, answer.code]).toEqual([value, 400, code]);
      // A recusa diz qual campo, sem repetir o valor digitado.
      expect(answer.message ?? "").not.toContain(value);
    };
    const before = await stored("select count(*)::int as n from trunks");

    for (const name of ["sip.example.test", "sip.example.test:5060", "localhost"]) {
      await refused(create({ host: name }), "trunk_inbound_name", name);
      await refused(create({ matchExtra: ["54.172.60.0/30", name] }), "trunk_inbound_name", name);
    }
    for (const block of ["0.0.0.0/0", "::/0", "10.0.0.0/8", "2001:db8::/16", "::ffff:0:0/96"]) {
      await refused(create({ host: block }), "trunk_block_too_wide", block);
      await refused(create({ matchExtra: [block] }), "trunk_block_too_wide", block);
    }
    expect(await stored("select count(*)::int as n from trunks")).toEqual(before);

    // O nome do provedor continua aceito na saída, e a linha por registro segue aceitando nome no host.
    const ok = await create({ matchExtra: ["54.172.60.0/30"], outboundHost: "conta.pstn.twilio.com" });
    expect(ok.status).toBe(200);
    const register = await call(createTrunk, { method: "POST", cookie: owner, body: { name: "Registro", host: "sip.example.test", username: "5531", password: "senha-longa", authMode: "register" } });
    expect(register.status).toBe(200);

    // A edição passa pela mesma regra: no host, na lista e ao mudar a linha de registro para IP.
    const id = (ok.data as { id: string }).id;
    const patch = (body: object) => call(patchTrunk, { method: "PATCH", cookie: owner, params: { id }, body });
    await refused(patch({ host: "sip.example.test" }), "trunk_inbound_name", "sip.example.test");
    await refused(patch({ matchExtra: ["10.0.0.0/8"] }), "trunk_block_too_wide", "10.0.0.0/8");
    const toIp = call(patchTrunk, { method: "PATCH", cookie: owner, params: { id: (register.data as { id: string }).id }, body: { authMode: "ip" } });
    await refused(toIp, "trunk_inbound_name", "sip.example.test");
    expect(await stored("select host, match_extra from trunks where id = $1", [id])).toEqual({ host: "203.0.113.0/24", match_extra: ["54.172.60.0/30"] });
  });
});

describe("my contact", () => {
  it("stores phone and WhatsApp normalized, for any role, and only for the signed-in user", async () => {
    const before = await call(getMe, { cookie: operator.cookie });
    expect(before.data).toMatchObject({ role: "operator", phone: null, whatsapp: null });

    const saved = await call(patchMe, { method: "PATCH", cookie: operator.cookie, body: { name: "  Ana Operadora ", phone: "(31) 98888-1111", whatsapp: "031988882222" } });
    expect(saved.data).toEqual({ name: "Ana Operadora", email: operator.email, role: "operator", phone: "+5531988881111", whatsapp: "+5531988882222", organizationName: "rules", organizationLanguage: null });
    expect((await call(getMe, { cookie: operator.cookie })).data).toEqual(saved.data);
    expect(await stored("select phone_e164, whatsapp_e164 from users where id = $1", [operator.id])).toEqual({ phone_e164: "+5531988881111", whatsapp_e164: "+5531988882222" });
    // O dono, na mesma organização, não foi tocado.
    expect((await call(getMe, { cookie: owner })).data).toMatchObject({ phone: null, whatsapp: null, name: "Test owner" });

    const invalid = await call(patchMe, { method: "PATCH", cookie: operator.cookie, body: { whatsapp: "abc" } });
    expect([invalid.status, invalid.code]).toEqual([400, "validation_error"]);

    // Vazio apaga; campo ausente fica como está; papel e e-mail não entram.
    const cleared = await call(patchMe, { method: "PATCH", cookie: operator.cookie, body: { whatsapp: "", role: "owner", email: "x@example.test" } });
    expect(cleared.data).toMatchObject({ name: "Ana Operadora", email: operator.email, role: "operator", phone: "+5531988881111", whatsapp: null });
    expect((await call(patchMe, { method: "PATCH", body: { name: "X" } })).status).toBe(401);
  });
});

describe("approval default", () => {
  it("is the operator's choice, limited to denied or approved", async () => {
    const params = { key: "approvals.default_on_timeout" };
    expect((await call(getSetting, { cookie: owner, params })).data).toEqual({ key: params.key, value: null });
    const put = (value: unknown, cookie = owner) => call(putSetting, { method: "PUT", cookie, params, body: { value } });
    expect((await put("maybe")).code).toBe("validation_error");
    expect((await put("approved", operator.cookie)).status).toBe(403);
    expect((await put("approved")).data).toEqual({ key: params.key, value: "approved" });
    expect(await stored("select value, secret from settings where key = $1", [params.key])).toEqual({ value: "approved", secret: false });
  });
});

describe("voice process", () => {
  it("simulate passes the organization of the session and returns the call id", async () => {
    const agent = await newAgent("Demo");
    panel.voice.requests.length = 0;
    panel.voice.respond = () => Response.json({ callId: "11111111-1111-4111-8111-111111111111" });
    const started = await call(simulate, { method: "POST", cookie: operator.cookie, body: { agentId: agent } });
    expect(started.data).toEqual({ callId: "11111111-1111-4111-8111-111111111111" });
    expect(panel.voice.requests).toEqual([{ url: "http://voice.test/calls/simulate", body: { organizationId: org, agentId: agent } }]);
  });

  it("a suspended organization takes no browser or simulated call, and the voice process is not even asked; the other organization still calls", async () => {
    // Seção 3.3 do desenho do R8, fatia 4a: `suspended_at` marcado direto no banco (as ações são da 4b).
    const suspended = await createOrganization(panel.app, "rules-suspended");
    const suspendedOwner = (await createUser(panel.app, suspended, "owner")).cookie;
    const suspendedAgent = ((await call(createAgent, { method: "POST", cookie: suspendedOwner, body: { name: "Suspensa", engine: "simulated" } })).data as { id: string }).id;
    await withSystem(panel.app, (q) => q.exec("update organizations set suspended_at = now(), suspended_reason = 'teste da fatia 4a' where id = $1", [suspended]));
    const agent = await newAgent("Demo ativa");
    panel.voice.requests.length = 0;
    panel.voice.respond = () => Response.json({ callId: "11111111-1111-4111-8111-111111111111", token: "t", expiresAt: NOW.toISOString() });

    for (const route of [simulate, webCall]) {
      const refused = await call(route, { method: "POST", cookie: suspendedOwner, body: { agentId: suspendedAgent } });
      expect([refused.status, refused.code]).toEqual([409, "organization_suspended"]);
    }
    expect(panel.voice.requests).toEqual([]);

    const started = await call(simulate, { method: "POST", cookie: owner, body: { agentId: agent } });
    expect(started.status).toBe(200);
    expect(panel.voice.requests).toEqual([{ url: "http://voice.test/calls/simulate", body: { organizationId: org, agentId: agent } }]);
  });

  it("says the voice process is unavailable instead of failing with a server error, and passes its refusals on", async () => {
    const agent = await newAgent("Demo 2");
    panel.voice.respond = () => {
      throw new Error("connect ECONNREFUSED");
    };
    const down = await call(simulate, { method: "POST", cookie: owner, body: { agentId: agent } });
    expect([down.status, down.code]).toEqual([502, "voice_unavailable"]);

    panel.voice.respond = () => Response.json({ code: "engine_not_configured", message: "No key." }, { status: 409 });
    const refused = await call(simulate, { method: "POST", cookie: owner, body: { agentId: agent } });
    expect([refused.status, refused.code]).toEqual([422, "engine_not_configured"]);
  });

  it("a browser call asks for an invitation in the name of the session and tells the browser where to connect", async () => {
    const agent = await newAgent("Navegador");
    panel.voice.requests.length = 0;
    panel.voice.respond = () => Response.json({ callId: "22222222-2222-4222-8222-222222222222", token: "invite-token", expiresInSeconds: 60 });

    const started = await call(webCall, { method: "POST", cookie: operator.cookie, body: { agentId: agent } });
    expect(started.data).toEqual({ callId: "22222222-2222-4222-8222-222222222222", token: "invite-token", ws: { path: "/voice-ws" } });
    expect(panel.voice.requests).toEqual([{ url: "http://voice.test/calls/web", body: { organizationId: org, agentId: agent, userId: operator.id } }]);
  });

  it("a browser call passes on each refusal of the voice process with its own code, and says when it is down", async () => {
    const agent = await newAgent("Recusado");
    for (const code of ["agent_not_found", "agent_disabled", "engine_not_configured", "engine_not_installed", "engine_simulated"]) {
      panel.voice.respond = () => Response.json({ code, message: "refused" }, { status: 409 });
      const refused = await call(webCall, { method: "POST", cookie: owner, body: { agentId: agent } });
      expect([refused.status, refused.code]).toEqual([422, code]);
    }
    panel.voice.respond = () => {
      throw new Error("connect ECONNREFUSED");
    };
    const down = await call(webCall, { method: "POST", cookie: owner, body: { agentId: agent } });
    expect([down.status, down.code]).toEqual([502, "voice_unavailable"]);
    // Resposta sem convite não chega ao navegador como se fosse uma chamada.
    panel.voice.respond = () => Response.json({ callId: "x" });
    expect((await call(webCall, { method: "POST", cookie: owner, body: { agentId: agent } })).code).toBe("voice_unavailable");

    expect((await call(webCall, { method: "POST", body: { agentId: agent } })).status).toBe(401);
    expect((await call(webCall, { method: "POST", cookie: owner, body: { agentId: "not-a-uuid" } })).code).toBe("validation_error");
  });

  it("tests a line step by step and records the outcome", async () => {
    const trunk = ((await call(createTrunk, { method: "POST", cookie: owner, body: { name: "Teste", host: "sip.example.test", authMode: "register" } })).data as { id: string }).id;
    panel.voice.respond = () => {
      throw new Error("connect ECONNREFUSED");
    };
    const down = await call(checkTrunk, { method: "POST", cookie: owner, params: { id: trunk } });
    expect(down.data).toMatchObject({ status: "fail", steps: [{ step: "apply", status: "fail" }, { step: "asterisk", status: "skipped" }, { step: "trunk", status: "skipped" }] });

    panel.voice.respond = (url) =>
      url.endsWith("/health")
        ? Response.json({ asterisk: { status: "ok", detail: "up" }, trunks: [{ id: trunk, status: "fail", detail: "401 Unauthorized" }] })
        : Response.json({ applied: true, detail: "1 line(s) written, reloaded and listed by the telephony server.", skipped: [] });
    const rejected = await call(checkTrunk, { method: "POST", cookie: owner, params: { id: trunk } });
    expect(rejected.data).toMatchObject({ status: "fail", steps: [{ status: "ok" }, { status: "ok" }, { step: "trunk", status: "fail", detail: "401 Unauthorized" }] });
    expect(await stored("select status, last_error, last_check_at from trunks where id = $1", [trunk])).toEqual({ status: "fail", last_error: "401 Unauthorized", last_check_at: NOW });
  });

  it("health is public, names each part separately and leaks no configuration", async () => {
    panel.voice.respond = () => Response.json({ asterisk: { status: "ok", detail: "PJSIP 20.1 at 10.0.0.5" }, trunks: [] });
    const result = await call(health);
    expect(result.data).toMatchObject({
      panel: { status: "ok" },
      database: { status: "ok" },
      voice: { status: "ok" },
      telephony: { status: "ok" },
      trunk: { status: "warn", detail: "nenhuma linha cadastrada" },
    });
    expect(result.text).not.toContain("10.0.0.5");

    panel.voice.respond = () => {
      throw new Error("connect ECONNREFUSED");
    };
    // A voz caiu: falha é dela; o que se pergunta a ela diz que não deu para conferir, e por quê.
    expect((await call(health)).data).toMatchObject({ database: { status: "ok" }, voice: { status: "fail" }, telephony: { status: "warn", reason: "needs_voice" }, trunk: { status: "warn", reason: "needs_voice" } });
  });
});

describe("costs", () => {
  it("adds usage by day, agent and engine inside the period, with the date the price was checked", async () => {
    const agent = await newAgent("Custos");
    // Atendida às 15:00:02 e encerrada às 15:02:41: 159 s de ligação, que é o que os minutos do motor contam.
    const callId = await insert(
      panel.app,
      org,
      "insert into calls (organization_id, agent_id, direction, channel, status, started_at, answered_at, ended_at, engine) values ($1, $2, 'inbound', 'simulated', 'completed', $3, $3::timestamptz + interval '2 seconds', $3::timestamptz + interval '161 seconds', 'simulated') returning id",
      [org, agent, NOW],
    );
    for (const [cents, at] of [[12, NOW], [30, new Date(NOW.getTime() - 86_400_000)], [99, new Date(NOW.getTime() - 90 * 86_400_000)]] as const) {
      await insert(panel.app, org, "insert into usage_ledger (organization_id, call_id, engine, seconds, cost_cents, cost_microcents, at) values ($1, $2, 'simulated', 60, $3, ($3::int)::bigint * 1000000, $4) returning id", [org, callId, cents, at]);
    }
    // A classificação de uma ligação custa menos de um centavo: 0,034 centavo entra no extrato em
    // micro-centavos e não vira um centavo inteiro no total do período.
    await insert(panel.app, org, "insert into usage_ledger (organization_id, call_id, engine, seconds, cost_cents, cost_microcents, at) values ($1, $2, 'simulated', 0, 0, 34000, $3) returning id", [org, callId, NOW]);
    const result = await call(costs, { cookie: owner });
    expect(result.data).toMatchObject({
      from: "2026-01-31",
      to: "2026-03-01",
      totalCents: 42,
      byDay: [{ day: "2026-02-28", costCents: 30, billedSeconds: 60 }, { day: "2026-03-01", costCents: 12, billedSeconds: 60 }],
      byAgent: [{ agentId: agent, name: "Custos", costCents: 42, calls: 1 }],
      byEngine: [{ engine: "simulated", costCents: 42, callSeconds: 159, priceCheckedOn: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) }],
    });
    expect((await call(costs, { cookie: owner, query: "?from=2026-03-02&to=2026-03-01" })).code).toBe("validation_error");
  });

  it("os minutos do motor são a duração da ligação, também no motor que cobra por token e declara zero segundo (issue 244)", async () => {
    const agent = await newAgent("Por token");
    const callId = await insert(
      panel.app,
      org,
      "insert into calls (organization_id, agent_id, direction, channel, status, started_at, answered_at, ended_at, engine) values ($1, $2, 'inbound', 'whatsapp', 'completed', $3, $3, $3::timestamptz + interval '120 seconds', 'openai-realtime') returning id",
      [org, agent, NOW],
    );
    // O OpenAI Realtime declara tokens: a linha do extrato tem custo e zero segundo, como a ligação de teste de 15/11.
    await insert(panel.app, org, "insert into usage_ledger (organization_id, call_id, engine, seconds, input_tokens, output_tokens, cost_cents, cost_microcents, at) values ($1, $2, 'openai-realtime', 0, 9000, 4000, 26, 26000000, $3) returning id", [org, callId, NOW]);
    const engines = (await call(costs, { cookie: owner })).data as { byEngine: Array<{ engine: string; callSeconds: number; costCents: number }> };
    expect(engines.byEngine.find((row) => row.engine === "openai-realtime")).toMatchObject({ costCents: 26, callSeconds: 120 });
    // O desfecho classificado no dia seguinte põe a ligação no extrato de dois dias; a duração conta
    // só no dia em que ela terminou.
    await insert(panel.app, org, "insert into usage_ledger (organization_id, call_id, engine, seconds, cost_cents, cost_microcents, at) values ($1, $2, 'openai-realtime', 0, 0, 34000, $3::timestamptz + interval '1 day') returning id", [org, callId, NOW]);
    const nextDay = (await call(costs, { cookie: owner, query: "?from=2026-03-02&to=2026-03-02" })).data as { byEngine: Array<{ engine: string; callSeconds: number }> };
    expect(nextDay.byEngine.find((row) => row.engine === "openai-realtime")).toMatchObject({ callSeconds: 0 });
  });
});

describe("o resumo da ligação como nota no CRM (issue 330, fatia 3)", () => {
  it("só liga com o conector deskcomm apontando para o CRM, e desliga sempre", async () => {
    const own = await createOrganization(panel.app, "rules nota no crm");
    const cookie = (await createUser(panel.app, own, "owner")).cookie;
    const put = (key: string, value: unknown) => call(putSetting, { method: "PUT", cookie, params: { key }, body: { value } });

    // Sem conector, e com o conector no formato antigo (sem o endereço do CRM): a opção diria "ligado" e nada sairia.
    expect(refusalOf(await put("deskcomm.call_note", true))).toEqual([409, "crm_connector_required"]);
    await put("whatsapp.connector", { type: "deskcomm", url: "https://intermediario.example.test/wa", token: "legado" });
    expect(refusalOf(await put("deskcomm.call_note", true))).toEqual([409, "crm_connector_required"]);
    expect((await put("deskcomm.call_note", false)).data).toEqual({ key: "deskcomm.call_note", value: false });

    await put("whatsapp.connector", { type: "deskcomm", url: "https://crm.example.test", crmUrl: "https://crm.example.test", token: "dsk_do-crm" });
    expect((await put("deskcomm.call_note", true)).data).toEqual({ key: "deskcomm.call_note", value: true });
    expect((await call(getSetting, { cookie, params: { key: "deskcomm.call_note" } })).data).toEqual({ key: "deskcomm.call_note", value: true });
    // Quem só opera lê, e não muda.
    const viewer = await createUser(panel.app, own, "operator");
    expect((await call(putSetting, { method: "PUT", cookie: viewer.cookie, params: { key: "deskcomm.call_note" }, body: { value: false } })).status).toBe(403);
  });
});
