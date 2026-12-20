import type { ApprovalOutcome, Clock, OrgQuery } from "@deskvoice/core";
import type { ZodType } from "zod";
import type { AgendaClient } from "./connectors/agenda";

export interface ToolContext {
  organizationId: string;
  callId: string;
  agentId: string;
  /**
   * O idioma do agente do trecho (`agents.language`, o mesmo que vai ao motor). Escolhe o idioma do que
   * a ferramenta fala por `say` e do texto pronto para ler em voz alta (o horário da agenda).
   */
  language: string;
  /**
   * `true` nas sessões de playground sem "efeitos reais": as ferramentas que escrevem fora do
   * sistema (`effect: "outside"`) não agem — o `runTool` devolve que foi anotado e a linha do tempo
   * marca `withheld`. O WhatsApp de `notifyHumans` também fica segurado. Omitido ou `false`: como
   * sempre foi.
   */
  withholdEffects?: boolean;
  q: OrgQuery;
  clock: Clock;
  telephony: {
    /** `false`: o canal desta chamada não tem para onde transferir (a ligação pelo WhatsApp). */
    canTransfer: boolean;
    transfer(toE164: string): Promise<void>;
    /** A transferência para os atendentes do AU (`agents.transfer_target = 'attendants'`). Só a telefonia do Asterisk tem. */
    transferToAttendants?(): Promise<void>;
    /** Aperta teclas no menu do outro lado. A ligação pelo WhatsApp não declara: lá a ferramenta recusa. A chamada simulada declara e só registra as teclas. */
    sendDtmf?(digits: string): Promise<void>;
    /** Com `farewell`, o agente fala a despedida e só então a ligação cai. */
    hangup(farewell?: string): Promise<void>;
    /**
     * Para de gravar a ligação, mantendo gravado tudo o que já foi dito. Diz o que de fato
     * aconteceu: sem gravação em curso (desligada, sem espaço, falhou), nada é parado nem registrado.
     */
    pauseRecording(reason: string): Promise<RecordingStop>;
  };
  /**
   * Passa a ligação para outro agente da mesma organização (`transfer_to_agent`). A sessão abre a do
   * destino antes de fechar a atual; se não abrir, o agente atual continua na linha e recebe a
   * recusa. Ausente: quem roda a ferramenta não troca de agente (um teste, uma rotina).
   */
  handoff?(target: HandoffTarget, input: { reason: string; summary: string }): Promise<HandoffOutcome>;
  /** Faz o agente dizer algo enquanto a ferramenta trabalha ("um instante, estou conferindo"). */
  say(text: string): void;
  waitForApproval(approvalId: string, timeoutMs: number): Promise<ApprovalOutcome>;
  /**
   * Abortado quando o provedor cancela esta chamada da ferramenta: o resultado já não vai ao modelo.
   * A ferramenta que o lê pode parar antes do efeito; o que já saiu não é desfeito. Ausente: quem roda
   * a ferramenta não cancela (um teste, uma rotina).
   */
  signal?: AbortSignal;
  /**
   * Os nomes das ferramentas que o motor recebeu neste trecho (as que a sessão de fato ofereceu: a
   * marcada mas tirada por `available === false` não entra). A ferramenta que manda o modelo usar outra
   * só a cita se ela estiver aqui. Ausente: quem roda a ferramenta não ofereceu nenhuma (um teste, uma rotina).
   */
  offeredTools?: ReadonlySet<string>;
  /**
   * A agenda da organização desta ligação (`loadOrgAgenda`), resolvida pela sessão. As ferramentas de
   * agenda usam esta antes da de `ToolDeps.agenda`, que fica para o teste. Ausente: a organização não
   * ligou a agenda, ou quem roda a ferramenta não a resolveu (um teste, uma rotina).
   */
  agenda?: AgendaClient;
}

/** Um agente para quem a ligação pode passar, como a sessão o leu do banco. */
export interface HandoffTarget {
  id: string;
  name: string;
  roleLabel: string | null;
}

/**
 * O que a sessão fez com um pedido de passagem. `limit`: a ligação já passou o máximo de vezes;
 * `busy`: outra passagem está em curso; `unavailable`: a sessão do destino não abriu (`detail` diz por
 * quê, em inglês, para o log); `closing`: a ligação já está encerrando.
 */
export type HandoffOutcome = { ok: true } | { ok: false; problem: "limit" | "busy" | "closing" } | { ok: false; problem: "unavailable"; detail: string };

/**
 * O que um pedido de parar a gravação produziu: `stopped` parou agora e registrou o pedido;
 * `already_stopped` já tinha parado antes nesta ligação; `not_recording` não havia o que parar.
 */
export type RecordingStop = "stopped" | "already_stopped" | "not_recording";

export interface ToolResult {
  ok: boolean;
  /** Texto devolvido ao modelo: o que aconteceu e o que ele deve dizer a quem está na linha. */
  message: string;
  data?: unknown;
  /**
   * `true` com `ok: false`: a ferramenta recusou antes de fazer qualquer efeito (nada foi escrito,
   * enviado nem chamado), e a vaga do teto por ligação volta. Sem ele, a vaga fica gasta, porque o
   * efeito pode ter saído: o webhook que respondeu erro já recebeu o POST.
   */
  noEffect?: boolean;
  /**
   * `"unknown"` com `ok: false`: não se sabe se o efeito saiu (o destino não respondeu a tempo). Não
   * é falha: a `message` manda o modelo não repetir sem confirmar. A linha do tempo grava o desfecho.
   */
  outcome?: "unknown";
  /**
   * `true` na recusa da sessão de playground sem efeitos reais: nada saiu nem foi gravado, e a
   * linha do tempo mostra que a chamada foi segurada. Só existe nesse caminho.
   */
  withheld?: boolean;
  /**
   * Por que a ferramenta recusou, só para o operador: o `runTool` grava no `tool_result` e tira do que
   * devolve, e o modelo nunca o recebe. `call_webhook` usa para separar o nome que não existe na central
   * (`unknown_name`) do que existe mas está fora da lista do agente (`not_allowed_for_agent`), recusas
   * que para o modelo têm a mesma resposta.
   */
  reason?: "unknown_name" | "not_allowed_for_agent";
  /**
   * Quanto o servidor de fora levou para responder, medido por quem fala com ele (o MCP), sem contar a
   * espera da aprovação humana. Só existe quando o servidor respondeu: aprovação negada, teto, prazo
   * estourado e erro antes da resposta ficam sem ele. O `tool_result` grava este número em `serverMs`,
   * e é ele que a linha do tempo mostra.
   */
  serverMs?: number;
}

export interface Tool<Input = unknown> {
  name: string;
  description: string;
  /** JSON Schema entregue ao motor de voz. */
  parameters: Record<string, unknown>;
  inputSchema: ZodType<Input>;
  /**
   * Os argumentos são texto sobre quem ligou (o título de uma pendência, uma nota). Com `true`,
   * `tool_called` não os grava: o texto mora só onde o prazo de guarda o alcança (registro 0014).
   */
  personalTextArgs?: boolean;
  /**
   * `false`: falta a peça de que a ferramenta depende (a agenda sem cliente). A sessão não a oferece
   * ao motor, mesmo marcada no agente, e o agente de exemplo não nasce com ela. Omitido vale `true`.
   */
  available?: boolean;
  /**
   * `true`: a ferramenta fala com a agenda. Fora do teste, quem a liga é a organização da ligação, e não
   * o processo: a sessão a oferece quando a organização ligou a agenda (`loadOrgAgenda`), mesmo com
   * `available: false`, e a tela a deixa marcar nas mesmas condições (fatia 1b da #330).
   */
  needsAgenda?: boolean;
  /**
   * `true`: nenhum agente nasce com ela, nem o de exemplo; só a tem quem a marcar na tela do agente.
   * Para a ferramenta que guarda dado novo sobre quem liga (a nota), que pede uma escolha (registro 0020, 1A).
   */
  offByDefault?: boolean;
  /**
   * `true`: o operador não marca a ferramenta. A sessão a oferece sozinha quando a configuração de que
   * ela depende existe (a passagem entre agentes, com ao menos um destino), e a ignora na lista
   * `tools` do agente. A tela não a lista como caixa de marcar.
   */
  offeredBySession?: boolean;
  /**
   * O teto por ligação que a ferramenta divide com outras: `key` nomeia a conta e `max` diz quantas
   * vagas ela tem. As ferramentas de um servidor MCP dividem o teto do servidor. Ausente: o teto é o
   * da própria ferramenta, pelo nome, em `MAX_SUCCESSFUL_CALLS_PER_CALL` (ou nenhum).
   */
  budget?: { key: string; max: number };
  /**
   * Quem responde por ela do lado de fora (o `slug` do servidor MCP). Com ele, o `tool_result` grava
   * `server`, `durationMs` (o tempo total da chamada, com a espera da aprovação) e, quando o `run`
   * devolve `serverMs`, o tempo do servidor, que a linha do tempo mostra.
   */
  server?: string;
  /**
   * `"outside"`: a ferramenta escreve fora do sistema (agenda, WhatsApp, webhook, tarefa, aviso à
   * equipe, pedido de aprovação, transferência a um humano), e é essa a lista que a sessão de
   * playground sem efeitos reais segura no `runTool`. Omitido: a ferramenta só mexe no estado da
   * ligação ou lê.
   */
  effect?: "outside";
  run(input: Input, ctx: ToolContext): Promise<ToolResult>;
}
