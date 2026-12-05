import { TICKET_STATUSES, type TicketStatus } from "@nexo/contracts";
import type { InteractionContext, MessageAttachment } from "../../domain/conversation";
import type { AppliedRuleId, PolicyOutcome, PolicyReasonCode } from "../../domain/policy";
import type { JsonValue, ToolDiagnostics, ToolExecution } from "../agent/tool-executions";
import type { TurnOutcome } from "../agent/turn";
import { isTicketReferenceConfirmed } from "../tickets/ticket-reference";
import { articlesText, POLICY_TEXTS, ticketListText, ticketText, withKnowledgeComplement, type ListedTicketRef, type ViewedTicketRef } from "./policy-texts";

// Política definitiva do Bloco 4 (F8a-1; decisões do autor, 2026-12-04). Substitui a PRE_POLICY da F7c.
// Função pura dos fatos do turno concluído: sem I/O; as escritas ficam na UoW 2.
//
// Precedência (F7c, mantida): (1) P-G → ANSWER + TOOL_FAILURE; (2) PW-11 → ASK +
// INSUFFICIENT_INFORMATION; (3) a intenção. SD-TOOL-001 (proposeTicketDraft ou requestHandoff chamados
// pelo modelo) entra em appliedRules e troca o texto final por T_SEM_EFEITO, exceto com a P-G, que
// mantém T_CONSULTA_FALHOU. O par não muda: anexos, evidence e contexto seguem o par.
//
// O TurnOutcome FAILED não passa por aqui (T_FALHA, sem DecisionRecord). Um MODEL_ERROR numa leitura de
// um turno COMPLETED pode virar ANSWER + TOOL_FAILURE; erro de geração, de parsing ou de orquestração
// já chega como FAILED e nunca vira falha de tool. O missingFields do modelo não é lido.

type CompletedTurn = Extract<TurnOutcome, { kind: "COMPLETED" }>;

export interface PolicyInput {
  turn: CompletedTurn;
  // Texto persistido da mensagem atual do funcionário (confirmação do chamado pedido).
  currentEmployeeText: string;
  // Contexto da conversa no início do turno.
  context: InteractionContext;
  // Id do DecisionRecord deste turno (refId do TICKET_SELECTOR), gerado na UoW 2.
  decisionRecordId: string;
}

export interface PolicyEvidence {
  type: "ARTICLE" | "TICKET";
  referenceId: string;
}

export interface PolicyDecision {
  policy: { outcome: PolicyOutcome; reasonCode: PolicyReasonCode; appliedRules: AppliedRuleId[] };
  evidence: PolicyEvidence[];
  text: string;
  attachments: MessageAttachment[];
  nextContext: InteractionContext;
}

// Efeito no contexto (AF v1.11, transições do Bloco 4).
export type ContextEffect =
  | { kind: "UNCHANGED" }
  | { kind: "SELECTING" }
  | { kind: "LIST_EMPTY" }
  | { kind: "VIEWED"; ticketId: string }
  | { kind: "DENIED" }
  | { kind: "SUBJECT_CHANGE" };

interface Base {
  outcome: PolicyOutcome;
  reasonCode: PolicyReasonCode;
  text: string;
  rules?: AppliedRuleId[];
  evidence?: PolicyEvidence[];
  attachments?: MessageAttachment[];
  effect: ContextEffect;
}

type JsonObject = { [key: string]: JsonValue };
const isObject = (value: JsonValue | undefined): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const ticketIdArg = (args: JsonValue): string => (isObject(args) && typeof args["ticketId"] === "string" ? args["ticketId"] : "");
const isTicketStatus = (value: JsonValue | undefined): value is TicketStatus => typeof value === "string" && (TICKET_STATUSES as readonly string[]).includes(value);

const UNCHANGED: ContextEffect = { kind: "UNCHANGED" };
const readFailed: Base = { outcome: "ANSWER", reasonCode: "TOOL_FAILURE", text: POLICY_TEXTS.CONSULTA_FALHOU, effect: UNCHANGED };
const identify = (rules: AppliedRuleId[]): Base => ({ outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION", text: POLICY_TEXTS.IDENTIFICAR, rules, effect: UNCHANGED });

// Títulos dos artigos que a busca CODE devolveu (resultado gravado igual ao que foi ao modelo).
function codeArticleTitles(executions: readonly ToolExecution[]): string[] {
  const code = executions.find((execution) => execution.origin === "CODE" && execution.name === "searchArticles" && execution.status === "SUCCESS");
  const articles = isObject(code?.result) ? code.result["articles"] : undefined;
  if (!Array.isArray(articles)) return [];
  return articles.flatMap((article) => (isObject(article) && typeof article["title"] === "string" ? [article["title"]] : []));
}

// Itens das listMyTickets SUCCESS do turno, na ordem e sem repetição; undefined se algum resultado
// estiver fora da forma da F6 (não confiável).
function listedTickets(executions: readonly ToolExecution[]): ListedTicketRef[] | undefined {
  const items: ListedTicketRef[] = [];
  for (const execution of executions) {
    if (execution.name !== "listMyTickets" || execution.status !== "SUCCESS") continue;
    const tickets = isObject(execution.result) ? execution.result["tickets"] : undefined;
    if (!Array.isArray(tickets)) return undefined;
    for (const ticket of tickets) {
      if (!isObject(ticket) || typeof ticket["id"] !== "string" || typeof ticket["title"] !== "string") return undefined;
      const id = ticket["id"];
      if (!items.some((item) => item.id === id)) items.push({ id, title: ticket["title"] });
    }
  }
  return items;
}

function viewedTicket(result: JsonValue | undefined, ticketId: string): ViewedTicketRef | undefined {
  const ticket = isObject(result) ? result["ticket"] : undefined;
  if (!isObject(ticket) || ticket["id"] !== ticketId || typeof ticket["title"] !== "string" || !isTicketStatus(ticket["status"])) return undefined;
  const isOverdue = ticket["isOverdue"];
  if (isOverdue !== true && isOverdue !== false && isOverdue !== null) return undefined;
  return { id: ticketId, title: ticket["title"], status: ticket["status"], isOverdue };
}

// VIEW_TICKET: um chamado por turno, decidido sobre o conjunto das leituras, nunca sobre a ordem.
function viewDecision(turn: CompletedTurn, currentEmployeeText: string): Base {
  const views = turn.toolExecutions
    .map((execution, index) => ({ execution, diagnostic: turn.toolDiagnostics[index] ?? ({} as ToolDiagnostics) }))
    .filter(({ execution }) => execution.origin === "MODEL" && execution.name === "viewMyTicket");
  // 4.1: falha técnica, rejeição ou MODEL_ERROR em qualquer leitura.
  if (views.some(({ execution }) => execution.status === "FAILED")) return readFailed;
  if (views.length === 0) return identify([]);
  // 4.2: confirmadas = lidas no ticket-service (sem UNVERIFIED) e confirmadas pelo texto da mensagem atual.
  const confirmed = views.filter(({ execution, diagnostic }) => diagnostic.detail !== "UNVERIFIED" && isTicketReferenceConfirmed(ticketIdArg(execution.args), currentEmployeeText));
  const ticketRule: AppliedRuleId[] = confirmed.length < views.length ? ["SD-TICKET-001"] : [];
  const ids = [...new Set(confirmed.map(({ execution }) => ticketIdArg(execution.args)))];
  // 4.3 e 4.4: nenhum ou mais de um chamado confirmado.
  if (ids.length !== 1) return identify(["SD-TICKET-001"]);
  const ticketId = ids[0] as string;
  const found = confirmed.map(({ execution }) => (isObject(execution.result) ? execution.result["found"] : undefined));
  if (found.every((value) => value === true)) {
    // 4.5: o mesmo chamado em todas as leituras; dados só do resultado verificado.
    const tickets = confirmed.map(({ execution }) => viewedTicket(execution.result, ticketId));
    const first = tickets[0];
    if (first === undefined || tickets.some((ticket) => ticket === undefined)) return { ...readFailed, rules: ticketRule };
    return {
      outcome: "ANSWER",
      reasonCode: "INFORMATION_REQUEST",
      text: ticketText(first),
      rules: ticketRule,
      evidence: [{ type: "TICKET", referenceId: ticketId }],
      attachments: [{ kind: "TICKET", refId: ticketId }],
      effect: { kind: "VIEWED", ticketId },
    };
  }
  // 4.6: só negações do ticket-service.
  if (found.every((value) => value === false)) {
    return { outcome: "DENY", reasonCode: "TICKET_NOT_AVAILABLE", text: POLICY_TEXTS.INDISPONIVEL, rules: ["SD-PRIVACY-001", ...ticketRule], effect: { kind: "DENIED" } };
  }
  // 4.7: found misturado (ou fora da forma): resultado não confiável.
  return { ...readFailed, rules: ticketRule };
}

function byIntent(input: PolicyInput): Base {
  const { turn } = input;
  const { facts, toolExecutions } = turn;
  // Com recuperação, o texto da fase 1 nunca é apresentado (AF v1.10).
  const recovered = facts.recovery.applied;
  const subjectChange: ContextEffect = { kind: "SUBJECT_CHANGE" };
  const intent = turn.interpretation.intent;
  switch (intent) {
    case "ANSWER_KB": {
      const evidence = facts.turnArticleIds.map((referenceId) => ({ type: "ARTICLE" as const, referenceId }));
      const answer = (text: string): Base => ({ outcome: "ANSWER", reasonCode: "KNOWLEDGE_ARTICLE", text: withKnowledgeComplement(text), evidence, effect: subjectChange });
      if (!recovered) return answer(turn.phase1Text);
      const titles = codeArticleTitles(toolExecutions);
      // Recuperação sem artigo cai no T12 (PW-11); defensivo.
      if (facts.recovery.status !== "SUCCESS" || titles.length === 0) return { outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION", text: POLICY_TEXTS.ESCLARECER, effect: UNCHANGED };
      return answer(articlesText(titles));
    }
    case "CREATE_TICKET":
      // T_COLETA: exceção à PW-10 (SC-03, turno 1). No Bloco 4 o contexto não entra em COLLECTING_DETAILS.
      return { outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION", text: recovered ? POLICY_TEXTS.COLETA : turn.phase1Text, effect: subjectChange };
    case "CLARIFY":
      return { outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION", text: recovered ? POLICY_TEXTS.ESCLARECER : turn.phase1Text, effect: subjectChange };
    case "LIST_MY_TICKETS": {
      const state = facts.reads.listMyTickets;
      if (state === "NONE") return { outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION", text: POLICY_TEXTS.REPETIR, effect: UNCHANGED };
      if (state !== "COMPLETED") return readFailed;
      const tickets = listedTickets(toolExecutions);
      if (tickets === undefined) return readFailed;
      if (tickets.length === 0) return { outcome: "ANSWER", reasonCode: "INFORMATION_REQUEST", text: POLICY_TEXTS.LISTA_VAZIA, effect: { kind: "LIST_EMPTY" } };
      return {
        outcome: "ANSWER",
        reasonCode: "INFORMATION_REQUEST",
        text: ticketListText(tickets),
        evidence: tickets.map((ticket) => ({ type: "TICKET" as const, referenceId: ticket.id })),
        attachments: [{ kind: "TICKET_SELECTOR", refId: input.decisionRecordId }],
        effect: { kind: "SELECTING" },
      };
    }
    case "VIEW_TICKET":
      return viewDecision(turn, input.currentEmployeeText);
    case "OUT_OF_SCOPE":
      return { outcome: "REDIRECT", reasonCode: "OUT_OF_SCOPE", text: POLICY_TEXTS.FORA, rules: ["SD-SCOPE-001"], effect: subjectChange };
    case "HANDOFF":
    case "UPDATE_TICKET":
    case "REOPEN_TICKET":
    case "CLOSE_CONVERSATION":
      // DM v2.20: pedido de ação que o Bloco 4 não executa; sem transferência nem fechamento.
      return { outcome: "ANSWER", reasonCode: "ACTION_NOT_AVAILABLE", text: POLICY_TEXTS.AINDA_NAO, effect: subjectChange };
    default: {
      const unhandled: never = intent;
      throw new Error(`intenção sem tratamento: ${String(unhandled)}`);
    }
  }
}

const isIdle = (context: InteractionContext) => context.flow === "NONE" && context.stage === "IDLE";
const isSelecting = (context: InteractionContext) => context.flow === "TICKET_LOOKUP" && context.stage === "SELECTING_TICKET";

// NONE/IDLE preservando o foco (ou com o foco novo); collectedData descartado (AF D11).
const toIdle = (targetTicketId: string | undefined): InteractionContext => ({ flow: "NONE", stage: "IDLE", ...(targetTicketId === undefined ? {} : { targetTicketId }) });

// Transições do Bloco 4 (AF v1.11). Só NONE/IDLE e TICKET_LOOKUP/SELECTING_TICKET são alcançáveis no
// Bloco 4; qualquer outro estado inicial fica inalterado.
export function nextContextOf(context: InteractionContext, effect: ContextEffect): InteractionContext {
  if (!isIdle(context) && !isSelecting(context)) return context;
  switch (effect.kind) {
    case "UNCHANGED":
      return context;
    case "SELECTING":
      return { flow: "TICKET_LOOKUP", stage: "SELECTING_TICKET", ...(context.targetTicketId === undefined ? {} : { targetTicketId: context.targetTicketId }) };
    case "LIST_EMPTY":
    case "SUBJECT_CHANGE":
      return isSelecting(context) ? toIdle(context.targetTicketId) : context;
    case "VIEWED":
      return toIdle(effect.ticketId);
    case "DENIED":
      return isSelecting(context) ? toIdle(context.targetTicketId) : context;
  }
}

// Alguma busca SUCCESS do turno teve artigo rejeitado pelo filtro de aplicabilidade (SD-KB-001).
function applicabilityRejected(turn: CompletedTurn): boolean {
  return turn.toolExecutions.some(
    (execution, index) => execution.name === "searchArticles" && execution.status === "SUCCESS" && (turn.toolDiagnostics[index]?.rejectedByApplicability?.length ?? 0) > 0,
  );
}

export function decidePolicy(input: PolicyInput): PolicyDecision {
  const { turn } = input;
  let base: Base;
  let searchFailure = false;
  if (turn.fixedPair?.reasonCode === "TOOL_FAILURE") {
    base = readFailed;
    searchFailure = true;
  } else if (turn.fixedPair?.reasonCode === "INSUFFICIENT_INFORMATION") {
    base = { outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION", text: POLICY_TEXTS.ESCLARECER, effect: UNCHANGED };
  } else {
    base = byIntent(input);
  }
  const noEffectTool = turn.toolExecutions.some((execution) => execution.origin === "MODEL" && (execution.name === "proposeTicketDraft" || execution.name === "requestHandoff"));
  const appliedRules = [
    ...new Set<AppliedRuleId>([
      ...turn.facts.appliedRules,
      ...(applicabilityRejected(turn) ? (["SD-KB-001"] as const) : []),
      ...(base.rules ?? []),
      ...(noEffectTool ? (["SD-TOOL-001"] as const) : []),
    ]),
  ];
  return {
    policy: { outcome: base.outcome, reasonCode: base.reasonCode, appliedRules },
    evidence: base.evidence ?? [],
    text: noEffectTool && !searchFailure ? POLICY_TEXTS.SEM_EFEITO : base.text,
    attachments: base.attachments ?? [],
    nextContext: nextContextOf(input.context, base.effect),
  };
}
