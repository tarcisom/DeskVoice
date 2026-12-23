import { z } from "zod";
import { safeFetch, SafeFetchTimeoutError, UnsafeDestinationError, type SafeFetchOptions } from "../net/safe-fetch";
import { crmNet } from "./crm-net";
import type { WhatsAppConnector } from "./whatsapp";

/**
 * O resumo da ligação como nota interna na conversa do contato no DeskcommCRM (issue #330, fatia 3).
 *
 * Dois pedidos, os dois com o token `dsk_` (`mcp:write`) do conector:
 *
 * 1. `POST /api/v1/conversations/open-with-contact` com o número de quem ligou, e o canal da tela do
 *    conector quando há um. O CRM acha o contato pelo número (ou cria) e devolve a conversa. É o
 *    mesmo pedido do envio de mensagem (`sendViaDeskcomm`), e repetir não duplica. Um número novo
 *    para o CRM vira contato lá. Sem canal no CRM, com o contato marcado como pessoal, ou com um
 *    número sem WhatsApp, ele recusa com 4xx: não há onde a nota caia.
 * 2. `POST /api/v1/conversations/{id}/notes` com `{ body }`. A nota interna nunca vai ao WhatsApp nem
 *    ao SMS. A rota aceita token desde melgarafael/DeskcommCRM#4142, grava a nota sem autor pessoa e
 *    registra na auditoria do CRM.
 *
 * A rota da nota não tem chave de idempotência. Por isso o resultado diz se repetir é seguro. Abrir
 * a conversa repete sempre que a falha pode passar. Gravar a nota só repete o que prova que ela não
 * foi gravada: o 429 do teto do token, que a rota devolve antes de gravar, e a guarda de rede que
 * recusa o endereço antes de o pedido sair. Todo o resto em que o pedido da nota pode ter chegado ao
 * CRM é `uncertain` e não repete: o prazo esgotado, a conexão cortada, a resposta que não deu para
 * ler e qualquer 5xx. O 502, o 503 e o 504 vêm de um proxy na frente do CRM, que não sabe se o CRM
 * gravou; o 500 da própria rota também não prova, porque ela responde 500 quando a resposta do banco
 * se perde, e o banco pode ter gravado.
 */

/** O teto do corpo da nota no CRM (`createNoteSchema`, `body` até 4096). */
export const DESKCOMM_NOTE_MAX = 4096;

/**
 * Por que a nota não foi gravada:
 * - `no_crm`: o conector não é o `deskcomm` com o endereço do CRM. Nada é enviado;
 * - `no_conversation`: o CRM recusou abrir a conversa (sem canal, contato pessoal, número inválido);
 * - `no_whatsapp`: o CRM recusou abrir a conversa porque o número não tem WhatsApp (422 `numero_sem_whatsapp`);
 * - `channel_unavailable`: o canal escolhido no conector, ou todos os canais quando nenhum foi escolhido, está desligado ou fora do ar (409). Repete;
 * - `rate_limited`: o teto de escrita do token no CRM (429). Repete;
 * - `http`: o CRM respondeu com erro (o `status` vai junto);
 * - `timeout`: o CRM não respondeu no prazo;
 * - `unreachable`: o endereço não respondeu, ou a guarda de rede o recusou;
 * - `uncertain`: o pedido da nota saiu e nenhuma resposta prova que ela não foi gravada (prazo, conexão cortada, 5xx).
 */
export type CallNoteFailure = "no_crm" | "no_conversation" | "no_whatsapp" | "channel_unavailable" | "rate_limited" | "http" | "timeout" | "unreachable" | "uncertain";

export type CallNoteResult =
  | { ok: true; status: number }
  /** `retry`: repetir não arrisca nota duplicada, e o erro pode passar sozinho. */
  | { ok: false; reason: CallNoteFailure; status?: number; retry: boolean };

const opened = z.looseObject({ data: z.looseObject({ conversation_id: z.uuid() }) });

function conversationOf(body: string): string | null {
  try {
    const parsed = opened.safeParse(JSON.parse(body));
    return parsed.success ? parsed.data.data.conversation_id : null;
  } catch {
    return null;
  }
}

const refusal = z.looseObject({ error: z.looseObject({ code: z.string() }) });

/** O código de erro do CRM (`{ error: { code } }`), ou `null` fora dessa forma. */
function errorCodeOf(body: string): string | null {
  try {
    const parsed = refusal.safeParse(JSON.parse(body));
    return parsed.success ? parsed.data.error.code : null;
  } catch {
    return null;
  }
}

/** Abrir a conversa acha ou cria: repetir não duplica, e toda falha que pode passar repete. */
function openFailure(status: number, body: string): CallNoteResult {
  if (status === 429) return { ok: false, reason: "rate_limited", status, retry: true };
  // `session_unavailable`: o canal escolhido na tela existe, mas está desligado ou fora do ar.
  if (status === 409) return { ok: false, reason: "channel_unavailable", status, retry: true };
  if (status >= 500) return { ok: false, reason: "http", status, retry: true };
  // O resto do 4xx é recusa do CRM: repetir dá o mesmo.
  return { ok: false, reason: errorCodeOf(body) === "numero_sem_whatsapp" ? "no_whatsapp" : "no_conversation", status, retry: false };
}

const networkFailure = (cause: unknown): "timeout" | "unreachable" => (cause instanceof SafeFetchTimeoutError ? "timeout" : "unreachable");

/** Grava `body` como nota interna na conversa de `phoneE164` no CRM do conector. Não lança. */
export async function postCallNoteToDeskcomm(connector: WhatsAppConnector | null, note: { phoneE164: string; body: string }, net: SafeFetchOptions = {}): Promise<CallNoteResult> {
  if (connector === null || connector.type !== "deskcomm" || connector.crmUrl === undefined) return { ok: false, reason: "no_crm", retry: false };
  const auth = { "Content-Type": "application/json", Authorization: `Bearer ${connector.token}` };
  const crm = (path: string): string => new URL(path, connector.crmUrl).toString();

  let conversationId: string | null;
  try {
    const response = await safeFetch(
      crm("/api/v1/conversations/open-with-contact"),
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ phone_number: note.phoneE164, ...(connector.channelSessionId !== undefined && { channel_session_id: connector.channelSessionId }) }),
      },
      { ...crmNet(connector.crmUrl, net), redirect: "error" },
    );
    if (!response.ok) return openFailure(response.status, response.body);
    conversationId = conversationOf(response.body);
  } catch (cause) {
    // Abrir a conversa acha ou cria: repetir não duplica.
    return { ok: false, reason: networkFailure(cause), retry: true };
  }
  // 2xx fora da forma: o CRM mudou o contrato, e repetir dá o mesmo.
  if (conversationId === null) return { ok: false, reason: "http", status: 502, retry: false };

  try {
    const response = await safeFetch(
      crm(`/api/v1/conversations/${conversationId}/notes`),
      { method: "POST", headers: auth, body: JSON.stringify({ body: note.body.slice(0, DESKCOMM_NOTE_MAX) }) },
      { ...crmNet(connector.crmUrl, net), redirect: "error" },
    );
    if (response.ok) return { ok: true, status: response.status };
    // O teto do token recusa antes de gravar: repetir é seguro.
    if (response.status === 429) return { ok: false, reason: "rate_limited", status: response.status, retry: true };
    // Qualquer 5xx pode ter gravado (ver o topo do arquivo): não repetir.
    if (response.status >= 500) return { ok: false, reason: "uncertain", status: response.status, retry: false };
    // O resto é recusa antes de gravar (validação, conversa que não existe, permissão): repetir dá o mesmo.
    return { ok: false, reason: "http", status: response.status, retry: false };
  } catch (cause) {
    // A guarda recusou o endereço antes de o pedido sair: nada chegou ao CRM.
    if (cause instanceof UnsafeDestinationError) return { ok: false, reason: "unreachable", retry: true };
    // O pedido da nota pode ter chegado: prazo, conexão cortada, resposta que não deu para ler. Não repetir.
    return { ok: false, reason: "uncertain", retry: false };
  }
}
