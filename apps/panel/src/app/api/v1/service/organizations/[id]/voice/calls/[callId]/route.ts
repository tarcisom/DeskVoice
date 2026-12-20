import { handleService } from "../../../../../../../../../server/service-auth";
import { callStateSchema, requireCallId, requireVoiceOrganization, serviceVoiceError } from "../../../../../../../../../server/service-voice";
import { voiceRequest } from "../../../../../../../../../server/voice";

/** Contrato §5.1 (Etapas 3 e 4): o estado da chamada, para a reconciliação do AU (desvio 6). */
export const GET = handleService({ support: false }, async ({ deps, id, params }) => {
  const callId = requireCallId(params);
  await requireVoiceOrganization(deps.db, id, "call_not_found");
  try {
    return await voiceRequest(deps, "POST", "/attendants/state", callStateSchema, { organizationId: id, callId });
  } catch (error) {
    throw serviceVoiceError(error);
  }
});
