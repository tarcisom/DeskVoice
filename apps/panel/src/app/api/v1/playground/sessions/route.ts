import { z } from "zod";
import { CONFIG_ROLES, handle, requireRole } from "../../../../../server/context";
import { listPlaygroundSessions, playgroundSessionBody, requireScenario } from "../../../../../server/playground";
import { requireActiveOrganization, requireAgent } from "../../../../../server/shapes";
import { VOICE_SOCKET_PATH, voiceRequest, webCallSchema } from "../../../../../server/voice";
import { panelPath } from "../../../../../server/base-path";

// A chamada de playground nasce no processo de voz, na mesma transação da sessão (o convite já
// chega com o id da sessão). Aqui só se confere o pedido: agente da organização, cenário dela, e
// efeitos reais só por dono/admin — nunca por uma sessão de suporte da instalação.
const playgroundCallSchema = webCallSchema.extend({ playgroundSessionId: z.uuid() });

export const GET = handle({}, ({ q }) => listPlaygroundSessions(q));

export const POST = handle(
  {
    body: playgroundSessionBody,
    support: false,
    after: async (_check, { deps, session, body }) => {
      const call = await voiceRequest(deps, "POST", "/calls/web", playgroundCallSchema, {
        organizationId: session.organizationId,
        agentId: body.agentId,
        userId: session.userId,
        playground: { scenarioId: body.scenarioId, realEffects: body.realEffects },
      });
      return { sessionId: call.playgroundSessionId, callId: call.callId, token: call.token, ws: { path: panelPath(VOICE_SOCKET_PATH) } };
    },
  },
  async ({ q, body, session }) => {
    await requireActiveOrganization(q);
    await requireAgent(q, body.agentId);
    if (body.realEffects) requireRole(session, CONFIG_ROLES, { support: false });
    if (body.scenarioId !== null) await requireScenario(q, body.scenarioId);
    return null;
  },
);
