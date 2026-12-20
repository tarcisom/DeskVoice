import { describe, expect, it } from "vitest";
import {
  claimDueAttendantEvents,
  nextAttendantEventAt,
  openAttendantCall,
  queueAttendantEvent,
  settleAttendantEvent,
} from "./attendant-events";
import { withOrg } from "./with-org";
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

  it("falha sem conserto (sem conector) desiste na primeira", async () => {
    const { org, callId } = await scene("ev-sem-crm");
    await withOrg(app, org, (q) => queueAttendantEvent(q, { callId, type: "ringing" }, T0));
    const [due] = (await claimDueAttendantEvents(app, T0)).filter((d) => d.body.callId === callId);
    if (!due) throw new Error("no event claimed");
    expect(await settleAttendantEvent(app, due, { delivered: false, error: "no_crm", retry: false }, T0)).toBe("dropped");
  });
});
