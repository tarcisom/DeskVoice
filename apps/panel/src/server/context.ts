import { randomBytes } from "node:crypto";
import { DEFAULT_RECORDINGS_DIR, ORGANIZATION_SUSPENDED, createDb, endSupportAccess, hashToken, supportAllowedSql, loadConfig, systemClock, verifyPassword, withOrg, withSystem, type Clock, type Db, type OrgQuery } from "@deskvoice/core";
import { wahaFromEnv, type WahaOptions } from "@deskvoice/tools/waha";
import type { z, ZodType } from "zod";
import { trustedProxyHops } from "./client-ip";
import { basePath } from "../ui/base-path";

export type Role = "owner" | "admin" | "operator";

export interface Session {
  id: string;
  userId: string;
  organizationId: string;
  role: Role;
  name: string;
  email: string;
  /** A organização da sessão está suspensa (seção 3.3 do desenho do R8). */
  suspended: boolean;
  /**
   * A sessão é de um vínculo de suporte da instalação (`users.kind = 'support'`, seção 3.6 do
   * desenho do R8). Ela não convida, não mexe na equipe nem na conta e não cria nada que dure mais
   * que ela: a rota que poderia diz `support: false` (`requireRole`), e a tabela
   * `fences/support-session-routes.ts` diz qual rota é qual.
   */
  support: boolean;
  /** O acesso de suporte em que a sessão está (`support_accesses`), ou `null` fora do suporte. */
  supportAccessId: string | null;
  /**
   * A sessão foi aberta por passe do serviço integrado (`auth/sso`): a conta é `sso:`, que não entra
   * por senha nem aceita convite, então toda sessão dela veio de um passe. Ela fica presa à
   * organização do passe (`auth/switch` recusa, `auth/organizations` lista só ela) e vale no máximo
   * `SSO_SESSION_HOURS` desde a emissão: quem perde o acesso no serviço fica de fora no próximo passe.
   */
  sso: boolean;
}

/** Quem está numa organização suspensa vê isto, e mais nada (seção 3.3 do desenho do R8). */
export interface SuspendedOrganization {
  name: string;
  reason: string | null;
}

export interface ServerDeps {
  db: Db;
  clock: Clock;
  secretKey: Buffer;
  publicUrl: string;
  fetch: typeof fetch;
  /** Resolvedor de nomes do envio por conector. Em teste, todo nome resolve para um endereço público. */
  lookup?: (host: string) => Promise<string[]>;
  voiceUrl: string;
  internalToken: string;
  trustedProxyHops: number;
  /** A versão deste processo (`APP_VERSION`, gravada na imagem). A tela de versão lê daqui, nunca do banco. */
  appVersion: string;
  /** Segredo do agente de atualização, gerado pelo instalador. Vazio = nenhum agente é aceito. */
  agentToken: string;
  /**
   * Segredo do serviço integrado (o Atendimento Único) nas rotas `service/**` (`SERVICE_TOKEN`,
   * gerado pelo instalador). Vazio = elas respondem 503 `service_token_missing` a todo pedido.
   */
  serviceToken: string;
  /** Acesso ao WAHA da instalação. Chave vazia = o WhatsApp por QR Code não existe neste servidor. */
  waha: WahaOptions;
  /** Injetável para o teste contar quantas tentativas chegam a conferir a senha. */
  verifyPassword: typeof verifyPassword;
  /** Pasta das gravações (`RECORDINGS_DIR`), montada só para leitura: a tela toca e a exportação diz se há. */
  recordingsDir: string;
  /**
   * Aceita a peça simulada do pipeline (transcrição e voz) na escolha do agente (`requirePipeline`).
   * Só os testes ligam; a instalação nunca: ela serve aos testes e à prova de primeira impressão.
   */
  simulatedPieces?: boolean;
}

export const SESSION_COOKIE = "dv_session";
const SESSION_DAYS = 30;
const SESSION_SECONDS = SESSION_DAYS * 24 * 60 * 60;
/**
 * O prazo da sessão aberta por passe. Curto de propósito: o serviço integrado decide quem entra, e
 * quem ele remove ou rebaixa só deixa de entrar quando a sessão acaba. Não há renovação: o prazo
 * conta da emissão e nada o estende.
 */
export const SSO_SESSION_HOURS = 8;
const SSO_SESSION_SECONDS = SSO_SESSION_HOURS * 60 * 60;
/** O hash de senha da conta criada pelo passe (`sso-tickets.ts`), em SQL: a conta só entra por passe. */
const SSO_ACCOUNT_SQL = (account: string): string => `${account}.password_hash like 'sso:%'`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Em `globalThis` porque o Next carrega rotas e páginas em instâncias separadas do módulo, e o
// modo de desenvolvimento recarrega o arquivo a cada edição: sem isso, cada uma abriria um pool.
const store = globalThis as { __deskvoicePanelDeps?: ServerDeps };

/** Dependências do processo, criadas na primeira requisição (o build do Next importa as rotas sem ambiente). */
export function serverDeps(): ServerDeps {
  if (!store.__deskvoicePanelDeps) {
    const config = loadConfig(process.env);
    store.__deskvoicePanelDeps = {
      db: createDb(config.databaseUrl, config.systemDatabaseUrl),
      clock: systemClock,
      secretKey: config.secretKey,
      publicUrl: config.publicUrl,
      fetch: (input, init) => fetch(input, init),
      voiceUrl: process.env.VOICE_INTERNAL_URL ?? "http://voice:8090",
      internalToken: process.env.INTERNAL_TOKEN ?? "",
      trustedProxyHops: trustedProxyHops(process.env),
      appVersion: process.env.APP_VERSION ?? "dev",
      agentToken: process.env.UPDATE_AGENT_TOKEN ?? "",
      serviceToken: process.env.SERVICE_TOKEN ?? "",
      waha: wahaFromEnv(),
      verifyPassword,
      recordingsDir: process.env.RECORDINGS_DIR ?? DEFAULT_RECORDINGS_DIR,
    };
  }
  return store.__deskvoicePanelDeps;
}

/** Só para testes: troca banco, relógio e `fetch` do processo. */
export function setServerDeps(deps: ServerDeps | undefined): void {
  store.__deskvoicePanelDeps = deps;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** Os números da recusa, para a tela montar a frase na língua dela (o limite e a contagem). */
    readonly detail?: Record<string, string | number>,
    /** Campos a mais dentro de `error`, no nível de `code` (o `reason` de `outbound_blocked`, contrato §5.1 das Etapas 3 e 4). */
    readonly extra?: Record<string, string>,
  ) {
    super(message);
  }
}

/** Resposta de sucesso que também precisa mandar cabeçalhos (o cookie de sessão) ou outro status que não 200. */
export class Reply {
  constructor(
    readonly data: unknown,
    readonly headers: Record<string, string>,
    readonly status = 200,
  ) {}
}

function success(result: unknown): Response {
  if (result instanceof Reply) return Response.json({ ok: true, data: result.data }, { headers: result.headers, status: result.status });
  return Response.json({ ok: true, data: result ?? null });
}

export function failure(error: unknown): Response {
  // `extra` vem antes de `code` e `message`: nunca os troca.
  const send = (status: number, code: string, message: string, detail?: Record<string, string | number>, extra?: Record<string, string>): Response =>
    Response.json({ ok: false, error: { ...extra, code, message, ...(detail && { detail }) } }, { status });
  if (error instanceof ApiError) return send(error.status, error.code, error.message, error.detail, error.extra);
  const pgCode = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
  if (pgCode === "23505") return send(409, "already_exists", "A record with these values already exists.");
  // Chave estrangeira composta com a organização: apontar para linha de outra organização cai aqui.
  if (pgCode === "23503") return send(404, "not_found", "A referenced record was not found.");
  process.stderr.write(`[panel] unexpected error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  return send(500, "internal_error", "Unexpected server error.");
}

export async function parseBody<S extends ZodType>(request: Request, schema: S | undefined): Promise<z.output<S>> {
  if (!schema) return undefined as z.output<S>;
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    throw new ApiError(400, "invalid_json", "The request body is not valid JSON.");
  }
  const parsed = await schema.safeParseAsync(raw);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`);
    throw new ApiError(400, "validation_error", problems.join("; "));
  }
  return parsed.data;
}

export function readCookie(request: Request, name: string): string | undefined {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return decodeURIComponent(value.join("="));
  }
  return undefined;
}

/** O cookie vale só no caminho do painel: sob `/voz`, o resto do site que o embute não o recebe. */
export function sessionCookie(token: string, deps: ServerDeps, options: { sso?: boolean } = {}): string {
  const secure = deps.publicUrl.startsWith("https:") ? "; Secure" : "";
  const maxAge = token === "" ? 0 : options.sso ? SSO_SESSION_SECONDS : SESSION_SECONDS;
  return `${SESSION_COOKIE}=${token}; Path=${basePath() || "/"}; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

/**
 * Cria a sessão e devolve o token em claro; o banco só recebe o hash. Com `sso`, a sessão vale
 * `SSO_SESSION_HOURS` em vez de `SESSION_DAYS` (a entrada por passe).
 */
export async function createSession(q: OrgQuery, user: { id: string; organizationId: string }, now: Date, options: { sso?: boolean } = {}): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  // A conta da sessão vem do vínculo: o par `organization_id` e `user_id` diz onde ela está agora.
  const created = await q.exec("insert into sessions (organization_id, user_id, account_id, token_hash, expires_at) select $1, $2, account_id, $3, $4 from users where id = $2", [
    user.organizationId,
    user.id,
    hashToken(token),
    new Date(now.getTime() + (options.sso ? SSO_SESSION_SECONDS : SESSION_SECONDS) * 1000),
  ]);
  // Vínculo que a organização não enxerga não ganha sessão: antes, a chave estrangeira recusava.
  if (created !== 1) throw new Error("createSession: the user is not in this organization");
  return token;
}

/**
 * A sessão é achada pelo hash do token antes de se saber a organização: por isso `withSystem`.
 * Conferida no banco a cada requisição: sessão de pessoa desativada deixa de valer na hora.
 *
 * A sessão de suporte da instalação (seção 3.6 do desenho do R8) só vale com o acesso dela vivo, e
 * a mesma consulta confere: o vínculo `support` sem acesso, ou com o acesso encerrado, não é
 * sessão. Com o prazo vencido, encerra o acesso (`endSupportAccess`, `expired`) e devolve `null`:
 * a sessão volta para a organização da conta, e a próxima requisição já cai lá. Com a conta fora
 * de `supportAllowedSql` (não administra mais a instalação, ou não tem vínculo `member` ativo),
 * faz o mesmo, com `revoked`.
 */
export async function findSession(deps: ServerDeps, token: string | undefined): Promise<Session | null> {
  if (!token) return null;
  const now = deps.clock.now();
  const found = await withSystem(deps.db, (q) =>
    q.one<Session & { expired: boolean; allowed: boolean }>(
      `select s.id, s.user_id as "userId", s.organization_id as "organizationId", u.role, u.name, u.email, o.suspended_at is not null as suspended,
              u.kind = 'support' as support, s.support_access_id as "supportAccessId", coalesce(sa.expires_at <= $2, false) as expired,
              u.kind = 'member' or ${supportAllowedSql("s.account_id")} as allowed, ${SSO_ACCOUNT_SQL("a")} as sso
         from sessions s join users u on u.id = s.user_id and u.organization_id = s.organization_id
         join accounts a on a.id = u.account_id
         join organizations o on o.id = s.organization_id
         left join support_accesses sa on sa.organization_id = s.organization_id and sa.id = s.support_access_id and sa.user_id = s.user_id and sa.ended_at is null
        where s.token_hash = $1 and s.expires_at > $2 and u.disabled_at is null
          and ((u.kind = 'member' and s.support_access_id is null) or (u.kind = 'support' and sa.id is not null))
          and (not ${SSO_ACCOUNT_SQL("a")} or s.expires_at <= $3)`,
      // A conta de passe com sessão de prazo mais longo que o do passe (aberta antes desse prazo
      // existir) não vale: ela volta pelo serviço integrado.
      [hashToken(token), now, new Date(now.getTime() + SSO_SESSION_SECONDS * 1000)],
    ),
  );
  if (!found) return null;
  const { expired, allowed, ...session } = found;
  if (expired) {
    await endSupportAccess(deps.db, session.supportAccessId ?? "", now, "expired");
    return null;
  }
  // A conta deixou de administrar a instalação, ou perdeu o último vínculo `member` ativo, por um
  // caminho que não encerrou o acesso: ele acaba aqui, como `revoked`, sem quem.
  if (!allowed) {
    await endSupportAccess(deps.db, session.supportAccessId ?? "", now, "revoked");
    return null;
  }
  return session;
}

/**
 * A sessão de quem pede, ou 401. Com a organização da sessão suspensa, responde 409
 * `organization_suspended` (seção 3.3 do desenho do R8), a menos que a rota diga
 * `allowSuspended`: só as da conta (quem sou, sair, senha, trocar de organização) e as da área da
 * instalação, para quem administra conseguir reativar estando nela. Rota nova nasce fechada.
 */
export async function requireSession(request: Request, deps: ServerDeps = serverDeps(), options: { allowSuspended?: boolean } = {}): Promise<Session> {
  const session = await findSession(deps, readCookie(request, SESSION_COOKIE));
  if (!session) throw new ApiError(401, "unauthenticated", "Sign in to continue.");
  if (session.suspended && !options.allowSuspended) throw new ApiError(409, ORGANIZATION_SUSPENDED, "This organization is suspended.");
  return session;
}

/** O nome e o motivo da organização suspensa da sessão, para a tela de suspensa; `null` se ela está ativa. */
export function suspendedOrganization(deps: ServerDeps, session: Session): Promise<SuspendedOrganization | null> {
  if (!session.suspended) return Promise.resolve(null);
  return withOrg(deps.db, session.organizationId, (q) =>
    q.one<SuspendedOrganization>("select name, suspended_reason as reason from organizations where id = $1 and suspended_at is not null", [session.organizationId]),
  );
}

export const CONFIG_ROLES: readonly Role[] = ["owner", "admin"];
export const ALL_ROLES: readonly Role[] = ["owner", "admin", "operator"];

export const SUPPORT_SESSION_FORBIDDEN = "support_session_forbidden";

/** O que a rota diz da sessão de suporte da instalação: `false` = ela não faz isto. */
export interface SupportOption {
  support?: false;
}

/**
 * Único lugar que decide o que cada papel pode. Sem `allowed`, exige quem altera configuração.
 * Com `support: false`, a sessão de suporte da instalação recebe 403 `support_session_forbidden`
 * antes de o papel ser conferido: ela entra como `admin`, mas não convida, não mexe na equipe nem
 * na conta e não cria acesso que sobreviva a ela (seção 3.6 do desenho do R8).
 */
export function requireRole(session: Session, allowed: readonly Role[] = CONFIG_ROLES, options: SupportOption = {}): void {
  if (options.support === false && session.support) throw new ApiError(403, SUPPORT_SESSION_FORBIDDEN, "A support session cannot do this.");
  if (!allowed.includes(session.role)) throw new ApiError(403, "forbidden", "Your role cannot change this. Ask an owner or admin.");
}

export interface RouteContext {
  // O Next entrega `undefined` para rota sem segmento dinâmico.
  params: Promise<Record<string, string> | undefined>;
}

interface Base<B> {
  session: Session;
  params: Record<string, string>;
  body: B;
  url: URL;
  deps: ServerDeps;
}
export interface HandlerArgs<B> extends Base<B> {
  q: OrgQuery;
}
export interface AfterArgs<B> extends Base<B> {
  /** Nova transação na organização da sessão, para gravar o que veio de fora. */
  org<T>(fn: (q: OrgQuery) => Promise<T>): Promise<T>;
}

interface HandleOptions<S extends ZodType, R> extends SupportOption {
  body?: S;
  /** Rota que altera configuração: só `owner` e `admin`. */
  configure?: boolean;
  /** Rota da conta, que vale mesmo com a organização da sessão suspensa (`requireSession`). */
  allowSuspended?: boolean;
  /**
   * Roda antes de abrir a transação, já com a sessão, o papel e a entrada conferidos. É onde cabe
   * uma consulta de rede de que a rota depende: destino lento não segura conexão do banco.
   */
  before?: (args: Base<z.output<S>>) => Promise<void>;
  /**
   * Roda depois que a transação confirmou, fora dela. É onde se fala com o processo de voz: ele
   * lê o banco, então só enxerga o que já foi confirmado. O que devolver vira a resposta.
   */
  after?: (result: R, args: AfterArgs<z.output<S>>) => Promise<unknown>;
}

/** Embrulha uma rota autenticada: sessão, papel, entrada validada, `withOrg` e envelope de resposta. */
export function handle<S extends ZodType = ZodType<undefined>, R = unknown>(
  options: HandleOptions<S, R>,
  fn: (args: HandlerArgs<z.output<S>>) => Promise<R>,
): (request: Request, context: RouteContext) => Promise<Response> {
  return async (request, context) => {
    try {
      const deps = serverDeps();
      const session = await requireSession(request, deps, { allowSuspended: options.allowSuspended === true });
      // A recusa da sessão de suporte vem antes da entrada, do `before` e da transação: nada é
      // gravado nem chamado lá fora.
      if (options.configure || options.support === false) requireRole(session, options.configure ? CONFIG_ROLES : ALL_ROLES, { support: options.support });
      const params = (await context.params) ?? {};
      // Id malformado nunca chega ao banco: para quem chama, é só um registro que não existe.
      if (params.id !== undefined && !UUID.test(params.id)) throw new ApiError(404, "not_found", "Not found.");
      const base: Base<z.output<S>> = { session, params, body: await parseBody(request, options.body), url: new URL(request.url), deps };
      if (options.before) await options.before(base);
      const org = <T>(run: (q: OrgQuery) => Promise<T>): Promise<T> => withOrg(deps.db, session.organizationId, run);
      const result = await org((q) => fn({ ...base, q }));
      return success(options.after ? await options.after(result, { ...base, org }) : result);
    } catch (error) {
      return failure(error);
    }
  };
}

/**
 * Rota pública (login, saúde): mesma validação e mesmo envelope, sem sessão. Com `support: false`,
 * quem chega com uma sessão de suporte da instalação no cookie recebe 403 antes de qualquer coisa;
 * sem sessão, ou com a de um `member`, a rota segue como antes.
 */
export function handlePublic<S extends ZodType = ZodType<undefined>>(
  options: { body?: S } & SupportOption,
  fn: (args: { request: Request; body: z.output<S>; deps: ServerDeps; params: Record<string, string> }) => Promise<unknown>,
): (request: Request, context?: RouteContext) => Promise<Response> {
  return async (request, context) => {
    try {
      const deps = serverDeps();
      if (options.support === false) {
        const session = await findSession(deps, readCookie(request, SESSION_COOKIE));
        if (session) requireRole(session, ALL_ROLES, { support: false });
      }
      const params = (await context?.params) ?? {};
      return success(await fn({ request, body: await parseBody(request, options.body), deps, params }));
    } catch (error) {
      return failure(error);
    }
  };
}

export function notFound(): ApiError {
  return new ApiError(404, "not_found", "Not found.");
}
