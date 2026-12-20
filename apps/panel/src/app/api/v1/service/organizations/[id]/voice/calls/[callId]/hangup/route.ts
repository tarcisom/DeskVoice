import { z } from "zod";
import { handleService } from "../../../../../../../../../../server/service-auth";
import { requireCallId, requireVoiceOrganization, serviceVoiceError } from "../../../../../../../../../../server/service-voice";
import { voiceRequest } from "../../../../../../../../../../server/voice";

/** Contrato §5.1 (Etapas 3 e 4): desliga. A chamada já encerrada responde 200. */
export const POST = handleService({ support: false }, async ({ deps, id, params }) => {
  const callId = requireCallId(params);
  await requireVoiceOrganization(deps.db, id, "call_not_found");
  try {
    return await voiceRequest(deps, "POST", "/attendants/hangup", z.object({ ok: z.literal(true) }), { organizationId: id, callId });
  } catch (error) {
    throw serviceVoiceError(error);
  }
});
