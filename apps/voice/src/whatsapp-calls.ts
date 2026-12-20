import { randomUUID } from "node:crypto";
import {
  DEFAULT_SPOKEN_LANGUAGE,
  isAdoptedSession,
  organizationGone,
  organizationOfAdoptedSession,
  organizationSuspended,
  recordCallToDeletedOrganization,
  recordEvent,
  SPEND_CAP_REACHED,
  spendCapReached,
  spokenLanguageOf,
  toE164,
  withOrg,
  type Clock,
  type Db,
} from "@deskvoice/core";
import type { PeerConfig } from "werift";
import { startCallSession, type CallSession, type CallSessionDeps } from "./call-session";
import { inboundLimitReached, limitNoticedLately, SPEND_CAP_NOTICE } from "./inbound";
import { messageOf, type Logger } from "./log";
import { panelNotice } from "./panel-notice";
import type { Schedule } from "./transport";
import { playUnavailable, type UnavailableJob } from "./unavailable";
import {
  WacallsError,
  isPaired,
  listenWacalls,
  organizationOfSession,
  phoneOfJid,
  wacallsAcceptCall,
  wacallsAttachPeer,
  wacallsEndCall,
  wacallsCreateSession,
  wacallsDeleteSession,
  wacallsListSessions,
  wacallsLogoutSession,
  wacallsSessionName,
  type WacallsEvent,
  type WacallsEvents,
  type WacallsOptions,
  type WacallsSession,
} from "./wacalls-client";
import { openWhatsAppTransport, type CallerAudio, type WhatsAppTransport } from "./whatsapp-transport";

/**
 * A ligação pelo WhatsApp, do lado do processo de voz: conectar o número por QR Code, dizer o estado,
 * desconectar e atender as ligações recebidas.
 *
 * O pareamento não grava nada no banco: este processo diz ao painel o que o WaCalls diz agora, e o
 * painel compara com o que tinha gravado e avisa, como faz com o WAHA. O QR Code só chega pelo SSE,
 * então é aqui que ele fica guardado, em memória, por sessão do WaCalls; o painel o pede pela API
 * interna. A ligação recebida, sim, vira linha em `calls`, como a que chega pela operadora.
 */
export type WhatsAppCallsStatus = "starting" | "qr" | "connected" | "logged_out";
export interface WhatsAppCallsState {
  /** `null`: não há sessão desta organização no WaCalls. */
  session: { id: string; status: WhatsAppCallsStatus; qr: string | null; phone: string | null } | null;
}
export type WhatsAppCallsRefusal = { code: "wacalls_not_configured" | "wacalls_unreachable" | "wacalls_refused"; message: string };

export interface WhatsAppCallsHandlers {
  state(input: { organizationId: string }): Promise<WhatsAppCallsState | WhatsAppCallsRefusal>;
  connect(input: { organizationId: string }): Promise<WhatsAppCallsState | WhatsAppCallsRefusal>;
  disconnect(input: { organizationId: string }): Promise<WhatsAppCallsState | WhatsAppCallsRefusal>;
}

/** Quanto `connect` espera o SSE abrir antes de criar a sessão, para o primeiro QR Code não se perder. */
const READY_WAIT_MS = 3000;

interface Pairing {
  qr: string | null;
  /** O WaCalls disse `logged_out`: o código venceu sem leitura, ou o aparelho foi desvinculado. */
  ended: boolean;
}

/** O que é preciso para atender. Sem isto (os testes do pareamento), nenhuma ligação é atendida. */
export interface WhatsAppAnswerDeps {
  db: Db;
  clock: Clock;
  /** Relógio monotônico em ms, para a cadência do áudio. */
  now: () => number;
  session: CallSessionDeps;
  /** Cada conversa iniciada, para o processo encerrá-la ao sair. */
  onSession(session: CallSession): void;
  /** Só para teste: o par WebRTC falso escuta no loopback. */
  peerConfig?: Partial<PeerConfig>;
}

export interface WhatsAppCalls extends WhatsAppCallsHandlers {
  /** Passa a ouvir o WaCalls já (na partida, quando alguma organização pediu o serviço). */
  listen(): void;
  close(): void;
  /** Quantas sessões têm estado de pareamento guardado aqui. Só as próprias contam: diagnóstico e teste. */
  knownPairings(): number;
}

export function createWhatsAppCalls(options: WacallsOptions, deps: { schedule: Schedule; log: Logger; answer?: WhatsAppAnswerDeps }): WhatsAppCalls {
  const answering = deps.answer ? createAnswering(options, deps.answer, deps.schedule, deps.log) : null;
  // Por id de sessão do WaCalls, só das sessões PRÓPRIAS desta instalação (`deskvoice_<id>`): o SSE é
  // um só e traz também o pareamento das sessões de outro sistema (o Atendimento Único), que não são
  // guardadas aqui. Quem lê só recebe o da própria organização, porque a sessão é achada pelo nome.
  const pairing = new Map<string, Pairing>();
  // Os ids das sessões próprias, aprendidos pela lista (`ours`) e pela criação.
  const ownIds = new Set<string>();
  // O primeiro QR Code sai no SSE antes de a criação devolver o id: enquanto alguma criação está em
  // curso, o pareamento de id ainda desconhecido espera aqui, e só o da sessão criada fica.
  let creating = 0;
  const unclaimed = new Map<string, Pairing>();
  let events: WacallsEvents | null = null;

  const remember = (sessionId: string, value: Pairing | null): void => {
    const target = ownIds.has(sessionId) ? pairing : creating > 0 ? unclaimed : null;
    if (!target) return;
    if (value) target.set(sessionId, value);
    else target.delete(sessionId);
  };

  // O SSE só abre quando alguém usa a ligação pelo WhatsApp: em instalação sem o serviço, um processo
  // tentando de 30 em 30 segundos falar com um contêiner que não existe só faria barulho no registro.
  const listening = (): WacallsEvents => {
    events ??= listenWacalls(
      options,
      (event) => {
        if (event.type !== "auth-state") return answering?.onEvent(event);
        if (event.paired) remember(event.sessionId, null);
        else if (event.state === "logged_out") remember(event.sessionId, { qr: null, ended: true });
        else if (event.qr) remember(event.sessionId, { qr: event.qr, ended: false });
      },
      deps,
    );
    return events;
  };

  const ours = async (organizationId: string): Promise<WacallsSession[]> => {
    const name = wacallsSessionName(organizationId);
    const found = (await wacallsListSessions(options)).filter((session) => session.name === name);
    for (const session of found) ownIds.add(session.id);
    return found;
  };

  function stateOf(sessions: WacallsSession[]): WhatsAppCallsState {
    const session = sessions.find(isPaired) ?? sessions.at(-1);
    if (!session) return { session: null };
    if (isPaired(session)) return { session: { id: session.id, status: "connected", qr: null, phone: phoneOfJid(session.jid) } };
    const known = pairing.get(session.id);
    if (session.state === "logged_out" || known?.ended) return { session: { id: session.id, status: "logged_out", qr: null, phone: null } };
    return { session: { id: session.id, status: known?.qr ? "qr" : "starting", qr: known?.qr ?? null, phone: null } };
  }

  /** Falha do WaCalls como recusa que o painel sabe traduzir. Outro erro é defeito e sobe. */
  async function guarded(run: () => Promise<WhatsAppCallsState>): Promise<WhatsAppCallsState | WhatsAppCallsRefusal> {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof WacallsError)) throw error;
      if (error.code === "not_configured") return { code: "wacalls_not_configured", message: error.message };
      if (error.code === "unreachable" || error.code === "timeout") return { code: "wacalls_unreachable", message: error.message };
      deps.log("error", "wacalls refused a request", { code: error.code, error: error.message });
      return { code: "wacalls_refused", message: error.message };
    }
  }

  return {
    state: ({ organizationId }) =>
      guarded(async () => {
        const sessions = await ours(organizationId);
        // Sessão em pareamento depois de este processo reiniciar: o código só chega pelo SSE.
        if (sessions.length > 0) listening();
        return stateOf(sessions);
      }),

    connect: ({ organizationId }) =>
      guarded(async () => {
        const current = await ours(organizationId);
        if (current.some(isPaired)) return stateOf(current);
        const ready = listening().ready();
        await new Promise<void>((resolve) => {
          const cancel = deps.schedule(resolve, READY_WAIT_MS);
          void ready.then(() => {
            cancel();
            resolve();
          });
        });
        // Sessão que nunca pareou (código vencido, tentativa anterior) é apagada e criada de novo.
        for (const stale of current) {
          await wacallsDeleteSession(options, stale.id);
          pairing.delete(stale.id);
          ownIds.delete(stale.id);
        }
        creating += 1;
        try {
          const id = await wacallsCreateSession(options, wacallsSessionName(organizationId));
          ownIds.add(id);
          const early = unclaimed.get(id);
          if (early) pairing.set(id, early);
        } finally {
          creating -= 1;
          if (creating === 0) unclaimed.clear();
        }
        return stateOf(await ours(organizationId));
      }),

    disconnect: ({ organizationId }) =>
      guarded(async () => {
        for (const session of await ours(organizationId)) {
          // Nesta ordem, como no DeskcommCRM: sair com a sessão pareada é o que tira o aparelho do celular.
          if (isPaired(session)) await wacallsLogoutSession(options, session.id);
          await wacallsDeleteSession(options, session.id);
          pairing.delete(session.id);
          ownIds.delete(session.id);
        }
        return { session: null };
      }),

    listen() {
      if (options.token) listening();
    },

    close() {
      events?.stop();
    },

    knownPairings: () => pairing.size,
  };
}

type Refusal = "no_agent" | "agent_disabled" | "inbound_limit_reached";

const NOTICE: Record<Refusal, (from: string, to: string, limit: number) => string> = {
  no_agent: (from, to) =>
    `Uma ligação pelo WhatsApp de ${from} para ${to} não foi atendida pelo agente porque nenhum agente atende esse número. Ela continuou tocando no celular. Escolha o agente em Linha telefônica, no bloco Ligação pelo WhatsApp.`,
  agent_disabled: (from, to) =>
    `Uma ligação pelo WhatsApp de ${from} para ${to} não foi atendida pelo agente porque o agente desse número está desligado. Ela continuou tocando no celular. Ligue o agente ou escolha outro em Linha telefônica, no bloco Ligação pelo WhatsApp.`,
  inbound_limit_reached: (from, to, limit) =>
    `Uma ligação pelo WhatsApp de ${from} para ${to} não foi atendida pelo agente porque já havia ${limit} ligações recebidas em andamento, pela operadora e pelo WhatsApp, o limite definido em Configurações. Ela continuou tocando no celular. Outras pelo mesmo motivo nos próximos 10 minutos aparecem só em Chamadas.`,
};

/**
 * Quanto tempo conectada, sem nenhuma amostra diferente de zero de quem ligou, faz a ligação gravar
 * `caller_audio_missing` (DESA-591). Quem ligou e ficou calado esse tempo todo também grava: com o
 * DTX do WhatsApp, o quadro inativo vira silêncio exato. Por isso o evento é aviso, não falha.
 */
export const CALLER_AUDIO_MIN_CONNECTED_MS = 10_000;

/**
 * Quanto tempo a sessão do WaCalls que não é desta instalação (nem própria, nem adotada por empresa
 * ativa) fica lembrada: as ligações seguintes dela são ignoradas sem pedir a lista ao WaCalls nem
 * consultar o banco. Curto, para uma adoção nova passar a valer logo.
 */
export const FOREIGN_SESSION_TTL_MS = 15_000;

/** O dono que este processo dá a cada ligação que atende: é por ele que reconhece as suas no `call-list`. */
const CLIENT_PREFIX = "deskvoice-call-";

/** O que este processo sabe de uma ligação do WaCalls que ele está atendendo. */
interface Live {
  transport: WhatsAppTransport | null;
  /** O WaCalls disse que ela acabou antes de o atendimento terminar. */
  ended: boolean;
}

/**
 * Atende as ligações recebidas pelo WhatsApp. O agente atende na hora (decisão 4A do desenho).
 *
 * A organização sai do nome da sessão no WaCalls (`deskvoice_<id da organização>`), que só este
 * processo cria, com o token. A sessão de OUTRO sistema da mesma instalação (o Atendimento Único)
 * vale para a organização ATIVA que a adotou pelo nome (`organizationOfAdoptedSession`, a única busca
 * que atravessa organizações aqui). Qualquer outra sessão é ignorada, sem pedido nenhum ao WaCalls.
 * A adotada nunca ouve a fala de indisponível nem é despareada: o aparelho é do outro sistema, e a
 * ligação recusada segue tocando nele. Agente ausente ou
 * desligado, ou teto de recebidas atingido: a chamada fica recusada na linha do tempo, o painel
 * recebe o aviso, e o WaCalls não é tocado. A ligação continua tocando no celular e nos aparelhos
 * de quem trabalha (recusar pelo aparelho vinculado poderia encerrá-la em todos; não medido).
 *
 * Atendendo: primeiro a troca de SDP, depois o atendimento, como o DeskcommCRM. Se o WaCalls recusar
 * uma das duas, nada foi atendido, e a ligação segue tocando no celular.
 *
 * Organização suspensa, antes de olhar o agente: a chamada nasce recusada (`organization_suspended`)
 * e, pelo mesmo transporte, quem ligou ouve a fala de indisponível e a ligação desliga
 * (`unavailable.ts`). Nenhum motor abre.
 *
 * Teto de gasto do mês atingido (fatia 7c), logo depois da suspensão: a mesma recusa, com
 * `spend_cap_reached`, e um aviso no painel por janela de 10 minutos. Sem teto, nada é somado.
 */
function createAnswering(options: WacallsOptions, deps: WhatsAppAnswerDeps, schedule: Schedule, log: Logger) {
  const { db, clock } = deps;
  const live = new Map<string, Live>();
  // Toda ligação que este processo já tentou atender, atendida ou recusada: o `incoming` e o retrato
  // da volta do SSE podem trazer a mesma, e a recusada segue tocando (não sai do retrato). Sai daqui
  // quando some do retrato.
  const seen = new Set<string>();
  // Sessão de outro sistema → até quando (relógio monotônico) ela vale como "não é nossa".
  const foreign = new Map<string, number>();
  const notOurs = (wacallsSession: string): false => {
    log("debug", "WhatsApp call on a session that is not ours; not answering", { wacallsSession });
    return false;
  };

  function admit(event: { sessionId: string; id: string; peer: string; peerPhone?: string }): void {
    if (seen.has(event.id)) return;
    seen.add(event.id);
    const entry: Live = { transport: null, ended: false };
    live.set(event.id, entry);
    take(event, entry).then(
      (started) => {
        if (!started) live.delete(event.id);
      },
      (error: unknown) => {
        live.delete(event.id);
        log("error", "could not handle a WhatsApp call", { wacallsCall: event.id, error: messageOf(error) });
      },
    );
  }

  /** A ligação que este processo criou e não chegou à conversa: fecha a linha, para ela não segurar vaga no teto. */
  async function closeUnanswered(organizationId: string, callId: string, reason: string, notice?: string): Promise<void> {
    await withOrg(db, organizationId, async (q) => {
      const closed = await q.exec("update calls set status = 'failed', end_reason = $2, ended_at = $3 where id = $1 and status = 'ringing'", [callId, reason, clock.now()]);
      if (closed === 1) await recordEvent(q, callId, "call_ended", { status: "failed", reason, channel: "whatsapp" }, clock.now());
      if (notice) await panelNotice(q, clock, callId, notice);
    });
  }

  /**
   * Abre o transporte e atende: primeiro a troca de SDP, depois o atendimento. Se algo falhar, solta o
   * que abriu e lança; nada foi atendido, e a ligação segue tocando no celular.
   */
  async function answer(event: { sessionId: string; id: string }, entry: Live, callId: string, onReleased?: (heard: CallerAudio) => void): Promise<WhatsAppTransport> {
    // Um dono por ligação no WaCalls: com um id só para o processo, a segunda ligação ao mesmo tempo
    // receberia 409 (`handlers_call.go:113-116`).
    const clientId = `${CLIENT_PREFIX}${callId}`;
    let answered = false;
    try {
      const transport = await openWhatsAppTransport(
        {
          exchange: (offer) => wacallsAttachPeer(options, event.sessionId, event.id, clientId, offer),
          // Sem atendimento não há o que desligar: a ligação segue tocando no celular.
          end: async () => {
            if (answered) await wacallsEndCall(options, event.sessionId, event.id);
          },
        },
        { schedule, now: deps.now, log, peerConfig: deps.peerConfig, onReleased },
      );
      entry.transport = transport;
      if (entry.ended) throw new Error("the caller hung up before the call was answered");
      await wacallsAcceptCall(options, event.sessionId, event.id, clientId);
      answered = true;
      return transport;
    } catch (error) {
      await entry.transport?.close();
      throw error;
    }
  }

  /**
   * A ligação para a sessão de uma organização que não existe mais (fatia 9b2). Nada vai para
   * `calls` nem `call_events`; a auditoria da instalação registra o fato, sem número nenhum e sem id
   * do WaCalls. Quem ligou ouve a fala de indisponível no idioma padrão (o agente sumiu junto), e,
   * depois dela, a sessão é desfeita no WaCalls: ela não tem mais dona.
   */
  async function answerDeleted(event: { sessionId: string; id: string }, entry: Live, organizationId: string, session: WacallsSession): Promise<boolean> {
    await recordCallToDeletedOrganization(db, organizationId, clock.now());
    // Sem chamada no banco, a referência da ligação (e do dono no WaCalls) é um id novo.
    const reference = randomUUID();
    log("info", "WhatsApp call to a deleted organization: playing the unavailable notice", { organizationId, reference });
    const unpair = async (): Promise<void> => {
      try {
        // Defesa: a sessão adotada é do outro sistema, e nunca é despareada por aqui (o nome próprio
        // exato e a recusa do banco já a deixam de fora; isto cobre um banco mexido à mão).
        if (await isAdoptedSession(db, session.name)) {
          log("error", "refusing to unpair an adopted WhatsApp calls session", { organizationId });
          return;
        }
        // Nesta ordem: sair com a sessão pareada é o que tira o aparelho do celular.
        if (isPaired(session)) await wacallsLogoutSession(options, session.id);
        await wacallsDeleteSession(options, session.id);
      } catch (error) {
        log("error", "could not unpair the WhatsApp calls session of a deleted organization", { organizationId, error: messageOf(error) });
      }
    };
    let transport: WhatsAppTransport;
    try {
      transport = await answer(event, entry, reference);
    } catch (error) {
      log("error", "could not answer a WhatsApp call to a deleted organization to play the unavailable notice", { organizationId, error: messageOf(error) });
      await unpair();
      return false;
    }
    void playUnavailable(transport, { callId: reference, language: DEFAULT_SPOKEN_LANGUAGE }, log)
      .finally(unpair)
      .finally(() => live.delete(event.id));
    return true;
  }

  /**
   * A ligação atendida pelo agente terminou: se ficou conectada 10 s ou mais sem nenhuma amostra
   * diferente de zero de quem ligou, grava `caller_audio_missing`. Sem isto, o caso de 30/11 (o áudio
   * de quem liga parou de chegar, e a gravação ficou em zero exato) não deixava rastro nenhum.
   * Se a mídia nunca conectou, grava `media_not_connected` (DESA-666, #761), de qualquer duração:
   * não houve medição nenhuma. Os dois eventos são exclusivos.
   */
  async function callerAudioMissing(organizationId: string, callId: string, heard: CallerAudio): Promise<void> {
    const { messages, samples } = heard;
    if (heard.connectedMs === null) {
      log("warn", "WhatsApp call ended without the media connecting", { callId, messages, samples });
      await withOrg(db, organizationId, (q) => recordEvent(q, callId, "media_not_connected", { channel: "whatsapp", messages, samples }, clock.now()));
      return;
    }
    if (heard.connectedMs < CALLER_AUDIO_MIN_CONNECTED_MS || heard.nonZero > 0) return;
    const connectedSeconds = Math.round(heard.connectedMs / 1000);
    log("warn", "WhatsApp call ended without any caller audio", { callId, messages, samples, connectedSeconds });
    await withOrg(db, organizationId, (q) => recordEvent(q, callId, "caller_audio_missing", { channel: "whatsapp", messages, samples, connectedSeconds }, clock.now()));
  }

  /** Resolve `true` quando a conversa começou: dali em diante, quem tira a ligação de `live` é o fim dela. */
  async function take(event: { sessionId: string; id: string; peer: string; peerPhone?: string }, entry: Live): Promise<boolean> {
    const until = foreign.get(event.sessionId);
    if (until !== undefined && until > deps.now()) return notOurs(event.sessionId);
    const session = (await wacallsListSessions(options)).find((candidate) => candidate.id === event.sessionId);
    const own = organizationOfSession(session?.name);
    const adopted = own || !session?.name ? null : await organizationOfAdoptedSession(db, session.name);
    const organizationId = own ?? adopted;
    if (!organizationId) {
      const now = deps.now();
      for (const [id, expires] of foreign) if (expires <= now) foreign.delete(id);
      foreign.set(event.sessionId, now + FOREIGN_SESSION_TTL_MS);
      return notOurs(event.sessionId);
    }
    // O número conectado é o destino: é por ele que a ligação conta no teto das recebidas.
    const to = phoneOfJid(session?.jid);
    if (!to) {
      log("error", "WhatsApp call on a session without its number; not answering", { wacallsSession: event.sessionId });
      return false;
    }
    // Com o número oculto (`@lid`), vale o telefone que a oferta informa. O WhatsApp não o confirma,
    // como a operadora não confirma o número de quem liga: os dois chegam ao mesmo `from_e164`.
    const callerPhone = phoneOfJid(event.peer) ?? phoneOfJid(event.peerPhone);
    const from = callerPhone ? toE164(callerPhone) : null;

    // A organização já foi apagada, e a sessão dela ainda tocou (o WaCalls voltou depois de a
    // exclusão seguir sem ele, ou uma corrida). Antes de qualquer `withOrg`: a chave de `calls` cairia.
    // Só a sessão própria tem este caminho (fala de indisponível e despareio). A adotada nunca é
    // despareada aqui: o aparelho é do outro sistema.
    if (own && session && (await organizationGone(db, organizationId))) return answerDeleted(event, entry, organizationId, session);

    const outcome = await withOrg(db, organizationId, async (q) => {
      const chosen = await q.one<{ agent_id: string | null }>("select agent_id from whatsapp_call_sessions");
      const agentId = chosen?.agent_id ?? null;
      const suspended = await organizationSuspended(q);
      const cap = suspended ? null : await spendCapReached(q, clock.now());
      if (suspended || cap?.reached) {
        const reason = suspended ? "organization_suspended" : SPEND_CAP_REACHED;
        const capCents = cap?.reached ? cap.capCents : undefined;
        // O agente só é lido pelo idioma da fala: ligado ou não, não atende.
        const spoken = agentId ? await q.one<{ language: string | null }>("select language from agents where id = $1", [agentId]) : null;
        const call = await q.one<{ id: string }>(
          `insert into calls (organization_id, agent_id, direction, channel, from_e164, to_e164, status, end_reason, started_at, ended_at)
           values ($1, $2, 'inbound', 'whatsapp', $3, $4, 'refused', $6, $5, $5) returning id`,
          [organizationId, agentId, from, to, clock.now(), reason],
        );
        if (!call) throw new Error("WhatsApp call was not created");
        await recordEvent(q, call.id, "call_refused", { reason, from, to, channel: "whatsapp", ...(capCents !== undefined && { capCents }) }, clock.now());
        // A suspensa não avisa (quem olharia o painel é quem a suspensão tirou dele); o teto avisa uma vez por janela.
        if (capCents !== undefined && !(await limitNoticedLately(q, clock, SPEND_CAP_REACHED))) {
          await panelNotice(q, clock, call.id, SPEND_CAP_NOTICE(`${to}, pelo WhatsApp`, capCents));
        }
        const unavailable: UnavailableJob = { language: spokenLanguageOf(spoken?.language) };
        return { callId: call.id, agentId, refusal: null, unavailable, unavailableReason: reason };
      }
      const agent = agentId ? await q.one<{ enabled: boolean }>("select enabled from agents where id = $1", [agentId]) : null;
      let refusal: Refusal | null = !agent ? "no_agent" : !agent.enabled ? "agent_disabled" : null;
      let limit = 0;
      if (!refusal) {
        const checked = await inboundLimitReached(q, clock);
        limit = checked.limit;
        if (checked.reached) refusal = "inbound_limit_reached";
      }
      const call = await q.one<{ id: string }>(
        `insert into calls (organization_id, agent_id, direction, channel, from_e164, to_e164, status, end_reason, started_at, ended_at)
         values ($1, $2, 'inbound', 'whatsapp', $3, $4, $5, $6, $7, $8) returning id`,
        [organizationId, agentId, from, to, refusal ? "refused" : "ringing", refusal, clock.now(), refusal ? clock.now() : null],
      );
      if (!call) throw new Error("WhatsApp call was not created");
      if (refusal) {
        const overLimit = refusal === "inbound_limit_reached";
        await recordEvent(q, call.id, "call_refused", { reason: refusal, from, to, channel: "whatsapp", ...(overLimit && { limit }) }, clock.now());
        if (!(overLimit && (await limitNoticedLately(q, clock)))) await panelNotice(q, clock, call.id, NOTICE[refusal](from ?? "um número que o WhatsApp não informou", to, limit));
      }
      return { callId: call.id, agentId, refusal, unavailable: null, unavailableReason: null };
    });
    if (outcome.unavailable && adopted) {
      // A adotada não ouve a fala (a suspensa nem chega aqui, a busca a filtra; isto cobre a corrida e
      // o teto de gasto): a linha recusada e o aviso do teto já foram gravados, e ela segue tocando.
      log("info", "adopted WhatsApp call refused; left ringing", { callId: outcome.callId, reason: outcome.unavailableReason });
      return false;
    }
    if (outcome.unavailable) {
      const { callId, unavailable } = outcome;
      log("info", "WhatsApp call refused with the unavailable notice", { callId, reason: outcome.unavailableReason, language: unavailable.language });
      let transport: WhatsAppTransport;
      try {
        transport = await answer(event, entry, callId);
      } catch (error) {
        // A chamada já está recusada: sem atendimento, só não houve fala, e ela segue tocando no celular.
        log("error", "could not answer a WhatsApp call to play the unavailable notice", { callId, error: messageOf(error) });
        return false;
      }
      void playUnavailable(transport, { callId, ...unavailable }, log).finally(() => live.delete(event.id));
      return true;
    }
    if (outcome.refusal || !outcome.agentId) {
      log("info", "WhatsApp call not answered", { callId: outcome.callId, reason: outcome.refusal });
      return false;
    }
    const { callId, agentId } = outcome;

    let transport: WhatsAppTransport;
    // A perna solta antes de o atendimento terminar (o WaCalls recusou, ou quem ligou desligou antes)
    // é de ligação não atendida: não grava `media_not_connected` (DESA-666).
    let answered = false;
    try {
      // Só aqui, no atendimento pelo agente: a fala de indisponível não espera ouvir ninguém.
      transport = await answer(event, entry, callId, (heard) => {
        if (!answered) return;
        callerAudioMissing(organizationId, callId, heard).catch((error: unknown) => {
          log("error", "could not record that a WhatsApp call had no caller audio", { callId, error: messageOf(error) });
        });
      });
    } catch (error) {
      const detail = messageOf(error);
      log("error", "could not answer a WhatsApp call", { callId, error: detail });
      await closeUnanswered(
        organizationId,
        callId,
        entry.ended ? "caller_hangup" : "whatsapp_answer_failed",
        entry.ended
          ? undefined
          : adopted
            ? // A sessão é do outro sistema: a Saúde daqui não a mostra, e quem cuida da ligação é ele.
              `Uma ligação pelo WhatsApp de ${from ?? "um número que o WhatsApp não informou"} não pôde ser atendida pelo agente: ${detail}. Ela ficou com o sistema integrado, que conectou o número.`
            : `Uma ligação pelo WhatsApp de ${from ?? "um número que o WhatsApp não informou"} não pôde ser atendida pelo agente: ${detail}. Ela continuou tocando no celular. Confira a linha Ligação pelo WhatsApp em Saúde.`,
      );
      return false;
    }
    answered = true;
    const conversation = startCallSession(deps.session, { organizationId, callId, agentId, transport, started: { channel: "whatsapp" } });
    deps.onSession(conversation);
    void conversation.done.finally(() => live.delete(event.id));
    return true;
  }

  return {
    onEvent(event: Exclude<WacallsEvent, { type: "auth-state" }>): void {
      if (event.type === "call-list") {
        // Atendida por este processo antes de ele cair (o fim sem SIGTERM não desliga nada): o WaCalls
        // segura a ligação até a janela de volta vencer, e quem ligou ouve silêncio. A linha já foi
        // fechada como `process_restarted` na partida; aqui só se desliga no WhatsApp. A que ainda toca
        // fica: o WaCalls grava o dono antes de atender (`handlers_call.go:118-127`), então o
        // atendimento que falhou deixa `ringing` com o nosso dono, e ela segue tocando no celular.
        const present = new Set(event.calls.map((call) => call.callId));
        for (const id of seen) if (!present.has(id)) seen.delete(id);
        for (const call of event.calls) {
          const leftover = call.owner?.startsWith(CLIENT_PREFIX) && call.status !== "ringing" && call.status !== "ended";
          // Tocou com a escuta caída: o `incoming` dela se perdeu, e só o retrato da volta a mostra. Os
          // retratos de cada mudança ficam de fora: o da ligação nova chega antes do `incoming` dela
          // (`session.go:101-106`), e nele o `incoming` é quem decide.
          if (event.initial && !call.owner && call.direction === "inbound" && call.status === "ringing" && call.peer) {
            admit({ sessionId: call.sessionId, id: call.callId, peer: call.peer, ...(call.peerPhone && { peerPhone: call.peerPhone }) });
            continue;
          }
          if (!leftover || live.has(call.callId)) continue;
          log("info", "ending a WhatsApp call left by a previous voice process", { wacallsCall: call.callId });
          wacallsEndCall(options, call.sessionId, call.callId).catch((error: unknown) => {
            log("error", "could not end a WhatsApp call left by a previous voice process", { wacallsCall: call.callId, error: messageOf(error) });
          });
        }
        return;
      }
      if (event.type === "incoming") {
        admit(event);
        return;
      }
      const entry = live.get(event.id);
      if (!entry) return;
      if (event.type === "call-status" && event.status === "connected") entry.transport?.mediaConnected();
      if (event.type === "call-ended" || (event.type === "call-status" && event.status === "ended")) {
        entry.ended = true;
        entry.transport?.remoteEnded();
      }
    },
  };
}
