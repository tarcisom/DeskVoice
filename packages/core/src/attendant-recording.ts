import { recordOrgEvent } from "./events";
import { enqueueTask } from "./queue";
import {
  ATTENDANT_RECORDING_QUOTA_SETTING,
  ATTENDANT_RECORDING_SETTING,
  CONVERT_ATTENDANT_RECORDING_TASK,
  MAX_ATTENDANT_QUOTA_HOURS,
  PURGE_ATTENDANT_RECORDINGS_TASK,
  attendantQuotaOf,
  attendantRecordingOf,
} from "./recordings";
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

/** O limite de horas guardadas desta organização, ou `null` quando não há limite. */
export async function attendantRecordingQuota(q: OrgQuery): Promise<number | null> {
  const stored = await q.one<{ value: unknown }>("select value from settings where key = $1", [ATTENDANT_RECORDING_QUOTA_SETTING]);
  return attendantQuotaOf(stored?.value);
}

/**
 * Grava ou tira (`null`) o limite de horas, e registra a mudança. Quem chama é a rota de serviço: o número
 * vem do plano da empresa no Atendimento Único. Com limite gravado, uma passagem do expurgo entra na fila
 * para já: limite menor que o uso apaga as mais antigas em segundos, sem esperar a passagem diária.
 */
export async function setAttendantRecordingQuota(q: OrgQuery, hours: number | null, now: Date): Promise<void> {
  if (hours !== null && attendantQuotaOf(hours) === null) throw new Error(`the recording quota must be a number of hours above 0 and up to ${MAX_ATTENDANT_QUOTA_HOURS}`);
  const previous = await attendantRecordingQuota(q);
  if (previous === hours) return;
  if (hours === null) await q.exec("delete from settings where key = $1", [ATTENDANT_RECORDING_QUOTA_SETTING]);
  else {
    await q.exec(
      `insert into settings (organization_id, key, value, secret, updated_at) values ($1, $2, $3, false, $4)
       on conflict (organization_id, key) do update set value = excluded.value, updated_at = excluded.updated_at`,
      [q.organizationId, ATTENDANT_RECORDING_QUOTA_SETTING, JSON.stringify(hours), now],
    );
    // Fora de `scheduleAttendantPurge` de propósito: a de amanhã, se já existe, não serve para "agora".
    await enqueueTask(q, { kind: PURGE_ATTENDANT_RECORDINGS_TASK, payload: {}, runAt: now });
  }
  await recordOrgEvent(q, "attendant_recording_quota_changed", { from: previous, to: hours }, now, null);
}

/**
 * Das chamadas com o WAV ainda no disco, as que podem ir para a conversão agora: sem tarefa pendente e
 * sem falha de conversão registrada (a que falhou fica em WAV até sair pelo prazo ou pela cota).
 */
export async function attendantRecordingsToConvert(q: OrgQuery, callIds: readonly string[]): Promise<string[]> {
  if (callIds.length === 0) return [];
  const rows = await q.many<{ id: string }>(
    `select c.id::text as id from calls c
      where c.id = any($1::uuid[])
        and not exists (select 1 from tasks t where t.call_id = c.id and t.kind = $2 and t.status in ('queued', 'running'))
        and not exists (select 1 from call_events e where e.call_id = c.id and e.kind = 'recording_conversion_failed')
      order by c.id`,
    [callIds, CONVERT_ATTENDANT_RECORDING_TASK],
  );
  return rows.map((row) => row.id);
}
