import { describe, expect, it } from "vitest";
import { createAttendantTickets } from "./attendant-tickets";
import { fakeClock } from "./testing/db";

const CALL = "c0000000-0000-4000-8000-000000000001";
const ORG = "0a000000-0000-4000-8000-000000000001";

describe("passe do atendente", () => {
  it("vale uma vez só, para a chamada e a pessoa que pediram", () => {
    const tickets = createAttendantTickets(fakeClock(new Date("2026-12-20T12:00:00Z")));
    const { ticket, expiresInSeconds } = tickets.issue({ callId: CALL, organizationId: ORG, userId: "u-1" });
    expect(expiresInSeconds).toBe(60);
    expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(tickets.pending(CALL)).toBe(true);
    expect(tickets.redeem(ticket)).toEqual({ callId: CALL, organizationId: ORG, userId: "u-1" });
    expect(tickets.redeem(ticket)).toBeNull();
    expect(tickets.pending(CALL)).toBe(false);
  });

  it("vence em 60 s", () => {
    const clock = fakeClock(new Date("2026-12-20T12:00:00Z"));
    const tickets = createAttendantTickets(clock);
    const { ticket } = tickets.issue({ callId: CALL, organizationId: ORG, userId: "u-1" });
    clock.advance(60_001);
    expect(tickets.redeem(ticket)).toBeNull();
  });

  it("passe desconhecido, vazio ou revogado não vale", () => {
    const tickets = createAttendantTickets(fakeClock(new Date("2026-12-20T12:00:00Z")));
    const { ticket } = tickets.issue({ callId: CALL, organizationId: ORG, userId: "u-1" });
    expect(tickets.redeem("")).toBeNull();
    // Troca o último caractere por outro (nunca pelo mesmo, que daria o passe certo 1 vez em 64).
    expect(tickets.redeem(`${ticket.slice(0, -1)}${ticket.endsWith("A") ? "B" : "A"}`)).toBeNull();
    tickets.revoke(CALL);
    expect(tickets.redeem(ticket)).toBeNull();
  });
});
