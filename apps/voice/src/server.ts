import { whatsappCallsWanted, type Clock, type Db } from "@deskvoice/core";
import type { SafeFetchOptions, Tool } from "@deskvoice/tools";
import type { DecisionModel, VoiceEngine } from "@deskvoice/voice-engine";
import { agentTestState, startAgentTest } from "./agent-test";
import { createApprovalWaiter } from "./approvals";
import type { AmiClient } from "./ami";
import type { AriClient, AriEvent } from "./ari";
import { startAttendantDispatch } from "./attendant-dispatch";
import { createAttendantTickets } from "./attendant-tickets";
import { createAttendantRoom, type AttendantRoom } from "./attendants";
import { AsteriskCalls } from "./asterisk-transport";
import { startCallBacks } from "./call-backs";
import { startAudioSocketServer } from "./audiosocket";
import { startCallSession, stopRecordingOfLiveCall, type CallSession, type CallSessionDeps } from "./call-session";
import { handleInbound } from "./inbound";
import { createRefusedCallsRecorder } from "./inbound-refused";
import { startIvrSession, type IvrSession } from "./ivr-session";
import { startInternalApi } from "./internal-api";
import { messageOf, silentLogger, type Logger } from "./log";
import { startOutboundCall, type OutboundInput } from "./outbound";
import { removePartialRecordings } from "./recording";
import { closeOrphanCalls, closeOrphanTestRuns } from "./reconcile";
import { startSimulatedCall } from "./simulate";
import { realSchedule, type Schedule } from "./transport";
import { applyTrunks, checkTrunks, REFRESH_ALLOWED_MS, refreshAllowed, resolveSipName, type ResolveName, type TrunksDeps } from "./trunks";
import type { WacallsOptions } from "./wacalls-client";
import { playUnavailable } from "./unavailable";
import { startVoicemailSession, type VoicemailSession } from "./voicemail";
import { startWebCalls } from "./web-calls";
import { createWhatsAppCalls } from "./whatsapp-calls";
import { unpairDeletingOrganizations, WHATSAPP_CALLS_UNPAIR_MS } from "./whatsapp-calls-deletion";

export interface VoiceServerDeps {
  db: Db;
  clock: Clock;
  engines: Map<string, VoiceEngine>;
  tools: Map<string, Tool>;
  /** Os modelos de decisão do filtro da fala (R12, fatia 6). Sem eles, o filtro não liga. */
  decisionModels?: Map<string, DecisionModel>;
  ari: AriClient;
  /**
   * A AMI interna do Asterisk (só leitura de eventos de segurança, que a ARI não publica). Sem ela,
   * o resto funciona igual. Quem fecha o servidor fecha também a conexão.
   */
  ami?: AmiClient;
  secretKey: Buffer;
  audioSocketPort: number;
  /** Silêncio no começo de toda chamada do Asterisk, em ms (ver `primeSilenceMs` do AudioSocket). Ausente: nada. */
  primeSilenceMs?: number;
  internalPort: number;
  /** Porta do WebSocket público da chamada pelo navegador. */
  webPort: number;
  internalToken: string | undefined;
  trunksFile: string;
  /** Pasta das gravações. Sem ela, nenhuma chamada é gravada. */
  recordingsDir?: string;
  publicIp: string | null;
  /** IP do servidor na rede local (`LAN_IP`), para a linha de um PABX na mesma rede. */
  lanIp?: string | null;
  /** Usuário do Asterisk, que precisa ler o arquivo de troncos. Sem ele, o dono do arquivo não é trocado. */
  trunksOwner?: { uid: number; gid: number };
  host?: string;
  schedule?: Schedule;
  /** Resolve o nome no `host` da linha por registro. Sem ele, vai ao DNS de verdade (`resolveSipName`). */
  resolveName?: ResolveName;
  /** Acesso ao WaCalls da instalação (ligação pelo WhatsApp). Sem token, o recurso não existe aqui. */
  wacalls?: WacallsOptions;
  /** Relógio monotônico da cadência de áudio, em ms. */
  now?: () => number;
  log?: Logger;
  /** A transcrição e a voz simuladas do pipeline abrem (só os testes ligam: `CallSessionDeps.simulatedPieces`). */
  simulatedPieces?: boolean;
  /** Só os testes: `fetch`/`lookup` falsos para a entrega dos eventos ao AU. */
  attendantNet?: SafeFetchOptions;
}

export interface VoiceServer {
  audioSocketPort: number;
  internalPort: number;
  webPort: number;
  /** As chamadas do Asterisk em curso; `inbound.ts` e `outbound.ts` registram nelas. */
  calls: AsteriskCalls;
  /** A sala dos atendentes do AU: a API interna (claim, hangup) fala com ela. */
  attendants: AttendantRoom;
  /** Encerra as chamadas em curso de forma limpa e solta portas e escutas. */
  close(): Promise<void>;
}

const CLAIM_MESSAGES = {
  already_claimed: "Another attendant already picked up this call.",
  call_ended: "This call has already ended.",
  call_not_found: "This call does not exist in this organization, or is not waiting for an attendant.",
} as const;
const CALL_NOT_FOUND = { code: "call_not_found", message: "This call does not exist in this organization." } as const;

/** Sobe o processo de voz: AudioSocket, eventos da ARI e a API interna, costurados às conversas. */
export async function startVoiceServer(deps: VoiceServerDeps): Promise<VoiceServer> {
  const { db, clock, ari } = deps;
  const log = deps.log ?? silentLogger;
  // Antes de atender qualquer coisa: o que o processo anterior deixou aberto não é de ninguém.
  await closeOrphanCalls(db, clock, log);
  // A rodada de teste do agente que o processo anterior conduzia também não termina mais.
  await closeOrphanTestRuns(db, clock, log);
  // A gravação que um processo caído deixou pela metade (`.part`) não fecha mais: sai daqui.
  if (deps.recordingsDir) {
    const removed = await removePartialRecordings(deps.recordingsDir).catch((error: unknown) => {
      log("error", "could not remove partial recordings", { error: messageOf(error) });
      return 0;
    });
    if (removed > 0) log("info", "removed partial recordings left by a previous process", { removed });
  }
  const approvals = await createApprovalWaiter(db, { schedule: deps.schedule, log });
  const sessionDeps: CallSessionDeps = { db, clock, engines: deps.engines, tools: deps.tools, secretKey: deps.secretKey, approvals, schedule: deps.schedule, log, recordingsDir: deps.recordingsDir, decisionModels: deps.decisionModels, ...(deps.simulatedPieces === true && { simulatedPieces: true }) };
  const trunksDeps: TrunksDeps = { db, ari, clock, secretKey: deps.secretKey, file: deps.trunksFile, publicIp: deps.publicIp, lanIp: deps.lanIp ?? null, owner: deps.trunksOwner, schedule: deps.schedule, resolve: deps.resolveName ?? resolveSipName, log };
  const attendantTickets = createAttendantTickets(clock);
  const attendants = createAttendantRoom({
    db,
    clock,
    schedule: deps.schedule ?? realSchedule,
    now: deps.now ?? (() => performance.now()),
    log,
    tickets: attendantTickets,
    ...(deps.recordingsDir !== undefined && { recordingsDir: deps.recordingsDir }),
    hangupChannel: (channelId) => ari.hangup(channelId),
  });
  const attendantDispatch = await startAttendantDispatch({ db, clock, schedule: deps.schedule ?? realSchedule, secretKey: deps.secretKey, log, net: deps.attendantNet });
  const calls = new AsteriskCalls({ ari, db, clock, log, schedule: deps.schedule, attendants });
  const sessions = new Set<CallSession>();
  // Recados em curso, com o ciclo de vida próprio: não são conversas, e não atendem a pedido de
  // parar gravação (`stopRecordingOfLiveCall`).
  const voicemails = new Set<VoicemailSession>();
  // Menus por teclas em curso. Depois da passagem à conversa, a chamada é dela (`sessions`).
  const ivrs = new Set<IvrSession>();

  const track = (session: CallSession): void => {
    sessions.add(session);
    void session.done.then((outcome) => {
      sessions.delete(session);
      log("info", "call ended", { ...outcome });
    });
  };

  const trackVoicemail = (session: VoicemailSession): void => {
    voicemails.add(session);
    void session.done.then((outcome) => {
      voicemails.delete(session);
      log("info", "voicemail ended", { ...outcome });
    });
  };

  const trackIvr = (session: IvrSession): void => {
    ivrs.add(session);
    void session.done.then((outcome) => {
      ivrs.delete(session);
      log("info", "ivr finished", { ...outcome });
    });
  };

  const audioSocket = await startAudioSocketServer({
    port: deps.audioSocketPort,
    host: deps.host,
    schedule: deps.schedule,
    now: deps.now,
    log,
    primeSilenceMs: deps.primeSilenceMs,
    onConnection(connection) {
      // A volta de uma transferência que ninguém atendeu: o áudio é da conversa que já existe.
      if (calls.resume(connection)) return;
      const attached = calls.attach(connection);
      if (!attached) {
        // Ninguém esperava esta chamada (o processo reiniciou no meio, ou não é o Asterisk).
        // Fechar devolve o canal à Stasis, que o desliga.
        log("error", "audiosocket connection for a call nobody expects; closing", { callId: connection.id });
        connection.close();
        return;
      }
      const { call, transport } = attached;
      // O número toca direto para os atendentes do AU: a sala segura quem ligou, sem conversa.
      if (call.attendant?.origin === "line") {
        void attendants.ring({ organizationId: call.organizationId, callId: call.callId, origin: "line", leg: transport });
        return;
      }
      // A saída do atendente: atenderam, e a sala liga o áudio ao navegador dele.
      if (call.attendant?.origin === "attendant_outbound") {
        attendants.answered({ callId: call.callId, leg: transport });
        return;
      }
      if (call.unavailable) {
        void playUnavailable(transport, { callId: call.callId, ...call.unavailable }, log);
        return;
      }
      if (call.ivr) {
        const { organizationId, callId } = call;
        trackIvr(
          startIvrSession(
            {
              db,
              clock,
              schedule: deps.schedule,
              now: deps.now,
              log,
              // A opção `agent`: a conversa abre no mesmo transporte, e passa a ser acompanhada como toda conversa.
              startAgent: (agentId, keypad) => track(startCallSession(sessionDeps, { organizationId, callId, agentId, transport: keypad })),
            },
            { organizationId, callId, ...call.ivr, transport },
          ),
        );
        return;
      }
      if (call.voicemail) {
        trackVoicemail(
          startVoicemailSession(
            { db, clock, recordingsDir: deps.recordingsDir, schedule: deps.schedule, log },
            { organizationId: call.organizationId, callId: call.callId, ...call.voicemail, transport },
          ),
        );
        return;
      }
      if (!call.agentId) {
        // Sem agente e sem recado: não deveria existir. Fechar devolve o canal à Stasis, que desliga.
        log("error", "audiosocket connection for a call with neither agent nor voicemail; closing", { callId: call.callId });
        connection.close();
        return;
      }
      track(startCallSession(sessionDeps, { organizationId: call.organizationId, callId: call.callId, agentId: call.agentId, transport }));
    },
  });

  const onEvent = async (event: AriEvent): Promise<void> => {
    if (event.type === "Dial" && event.caller) return calls.transferDialed(event.caller.id, event.dialstatus ?? "");
    const channel = event.channel;
    if (!channel) return;
    if (event.type === "ChannelDestroyed") return calls.channelDestroyed(channel.id, event.cause_txt);
    if (event.type !== "StasisStart") return;
    const [kind, detail] = event.args ?? [];
    if (kind === "inbound") return handleInbound({ db, ari, clock, calls, log }, channel);
    if (kind === "after-audio") return calls.afterAudio(channel.id);
    if (kind === "transfer-ended") return calls.transferEnded(channel.id, detail ?? "");
    // Canal na Stasis sem motivo conhecido ficaria pendurado para sempre.
    log("error", "channel entered the app with an unknown argument; hanging up", { channelId: channel.id, args: event.args });
    await ari.hangup(channel.id);
  };
  ari.onEvent((event) => void onEvent(event).catch((error: unknown) => log("error", "could not handle a telephony event", { type: event.type, error: messageOf(error) })));

  // Na partida e a cada reconexão: o Asterisk pode ter reiniciado sem os troncos carregados.
  const reapply = (): void =>
    void applyTrunks(trunksDeps).then(
      (result) => log(result.applied ? "info" : "error", "trunks applied", result),
      (error: unknown) => log("error", "could not apply the trunks", { error: messageOf(error) }),
    );
  ari.onConnected(reapply);
  reapply();
  // O nome da linha por registro pode passar a resolver para outro endereço sem ninguém mexer na
  // tela: de 5 em 5 minutos o conjunto liberado é recalculado, e aplicado de novo se mudou.
  const schedule = deps.schedule ?? realSchedule;
  let stopRefresh = (): void => undefined;
  let closed = false;
  const refreshLater = (): void => {
    if (closed) return;
    stopRefresh = schedule(() => {
      void refreshAllowed(trunksDeps)
        .catch((error: unknown) => log("error", "could not refresh the addresses of the lines", { error: messageOf(error) }))
        .finally(refreshLater);
    }, REFRESH_ALLOWED_MS);
  };
  refreshLater();

  // Não depende do Asterisk: nem a chamada pelo navegador nem a ligação pelo WhatsApp passam por ele.
  const whatsappCalls = createWhatsAppCalls(deps.wacalls ?? { token: "" }, {
    schedule: deps.schedule ?? realSchedule,
    log,
    answer: { db, clock, now: deps.now ?? (() => performance.now()), session: sessionDeps, onSession: track },
  });
  // As ligações chegam pelo SSE do WaCalls: onde alguma organização pediu o serviço (ou adotou a sessão
  // de outro sistema), ele abre já na partida, e não só quando alguém abre a tela. Se o WaCalls ainda
  // está subindo, a escuta tenta de novo.
  if (await whatsappCallsWanted(db)) whatsappCalls.listen();
  // A adoção chega pelo serviço integrado, sem tela deste processo: de minuto em minuto, na mesma volta
  // da exclusão, a escuta abre se alguém passou a querer. `listen` não abre uma segunda.
  const listenIfWanted = async (): Promise<void> => {
    try {
      if (await whatsappCallsWanted(db)) whatsappCalls.listen();
    } catch (error) {
      log("error", "could not check whether any organization wants WhatsApp calls", { error: messageOf(error) });
    }
  };

  // A organização com lápide que ainda tem sessão no WaCalls: este processo é o único com o token,
  // e a rotina da exclusão espera a linha ficar limpa (fatia 9b2). Na partida e de minuto em minuto,
  // sem abrir o SSE e sem depender do Asterisk.
  let stopUnpair = (): void => undefined;
  const unpairLater = (): void => {
    if (closed) return;
    stopUnpair = schedule(() => {
      void unpairDeletingOrganizations({ db, options: deps.wacalls ?? { token: "" }, log, now: () => clock.now() })
        .then(listenIfWanted)
        .finally(unpairLater);
    }, WHATSAPP_CALLS_UNPAIR_MS);
  };
  void unpairDeletingOrganizations({ db, options: deps.wacalls ?? { token: "" }, log, now: () => clock.now() }).finally(unpairLater);

  const webCalls = await startWebCalls({
    db,
    clock,
    session: sessionDeps,
    port: deps.webPort,
    host: deps.host,
    schedule: deps.schedule,
    now: deps.now,
    log,
    onSession: track,
    // O socket do navegador do atendente, na mesma porta (§5.2): o Caddy tira `/voz/voice-ws`.
    routes: new Map([
      ["/atendente", attendants.upgrade],
      ["/voice-ws/atendente", attendants.upgrade],
    ]),
  });

  const api = await startInternalApi({
    port: deps.internalPort,
    host: deps.host,
    token: deps.internalToken,
    log,
    handlers: {
      async health() {
        const status = ari.status();
        return { asterisk: { status: status.connected ? "ok" : "fail", detail: status.detail }, web: webCalls.health(), trunks: await checkTrunks(trunksDeps) };
      },
      // O arquivo é um só para a instalação: aplicar a linha de uma organização regrava todas.
      applyTrunks: () => applyTrunks(trunksDeps),
      outbound: async (input) => {
        // O `refine` da API garante `agentId` no modo `ai` e `requestedBy` no modo `attendant`.
        const call: OutboundInput =
          input.mode === "attendant" && input.requestedBy
            ? { organizationId: input.organizationId, toE164: input.toE164, mode: "attendant", requestedBy: input.requestedBy, ...(input.contactRef && { contactRef: input.contactRef }) }
            : {
                organizationId: input.organizationId,
                toE164: input.toE164,
                agentId: input.agentId ?? "",
                ...(input.requestedBy && { requestedBy: input.requestedBy }),
                ...(input.requestedBy && input.contactRef && { contactRef: input.contactRef }),
              };
        // A saída do atendente entra na sala antes do `originate` (o canal pode cair ou atender antes de ele
        // voltar). O passe vale já: o navegador ouve `ringing` até atenderem. Se o `originate` falhar, a
        // sala a esquece e o passe deixa de valer; o AU recebe o erro.
        let pass: { ticket: string; expiresInSeconds: number } | undefined;
        const started = await startOutboundCall(
          { db, ari, clock, calls, log },
          call,
          "mode" in call ? { beforeDial: (callId) => (pass = attendants.expectOutbound({ organizationId: call.organizationId, callId, userId: call.requestedBy })) } : {},
        );
        if (!("callId" in started) || !pass) return started;
        return { ...started, ...pass };
      },
      attendants: {
        claim: async (input) => {
          const result = await attendants.claim(input);
          return "code" in result ? { code: result.code, message: CLAIM_MESSAGES[result.code] } : result;
        },
        hangup: async (input) => {
          const result = await attendants.hangup(input);
          return "code" in result ? CALL_NOT_FOUND : result;
        },
        state: async (input) => (await attendants.state(input)) ?? CALL_NOT_FOUND,
      },
      web: (input) => webCalls.request(input),
      stopRecording: (input) => stopRecordingOfLiveCall(sessions, input),
      whatsappCalls,
      async runAgentTest(input) {
        const started = await startAgentTest({ db, clock, engines: deps.engines, tools: deps.tools, secretKey: deps.secretKey, schedule: deps.schedule, log }, input);
        if (!("runId" in started)) return started;
        // A rodada segue sozinha e grava o fim dela; se o processo cair antes, a partida a fecha.
        started.done.catch((error: unknown) => log("error", "could not finish an agent test run", { runId: started.runId, error: messageOf(error) }));
        return { runId: started.runId };
      },
      agentTestState: (input) => agentTestState({ db, engines: deps.engines, tools: deps.tools, secretKey: deps.secretKey, log }, input),
      async simulate(input) {
        const started = await startSimulatedCall(sessionDeps, input);
        if (!("callId" in started)) return started;
        track(started.session);
        return { callId: started.callId };
      },
    },
  });

  // A religação da ligação que caiu: escuta o canal `call_backs` e varre o que ficou `due`. Disca só
  // por `startOutboundCall`, com a política conferida na hora de discar (`call-backs.ts`).
  const callBacks = await startCallBacks({ db, ari, clock, calls, log, schedule: deps.schedule });

  // De onde vieram as ligações que o filtro de entrada de uma linha recusou antes do plano de
  // discagem: só a AMI as vê. Soma em memória e grava em lote; nunca toca uma ligação.
  const refused = createRefusedCallsRecorder({ db, clock, log, schedule: deps.schedule });
  deps.ami?.onEvent(refused.record);

  return {
    audioSocketPort: audioSocket.port,
    internalPort: api.port,
    webPort: webCalls.port,
    calls,
    attendants,
    async close() {
      closed = true;
      stopRefresh();
      stopUnpair();
      await callBacks.close();
      ari.close();
      deps.ami?.close();
      await refused.close();
      whatsappCalls.close();
      await api.close();
      for (const session of sessions) session.stop("shutdown");
      for (const session of voicemails) session.stop("shutdown");
      for (const session of ivrs) session.stop("shutdown");
      await Promise.all([...sessions].map((session) => session.done));
      await Promise.all([...voicemails].map((session) => session.done));
      await Promise.all([...ivrs].map((session) => session.done));
      await attendants.close();
      await attendantDispatch.close();
      await audioSocket.close();
      await webCalls.close();
      await approvals.close();
    },
  };
}
