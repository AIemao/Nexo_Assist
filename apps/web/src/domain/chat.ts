// Lógica da interface do chat (F8b; decisões do autor, 2026-12-05; ADR-013): projeção recebida do
// servidor, máquina de estados do envio e interpretação das respostas do POST /api/messages. Funções
// puras, sem React e sem I/O; os componentes só apresentam e disparam os efeitos (fetch, releitura,
// redirecionamento). Módulo usado também no cliente: só importa tipos e textos de src/domain/.
import { CHAT_TEXTS } from "./chat-texts";
import type { MessageAttachmentKind, MessageAuthorType } from "./conversation";

// Projeção de uma mensagem enviada ao cliente: só estes cinco campos. Nada de DecisionRecord,
// interpretação, política, evidence, toolExecutions, conversationId, decisionRecordId nem employeeId.
export interface MessageView {
  id: string;
  author: MessageAuthorType;
  content: string;
  createdAt: string;
  attachments: { kind: MessageAttachmentKind; refId: string }[];
}

// Resultado da leitura do Server Component. snapshotId muda a cada leitura: o cliente sabe que uma
// releitura chegou mesmo quando as mensagens não mudaram.
export type ChatView =
  | { kind: "READY"; messages: MessageView[]; canSend: boolean; snapshotId: string }
  | { kind: "UNAVAILABLE"; snapshotId: string };

export interface PendingMessage {
  content: string;
  startedAt: number;
}

export type ChatPhase =
  | { kind: "IDLE" }
  | { kind: "SENDING"; pending: PendingMessage }
  // Resultado incerto com resposta HTTP (409, 500, 503, 200 ilegível): a releitura foi pedida e ainda
  // não chegou.
  | { kind: "AWAITING_SNAPSHOT"; pending: PendingMessage }
  | { kind: "REDIRECTING" };

export interface ChatState {
  // Última lista lida do servidor, mais as mensagens confirmadas por respostas 200 desde então.
  messages: MessageView[];
  canSend: boolean;
  // LOAD_FAILED: a primeira carga veio UNAVAILABLE e não há lista para mostrar.
  history: "LOADED" | "LOAD_FAILED";
  // A última leitura veio UNAVAILABLE: envio indisponível até uma leitura boa.
  unavailable: boolean;
  snapshotId: string;
  draft: string;
  phase: ChatPhase;
  // Aviso com role="alert", uma linha por item.
  notice: string[];
}

// Resposta do POST interpretada (interpretPostResponse) ou falha de rede (networkFailure).
export type PostResult =
  | { kind: "OK"; employeeMessage: { id: string; createdAt: string }; agentMessage: MessageView }
  // 400 e 413: o servidor recusou antes de gravar; a pendente é descartada.
  | { kind: "REJECTED"; message: string }
  | { kind: "UNAUTHORIZED" }
  // 409 (os três), 500, 503 ou resposta ilegível: a mensagem pode ter sido gravada; o servidor respondeu,
  // então a releitura é segura.
  | { kind: "UNCERTAIN"; message: string }
  // Sem resposta HTTP: a mensagem pode ter sido gravada, mas não há releitura automática. Com o servidor
  // inacessível, o router.refresh() do Next 16.4.6 cai numa navegação de documento inteiro e perderia o
  // texto digitado (ADR-013, nota de 2026-12-05, F8b).
  | { kind: "NETWORK_FAILURE" };

export type ChatEvent =
  | { type: "INPUT"; text: string }
  | { type: "SUBMIT"; now: number }
  | { type: "POST_RESULT"; result: PostResult }
  | { type: "SNAPSHOT"; view: ChatView };

export function initialChatState(view: ChatView): ChatState {
  const base = { snapshotId: view.snapshotId, draft: "", phase: { kind: "IDLE" } as const, notice: [] };
  return view.kind === "READY"
    ? { ...base, messages: view.messages, canSend: view.canSend, history: "LOADED", unavailable: false }
    : { ...base, messages: [], canSend: false, history: "LOAD_FAILED", unavailable: true };
}

const isBusy = (phase: ChatPhase) => phase.kind !== "IDLE";

// Controles do formulário em cada situação (tabela do item 3.2 do prompt da rodada 2).
export interface FormControls {
  readOnly: boolean;
  submitDisabled: boolean;
}
export function formControls(state: ChatState): FormControls {
  const locked = isBusy(state.phase) || state.unavailable || !state.canSend;
  return { readOnly: locked, submitDisabled: locked || state.draft.trim() === "" };
}

export interface VisibleMessage extends MessageView {
  pending?: true;
}

// Lista mostrada: as mensagens persistidas e confirmadas, mais a pendente, separada, no fim. Nenhum texto
// do agent antes do 200.
export function visibleMessages(state: ChatState): VisibleMessage[] {
  const phase = state.phase;
  if (phase.kind !== "SENDING" && phase.kind !== "AWAITING_SNAPSHOT") return state.messages;
  const pending: VisibleMessage = { id: "pendente", author: "EMPLOYEE", content: phase.pending.content, createdAt: new Date(phase.pending.startedAt).toISOString(), attachments: [], pending: true };
  return [...state.messages, pending];
}

const appendUnique = (messages: MessageView[], added: MessageView[]) => [...messages, ...added.filter((message) => !messages.some((existing) => existing.id === message.id))];

export function chatReducer(state: ChatState, event: ChatEvent): ChatState {
  switch (event.type) {
    case "INPUT":
      return formControls(state).readOnly ? state : { ...state, draft: event.text };
    case "SUBMIT": {
      if (formControls(state).submitDisabled) return state;
      return { ...state, phase: { kind: "SENDING", pending: { content: state.draft, startedAt: event.now } }, notice: [] };
    }
    case "POST_RESULT": {
      if (state.phase.kind !== "SENDING") return state;
      const pending = state.phase.pending;
      const result = event.result;
      switch (result.kind) {
        case "OK": {
          // Registros definitivos, com id e createdAt do servidor; o conteúdo é o enviado (o servidor grava
          // o texto original). Sem releitura.
          const employee: MessageView = { id: result.employeeMessage.id, author: "EMPLOYEE", content: pending.content, createdAt: result.employeeMessage.createdAt, attachments: [] };
          return { ...state, messages: appendUnique(state.messages, [employee, result.agentMessage]), draft: "", phase: { kind: "IDLE" }, notice: [] };
        }
        case "REJECTED":
          return { ...state, phase: { kind: "IDLE" }, notice: [result.message] };
        case "UNAUTHORIZED":
          return { ...state, phase: { kind: "REDIRECTING" }, notice: [] };
        case "UNCERTAIN":
          return { ...state, phase: { kind: "AWAITING_SNAPSHOT", pending }, notice: [result.message, CHAT_TEXTS.reconcile] };
        case "NETWORK_FAILURE":
          // Sem releitura: a pendente sai, o texto fica e o envio volta conforme canSend.
          return { ...state, phase: { kind: "IDLE" }, notice: [CHAT_TEXTS.networkSend, CHAT_TEXTS.reconcile] };
      }
      return state;
    }
    case "SNAPSHOT": {
      const view = event.view;
      if (view.snapshotId === state.snapshotId) return state;
      // A releitura é a fonte da verdade: a pendente de um resultado incerto sai sempre, sem tentar
      // descobrir se uma mensagem relida é ela (nada no contrato prova a correspondência). O aviso fica.
      const phase: ChatPhase = state.phase.kind === "AWAITING_SNAPSHOT" ? { kind: "IDLE" } : state.phase;
      if (view.kind === "UNAVAILABLE") {
        const notice = state.phase.kind === "AWAITING_SNAPSHOT" ? [state.notice[0] ?? CHAT_TEXTS.unconfirmedSend, CHAT_TEXTS.historyUpdateFailed] : [CHAT_TEXTS.historyUpdateFailed];
        return { ...state, snapshotId: view.snapshotId, unavailable: true, phase, notice };
      }
      // Leitura boa depois de uma UNAVAILABLE: a linha de histórico não atualizado sai; as demais ficam.
      const notice = state.notice.filter((line) => line !== CHAT_TEXTS.historyUpdateFailed);
      return { ...state, snapshotId: view.snapshotId, messages: view.messages, canSend: view.canSend, history: "LOADED", unavailable: false, phase, notice };
    }
  }
}

// ---------------------------------------------------------------------------
// Interpretação das respostas do POST /api/messages (ADR-013, notas de 2026-11-30 e 2026-12-04).

type Loose = Record<string, unknown>;
const isObject = (value: unknown): value is Loose => typeof value === "object" && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";
const messageOf = (body: unknown): string | undefined => (isObject(body) && isString(body["message"]) && body["message"] !== "" ? body["message"] : undefined);

const ATTACHMENT_KINDS: readonly string[] = ["PENDING_ACTION", "TICKET", "TICKET_SELECTOR", "QUICK_REPLIES"];

function agentMessageOf(value: unknown): MessageView | undefined {
  if (!isObject(value) || !isString(value["id"]) || !isString(value["content"]) || !isString(value["createdAt"]) || !Array.isArray(value["attachments"])) return undefined;
  const attachments: MessageView["attachments"] = [];
  for (const attachment of value["attachments"]) {
    if (!isObject(attachment) || !isString(attachment["kind"]) || !ATTACHMENT_KINDS.includes(attachment["kind"]) || !isString(attachment["refId"])) return undefined;
    attachments.push({ kind: attachment["kind"] as MessageAttachmentKind, refId: attachment["refId"] });
  }
  return { id: value["id"], author: "AGENT", content: value["content"], createdAt: value["createdAt"], attachments };
}

export function interpretPostResponse(status: number, body: unknown): PostResult {
  if (status === 200) {
    const employee = isObject(body) ? body["employeeMessage"] : undefined;
    const agent = isObject(body) ? agentMessageOf(body["agentMessage"]) : undefined;
    if (isObject(employee) && isString(employee["id"]) && isString(employee["createdAt"]) && agent !== undefined) {
      return { kind: "OK", employeeMessage: { id: employee["id"], createdAt: employee["createdAt"] }, agentMessage: agent };
    }
    // 200 ilegível: o turno pode ter terminado; a releitura decide.
    return { kind: "UNCERTAIN", message: CHAT_TEXTS.unconfirmedSend };
  }
  if (status === 401) return { kind: "UNAUTHORIZED" };
  if (status === 400 || status === 413) return { kind: "REJECTED", message: messageOf(body) ?? CHAT_TEXTS.unconfirmedSend };
  // 409 (turno em andamento, conversa fora de AI_ACTIVE antes da UoW 1 ou na UoW 2), 500, 503 e qualquer
  // outro status: sem comparar textos, a releitura decide.
  return { kind: "UNCERTAIN", message: messageOf(body) ?? CHAT_TEXTS.unconfirmedSend };
}

export const networkFailure = (): PostResult => ({ kind: "NETWORK_FAILURE" });

// Guarda síncrona do envio: além do estado (que bloqueia o botão), uma requisição ainda em andamento
// impede outra. Duas submissões podem chegar antes da nova renderização.
export function shouldStartSubmit(requestInFlight: boolean, state: ChatState): boolean {
  return !requestInFlight && !formControls(state).submitDisabled;
}
