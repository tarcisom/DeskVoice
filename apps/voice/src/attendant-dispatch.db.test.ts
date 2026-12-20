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

  it("falhou: repete depois de 1 s, de 5 s e de 30 s, e desiste na quarta tentativa", async () => {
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
    await withOrg(app, org, (q) => queueAttendantEvent(q, { callId, type: "ringing" }, clock.now()));
    await waitFor(() => attempts === 1 && timers.held().includes(1000), "the first attempt and the 1 s wait");
    clock.advance(1000);
    timers.fire(1000);
    await waitFor(() => attempts === 2 && timers.held().includes(5000), "the second attempt and the 5 s wait");
    clock.advance(5000);
    timers.fire(5000);
    await waitFor(() => attempts === 3 && timers.held().includes(30_000), "the third attempt and the 30 s wait");
    clock.advance(30_000);
    timers.fire(30_000);
    await waitFor(async () => (await eventsOf(app, callId)).some((e) => e.kind === "attendant_event_failed"), "the give-up record");
    expect(attempts).toBe(4);
  });
});
