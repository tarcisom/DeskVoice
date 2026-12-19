import { consumeSsoTicket, rememberOrganization, withOrg } from "@deskvoice/core";
import { createSession, serverDeps, sessionCookie } from "../../../../../server/context";
import { panelPath } from "../../../../../server/base-path";

/** O passe tem 43 caracteres (32 bytes em base64url); o que passa muito disso nem chega ao banco. */
const MAX_TICKET = 200;

type SsoError = "invalid" | "expired" | "used" | "organization_unavailable";

/**
 * A entrada por passe do serviço integrado (o Atendimento Único): `GET /api/v1/auth/sso?ticket=...`.
 * É o navegador da pessoa que chega aqui, não o serviço, então a resposta é um redirecionamento, não
 * JSON. Sem sessão e sem `SERVICE_TOKEN`: o passe de uso único, que só o serviço consegue emitir, é a
 * credencial.
 *
 * Deu certo: grava a organização do passe como `last_organization_id` da conta (o próximo login volta
 * para lá), abre a sessão e manda para `/calls` com o cookie. A sessão vale `SSO_SESSION_HOURS`, sem
 * renovação, e não troca de organização: quem o serviço remove ou rebaixa fica de fora no próximo passe. Deu errado: manda para
 * `/login?sso=<invalid|expired|used|organization_unavailable>`, sem cookie e sem dizer mais nada (a
 * conta que não pode ser reaproveitada sai como `organization_unavailable`). O passe nunca vai para
 * log nem para a resposta, e a resposta pede ao navegador que não guarde nem repasse a URL.
 */
export async function GET(request: Request): Promise<Response> {
  const go = (path: string, cookie?: string): Response =>
    new Response(null, {
      status: 303,
      headers: {
        location: panelPath(path),
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        ...(cookie !== undefined && { "set-cookie": cookie }),
      },
    });
  const refuse = (error: SsoError): Response => go(`/login?sso=${error}`);

  const ticket = new URL(request.url).searchParams.get("ticket") ?? "";
  if (ticket === "" || ticket.length > MAX_TICKET) return refuse("invalid");
  try {
    const deps = serverDeps();
    const now = deps.clock.now();
    const result = await consumeSsoTicket(deps.db, ticket, now);
    if ("error" in result) return refuse(result.error === "account_unavailable" ? "organization_unavailable" : result.error);
    await rememberOrganization(deps.db, result.userId, result.organizationId);
    // Sessão de passe: vale `SSO_SESSION_HOURS` e fica presa a esta organização (`Session.sso`).
    const token = await withOrg(deps.db, result.organizationId, (q) => createSession(q, { id: result.userId, organizationId: result.organizationId }, now, { sso: true }));
    return go("/calls", sessionCookie(token, deps, { sso: true }));
  } catch (error) {
    // Só a falha, nunca o passe: a mensagem do erro não o carrega.
    process.stderr.write(`[panel] unexpected error in the SSO entry: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    return refuse("organization_unavailable");
  }
}
