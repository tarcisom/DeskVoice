import type { Pool, QueryResultRow } from "pg";

/** Relógio injetável. Código de produto nunca chama `new Date()` direto: recebe um `Clock`. */
export interface Clock {
  now(): Date;
}

export interface Db {
  /** Pool do papel de aplicação (`deskvoice_app`), sujeito a RLS. */
  pool: Pool;
  /** Pool do papel de sistema (`deskvoice_system`), que atravessa organizações. Só `withSystem` usa. */
  systemPool?: Pool;
  close(): Promise<void>;
}

/**
 * Consulta presa a uma organização. Só existe dentro de `withOrg` (ou de `withSystem`,
 * para o punhado de operações que atravessam organizações: login, fila, roteamento de chamada).
 */
export interface OrgQuery {
  organizationId: string;
  many<T extends QueryResultRow = QueryResultRow>(sql: string, params?: unknown[]): Promise<T[]>;
  one<T extends QueryResultRow = QueryResultRow>(sql: string, params?: unknown[]): Promise<T | null>;
  exec(sql: string, params?: unknown[]): Promise<number>;
}

export const CALL_EVENT_KINDS = [
  "call_started",
  "call_answered",
  "recording_notice",
  // Quem ligou desligou antes do fim da fala que não se interrompe, a que começa pelo aviso (#743):
  // `{ heardMs }`, quanto dela tocou.
  "recording_notice_cut",
  "transcript_user",
  "transcript_agent",
  // A transcrição de quem ligou repetia o vocabulário do agente e saiu da conversa: `{ reason, words }`,
  // sem o texto (DESA-588).
  "transcript_discarded",
  "transcription_failed",
  "tool_called",
  "tool_result",
  "tool_cancelled",
  "approval_requested",
  "approval_decided",
  "human_notified",
  "dtmf_sent",
  "transfer_started",
  "transfer_completed",
  // Ninguém atendeu a transferência e a ligação voltou para o agente (Vapi · fatia 5a).
  "transfer_returned",
  "agent_handoff",
  "engine_failed",
  "engine_resumed",
  "turn_latency",
  "call_refused",
  // A ligação pelo WhatsApp passou 10 s conectada sem nenhuma amostra diferente de zero de quem ligou (DESA-591).
  "caller_audio_missing",
  // A ligação pelo WhatsApp atendida pelo agente terminou sem a mídia conectar (DESA-666, #761).
  "media_not_connected",
  "voicemail_left",
  "voicemail_failed",
  "cost_ceiling_reached",
  "recording_skipped",
  "recording_failed",
  "recording_saved",
  // A gravação da conversa com o atendente virou MP3 (`convert_attendant_recording`), ou a conversão falhou e o WAV ficou.
  "recording_converted",
  "recording_conversion_failed",
  "recording_paused",
  "call_ended",
  "task_queued",
  "task_finished",
  "follow_up_created",
  "follow_up_assigned",
  "follow_up_closed",
  "outcome_not_classified",
  "call_analyzed",
  "analysis_not_done",
  "caller_unanswered",
  "caller_idle",
  "memory_loaded",
  "caller_speech_read",
  "analyst_read",
  "analyst_guidance",
  "analyst_guidance_leaked",
  "drop_follow_up",
  "drop_follow_up_result",
  "ivr_started",
  "ivr_option_chosen",
  "ivr_no_choice",
  "ivr_failed",
  "ivr_ended",
  "webhook_delivered",
  "webhook_failed",
  "crm_note_sent",
  "crm_note_failed",
  // O conector deixou de ser o `deskcomm` com o CRM: a opção vale como desligada, e nada foi enviado.
  "crm_note_skipped",
  "transcriber_failed",
  // Uma peça do motor pipeline (R5) falhou sem encerrar a ligação: o cérebro num pedido, ou o aviso da transcrição.
  "pipeline_turn_failed",
  // O tempo de um turno respondido pelo motor pipeline (R5, fatia 3c-1): um por turno, só números.
  "pipeline_turn_latency",
  // Atendentes humanos do Atendimento Único (Etapas 3 e 4): a sala de espera tocando, quem pegou,
  // a ponte de áudio aberta, ninguém pegou em 30 s, o fim com atendente e o evento que o AU não recebeu.
  "attendants_ringing",
  "attendant_claimed",
  "attendant_connected",
  "attendants_unanswered",
  "attendant_ended",
  // O aviso de gravação tocou até o fim para os dois lados, e a conversa com o atendente passou a ser gravada.
  "attendant_recording_started",
  "attendant_event_failed",
] as const;

export type CallEventKind = (typeof CALL_EVENT_KINDS)[number];

/**
 * A vez aberta no instante em que quem ligou desligou, gravada em `call_ended.openTurn` só no fim
 * por `caller_hangup` (desenho do follow-up da ligação que caiu, seção 3.1). `null` é a vez fechada:
 * o "obrigado, tchau" seguido do desligar.
 */
export const OPEN_TURNS = ["agent_speaking", "caller_waiting", "tool_running"] as const;
export type OpenTurn = (typeof OPEN_TURNS)[number];

/**
 * O que acontece quando a ligação cai, por agente (`agents.drop_follow_up`). O banco já aceita os
 * quatro; `whatsapp` vale desde a fatia 2 do desenho, e `call_back` só nas fatias 3 e 4: até lá a rota
 * o recusa.
 */
export const DROP_FOLLOW_UP_MODES = ["off", "task", "whatsapp", "call_back"] as const;
export type DropFollowUpMode = (typeof DROP_FOLLOW_UP_MODES)[number];

/**
 * A quem o aviso se dirige (`notifications.audience`): à equipe, como todo aviso de antes, ou a quem
 * ligou, que é a mensagem do modo `whatsapp` quando a ligação cai. O apagamento a pedido do titular
 * anula o `target` do aviso `caller`.
 */
export type NotificationAudience = "team" | "caller";

/**
 * O que acontece na organização fora de uma chamada e precisa ficar registrado
 * (`organization_events`). Fechado como o da chamada: acontecimento novo entra aqui.
 */
export const ORG_EVENT_KINDS = ["transcript_retention_changed", "transcripts_purged", "caller_data_exported", "call_recording_changed", "caller_data_erased", "caller_recordings_erased", "share_created", "share_downloaded", "share_revoked", "caller_notes_purged", "caller_notes_retention_changed", "caller_notes_deleted", "caller_memory_changed", "analyst_provider_confirmed", "organization_created", "organization_renamed", "decision_model_provider_confirmed", "synthesizer_provider_confirmed", "transcriber_provider_confirmed", "organization_suspended", "organization_reactivated", "support_access_started", "support_access_ended", "mcp_tool_called", "attendant_recording_changed", "attendant_recordings_purged", "attendant_recording_quota_changed"] as const;

export type OrgEventKind = (typeof ORG_EVENT_KINDS)[number];

export type CallStatus = "ringing" | "in_progress" | "transferred" | "completed" | "failed" | "refused";
export type ApprovalStatus = "pending" | "approved" | "denied" | "expired";
export type ApprovalOutcome = Exclude<ApprovalStatus, "pending">;

export interface ClaimedTask {
  id: string;
  organizationId: string;
  callId: string | null;
  kind: string;
  payload: Record<string, unknown>;
  attempts: number;
}

export interface Config {
  databaseUrl: string;
  /** Conexão do papel de sistema (`deskvoice_system`); alimenta `withSystem` e a fila. */
  systemDatabaseUrl: string;
  /** Conexão do dono do schema; só o comando de migrations a recebe. */
  migrationDatabaseUrl?: string;
  secretKey: Buffer;
  publicUrl: string;
  ariUrl: string;
  ariApp: string;
  ariUsername: string;
  ariPassword: string;
  audioSocketPort: number;
  panelPort: number;
}
