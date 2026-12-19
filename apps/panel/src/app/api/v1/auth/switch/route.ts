import { accountOfMember, switchOrganization } from "@deskvoice/core";
import { z } from "zod";
import { ApiError, handlePublic, notFound, requireSession } from "../../../../../server/context";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SSO_SESSION_FORBIDDEN = "sso_session_forbidden";
const body = z.object({ organizationId: z.string().max(100) });

/**
 * Leva a sessão para outra organização da mesma conta (`switchOrganization`). O cookie não muda; a
 * tela recarrega. Organização que não existe, sem vínculo, com vínculo desativado ou de suporte, e
 * id malformado dão a mesma resposta: 404.
 *
 * A sessão aberta por passe do serviço integrado (`Session.sso`) fica na organização do passe: 403
 * `sso_session_forbidden`. É o serviço que decide onde a pessoa entra, a cada passe.
 */
export const POST = handlePublic({ support: false, body }, async ({ request, body, deps }) => {
  const session = await requireSession(request, deps, { allowSuspended: true });
  if (session.sso) throw new ApiError(403, SSO_SESSION_FORBIDDEN, "A session opened by the integrated service stays in its organization.");
  if (!UUID.test(body.organizationId)) throw notFound();
  const accountId = await accountOfMember(deps.db, session.userId);
  if (!accountId || !(await switchOrganization(deps.db, session.id, accountId, body.organizationId))) throw notFound();
  return null;
});
