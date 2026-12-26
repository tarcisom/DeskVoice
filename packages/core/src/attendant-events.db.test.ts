import { describe, expect, it } from "vitest";
import {
  claimDueAttendantEvents,
  nextAttendantEventAt,
  openAttendantCall,
  queueAttendantEvent,
  settleAttendantEvent,
} from "./attendant-events";
import { withOrg, withSystem } from "./with-org";
import { createCall, createOrganization, openTestDbs } from "../test/helpers";

const { app } = openTestDbs();
const T0 = new Date("2026-12-20T12:00:00Z");
const plus = (ms: number): Date => new Date(T0.getTime() + ms);

async function scene(label: string) {
  const org = await createOrganization(app, label);
  const callId = await createCall(app, org, T0);
  await withOrg(app, org, (q) => q.exec("update calls set from_e164 = '+5531999990001', to_e164 = '+553130000001' where id = $1", [callId]));
  await withOrg(app, org, (q) => openAttendantCall(q, { callId, origin: "line" }, T0));
  return { org, callId };
}

describe("caixa de saída dos eventos para o AU", () => {
  it("numera por chamada e aceita um fim só", async () => {
    const { org, callId } = await scene("ev-seq");
    const seqs = await withOrg(app, org, async (q) => [
      await queueAttendantEvent(q, { callId, type: "ringing" }, T0),
      await queueAttendantEvent(q, { callId, type: "claimed", userId: "u-1" }, T0),
      await queueAttendantEvent(q, { callId, type: "missed", reason: "no_answer" }, T0),
      await queueAttendantEvent(q, { callId, type: "ended", reason: "caller_hangup" }, T0),
    ]);
    expect(seqs).toEqual([1, 2, 3, null]);
  });

  it("depois do fim, nenhum evento do meio entra: o claim que perdeu a corrida para o missed não chega ao AU", async () => {
    const { org, callId } = await scene("ev-depois-do-fim");
    const seqs = await withOrg(app, org, async (q) => [
      await queueAttendantEvent(q, { callId, type: "ringing" }, T0),
      await queueAttendantEvent(q, { callId, type: "missed", reason: "no_answer" }, T0),
      await queueAttendantEvent(q, { callId, type: "claimed", userId: "u-1" }, T0),
      await queueAttendantEvent(q, { callId, type: "connected", userId: "u-1" }, T0),
    ]);
    expect(seqs).toEqual([1, 2, null, null]);
    const rows = await withOrg(app, org, (q) => q.many<{ type: string }>("select type from attendant_call_events where call_id = $1 order by seq", [callId]));
    expect(rows.map((row) => row.type)).toEqual(["ringing", "missed"]);
  });

  it("saída da IA que passou aos atendentes: os eventos da ponte saem como ai_transfer, e o outbound_result ainda vem no fim", async () => {
    const org = await createOrganization(app, "ev-ia-ponte");
    const callId = await createCall(app, org, T0);
    await withOrg(app, org, (q) => openAttendantCall(q, { callId, origin: "ai_outbound", requestedBy: "u-9" }, T0));
    const seqs = await withOrg(app, org, async (q) => [
      await queueAttendantEvent(q, { callId, type: "ringing" }, T0),
      await queueAttendantEvent(q, { callId, type: "claimed", userId: "u-1" }, T0),
      await queueAttendantEvent(q, { callId, type: "connected", userId: "u-1" }, T0),
      // A parte da IA acabou (`transferred`): a rotina põe o resultado com a ponte ainda aberta.
      await queueAttendantEvent(q, { callId, type: "outbound_result", userId: "u-9", reason: "transferred" }, T0),
      await queueAttendantEvent(q, { callId, type: "outbound_result", userId: "u-9", reason: "transferred" }, T0),
      await queueAttendantEvent(q, { callId, type: "ended", userId: "u-1", reason: "attendant_hangup" }, T0),
      await queueAttendantEvent(q, { callId, type: "claimed", userId: "u-2" }, T0),
      await queueAttendantEvent(q, { callId, type: "ended", reason: "x" }, T0),
    ]);
    expect(seqs).toEqual([1, 2, 3, 4, null, 5, null, null]);
    const delivered: Array<[string, string]> = [];
    for (let i = 0; i < 5; i++) {
      const [due] = (await claimDueAttendantEvents(app, T0)).filter((d) => d.body.callId === callId);
      if (!due) throw new Error(`event ${i + 1} not due`);
      delivered.push([due.body.type, due.body.origin]);
      await settleAttendantEvent(app, due, { delivered: true }, T0);
    }
    expect(delivered).toEqual([
      ["ringing", "ai_transfer"],
      ["claimed", "ai_transfer"],
      ["connected", "ai_transfer"],
      ["outbound_result", "ai_outbound"],
      ["ended", "ai_transfer"],
    ]);
  });

  it("a IA transfere de novo depois do returned_to_ai: a chamada reabre, o seq continua e o claim volta a valer", async () => {
    const org = await createOrganization(app, "ev-segunda-transferencia");
    const callId = await createCall(app, org, T0);
    await withOrg(app, org, (q) => openAttendantCall(q, { callId, origin: "ai_transfer" }, T0));
    const first = await withOrg(app, org, async (q) => [
      await queueAttendantEvent(q, { callId, type: "ringing" }, T0),
      await queueAttendantEvent(q, { callId, type: "claimed", userId: "u-1" }, T0),
      await queueAttendantEvent(q, { callId, type: "returned_to_ai", reason: "no_answer" }, T0),
    ]);
    expect(first).toEqual([1, 2, 3]);
    await withOrg(app, org, (q) => q.exec("update attendant_calls set claimed_by = 'u-1', claimed_at = $2 where call_id = $1", [callId, T0]));
    // A segunda transferência da mesma ligação: o `returned_to_ai` fechou só a primeira tentativa.
    await withOrg(app, org, (q) => openAttendantCall(q, { callId, origin: "ai_transfer" }, plus(60_000)));
    const row = await withOrg(app, org, (q) =>
      q.one<{ terminal_type: string | null; ended_reason: string | null; claimed_by: string | null; claimed_at: Date | null; origin: string; created_at: Date }>(
        "select terminal_type, ended_reason, claimed_by, claimed_at, origin, created_at from attendant_calls where call_id = $1",
        [callId],
      ),
    );
    expect(row).toEqual({ terminal_type: null, ended_reason: null, claimed_by: null, claimed_at: null, origin: "ai_transfer", created_at: T0 });
    const second = await withOrg(app, org, async (q) => [
      await queueAttendantEvent(q, { callId, type: "ringing" }, plus(60_000)),
      await queueAttendantEvent(q, { callId, type: "claimed", userId: "u-2" }, plus(61_000)),
      await queueAttendantEvent(q, { callId, type: "ended", userId: "u-2", reason: "attendant_hangup" }, plus(90_000)),
    ]);
    // Nunca reusa um seq: o AU deduplica por (callId, type, seq).
    expect(second).toEqual([4, 5, 6]);
    const events = await withOrg(app, org, (q) => q.many<{ seq: number; type: string }>("select seq, type from attendant_call_events where call_id = $1 order by seq", [callId]));
    expect(events.map((event) => `${event.seq}:${event.type}`)).toEqual(["1:ringing", "2:claimed", "3:returned_to_ai", "4:ringing", "5:claimed", "6:ended"]);
  });

  it("só o returned_to_ai reabre: depois de missed ou ended a chamada fica fechada", async () => {
    for (const [label, origin, terminal] of [
      ["ev-reabre-missed", "line", "missed"],
      ["ev-reabre-ended", "ai_transfer", "ended"],
    ] as const) {
      const org = await createOrganization(app, label);
      const callId = await createCall(app, org, T0);
      await withOrg(app, org, (q) => openAttendantCall(q, { callId, origin }, T0));
      await withOrg(app, org, async (q) => {
        await queueAttendantEvent(q, { callId, type: "ringing" }, T0);
        await queueAttendantEvent(q, { callId, type: terminal, reason: "no_answer" }, T0);
      });
      await withOrg(app, org, (q) => openAttendantCall(q, { callId, origin: "ai_transfer" }, plus(60_000)));
      const ringing = await withOrg(app, org, (q) => queueAttendantEvent(q, { callId, type: "ringing" }, plus(60_000)));
      const row = await withOrg(app, org, (q) => q.one<{ terminal_type: string | null; origin: string }>("select terminal_type, origin from attendant_calls where call_id = $1", [callId]));
      expect([ringing, row]).toEqual([null, { terminal_type: terminal, origin }]);
    }
  });

  it("saída pedida pelo AU: todo evento da chamada leva de volta o contactRef do pedido", async () => {
    const org = await createOrganization(app, "ev-contact-ref");
    const callId = await createCall(app, org, T0);
    await withOrg(app, org, (q) => openAttendantCall(q, { callId, origin: "attendant_outbound", requestedBy: "u-9", contactRef: "c-77" }, T0));
    await withOrg(app, org, async (q) => {
      await queueAttendantEvent(q, { callId, type: "ringing", userId: "u-9" }, T0);
      await queueAttendantEvent(q, { callId, type: "ended", userId: "u-9", reason: "no_answer" }, T0);
    });
    const refs: (string | null)[] = [];
    for (;;) {
      const [due] = (await claimDueAttendantEvents(app, T0)).filter((d) => d.body.callId === callId);
      if (!due) break;
      refs.push(due.body.contactRef);
      await settleAttendantEvent(app, due, { delivered: true }, T0);
    }
    expect(refs).toEqual(["c-77", "c-77"]);
  });

  it("sem telefone de quem ligou, o evento leva o que a linha informou; com telefone, o telefone vale", async () => {
    for (const [phone, from] of [[null, "22"], ["+5531999990001", "+5531999990001"]] as const) {
      const org = await createOrganization(app, `ev-ramal-${from}`);
      const callId = await createCall(app, org, T0);
      await withOrg(app, org, async (q) => {
        await q.exec("update calls set from_e164 = $2 where id = $1", [callId, phone]);
        await openAttendantCall(q, { callId, origin: "line", callerText: "22" }, T0);
        await queueAttendantEvent(q, { callId, type: "ringing" }, T0);
      });
      const [due] = (await claimDueAttendantEvents(app, T0)).filter((d) => d.body.callId === callId);
      expect(due?.body.from).toBe(from);
    }
  });

  it("chamada sem atendente não entra na caixa", async () => {
    const org = await createOrganization(app, "ev-sem");
    const callId = await createCall(app, org, T0);
    expect(await withOrg(app, org, (q) => queueAttendantEvent(q, { callId, type: "ringing" }, T0))).toBeNull();
  });

  it("entrega na ordem: o segundo só sai depois do primeiro, com o corpo do contrato §5.3", async () => {
    const { org, callId } = await scene("ev-ordem");
    await withOrg(app, org, async (q) => {
      await queueAttendantEvent(q, { callId, type: "ringing" }, T0);
      await queueAttendantEvent(q, { callId, type: "claimed", userId: "u-1" }, T0);
    });
    const first = (await claimDueAttendantEvents(app, T0)).filter((due) => due.body.callId === callId);
    expect(first).toHaveLength(1);
    expect(first[0]?.body).toEqual({
      callId,
      seq: 1,
      type: "ringing",
      at: T0.toISOString(),
      direction: "inbound",
      from: "+5531999990001",
      to: "+553130000001",
      origin: "line",
      userId: null,
      reason: null,
      summary: null,
      contactRef: null,
      recorded: false,
    });
    // Reivindicado: não sai de novo enquanto está em voo.
    expect((await claimDueAttendantEvents(app, T0)).filter((due) => due.body.callId === callId)).toEqual([]);
    const one = first[0];
    if (!one) throw new Error("no event claimed");
    expect(await settleAttendantEvent(app, one, { delivered: true }, T0)).toBe("delivered");
    const second = (await claimDueAttendantEvents(app, T0)).filter((due) => due.body.callId === callId);
    expect(second.map((due) => due.body.seq)).toEqual([2]);
  });

  it("entrega na hora e tenta mais 3 vezes, depois de 1 s, 5 s e 30 s, e então desiste deixando o registro na linha do tempo", async () => {
    const { org, callId } = await scene("ev-falha");
    await withOrg(app, org, (q) => queueAttendantEvent(q, { callId, type: "ringing" }, T0));
    const mine = async (at: Date) => (await claimDueAttendantEvents(app, at)).filter((due) => due.body.callId === callId);
    const only = async (at: Date) => {
      const [due] = await mine(at);
      if (!due) throw new Error(`nothing due at ${at.toISOString()}`);
      return due;
    };
    const failed = { delivered: false as const, error: "http 503", retry: true };

    expect(await settleAttendantEvent(app, await only(T0), failed, T0)).toBe("retry");
    expect(await mine(plus(999))).toEqual([]);
    expect((await nextAttendantEventAt(app))?.getTime()).toBeLessThanOrEqual(plus(1000).getTime());

    const second = await only(plus(1000));
    expect(second.attempts).toBe(2);
    expect(await settleAttendantEvent(app, second, failed, plus(1000))).toBe("retry");
    expect(await mine(plus(5999))).toEqual([]);

    const third = await only(plus(6000));
    expect(third.attempts).toBe(3);
    expect(await settleAttendantEvent(app, third, failed, plus(6000))).toBe("retry");
    expect(await mine(plus(35_999))).toEqual([]);

    const fourth = await only(plus(36_000));
    expect(fourth.attempts).toBe(4);
    expect(await settleAttendantEvent(app, fourth, failed, plus(36_000))).toBe("dropped");
    expect(await mine(plus(600_000))).toEqual([]);
    const events = await withOrg(app, org, (q) =>
      q.many<{ kind: string; payload: unknown }>("select kind, payload from call_events where call_id = $1 and kind = 'attendant_event_failed'", [callId]),
    );
    expect(events).toEqual([{ kind: "attendant_event_failed", payload: { seq: 1, type: "ringing", attempts: 4, error: "http 503" } }]);
  });

  it("o próximo prazo é o do primeiro da fila: o evento que espera o anterior em voo não conta", async () => {
    // `nextAttendantEventAt` olha a caixa da instalação inteira: o teste a esvazia (os arquivos com banco rodam um de cada vez).
    await withSystem(app, (q) => q.exec("delete from attendant_call_events"));
    const { org, callId } = await scene("ev-prazo");
    await withOrg(app, org, (q) => queueAttendantEvent(q, { callId, type: "ringing" }, T0));
    const [first] = (await claimDueAttendantEvents(app, T0)).filter((due) => due.body.callId === callId);
    if (!first) throw new Error("no event claimed");
    // O primeiro está em voo (o prazo dele foi para frente); o segundo entra vencido.
    await withOrg(app, org, (q) => queueAttendantEvent(q, { callId, type: "claimed", userId: "u-1" }, T0));
    const mine = await withSystem(app, (q) => q.many<{ seq: number; next_at: Date }>("select seq, next_at from attendant_call_events where call_id = $1 order by seq", [callId]));
    expect(mine.map((row) => row.seq)).toEqual([1, 2]);
    const leased = mine[0]?.next_at.getTime() ?? 0;
    expect(leased).toBeGreaterThan(T0.getTime());
    // Nada fica pronto antes do fim do voo do primeiro: o prazo do segundo (T0, vencido) não acorda ninguém.
    expect((await nextAttendantEventAt(app))?.getTime()).toBe(leased);
  });

  it("falha sem conserto (sem conector) desiste na primeira", async () => {
    const { org, callId } = await scene("ev-sem-crm");
    await withOrg(app, org, (q) => queueAttendantEvent(q, { callId, type: "ringing" }, T0));
    const [due] = (await claimDueAttendantEvents(app, T0)).filter((d) => d.body.callId === callId);
    if (!due) throw new Error("no event claimed");
    expect(await settleAttendantEvent(app, due, { delivered: false, error: "no_crm", retry: false }, T0)).toBe("dropped");
  });
});
