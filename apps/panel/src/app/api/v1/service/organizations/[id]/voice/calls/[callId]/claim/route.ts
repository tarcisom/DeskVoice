import { z } from "zod";
import { handleService } from "../../../../../../../../../../server/service-auth";
import { requireCallId, requireVoiceOrganization, serviceVoiceError, ticketSchema, userFields } from "../../../../../../../../../../server/service-voice";
import { voiceRequest } from "../../../../../../../../../../server/voice";

/**
 * Contrato §5.1 (Etapas 3 e 4): o atendente pega a chamada, ou pede passe novo para a que já é dele (o
 * socket antigo sai com 4409). O nome não vai ao motor (desvio 13).
 */
export const POST = handleService({ support: false, body: z.strictObject(userFields) }, async ({ body, deps, id, params }) => {
  const callId = requireCallId(params);
  await requireVoiceOrganization(deps.db, id, "call_not_found");
  try {
    return await voiceRequest(deps, "POST", "/attendants/claim", ticketSchema, { organizationId: id, callId, userId: body.userId });
  } catch (error) {
    throw serviceVoiceError(error);
  }
});
