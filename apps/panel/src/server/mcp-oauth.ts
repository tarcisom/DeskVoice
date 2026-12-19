/**
 * O fluxo OAuth dos servidores MCP, do lado do painel: inicia (descoberta, registro do cliente, PKCE) e
 * conclui (troca do código pelo token). O que fica entre os dois passos é o pendente de uso único, guardado
 * na própria organização, com o verificador PKCE cifrado.
 *
 * O `state` leva o identificador da organização depois de um ponto. Não é segredo: quem chega no callback
 * sem uma entrada pendente correspondente não troca código nenhum, e o verificador é o que torna o código
 * inútil para quem interceptar a URL. Guardar o pendente por organização evita uma leitura atravessando
 * organizações só para descobrir de quem é o `state`.
 */
import { decryptSecret, encryptSecret, storableJsonText, withOrg, type OrgQuery } from "@deskvoice/core";
import {
  authorizeUrl,
  createPkce,
  createState,
  discoverAuthorization,
  exchangeCode,
  MCP_OAUTH_MAX_SCOPES,
  McpOAuthError,
  registerClient,
  type OAuthServerMetadata,
} from "@deskvoice/tools/mcp-oauth";
import { z } from "zod";
import { ApiError, type ServerDeps, type Session } from "./context";
import { panelPath } from "./base-path";
import { lockServers, saveOAuth, storedServer } from "./mcp-servers";

/** Onde os fluxos em andamento ficam, por organização. Chave própria: o PUT genérico não a alcança. */
export const MCP_OAUTH_PENDING_KEY = "mcp.oauthPending";
/** Quanto tempo o operador tem para concluir a autorização no navegador. */
export const MCP_OAUTH_TTL_MS = 10 * 60 * 1000;
/** Quantos fluxos ficam pendentes ao mesmo tempo; o mais antigo sai. */
export const MCP_OAUTH_MAX_PENDING = 5;
/** O caminho público do callback, montado sobre `publicUrl` (com o caminho base do painel, se houver). */
export const MCP_OAUTH_CALLBACK_PATH = "/api/v1/mcp-oauth/callback";
/** As recusas locais da descoberta (`McpOAuthError.code`): cada uma volta com o próprio código, e a tela tem a frase dela. */
const DISCOVERY_REFUSALS = new Set(["resource_mismatch", "issuer_mismatch", "resource_metadata_origin"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const pendingSchema = z.object({
  state: z.string().min(16).max(200),
  slug: z.string().regex(/^[a-z0-9]{1,16}$/),
  /** Quem começou o fluxo: a volta só troca o código com a sessão deste usuário. */
  userId: z.string().regex(UUID),
  /** O endereço do servidor quando o fluxo começou: o token só vai para a linha se ele não mudou. */
  url: z.url({ protocol: /^https?$/ }),
  /** Cifrado com `encryptSecret`: o verificador PKCE nunca fica em claro. */
  verifier: z.string().min(1),
  clientId: z.string().min(1).max(500),
  redirectUri: z.url({ protocol: /^https?$/ }),
  resource: z.url({ protocol: /^https?$/ }),
  scopes: z.array(z.string().max(200)).max(MCP_OAUTH_MAX_SCOPES),
  issuer: z.url({ protocol: /^https?$/ }),
  authorizationEndpoint: z.url({ protocol: /^https?$/ }),
  tokenEndpoint: z.url({ protocol: /^https?$/ }),
  registrationEndpoint: z.url({ protocol: /^https?$/ }).optional(),
  createdAt: z.iso.datetime({ offset: true }),
});

type Pending = z.infer<typeof pendingSchema>;

const storedPending = z.array(pendingSchema);

async function readPending(q: OrgQuery): Promise<Pending[]> {
  const row = await q.one<{ value: unknown }>("select value from settings where key = $1", [MCP_OAUTH_PENDING_KEY]);
  if (row === null) return [];
  const parsed = storedPending.safeParse(row.value);
  // Pendente fora da forma é apagado, não erro alto: é rascunho de um fluxo que pode ser refeito na tela.
  return parsed.success ? parsed.data : [];
}

async function writePending(q: OrgQuery, deps: ServerDeps, flows: Pending[]): Promise<void> {
  if (flows.length === 0) {
    await q.exec("delete from settings where key = $1", [MCP_OAUTH_PENDING_KEY]);
    return;
  }
  await q.exec(
    `insert into settings (organization_id, key, value, secret, updated_at) values ($1, $2, $3, true, $4)
     on conflict (organization_id, key) do update set value = excluded.value, secret = excluded.secret, updated_at = excluded.updated_at`,
    [q.organizationId, MCP_OAUTH_PENDING_KEY, storableJsonText(flows), deps.clock.now()],
  );
}

/** Tira o que venceu: o pendente velho não serve para trocar código. */
const alive = (flows: Pending[], now: Date): Pending[] => flows.filter((flow) => now.getTime() - Date.parse(flow.createdAt) < MCP_OAUTH_TTL_MS);

export interface StartedOAuth {
  authorizeUrl: string;
  /** `true` quando o cliente foi registrado agora; a tela não precisa mostrar nada, é para o teste. */
  registered: boolean;
}

/** O que a descoberta e o registro trouxeram, antes da transação que grava o pendente. */
export interface PreparedOAuth {
  slug: string;
  userId: string;
  url: string;
  clientId: string;
  registered: boolean;
  resource: string;
  scopes: string[];
  authorization: OAuthServerMetadata;
}

/**
 * A parte de rede do início, fora de qualquer transação: lê o servidor gravado numa leitura curta, descobre
 * os metadados e registra o cliente quando o servidor oferece registro dinâmico. O `clientId` gravado só é
 * reaproveitado no mesmo servidor de autorização que o emitiu.
 */
export async function prepareOAuth(deps: ServerDeps, session: Session, input: { slug: string; scopes?: string[] }): Promise<PreparedOAuth> {
  const server = await storedServer(deps, session, input.slug);
  if (server === undefined) throw new ApiError(404, "not_found", "Not found.");
  const { resource, server: authorization } = await discoverAuthorization(server.url, deps).catch((error: unknown) => {
    const refusal = error instanceof McpOAuthError && error.code !== undefined && DISCOVERY_REFUSALS.has(error.code) ? error.code : "oauth_unavailable";
    throw new ApiError(400, refusal, error instanceof Error ? error.message : "the MCP server does not publish authorization metadata");
  });
  const previous = server.oauth?.issuer === authorization.issuer ? server.oauth : undefined;
  const clientId =
    previous?.clientId ??
    (await registerClient(authorization, { redirectUri: MCP_OAUTH_CALLBACK_URL(deps.publicUrl), clientName: `DeskVoice (${server.label})` }, deps).catch((error: unknown) => {
      throw new ApiError(400, "oauth_registration_failed", error instanceof Error ? error.message : "dynamic client registration failed");
    }));
  return {
    slug: server.slug,
    userId: session.userId,
    url: server.url,
    clientId,
    registered: previous?.clientId === undefined,
    resource: resource.resource,
    scopes: (input.scopes ?? server.oauth?.scopes ?? []).slice(0, MCP_OAUTH_MAX_SCOPES),
    authorization,
  };
}

/**
 * Começa o fluxo com o que `prepareOAuth` trouxe: guarda o pendente, com a trava da lista de servidores, e
 * devolve a URL para onde o navegador do operador vai. Nenhum pedido sai daqui.
 */
export async function startOAuth(q: OrgQuery, deps: ServerDeps, prepared: PreparedOAuth): Promise<StartedOAuth> {
  const { authorization, clientId, resource, scopes } = prepared;
  const redirectUri = MCP_OAUTH_CALLBACK_URL(deps.publicUrl);
  const { verifier, challenge } = createPkce();
  const state = `${createState()}.${q.organizationId}`;
  const now = deps.clock.now();
  const flow: Pending = {
    state,
    slug: prepared.slug,
    userId: prepared.userId,
    url: prepared.url,
    verifier: encryptSecret(verifier, deps.secretKey),
    clientId,
    redirectUri,
    resource,
    scopes,
    issuer: authorization.issuer,
    authorizationEndpoint: authorization.authorizationEndpoint,
    tokenEndpoint: authorization.tokenEndpoint,
    ...(authorization.registrationEndpoint !== undefined && { registrationEndpoint: authorization.registrationEndpoint }),
    createdAt: now.toISOString(),
  };
  await lockServers(q);
  await writePending(q, deps, [...alive(await readPending(q), now), flow].slice(-MCP_OAUTH_MAX_PENDING));
  return { authorizeUrl: authorizeUrl(authorization, { clientId, redirectUri, state, challenge, resource, scopes }), registered: prepared.registered };
}

/**
 * Tira o pendente do `state` da lista, com a trava da lista de servidores. Roda numa transação própria, que
 * confirma antes da troca do código: dois callbacks com o mesmo `state` esperam a trava, e só o primeiro o
 * encontra. Se a troca falhar depois, o pendente continua consumido e o operador recomeça o fluxo. Com a
 * sessão de outro usuário, nada muda: o pendente fica para quem o começou.
 */
async function takePending(q: OrgQuery, deps: ServerDeps, state: string, userId: string): Promise<Pending> {
  await lockServers(q);
  const flows = alive(await readPending(q), deps.clock.now());
  const flow = flows.find((item) => item.state === state);
  if (flow === undefined) throw new ApiError(400, "invalid_state", "The authorization state expired or was already used.");
  if (flow.userId !== userId) throw sessionMismatch();
  await writePending(q, deps, flows.filter((item) => item.state !== state));
  return flow;
}

/** Descarta os pendentes do servidor. Quem salva ou apaga o servidor chama, na mesma transação. */
export async function dropPendingOAuth(q: OrgQuery, deps: ServerDeps, slug: string): Promise<void> {
  await lockServers(q);
  const flows = await readPending(q);
  const kept = flows.filter((flow) => flow.slug !== slug);
  if (kept.length !== flows.length) await writePending(q, deps, kept);
}

const sessionMismatch = (): ApiError => new ApiError(403, "session_mismatch", "Finish the authorization signed in as the person who started it.");

/**
 * Conclui o fluxo em três passos: consome o pendente numa transação curta, troca o código pelo token fora
 * de transação e grava a conexão na linha do servidor, cifrada, noutra transação curta. A organização vem do
 * fim do `state`, e as duas transações correm só nela. A sessão do painel que voltou no navegador tem de ser
 * da mesma organização e do mesmo usuário que começou o fluxo. Devolve o `slug` para a tela voltar nele.
 */
export async function finishOAuth(deps: ServerDeps, session: Session, input: { code: string; state: string }): Promise<{ slug: string }> {
  const organizationId = input.state.split(".").at(-1);
  if (organizationId === undefined || !UUID.test(organizationId)) throw new ApiError(400, "invalid_state", "The authorization state is not valid.");
  if (session.organizationId !== organizationId) throw sessionMismatch();
  const flow = await withOrg(deps.db, organizationId, (q) => takePending(q, deps, input.state, session.userId));
  const authorization: OAuthServerMetadata = {
    issuer: flow.issuer,
    authorizationEndpoint: flow.authorizationEndpoint,
    tokenEndpoint: flow.tokenEndpoint,
    scopesSupported: [],
    ...(flow.registrationEndpoint !== undefined && { registrationEndpoint: flow.registrationEndpoint }),
  };
  const tokens = await exchangeCode(
    authorization,
    { clientId: flow.clientId, code: input.code, verifier: decryptSecret(flow.verifier, deps.secretKey), redirectUri: flow.redirectUri, resource: flow.resource },
    deps,
    deps.clock.now(),
  ).catch((error: unknown) => {
    throw new ApiError(400, "oauth_exchange_failed", error instanceof Error ? error.message : "the authorization server refused the code");
  });
  await withOrg(deps.db, organizationId, (q) =>
    saveOAuth(q, deps, flow.slug, flow.url, {
      issuer: flow.issuer,
      authorizationEndpoint: flow.authorizationEndpoint,
      tokenEndpoint: flow.tokenEndpoint,
      clientId: flow.clientId,
      resource: flow.resource,
      scopes: flow.scopes,
      ...(flow.registrationEndpoint !== undefined && { registrationEndpoint: flow.registrationEndpoint }),
      tokens,
    }),
  );
  return { slug: flow.slug };
}

/** A chave do teste de fumaça: o caminho público que a tela usa. */
export const MCP_OAUTH_CALLBACK_URL = (publicUrl: string): string => `${publicUrl}${panelPath(MCP_OAUTH_CALLBACK_PATH)}`;
