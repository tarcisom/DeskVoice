import { ATTENDANT_RECORDING_RETENTION_DAYS, attendantRecordingEnabled, setAttendantRecording, withOrg } from "@deskvoice/core";
import { z } from "zod";
import { handleService } from "../../../../../../../../server/service-auth";
import { requireVoiceOrganization } from "../../../../../../../../server/service-voice";

/** A gravação da conversa com o atendente, ligada e desligada pela tela do Atendimento Único. O prazo é fixo. */
export const GET = handleService({ support: false }, async ({ deps, id }) => {
  await requireVoiceOrganization(deps.db, id, "organization_not_found");
  return { enabled: await withOrg(deps.db, id, attendantRecordingEnabled), retentionDays: ATTENDANT_RECORDING_RETENTION_DAYS };
});

export const PUT = handleService({ support: false, body: z.strictObject({ enabled: z.boolean() }) }, async ({ deps, id, body }) => {
  await requireVoiceOrganization(deps.db, id, "organization_not_found");
  await withOrg(deps.db, id, (q) => setAttendantRecording(q, body.enabled, deps.clock.now()));
  return { enabled: body.enabled, retentionDays: ATTENDANT_RECORDING_RETENTION_DAYS };
});
