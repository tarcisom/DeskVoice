import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { RecordingStop } from "@deskvoice/tools";
import { z, type ZodType } from "zod";
import { messageOf, silentLogger, type Logger } from "./log";
import type { TrunkHealth } from "./trunks";
import type { WhatsAppCallsHandlers } from "./whatsapp-calls";

export interface VoiceHealth {
  asterisk: { status: "ok" | "warn" | "fail"; detail: string };
  /** O WebSocket da chamada pelo navegador. */
  web: { status: "ok" | "warn" | "fail"; detail: string };
  trunks: TrunkHealth[];
}

type Refusal = { code: string; message: string };

export interface InternalApiHandlers {
  health(): Promise<VoiceHealth>;
  applyTrunks(input: { organizationId: string }): Promise<object>;
  /**
   * Liga para fora. `mode: "ai"` (o padrão): o agente conversa; `requestedBy` diz que o AU pediu, e o
   * resultado volta a ele (`outbound_result`). `mode: "attendant"`: quem fala é o atendente do AU pelo
   * navegador, e a resposta traz o passe do socket dele (§5.1).
   */
  outbound(input: OutboundRequest): Promise<{ callId: string; ticket?: string; expiresInSeconds?: number } | Refusal>;
  simulate(input: { organizationId: string; agentId: string; fromE164?: string | null }): Promise<{ callId: string } | Refusal>;
  /**
   * Teste do agente (fatia 7b): grava a rodada e devolve o id na hora; a conversa segue em segundo
   * plano. As recusas (seção 5.5 do desenho) não criam rodada.
   */
  runAgentTest(input: { organizationId: string; testId: string; requestedBy: string | null }): Promise<{ runId: string } | Refusal>;
  /**
   * Teste do agente (fatia 7c): o retrato da configuração de agora (`configHash`) e se o motor do
   * agente roda teste (`textMode`), para a tela dizer "não rodado com a configuração atual" e
   * desligar o botão. Só lê: não grava rodada nem abre o motor.
   */
  agentTestState(input: { organizationId: string; agentId: string }): Promise<{ textMode: boolean; configHash: string | null } | Refusal>;
  /** Chamada pelo navegador: cria a chamada e o token de uso único que abre o WebSocket dela. */
  web(input: { organizationId: string; agentId: string; userId: string; playground?: { scenarioId: string | null; realEffects: boolean } }): Promise<{ callId: string; token: string; expiresInSeconds: number; playgroundSessionId?: string } | Refusal>;
  /** Para a gravação de uma chamada em curso, a pedido de quem está no painel. */
  stopRecording(input: { organizationId: string; callId: string; userId: string; reason: string | null }): Promise<{ recording: RecordingStop } | Refusal>;
  /** Ligação pelo WhatsApp: o estado do número no WaCalls, conectar por QR Code e desconectar. */
  whatsappCalls: WhatsAppCallsHandlers;
  /** Os atendentes do AU (Etapas 3 e 4, §5.1): o painel repassa o que o AU pede pelas rotas de serviço. */
  attendants: {
    claim(input: { organizationId: string; callId: string; userId: string }): Promise<{ ticket: string; expiresInSeconds: number } | Refusal>;
    hangup(input: { organizationId: string; callId: string }): Promise<{ ok: true } | Refusal>;
    state(input: { organizationId: string; callId: string }): Promise<{ callId: string; status: "ringing" | "claimed" | "connected" | "ended"; claimedBy: string | null; endedReason: string | null } | Refusal>;
  };
}

export interface InternalApiOptions {
  port: number;
  host?: string;
  /** `INTERNAL_TOKEN`. Vazio ou ausente: tudo é recusado, menos `/health`. */
  token: string | undefined;
  handlers: InternalApiHandlers;
  log?: Logger;
}

const MAX_BODY_BYTES = 64 * 1024;
const organization = z.strictObject({ organizationId: z.uuid() });
// O `userId` do AU é opaco (não é UUID nosso): só o tamanho é conferido.
const userIdSchema = z.string().min(1).max(200);
const outbound = z
  .strictObject({
    organizationId: z.uuid(),
    toE164: z.string().min(1).max(40),
    agentId: z.uuid().optional(),
    mode: z.enum(["ai", "attendant"]).default("ai"),
    requestedBy: userIdSchema.optional(),
    // A referência do contato no AU: volta nos eventos da chamada (§5.3) e não é lida aqui.
    contactRef: z.string().min(1).max(200).optional(),
  })
  .refine((body) => (body.mode === "ai" ? body.agentId !== undefined : body.requestedBy !== undefined), { message: "mode ai needs agentId; mode attendant needs requestedBy" });
export type OutboundRequest = z.output<typeof outbound>;
const attendantCall = z.strictObject({ organizationId: z.uuid(), callId: z.uuid() });
const attendantClaim = attendantCall.extend({ userId: userIdSchema });
const simulate = z.strictObject({ organizationId: z.uuid(), agentId: z.uuid(), fromE164: z.string().regex(/^\+[1-9]\d{7,14}$/).nullable().optional() });
const webPlayground = z.strictObject({ scenarioId: z.uuid().nullable(), realEffects: z.boolean() });
const web = z.strictObject({ organizationId: z.uuid(), agentId: z.uuid(), userId: z.uuid(), playground: webPlayground.optional() });
const agentTestRun = z.strictObject({ organizationId: z.uuid(), testId: z.uuid(), requestedBy: z.uuid().nullable() });
const agentTestState = z.strictObject({ organizationId: z.uuid(), agentId: z.uuid() });
const stopRecording = z.strictObject({ organizationId: z.uuid(), callId: z.uuid(), userId: z.uuid(), reason: z.string().max(300).nullable() });

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** A recusa (`{ code, message }`) responde 409; o resto, 200. */
const refusalOr409 = (result: object): { status: number; body: object } => ({ status: "code" in result ? 409 : 200, body: result });

// Compara os resumos, que têm sempre o mesmo tamanho: o tempo não revela o tamanho nem o começo do token.
const digest = (text: string): Buffer => createHash("sha256").update(text).digest();
const sameToken = (given: string, expected: string): boolean => timingSafeEqual(digest(given), digest(expected));

async function readJson<T>(request: IncomingMessage, schema: ZodType<T>): Promise<T> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "body_too_large", "The request body is too large.");
    chunks.push(chunk as Buffer);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (error) {
    throw new HttpError(400, "invalid_body", `The request body is not JSON (${messageOf(error)}).`);
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new HttpError(400, "invalid_body", parsed.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; "));
  }
  return parsed.data;
}

/**
 * API interna: é por ela que o painel pede coisas ao processo de voz. Nunca é publicada para fora
 * da rede interna, e ainda assim exige o token: quem alcança a porta não origina ligação.
 */
export function startInternalApi(options: InternalApiOptions): Promise<{ port: number; close(): Promise<void> }> {
  const { handlers } = options;
  const log = options.log ?? silentLogger;

  async function route(request: IncomingMessage): Promise<{ status: number; body: object }> {
    const path = new URL(request.url ?? "/", "http://internal").pathname;
    const key = `${request.method} ${path}`;
    // A saúde não pede token: é o que o orquestrador de contêineres consulta, e não revela segredo.
    if (key === "GET /health") return { status: 200, body: await handlers.health() };

    const given = request.headers["x-internal-token"];
    if (!options.token) throw new HttpError(503, "internal_token_missing", "INTERNAL_TOKEN is not configured in the voice process, so every request is refused.");
    if (typeof given !== "string" || !sameToken(given, options.token)) throw new HttpError(401, "unauthorized", "Missing or wrong x-internal-token.");

    if (key === "POST /trunks/apply") return { status: 200, body: await handlers.applyTrunks(await readJson(request, organization)) };
    if (key === "POST /calls/outbound" || key === "POST /calls/simulate") {
      const result = key === "POST /calls/outbound" ? await handlers.outbound(await readJson(request, outbound)) : await handlers.simulate(await readJson(request, simulate));
      return { status: "callId" in result ? 200 : 409, body: result };
    }
    const whatsappCalls = /^POST \/whatsapp-calls\/(state|connect|disconnect)$/.exec(key)?.[1] as keyof WhatsAppCallsHandlers | undefined;
    if (whatsappCalls) {
      const result = await handlers.whatsappCalls[whatsappCalls](await readJson(request, organization));
      return { status: "session" in result ? 200 : 409, body: result };
    }
    if (key === "POST /calls/recording/stop") {
      const result = await handlers.stopRecording(await readJson(request, stopRecording));
      return { status: "recording" in result ? 200 : 409, body: result };
    }
    if (key === "POST /agent-tests/run") {
      const result = await handlers.runAgentTest(await readJson(request, agentTestRun));
      return { status: "runId" in result ? 200 : 409, body: result };
    }
    if (key === "POST /agent-tests/state") {
      const result = await handlers.agentTestState(await readJson(request, agentTestState));
      return { status: "textMode" in result ? 200 : 409, body: result };
    }
    if (key === "POST /attendants/claim") return refusalOr409(await handlers.attendants.claim(await readJson(request, attendantClaim)));
    if (key === "POST /attendants/hangup") return refusalOr409(await handlers.attendants.hangup(await readJson(request, attendantCall)));
    if (key === "POST /attendants/state") return refusalOr409(await handlers.attendants.state(await readJson(request, attendantCall)));
    if (key === "POST /calls/web") {
      const result = await handlers.web(await readJson(request, web));
      return { status: "callId" in result ? 200 : 409, body: result };
    }
    throw new HttpError(404, "not_found", `No route for ${key}.`);
  }

  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    route(request)
      .catch((error: unknown) => {
        if (error instanceof HttpError) return { status: error.status, body: { code: error.code, message: error.message } };
        log("error", "internal api request failed", { url: request.url, error: messageOf(error) });
        return { status: 500, body: { code: "internal_error", message: "The voice process failed to handle the request. The reason is in its log." } };
      })
      .then(({ status, body }) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      server.off("error", reject);
      resolve({
        port: (server.address() as AddressInfo).port,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
}
