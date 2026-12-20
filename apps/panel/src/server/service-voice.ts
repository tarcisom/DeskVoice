import { serviceVoiceReachable, type Db } from "@deskvoice/core";
import { z } from "zod";
import { ApiError } from "./context";

/**
 * As rotas de voz do serviço integrado (o Atendimento Único, Etapas 3 e 4): o contrato §5.1 da spec
 * `au-voz-e2/docs/superpowers/specs/2026-12-20-voz-etapas3-4-atendente-e-saida-design.md`. O painel só
 * valida e traduz; quem decide é o processo de voz (`/attendants/*` e `/calls/outbound`).
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** O `callId` da rota: fora do formato, a chamada não existe (404 `call_not_found`, sem tocar o motor). */
export function requireCallId(params: Record<string, string>): string {
  const callId = params.callId ?? "";
  if (!UUID.test(callId)) throw new ApiError(404, "call_not_found", "This call does not exist in this organization.");
  return callId;
}

/**
 * A organização da rota precisa estar ao alcance do serviço (existe e não é a fundadora). Fora dele, a
 * rota responde como se nada existisse, sem falar com o processo de voz: `organization_not_found` na
 * saída, `call_not_found` nas rotas de uma chamada.
 */
export async function requireVoiceOrganization(db: Db, organizationId: string, code: "organization_not_found" | "call_not_found"): Promise<void> {
  if (await serviceVoiceReachable(db, organizationId)) return;
  throw code === "call_not_found"
    ? new ApiError(404, "call_not_found", "This call does not exist in this organization.")
    : new ApiError(404, "organization_not_found", "The organization does not exist.");
}

/** Os códigos de recusa da política de saída do motor (`OutboundRefusalCode`) no vocabulário do contrato §5.1 (desvio 1). */
export const OUTBOUND_REASONS: Readonly<Record<string, string>> = {
  outbound_disabled: "outbound_disabled",
  do_not_call: "do_not_call",
  outside_window: "outside_window",
  daily_cap_reached: "daily_cap",
  attempts_exhausted: "max_attempts",
  spend_cap_reached: "spend_cap",
  organization_suspended: "suspended",
  outbound_not_allowed: "not_allowed",
};

/** As outras recusas do motor: o status e o código do contrato (desvio 3 para `agent_unavailable` e `voice_unavailable`). */
const STATUS_OF: Readonly<Record<string, [number, string]>> = {
  already_claimed: [409, "already_claimed"],
  call_ended: [410, "call_ended"],
  call_not_found: [404, "call_not_found"],
  invalid_number: [422, "invalid_number"],
  no_line: [409, "no_line"],
  agent_not_found: [409, "agent_unavailable"],
  agent_disabled: [409, "agent_unavailable"],
  originate_failed: [502, "voice_unavailable"],
};

/**
 * A recusa do motor (`voiceRequest` a entrega como 422 com o código dele) vira o status e o código do
 * contrato. O motor fora do ar já chega como 502 `voice_unavailable` e passa igual.
 */
export function serviceVoiceError(error: unknown): unknown {
  if (!(error instanceof ApiError) || error.status !== 422) return error;
  const reason = Object.hasOwn(OUTBOUND_REASONS, error.code) ? OUTBOUND_REASONS[error.code] : undefined;
  if (reason) return new ApiError(409, "outbound_blocked", error.message, undefined, { reason });
  const known = Object.hasOwn(STATUS_OF, error.code) ? STATUS_OF[error.code] : undefined;
  return known ? new ApiError(known[0], known[1], error.message) : error;
}

/** Quem pede, no AU: `userId` é opaco (não é UUID nosso). O nome é validado e não vai ao motor (desvio 13). */
export const userFields = { userId: z.string().min(1).max(200), userName: z.string().min(1).max(200) };
export const ticketSchema = z.object({ ticket: z.string().min(1), expiresInSeconds: z.number() });
export const callStateSchema = z.object({
  callId: z.string(),
  status: z.enum(["ringing", "claimed", "connected", "ended"]),
  claimedBy: z.string().nullable(),
  endedReason: z.string().nullable(),
});
