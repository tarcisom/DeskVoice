import type { AttendantEventBody } from "@deskvoice/core";
import { safeFetch, SafeFetchTimeoutError, type SafeFetchOptions } from "../net/safe-fetch";
import { crmNet } from "./crm-net";
import type { WhatsAppConnector } from "./whatsapp";

/**
 * Um evento de chamada com atendente para o AU (contrato §5.3): `POST {crmUrl}/api/v1/voz/eventos-chamada`
 * com o token `dsk_` do conector `deskcomm`. O AU é idempotente por (callId, type, seq), e a mesma
 * chave vai em `Idempotency-Key`. Repetir é seguro, então toda falha que pode passar repete; os 4xx
 * que dizem "pedido errado" não repetem.
 */
export type CallEventPostResult = { ok: true; status: number } | { ok: false; reason: "no_crm" | "http" | "timeout" | "unreachable"; status?: number; retry: boolean };

const TIMEOUT_MS = 5000;
const RETRYABLE_4XX: ReadonlySet<number> = new Set([408, 425, 429]);

export async function postCallEventToDeskcomm(connector: WhatsAppConnector | null, body: AttendantEventBody, net: SafeFetchOptions = {}): Promise<CallEventPostResult> {
  if (connector === null || connector.type !== "deskcomm" || connector.crmUrl === undefined) return { ok: false, reason: "no_crm", retry: false };
  const url = new URL("/api/v1/voz/eventos-chamada", connector.crmUrl).toString();
  try {
    const response = await safeFetch(
      url,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${connector.token}`,
          "content-type": "application/json",
          "idempotency-key": `${body.callId}:${body.type}:${body.seq}`,
        },
        body: JSON.stringify(body),
      },
      { timeoutMs: TIMEOUT_MS, ...crmNet(connector.crmUrl, net), redirect: "error" },
    );
    if (response.ok) return { ok: true, status: response.status };
    return { ok: false, reason: "http", status: response.status, retry: response.status >= 500 || RETRYABLE_4XX.has(response.status) };
  } catch (error) {
    return error instanceof SafeFetchTimeoutError ? { ok: false, reason: "timeout", retry: true } : { ok: false, reason: "unreachable", retry: true };
  }
}
