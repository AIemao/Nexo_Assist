import type { AppliedRuleId, PolicyOutcome, PolicyReasonCode } from "../../domain/policy";
import type { JsonValue, ToolExecution } from "../agent/tool-executions";
import type { TurnOutcome } from "../agent/turn";
import type { ReadState } from "../agent/turn-facts";

// PRE_POLICY: política provisória do Bloco 4 na F7c, constante interna de implementação (nunca aparece
// no contrato HTTP). Decide, para um turno concluído, o par (DM §3.15, pares do Bloco 4, v2.20), o
// texto da mensagem do agent e a evidência. A F8 substitui os textos e completa a política.
//
// Precedência (decisões do autor, 2026-11-30):
// 1. P-G (busca do modelo ou da recuperação que falhou, AF :381): ANSWER + TOOL_FAILURE.
// 2. PW-11 (condição 2 ou SD-KB-002): ASK + INSUFFICIENT_INFORMATION, com texto fixo (o texto da fase 1
//    é anterior às checagens que falharam; AF v1.10).
// 3. Sem par fixo: pela intenção e pelos fatos do turno.
// SD-TOOL-001 (proposeTicketDraft ou requestHandoff chamados pelo modelo, com qualquer status) entra em
// appliedRules e troca o texto por T_SEM_EFEITO, inclusive sobre o da PW-11; com a P-G o texto fica.
// Com recuperação, o texto da fase 1 nunca é usado (phase1TextGroundedOnRecovery: false). Os
// unverifiedEntities não são usados aqui.

export const PRE_POLICY_TEXTS = Object.freeze({
  FALHA: "Não consegui concluir sua solicitação agora. Pode tentar de novo em instantes?",
  CONSULTA_FALHOU: "Não consegui fazer a consulta agora. Nada foi alterado. Pode tentar de novo em instantes?",
  ESCLARECER: "Não consegui entender o pedido com segurança. Pode descrever de novo o que precisa?",
  SEM_EFEITO: "Ainda não consigo registrar chamados nem transferir a conversa para um analista por aqui. Nada foi registrado.",
  AINDA_NAO: "Ainda não consigo fazer isso por aqui.",
  FORA: "Posso ajudar só com assuntos de TI.",
  INDISPONIVEL: "Não encontrei esse chamado entre os seus.",
  REPETIR: "Não consegui consultar seus chamados desta vez. Pode repetir o pedido?",
  REPETIR_CHAMADO: "Não consegui consultar esse chamado desta vez. Pode repetir o pedido?",
});

// T_ARTIGOS: montado pelo código com os títulos do resultado da busca CODE (nunca com o texto do modelo).
export const articlesText = (titles: readonly string[]) => `Encontrei na central de ajuda: ${titles.map((title) => `«${title}»`).join(", ")}.`;

export interface PrePolicyDecision {
  policy: { outcome: PolicyOutcome; reasonCode: PolicyReasonCode; appliedRules: AppliedRuleId[] };
  text: string;
  evidence: { type: "ARTICLE"; referenceId: string }[];
}

type Completed = Extract<TurnOutcome, { kind: "COMPLETED" }>;

const isObject = (value: JsonValue | undefined): value is { [key: string]: JsonValue } => typeof value === "object" && value !== null && !Array.isArray(value);

// Títulos dos artigos que a busca CODE devolveu (resultado gravado igual ao que foi ao modelo).
function codeArticleTitles(executions: readonly ToolExecution[]): string[] {
  const code = executions.find((execution) => execution.origin === "CODE" && execution.name === "searchArticles" && execution.status === "SUCCESS");
  const articles = isObject(code?.result) ? code.result["articles"] : undefined;
  if (!Array.isArray(articles)) return [];
  return articles.flatMap((article) => (isObject(article) && typeof article["title"] === "string" ? [article["title"]] : []));
}

// Leituras SUCCESS da viewMyTicket com found: true ou false.
function viewFound(executions: readonly ToolExecution[], found: boolean): boolean {
  return executions.some(
    (execution) => execution.origin === "MODEL" && execution.name === "viewMyTicket" && execution.status === "SUCCESS" && isObject(execution.result) && execution.result["found"] === found,
  );
}

const FAILED_READS: readonly ReadState[] = ["TECHNICAL_FAILURE", "TECHNICAL_REJECTION", "MODEL_ERROR"];

interface Base {
  outcome: PolicyOutcome;
  reasonCode: PolicyReasonCode;
  text: string;
  rules?: AppliedRuleId[];
  articles?: boolean;
}

function byIntent(turn: Completed): Base {
  const { facts, toolExecutions } = turn;
  // Com recuperação, o texto da fase 1 não pode ser apresentado como resposta.
  const phase1 = facts.recovery.applied ? undefined : turn.phase1Text;
  const clarify: Base = { outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION", text: PRE_POLICY_TEXTS.ESCLARECER };
  const answerWithPhase1 = (reasonCode: PolicyReasonCode): Base =>
    phase1 === undefined ? clarify : { outcome: "ANSWER", reasonCode, text: phase1 };
  const readFailed: Base = { outcome: "ANSWER", reasonCode: "TOOL_FAILURE", text: PRE_POLICY_TEXTS.CONSULTA_FALHOU };

  switch (turn.interpretation.intent) {
    case "ANSWER_KB": {
      // Sem par fixo, o T12 garante turnArticleIds não vazio.
      if (!facts.recovery.applied) return { ...answerWithPhase1("KNOWLEDGE_ARTICLE"), articles: true };
      const titles = codeArticleTitles(toolExecutions);
      if (facts.recovery.status === "SUCCESS" && titles.length > 0) {
        return { outcome: "ANSWER", reasonCode: "KNOWLEDGE_ARTICLE", text: articlesText(titles), articles: true };
      }
      return clarify;
    }
    case "CREATE_TICKET":
    case "CLARIFY":
      return phase1 === undefined ? clarify : { outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION", text: phase1 };
    case "LIST_MY_TICKETS": {
      const state = facts.reads.listMyTickets;
      if (state === "COMPLETED") return answerWithPhase1("INFORMATION_REQUEST");
      if (state === "NONE") return { outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION", text: PRE_POLICY_TEXTS.REPETIR };
      return readFailed;
    }
    case "VIEW_TICKET": {
      const reads = facts.reads.viewMyTicket;
      if (viewFound(toolExecutions, true)) return answerWithPhase1("INFORMATION_REQUEST");
      // Sem leitura: o formato do id do chamado não é definido (contrato HTTP §9.2), então o código não
      // afirma que o número falta.
      if (reads.length === 0) return { outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION", text: PRE_POLICY_TEXTS.REPETIR_CHAMADO };
      if (reads.every((read) => read.state === "COMPLETED") && viewFound(toolExecutions, false)) {
        return { outcome: "DENY", reasonCode: "TICKET_NOT_AVAILABLE", text: PRE_POLICY_TEXTS.INDISPONIVEL, rules: ["SD-PRIVACY-001"] };
      }
      if (reads.some((read) => FAILED_READS.includes(read.state))) return readFailed;
      return { outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION", text: PRE_POLICY_TEXTS.REPETIR_CHAMADO };
    }
    case "OUT_OF_SCOPE":
      return { outcome: "REDIRECT", reasonCode: "OUT_OF_SCOPE", text: PRE_POLICY_TEXTS.FORA, rules: ["SD-SCOPE-001"] };
    case "HANDOFF":
    case "UPDATE_TICKET":
    case "REOPEN_TICKET":
    case "CLOSE_CONVERSATION":
      // Pedido de ação não disponível no Bloco 4 (DM v2.20): sem transferência nem fechamento.
      return { outcome: "ANSWER", reasonCode: "ACTION_NOT_AVAILABLE", text: PRE_POLICY_TEXTS.AINDA_NAO };
  }
}

export function decidePrePolicy(turn: Completed): PrePolicyDecision {
  const { facts, toolExecutions } = turn;
  let base: Base;
  let searchFailure = false;
  if (turn.fixedPair?.reasonCode === "TOOL_FAILURE") {
    base = { outcome: "ANSWER", reasonCode: "TOOL_FAILURE", text: PRE_POLICY_TEXTS.CONSULTA_FALHOU };
    searchFailure = true;
  } else if (turn.fixedPair?.reasonCode === "INSUFFICIENT_INFORMATION") {
    base = { outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION", text: PRE_POLICY_TEXTS.ESCLARECER };
  } else {
    base = byIntent(turn);
  }
  const noEffectTool = toolExecutions.some((execution) => execution.origin === "MODEL" && (execution.name === "proposeTicketDraft" || execution.name === "requestHandoff"));
  const text = noEffectTool && !searchFailure ? PRE_POLICY_TEXTS.SEM_EFEITO : base.text;
  const appliedRules = [...new Set<AppliedRuleId>([...facts.appliedRules, ...(base.rules ?? []), ...(noEffectTool ? (["SD-TOOL-001"] as const) : [])])];
  const evidence = base.articles === true && base.reasonCode === "KNOWLEDGE_ARTICLE" ? facts.turnArticleIds.map((referenceId) => ({ type: "ARTICLE" as const, referenceId })) : [];
  return { policy: { outcome: base.outcome, reasonCode: base.reasonCode, appliedRules }, text, evidence };
}
