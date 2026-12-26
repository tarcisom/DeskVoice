import { enqueueTask, PURGE_ATTENDANT_RECORDINGS_TASK, withOrg } from "@deskvoice/core";
import { z } from "zod";
import { handleService } from "../../../../../../../../../server/service-auth";
import { requireVoiceOrganization } from "../../../../../../../../../server/service-voice";

const body = z.strictObject({ callIds: z.array(z.uuid()).min(1).max(200) });

/**
 * O Atendimento Único anonimizou o contato: a conversa gravada dele sai daqui. O painel só lê o volume das
 * gravações; quem apaga é a rotina, em segundos. Chamada sem gravação não é erro.
 */
export const POST = handleService({ support: false, body }, async ({ deps, id, body }) => {
  await requireVoiceOrganization(deps.db, id, "organization_not_found");
  await withOrg(deps.db, id, (q) => enqueueTask(q, { kind: PURGE_ATTENDANT_RECORDINGS_TASK, payload: { callIds: body.callIds }, runAt: deps.clock.now() }));
  return { queued: body.callIds.length };
});
