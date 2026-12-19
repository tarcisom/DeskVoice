import { ApiError, requireSession, serverDeps } from "../../../../../server/context";
import { panelPath } from "../../../../../server/base-path";
import { finishOAuth } from "../../../../../server/mcp-oauth";

/**
 * O retorno do navegador no fluxo OAuth do servidor MCP. É rota pública por natureza — quem chega aqui é o
 * navegador do operador voltando do servidor de autorização —, e a proteção é o `state` de uso único com a
 * sessão do painel de quem começou: sem uma entrada pendente correspondente, da mesma pessoa, nenhum código
 * é trocado.
 *
 * Deu certo: volta para a tela de integrações com o servidor conectado. Deu errado: volta com o motivo, e a
 * tela oferece começar de novo. A resposta nunca leva token, código ou verificador para a URL.
 */
export async function GET(request: Request): Promise<Response> {
  const deps = serverDeps();
  const url = new URL(request.url);
  const back = (query: string): Response =>
    new Response(null, {
      status: 303,
      headers: { location: `${deps.publicUrl}${panelPath("/settings/integrations")}?${query}` },
    });
  const refused = url.searchParams.get("error");
  if (refused !== null) return back(`mcp=erro&motivo=${encodeURIComponent(refused.slice(0, 60))}`);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (code === null || state === null) return back("mcp=erro&motivo=pedido_incompleto");
  try {
    // O cookie da sessão é SameSite=Lax: ele volta na navegação GET que o servidor de autorização dispara.
    const session = await requireSession(request, deps);
    const { slug } = await finishOAuth(deps, session, { code, state });
    return back(`mcp=conectado&servidor=${encodeURIComponent(slug)}`);
  } catch (error) {
    if (!(error instanceof ApiError)) process.stderr.write(`[panel] unexpected error in the MCP OAuth callback: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    const reason = error instanceof ApiError ? error.code : "erro";
    return back(`mcp=erro&motivo=${encodeURIComponent(reason.slice(0, 60))}`);
  }
}
