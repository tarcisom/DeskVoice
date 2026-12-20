import { afterEach, describe, expect, it } from "vitest";
import { encryptSecret, openAttendantCall, queueAttendantEvent, withOrg, withSystem } from "@deskvoice/core";
import { createCall, createOrganization, openTestDbs } from "../../../packages/core/test/helpers";
import { startAttendantDispatch } from "./attendant-dispatch";
import { silentLogger } from "./log";
import { eventsOf, fakeClock, testSchedule } from "./testing/db";
import { waitFor } from "./testing/helpers";

const { app } = openTestDbs();
const secretKey = Buffer.alloc(32, 7);
const T0 = new Date("2026-12-20T12:00:00Z");
const lookup = async (): Promise<string[]> => ["93.184.216.34"];
let stop: (() => Promise<void>) | undefined;
afterEach(async () => {
  await stop?.();
  stop = undefined;
});

async function scene(label: string) {
  const org = await createOrganization(app, label);
  const connector = { type: "deskcomm", url: "https://au.exemplo.com/wa", crmUrl: "https://au.exemplo.com", token: encryptSecret("dsk_x", secretKey) };
  await withSystem(app, (q) =>
    q.exec("insert into settings (organization_id, key, value, secret) values ($1, 'whatsapp.connector', $2, true)", [org, JSON.stringify(connector)]),
  );
  const callId = await createCall(app, org, T0);
  await withOrg(app, org, (q) => openAttendantCall(q, { callId, origin: "line" }, T0));
  return { org, callId };
}

describe("despachante dos eventos para o AU", () => {
  it("entrega o que entra na caixa, acordado pelo NOTIFY", async () => {
    const { org, callId } = await scene("disp-ok");
    const posted: Array<Record<string, unknown>> = [];
    const clock = fakeClock(T0);
    const timers = testSchedule();
    const dispatch = await startAttendantDispatch({
      db: app,
      clock,
      schedule: timers.schedule,
      secretKey,
      log: silentLogger,
      net: { fetch: async (_url, init) => (posted.push(JSON.parse(String(init?.body)) as Record<string, unknown>), new Response("{}", { status: 202 })), lookup },
    });
    stop = dispatch.close;
    await withOrg(app, org, (q) => queueAttendantEvent(q, { callId, type: "ringing" }, clock.now()));
    await waitFor(() => posted.some((body) => body.callId === callId), "the ringing event to reach the AU");
    expect(posted.find((body) => body.callId === callId)).toMatchObject({ callId, seq: 1, type: "ringing", origin: "line" });
  });

  // A caixa de saída é da instalação inteira, e outros arquivos deixam nela linhas com o relógio deles: o
  // despachante agenda pelo menor `next_at` de todas. Por isso o teste esvazia a caixa e segue o `next_at` da
  // própria linha no banco, em vez de esperar um atraso exato no agendador.
  it("falhou: repete depois de 1 s, de 5 s e de 30 s, e desiste na quarta tentativa", { timeout: 20_000 }, async () => {
    await withSystem(app, (q) => q.exec("delete from attendant_call_events"));
    const { org, callId } = await scene("disp-falha");
    let attempts = 0;
    const clock = fakeClock(T0);
    const timers = testSchedule();
    const dispatch = await startAttendantDispatch({
      db: app,
      clock,
      schedule: timers.schedule,
      secretKey,
      log: silentLogger,
      net: {
        fetch: async (_url, init) => {
          if ((JSON.parse(String(init?.body)) as { callId?: string }).callId === callId) attempts++;
          return new Response("", { status: 503 });
        },
        lookup,
      },
    });
    stop = dispatch.close;
    const waitOf = async (): Promise<number | null> => {
      const row = await withSystem(app, (q) => q.one<{ next_at: Date }>("select next_at from attendant_call_events where call_id = $1", [callId]));
      return row ? row.next_at.getTime() - clock.now().getTime() : null;
    };
    const elapse = (ms: number): void => {
      clock.advance(ms);
      for (const delay of new Set(timers.held())) timers.fire(delay);
    };
    await withOrg(app, org, (q) => queueAttendantEvent(q, { callId, type: "ringing" }, clock.now()));
    for (const [attempt, wait] of [[1, 1000], [2, 5000], [3, 30_000]] as const) {
      await waitFor(async () => attempts === attempt && (await waitOf()) === wait, `attempt ${attempt} and the ${wait} ms wait`, 15_000);
      elapse(wait);
    }
    await waitFor(async () => (await eventsOf(app, callId)).some((e) => e.kind === "attendant_event_failed"), "the give-up record", 15_000);
    expect(attempts).toBe(4);
  });
});
