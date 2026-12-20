import { describe, expect, it } from "vitest";
import { withOrg, withSystem } from "./with-org";
import { createCall, createOrganization, openTestDbs } from "../test/helpers";

const { app } = openTestDbs();
const AT = new Date("2026-12-20T12:00:00Z");

// Um erro aborta a transação inteira: cada comando que deve falhar roda na sua própria transação.

describe("esquema dos atendentes", () => {
  it("o número aceita o modo attendants sem menu, e o modo ivr ainda exige menu", async () => {
    const org = await createOrganization(app, "atendentes-modo");
    const trunkId = await withSystem(app, async (q) => {
      const trunk = await q.one<{ id: string }>(
        "insert into trunks (organization_id, name, host, auth_mode) values ($1, 'T', 'sip.example.com', 'register') returning id",
        [org],
      );
      if (!trunk) throw new Error("no trunk");
      await q.exec("insert into phone_numbers (organization_id, trunk_id, e164, mode) values ($1, $2, '+553130000001', 'attendants')", [org, trunk.id]);
      return trunk.id;
    });
    await expect(
      withSystem(app, (q) => q.exec("insert into phone_numbers (organization_id, trunk_id, e164, mode) values ($1, $2, '+553130000002', 'ivr')", [org, trunkId])),
    ).rejects.toThrow(/check/);
    await expect(
      withSystem(app, (q) => q.exec("insert into phone_numbers (organization_id, trunk_id, e164, mode) values ($1, $2, '+553130000003', 'outro')", [org, trunkId])),
    ).rejects.toThrow(/check/);
  });

  it("o agente nasce com destino e164 e só aceita e164 ou attendants", async () => {
    const org = await createOrganization(app, "atendentes-destino");
    await withOrg(app, org, async (q) => {
      const agent = await q.one<{ transfer_target: string }>(
        "insert into agents (organization_id, name, engine) values ($1, 'A', 'simulated') returning transfer_target",
        [org],
      );
      expect(agent?.transfer_target).toBe("e164");
      await expect(q.exec("update agents set transfer_target = 'fila' where organization_id = $1", [org])).rejects.toThrow(/check/);
    });
  });

  it("a caixa de saída numera por chamada e some com a chamada", async () => {
    const org = await createOrganization(app, "atendentes-saida");
    const callId = await createCall(app, org, AT);
    await withOrg(app, org, async (q) => {
      await q.exec("insert into attendant_calls (organization_id, call_id, origin, created_at) values ($1, $2, 'line', $3)", [org, callId, AT]);
      await q.exec(
        "insert into attendant_call_events (organization_id, call_id, seq, type, at, next_at) values ($1, $2, 1, 'ringing', $3, $3)",
        [org, callId, AT],
      );
    });
    await expect(
      withOrg(app, org, (q) =>
        q.exec("insert into attendant_call_events (organization_id, call_id, seq, type, at, next_at) values ($1, $2, 1, 'ringing', $3, $3)", [org, callId, AT]),
      ),
    ).rejects.toThrow(/duplicate key/);
    await expect(
      withOrg(app, org, (q) =>
        q.exec("insert into attendant_call_events (organization_id, call_id, seq, type, at, next_at) values ($1, $2, 2, 'talking', $3, $3)", [org, callId, AT]),
      ),
    ).rejects.toThrow(/check/);
    await withOrg(app, org, async (q) => {
      await q.exec("delete from calls where id = $1", [callId]);
      expect(await q.many("select 1 from attendant_call_events where call_id = $1", [callId])).toEqual([]);
      expect(await q.many("select 1 from attendant_calls where call_id = $1", [callId])).toEqual([]);
    });
  });
});
