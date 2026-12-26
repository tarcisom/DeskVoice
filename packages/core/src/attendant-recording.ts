import { recordOrgEvent } from "./events";
import { enqueueTask } from "./queue";
import { ATTENDANT_RECORDING_SETTING, attendantRecordingOf, PURGE_ATTENDANT_RECORDINGS_TASK } from "./recordings";
import type { OrgQuery } from "./types";

/** A gravação da conversa com o atendente está ligada nesta organização? */
export async function attendantRecordingEnabled(q: OrgQuery): Promise<boolean> {
  const stored = await q.one<{ value: unknown }>("select value from settings where key = $1", [ATTENDANT_RECORDING_SETTING]);
  return attendantRecordingOf(stored?.value);
}

/**
 * Liga ou desliga, e registra a mudança. Desligada é a ausência da chave, como vem de fábrica. Nenhum dos
 * dois lados apaga arquivo: o que já foi gravado segue o prazo. Vale a partir da próxima ligação que tocar.
 * Ligar começa a corrente diária do expurgo, uma só por organização.
 */
export async function setAttendantRecording(q: OrgQuery, enabled: boolean, now: Date): Promise<void> {
  const previous = await attendantRecordingEnabled(q);
  // Também quando já estava ligada: ligar de novo repõe a corrente, se ela se perdeu.
  if (enabled) await scheduleAttendantPurge(q, now);
  if (previous === enabled) return;
  if (enabled) {
    await q.exec(
      `insert into settings (organization_id, key, value, secret, updated_at) values ($1, $2, 'true', false, $3)
       on conflict (organization_id, key) do update set value = excluded.value, updated_at = excluded.updated_at`,
      [q.organizationId, ATTENDANT_RECORDING_SETTING, now],
    );
  } else await q.exec("delete from settings where key = $1", [ATTENDANT_RECORDING_SETTING]);
  await recordOrgEvent(q, "attendant_recording_changed", { from: previous, to: enabled }, now, null);
}

/** Põe a próxima passagem do prazo na fila, se ainda não há uma (o pedido de apagar chamadas não conta). */
export async function scheduleAttendantPurge(q: OrgQuery, runAt: Date): Promise<void> {
  const queued = await q.one("select 1 from tasks where kind = $1 and status = 'queued' and not (payload ? 'callIds')", [PURGE_ATTENDANT_RECORDINGS_TASK]);
  if (!queued) await enqueueTask(q, { kind: PURGE_ATTENDANT_RECORDINGS_TASK, payload: {}, runAt });
}
