import { z } from "zod";
import { handle } from "../../../../server/context";
import { panelPath } from "../../../../server/base-path";
import { createServerToken, listServerTokens } from "../../../../server/mcp-server-tokens";

/**
 * Os tokens do servidor MCP, pela sessão do painel (a tela usa estas rotas; a máquina de fora usa
 * `POST /api/mcp` com o token). Criar aqui devolve o valor em claro UMA vez: não há como reler.
 */
export const GET = handle({ configure: true }, async ({ q, deps }) => ({
  // O endereço que o sistema de fora usa: o Caddy leva `/mcp` até `POST /api/mcp` (sob caminho
  // base, quem leva é o próprio painel: ver `rewrites` em next.config.ts).
  endpoint: new URL(panelPath("/mcp"), deps.publicUrl).toString(),
  tokens: await listServerTokens(q),
}));

export const POST = handle(
  { configure: true, support: false, body: z.object({ name: z.string().trim().min(1).max(80) }) },
  async ({ q, body }) => createServerToken(q, body.name),
);
