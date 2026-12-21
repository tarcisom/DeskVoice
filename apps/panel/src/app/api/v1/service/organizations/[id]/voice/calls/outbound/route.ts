import { z } from "zod";
import { handleService } from "../../../../../../../../../server/service-auth";
import { requireVoiceOrganization, serviceVoiceError, userFields } from "../../../../../../../../../server/service-voice";
import { voiceRequest } from "../../../../../../../../../server/voice";

const body = z
  .strictObject({
    toE164: z.string().min(1).max(40),
    mode: z.enum(["attendant", "ai"]),
    agentId: z.uuid().optional(),
    ...userFields,
    // A referência do contato no AU: a central a guarda na chamada (`attendant_calls.contact_ref`) e a devolve em cada
    // evento (§5.3), para o AU achar o pedido quando esta resposta se perde. Vazia = sem referência.
    contactRef: z.string().max(200),
  })
  .refine((input) => input.mode === "attendant" || input.agentId !== undefined, { message: "mode ai needs agentId" });

const started = z.object({ callId: z.string(), ticket: z.string().optional(), expiresInSeconds: z.number().optional() });

/**
 * Contrato §5.1 (Etapas 3 e 4): a saída pelo navegador do atendente (`attendant`, com o passe do socket
 * dele) ou pela IA em nome dele (`ai`, que devolve o resultado em `outbound_result`). A política de
 * saída é conferida no motor (`checkOutboundAllowed`), e a recusa volta como `outbound_blocked` com o
 * motivo em `error.reason`.
 */
export const POST = handleService({ support: false, body }, async ({ body: input, deps, id }) => {
  await requireVoiceOrganization(deps.db, id, "organization_not_found");
  try {
    return await voiceRequest(deps, "POST", "/calls/outbound", started, {
      organizationId: id,
      toE164: input.toE164,
      mode: input.mode,
      ...(input.agentId !== undefined && { agentId: input.agentId }),
      requestedBy: input.userId,
      ...(input.contactRef !== "" && { contactRef: input.contactRef }),
    });
  } catch (error) {
    throw serviceVoiceError(error);
  }
});
