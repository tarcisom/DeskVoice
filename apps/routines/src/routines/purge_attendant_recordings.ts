import {
  ATTENDANT_RECORDING_RETENTION_DAYS,
  attendantRecordingEnabled,
  enqueueTask,
  hasAttendantRecordings,
  PURGE_ATTENDANT_RECORDINGS_TASK,
  purgeAttendantRecordings,
  recordOrgEvent,
  removeAttendantRecordings,
  scheduleAttendantPurge,
  withOrg,
} from "@deskvoice/core";
import type { Routine } from "../types";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Apaga as gravações da conversa com o atendente (Atendimento Único). Dois usos do mesmo tipo:
 *
 * - sem `callIds`: o prazo fixo de 90 dias, uma vez por dia, reagendando a si mesma pela fila. A corrente
 *   começa quando a gravação é ligada e só para com ela desligada e nenhum arquivo no disco.
 * - com `callIds`: o Atendimento Único pediu para apagar estas chamadas (o contato foi anonimizado lá).
 *   O painel não apaga por conta própria: ele só lê o volume das gravações.
 */
const routine: Routine = {
  kind: PURGE_ATTENDANT_RECORDINGS_TASK,
  async run(task, deps) {
    const now = deps.clock.now();
    const { organizationId, payload } = task;
    const dir = deps.recordingsDir;
    const callIds = typeof payload === "object" && payload !== null && "callIds" in payload ? payload.callIds : undefined;
    if (callIds !== undefined) {
      if (!Array.isArray(callIds)) throw new Error("purge_attendant_recordings: callIds must be a list");
      if (!dir) return;
      const { removed, failed } = await removeAttendantRecordings(dir, organizationId, callIds.map(String));
      await withOrg(deps.db, organizationId, async (q) => {
        if (removed > 0) await recordOrgEvent(q, "attendant_recordings_purged", { count: removed }, now);
        // Pedido do titular não morre no limite de tentativas da fila: o que não saiu volta em uma hora.
        if (failed.length > 0) await enqueueTask(q, { kind: PURGE_ATTENDANT_RECORDINGS_TASK, payload: { callIds: failed }, runAt: new Date(now.getTime() + HOUR_MS) });
      });
      return;
    }
    // Sem conseguir ler a pasta, a corrente segue (pode haver arquivo), e o erro sai depois de marcar a próxima.
    let unreadable: unknown;
    const files = dir
      ? await hasAttendantRecordings(dir, organizationId).catch((error: unknown) => {
          unreadable = error;
          return true;
        })
      : false;
    // A próxima passagem entra antes do expurgo, em transação própria, como em `purge_transcripts`.
    await withOrg(deps.db, organizationId, async (q) => {
      if (files || (await attendantRecordingEnabled(q))) await scheduleAttendantPurge(q, new Date(now.getTime() + DAY_MS));
    });
    if (unreadable) throw unreadable;
    if (!dir || !files) return;
    const before = new Date(now.getTime() - ATTENDANT_RECORDING_RETENTION_DAYS * DAY_MS);
    const count = await purgeAttendantRecordings(dir, organizationId, before);
    if (count > 0) await withOrg(deps.db, organizationId, (q) => recordOrgEvent(q, "attendant_recordings_purged", { count, retentionDays: ATTENDANT_RECORDING_RETENTION_DAYS }, now));
  },
};

export default routine;
