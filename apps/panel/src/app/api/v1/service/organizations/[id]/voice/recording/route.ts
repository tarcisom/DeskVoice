import {
  ATTENDANT_RECORDING_RETENTION_DAYS,
  MAX_ATTENDANT_QUOTA_HOURS,
  attendantRecordingEnabled,
  attendantRecordingQuota,
  attendantRecordingUsage,
  setAttendantRecording,
  setAttendantRecordingQuota,
  withOrg,
} from "@deskvoice/core";
import { z } from "zod";
import type { ServerDeps } from "../../../../../../../../server/context";
import { handleService } from "../../../../../../../../server/service-auth";
import { requireVoiceOrganization } from "../../../../../../../../server/service-voice";

/**
 * A gravação da conversa com o atendente, governada pelo Atendimento Único: ligada ou desligada, e o limite
 * de horas guardadas (o do plano da empresa lá; `null` é sem limite). O prazo em dias é fixo. `usedSeconds`
 * é a soma da duração dos arquivos da pasta desta organização, lida do disco a cada pedido.
 */
async function read(deps: ServerDeps, id: string): Promise<{ enabled: boolean; retentionDays: number; quotaHours: number | null; usedSeconds: number }> {
  const stored = await withOrg(deps.db, id, async (q) => ({ enabled: await attendantRecordingEnabled(q), quotaHours: await attendantRecordingQuota(q) }));
  const usage = await attendantRecordingUsage(deps.recordingsDir, id);
  return { ...stored, retentionDays: ATTENDANT_RECORDING_RETENTION_DAYS, usedSeconds: usage.seconds };
}

export const GET = handleService({ support: false }, async ({ deps, id }) => {
  await requireVoiceOrganization(deps.db, id, "organization_not_found");
  return read(deps, id);
});

const body = z
  .strictObject({
    enabled: z.boolean().optional(),
    quotaHours: z.number().positive().max(MAX_ATTENDANT_QUOTA_HOURS).nullable().optional(),
  })
  .refine((value) => value.enabled !== undefined || value.quotaHours !== undefined, { message: "Send enabled, quotaHours, or both." });

export const PUT = handleService({ support: false, body }, async ({ deps, id, body }) => {
  await requireVoiceOrganization(deps.db, id, "organization_not_found");
  const now = deps.clock.now();
  await withOrg(deps.db, id, async (q) => {
    if (body.enabled !== undefined) await setAttendantRecording(q, body.enabled, now);
    if (body.quotaHours !== undefined) await setAttendantRecordingQuota(q, body.quotaHours, now);
  });
  return read(deps, id);
});
