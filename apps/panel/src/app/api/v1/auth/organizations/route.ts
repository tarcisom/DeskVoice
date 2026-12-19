import { accountOfMember, listMemberships } from "@deskvoice/core";
import { handlePublic, notFound, requireSession } from "../../../../../server/context";

/**
 * As organizações em que a conta da sessão tem vínculo `member` ativo, e qual é a de agora. O
 * seletor do topo só aparece com mais de uma. A leitura atravessa organizações e por isso mora em
 * `packages/core` (`listMemberships`); aqui, só a sessão. Sem `handle`, para não segurar uma
 * transação da organização enquanto a do sistema roda. Na sessão de suporte da instalação, a lista
 * vem vazia: a saída dela é `auth/support/end`. Na sessão aberta por passe do serviço integrado
 * (`Session.sso`), só a organização da sessão: ela não troca (`auth/switch`).
 */
export const GET = handlePublic({}, async ({ request, deps }) => {
  const session = await requireSession(request, deps, { allowSuspended: true });
  // A sessão de suporte fica dentro da organização do cliente: o seletor não lista nenhuma outra.
  if (session.support) return [];
  const accountId = await accountOfMember(deps.db, session.userId);
  if (!accountId) throw notFound();
  const all = await listMemberships(deps.db, accountId);
  const memberships = session.sso ? all.filter((membership) => membership.organizationId === session.organizationId) : all;
  return memberships.map((membership) => ({ ...membership, current: membership.organizationId === session.organizationId }));
});
