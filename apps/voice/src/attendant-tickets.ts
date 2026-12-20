import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Clock } from "@deskvoice/core";

/**
 * O passe que o AU entrega ao navegador do atendente (§5.1 claim / outbound → §5.2 `?ticket=`):
 * 60 s, uso único, preso à chamada e ao `userId`. Guardado só como digest, como os passes de
 * `web-calls.ts`. Some quando usado, vencido ou revogado (a chamada acabou).
 */
export const ATTENDANT_TICKET_TTL_SECONDS = 60;

export interface AttendantTicketClaim {
  callId: string;
  organizationId: string;
  userId: string;
}

export interface AttendantTickets {
  issue(claim: AttendantTicketClaim): { ticket: string; expiresInSeconds: typeof ATTENDANT_TICKET_TTL_SECONDS };
  redeem(ticket: string): AttendantTicketClaim | null;
  revoke(callId: string): void;
  pending(callId: string): boolean;
}

const digest = (ticket: string): Buffer => createHash("sha256").update(ticket).digest();

export function createAttendantTickets(clock: Clock): AttendantTickets {
  const byCall = new Map<string, { digest: Buffer; expiresAt: number; claim: AttendantTicketClaim }>();
  const alive = (expiresAt: number): boolean => clock.now().getTime() <= expiresAt;
  return {
    issue(claim) {
      const ticket = randomBytes(32).toString("base64url");
      byCall.set(claim.callId, { digest: digest(ticket), expiresAt: clock.now().getTime() + ATTENDANT_TICKET_TTL_SECONDS * 1000, claim });
      return { ticket, expiresInSeconds: ATTENDANT_TICKET_TTL_SECONDS };
    },
    redeem(ticket) {
      if (ticket.length === 0 || ticket.length > 100) return null;
      const wanted = digest(ticket);
      for (const [callId, entry] of byCall) {
        if (!timingSafeEqual(entry.digest, wanted)) continue;
        byCall.delete(callId);
        return alive(entry.expiresAt) ? entry.claim : null;
      }
      return null;
    },
    revoke(callId) {
      byCall.delete(callId);
    },
    pending(callId) {
      const entry = byCall.get(callId);
      return entry !== undefined && alive(entry.expiresAt);
    },
  };
}
