import { createHash, timingSafeEqual } from "node:crypto";
import type { z, ZodType } from "zod";
import { ApiError, handlePublic, notFound, parseBody, type ServerDeps } from "./context";

/**
 * As rotas `service/**`: quem chama é o serviço integrado (o Atendimento Único), sem sessão,
 * autenticado pelo segredo `SERVICE_TOKEN` que o instalador gerou (`Authorization: Bearer ...`).
 *
 * A ordem de cada pedido: a sessão de suporte da instalação no cookie é recusada (`support: false`,
 * em `handlePublic`); depois o segredo; depois o id da rota (não-UUID é 404, sem tocar o banco);
 * só então o corpo é lido. Quem não tem o segredo não descobre nem o formato da entrada.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const digest = (value: string): Buffer => createHash("sha256").update(value).digest();

/**
 * Confere o segredo do serviço em tempo constante: os dois lados viram sha256 antes do
 * `timingSafeEqual`, que exige o mesmo tamanho, então o tamanho do segredo também não vaza. Sem
 * segredo configurado, 503 `service_token_missing`; segredo ausente ou errado, 401 `unauthenticated`.
 */
export function requireServiceToken(request: Request, expected: string | undefined): void {
  if (!expected) throw new ApiError(503, "service_token_missing", "SERVICE_TOKEN is not configured in the panel, so every service request is refused.");
  const header = request.headers.get("authorization") ?? "";
  const got = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!timingSafeEqual(digest(got), digest(expected))) throw new ApiError(401, "unauthenticated", "The service token is missing or wrong.");
}

/** O id da organização na rota: fora do formato é 404, sem tocar o banco. */
export function requireOrganizationId(params: { id?: string }): string {
  if (params.id === undefined || !UUID.test(params.id)) throw notFound();
  return params.id;
}

/** Os erros conhecidos do núcleo (`service-organizations.ts`, `sso-tickets.ts`, `whatsapp-adoption.ts`), cada um com o seu status. */
const KNOWN_ERRORS: Record<string, [number, string]> = {
  invalid_name: [400, "The name is empty."],
  invalid_crm_url: [400, "The CRM address must be an http or https URL."],
  invalid_crm_token: [400, "The CRM token is empty."],
  invalid_email: [400, "The e-mail is empty."],
  invalid_role: [400, "The role must be admin or operator."],
  invalid_external_id: [400, "The external id must have 1 to 200 characters and no NUL."],
  organization_deleting: [409, "The organization is being deleted."],
  external_id_unavailable: [409, "The external id belongs to an organization the service cannot reach."],
  organization_not_suspended: [409, "Suspend the organization before deleting it."],
  update_request_open: [409, "The organization has an update in progress. Try again later."],
  // A sessão do WaCalls adotada de outro sistema (`whatsapp-adoption.ts`).
  invalid_session_name: [400, "The session name must have 1 to 100 letters, digits, _ or -, and must not start with deskvoice_."],
  whatsapp_agent_not_ready: [409, "Choose an enabled agent for WhatsApp calls in the panel before adopting a session."],
  session_adopted_elsewhere: [409, "This session is already adopted by another organization."],
  own_whatsapp_session_exists: [409, "The organization has its own WhatsApp calls session connected. Disconnect it first."],
  // 404 para todas (inexistente, suspensa, em exclusão, fundadora): o serviço não distingue uma da outra.
  organization_unavailable: [404, "The organization does not exist, is suspended or is being deleted."],
};

/** O erro do núcleo vira `ApiError` com status explícito; o que não é conhecido segue como veio (500). */
export function serviceError(error: unknown): unknown {
  if (error instanceof Error && Object.hasOwn(KNOWN_ERRORS, error.message)) {
    const [status, message] = KNOWN_ERRORS[error.message] as [number, string];
    return new ApiError(status, error.message, message);
  }
  return error;
}

/**
 * Embrulha uma rota `service/**`. `support: false` é obrigatório e literal: a cerca
 * `support-session-routes-are-classified` lê o código da rota.
 */
export function handleService<S extends ZodType = ZodType<undefined>>(
  options: { support: false; body?: S },
  fn: (args: { body: z.output<S>; deps: ServerDeps; id: string; params: Record<string, string> }) => Promise<unknown>,
): ReturnType<typeof handlePublic> {
  return handlePublic({ support: options.support }, async ({ request, deps, params }) => {
    requireServiceToken(request, deps.serviceToken);
    if (params.id !== undefined) requireOrganizationId(params);
    const body = await parseBody(request, options.body);
    try {
      return await fn({ body, deps, id: params.id ?? "", params });
    } catch (error) {
      throw serviceError(error);
    }
  });
}
