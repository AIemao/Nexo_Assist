import type { InteractionContext } from "../../domain/conversation";
import type { ArticleRepository } from "../knowledge/articles";
import type { ConversationText } from "../knowledge/operating-system";
import { executeSearchArticles, type SearchArticlesOutcome } from "../knowledge/search-articles";
import { errorTypeOf, type ErrorLogger } from "../observability/error-log";
import type { EmployeeActor } from "../ticket-service/client";
import type { PhaseAgents } from "./agent";
import { checkCondition2, type Condition2RuleId, type UnverifiedEntity } from "./condition2";
import { parsePhase2, type Phase2ParseFailure } from "./interpretation-parse";
import { generatePhase1, generatePhase2, toMessages, type HistoryTurn, type Interpretation, type PhaseGeneration } from "./phases";
import {
  asJson,
  sortKeysDeep,
  ToolInstrumentationError,
  type Clock,
  type ToolDiagnostics,
  type ToolExecution,
  type ToolInstrumentationReason,
} from "./tool-executions";
import { AGENT_TOOL_NAMES } from "./tools";
import { readsOf, searchStateOf, turnArticleIdsOf, type SearchState, type TurnReads } from "./turn-facts";
import { fire, type GuardContext, type TransitionId, type TurnEvent, type TurnState } from "./turn-machine";

// Turno do agent em memória (F7b): fase 1, fase 2 preliminar, recuperação da busca da AF D25, segunda
// fase 2, condição 2 do ADR-009 e classificação das falhas. Sem persistência, sem política além dos
// pares fixos (PW-11 e P-G) e sem textos: a F7c persiste e a F8 decide os demais pares e os textos.

// Um sinal de 180 s por turno, compartilhado pelas fases e pela busca CODE (tag spike-adr-009,
// v4/src/run.ts:197-198; ADR-009, "180 s por turno").
export const TURN_TIMEOUT_MS = 180_000;

export type TurnPhase = "PHASE1" | "PRELIMINARY" | "RECOVERY";
export type Phase2Kind = "PRELIMINARY" | "RECOVERY";

export type TurnFailure =
  | { class: "INTERPRETATION_NOT_JSON"; phase2: Phase2Kind; detail: "EMPTY" | "INVALID_JSON" | "LENGTH" }
  | { class: "INTERPRETATION_SCHEMA"; phase2: Phase2Kind }
  | { class: "PROVIDER_UNAVAILABLE"; phase: TurnPhase; status?: number }
  | { class: "PROVIDER_REJECTED"; phase: TurnPhase; status: number }
  | { class: "TURN_TIMEOUT" | "TURN_CANCELLED"; phase: TurnPhase }
  | { class: "FRAMEWORK_ERROR"; phase: TurnPhase; errorType: string }
  | { class: "ORCHESTRATION_ERROR"; step: "RECOVERY"; errorType: string }
  | { class: "INSTRUMENTATION"; reason: ToolInstrumentationReason };

export type Recovery =
  | { applied: false }
  // Com recuperação, o texto da fase 1 foi gerado sem os artigos recuperados e não pode ser tratado
  // como resposta fundamentada neles (dependência registrada para a F8).
  | { applied: true; status: "SUCCESS"; articleIds: string[]; phase1TextGroundedOnRecovery: false }
  | { applied: true; status: "FAILED"; phase1TextGroundedOnRecovery: false };

export type AppliedRuleId = "SD-SEARCH-001" | "SD-KB-002" | Condition2RuleId;

export type FixedPair = { outcome: "ANSWER"; reasonCode: "TOOL_FAILURE" } | { outcome: "ASK"; reasonCode: "INSUFFICIENT_INFORMATION" };

export interface TurnFacts {
  search: SearchState;
  recovery: Recovery;
  reads: TurnReads;
  turnArticleIds: string[];
  // T12: ANSWER_KB sem artigo como evidência no turno (SD-KB-002).
  evidenceViolation: boolean;
  condition2: {
    violations: Condition2RuleId[];
    // SD-INTERP-002 só para operatingSystem (decisão do autor, 2026-11-29).
    coverage: "PARTIAL";
    unverifiedEntities: UnverifiedEntity[];
  };
  appliedRules: AppliedRuleId[];
}

export type TurnOutcome =
  | {
      kind: "COMPLETED";
      // Validada (JSON.parse e Zod); I2 se a recuperação teve sucesso.
      interpretation: Interpretation;
      phase1Text: string;
      // MODEL e CODE, na forma do DM §3.12.
      toolExecutions: ToolExecution[];
      // Mesmo índice de toolExecutions; só em memória.
      toolDiagnostics: ToolDiagnostics[];
      facts: TurnFacts;
      fixedPair?: FixedPair;
      transitions: TransitionId[];
    }
  | {
      kind: "FAILED";
      failure: TurnFailure;
      // Para diagnóstico em memória; a F7c não leva ao histórico (limitação da PW-21).
      diagnostics: { toolExecutions: ToolExecution[] | null; toolDiagnostics: ToolDiagnostics[] | null; persistable: false };
      transitions: TransitionId[];
    };

export interface TurnInput {
  history: readonly HistoryTurn[];
  // Texto original da mensagem do funcionário no turno atual (também a consulta da busca CODE).
  input: string;
  // Mensagens persistidas da conversa, inclusive a atual (sistema operacional da busca e da SD-INTERP-002).
  persistedMessages: readonly ConversationText[];
  actor: EmployeeActor;
  // Contexto da conversa no início do turno (AF §3), lido pela F7c do Conversation.
  interactionContext: InteractionContext;
  // Cancelamento externo (F7c), combinado com o prazo do turno.
  signal?: AbortSignal;
}

export interface TurnDeps {
  agents: PhaseAgents;
  articles: ArticleRepository;
  logError: ErrorLogger;
  clock?: Clock;
  // Prazo do turno; injetável nos testes.
  deadline?: () => AbortSignal;
}

type Loose = Record<string, unknown>;
const loose = (value: unknown): Loose => (typeof value === "object" && value !== null ? (value as Loose) : {});

// Erro do provider pelo nome (AI_APICallError do provider compatível com OpenAI empacotado no Mastra).
function classifyThrown(error: unknown, phase: TurnPhase): TurnFailure {
  const e = loose(error);
  if (e["name"] === "AI_APICallError") {
    const status = typeof e["statusCode"] === "number" ? e["statusCode"] : undefined;
    if (status !== undefined && status >= 400 && status < 500) return { class: "PROVIDER_REJECTED", phase, status };
    return { class: "PROVIDER_UNAVAILABLE", phase, ...(status === undefined ? {} : { status }) };
  }
  return { class: "FRAMEWORK_ERROR", phase, errorType: errorTypeOf(error) };
}

// Tipo para o registro: o nome estável do erro do provider (o construtor empacotado tem nome gerado,
// como APICallError$2); nos demais, o construtor (errorTypeOf).
const logTypeOf = (error: unknown): string => (loose(error)["name"] === "AI_APICallError" ? "AI_APICallError" : errorTypeOf(error));

const isInstrumentationError = (error: unknown): error is ToolInstrumentationError => error instanceof ToolInstrumentationError;

// Registro técnico da falha do turno: só literais do código e o tipo do erro, nunca conteúdo.
function logFailure(logError: ErrorLogger, failure: TurnFailure, errorType?: string): void {
  const record = {
    context: "agent" as const,
    errorType: errorType ?? ("errorType" in failure ? failure.errorType : failure.class),
    failureClass: failure.class,
    ...("detail" in failure ? { subcase: failure.detail } : {}),
    ...("reason" in failure ? { subcase: failure.reason } : {}),
    ...("phase" in failure ? { phase: failure.phase } : {}),
    ...("phase2" in failure ? { phase: failure.phase2 } : {}),
    ...("step" in failure ? { step: failure.step } : {}),
    ...("status" in failure && failure.status !== undefined ? { status: failure.status } : {}),
  };
  try {
    logError(record);
  } catch {
    // O registro não muda o resultado do turno.
  }
}

type PhaseResult = { ok: true; generation: PhaseGeneration } | { ok: false; failure: TurnFailure; errorType?: string };

export async function runTurn(input: TurnInput, deps: TurnDeps): Promise<TurnOutcome> {
  const clock = deps.clock ?? (() => performance.now());
  const deadline = (deps.deadline ?? (() => AbortSignal.timeout(TURN_TIMEOUT_MS)))();
  const signal = input.signal === undefined ? deadline : AbortSignal.any([deadline, input.signal]);
  const transitions: TransitionId[] = [];
  let state: TurnState = "FASE1";
  // Estado atual lido por função: advance() o muda dentro de closures.
  const current = (): TurnState => state;
  const guard: GuardContext = { search: "NONE", g1: input.interactionContext.flow === "NONE" && input.interactionContext.stage === "IDLE", evidenceViolation: false, condition2Violations: 0 };
  const advance = (event: TurnEvent) => {
    const fired = fire(state, event, guard);
    transitions.push(...fired.map((transition) => transition.id));
    state = fired[0]?.to ?? state;
  };

  let executions: ToolExecution[] | null = null;
  let diagnostics: ToolDiagnostics[] | null = null;
  const failed = (event: "TURN_FAILED" | "PHASE2_STRUCTURAL" | "ORCHESTRATION_FAILED", failure: TurnFailure, errorType?: string): TurnOutcome => {
    advance(event);
    logFailure(deps.logError, failure, errorType);
    return { kind: "FAILED", failure, diagnostics: { toolExecutions: executions, toolDiagnostics: diagnostics, persistable: false }, transitions };
  };
  const cancelled = (phase: TurnPhase): TurnFailure => ({ class: deadline.aborted ? "TURN_TIMEOUT" : "TURN_CANCELLED", phase });

  // Uma geração com a classificação do cancelamento, da exceção e do erro no resultado.
  const generation = async (phase: TurnPhase, run: () => Promise<PhaseGeneration>): Promise<PhaseResult> => {
    if (signal.aborted) return { ok: false, failure: cancelled(phase) };
    try {
      const result = await run();
      if (result.finishReason === "aborted" || signal.aborted) return { ok: false, failure: cancelled(phase) };
      if (result.error !== undefined && result.error !== null) return { ok: false, failure: classifyThrown(result.error, phase), errorType: logTypeOf(result.error) };
      return { ok: true, generation: result };
    } catch (error) {
      if (signal.aborted) return { ok: false, failure: cancelled(phase) };
      return { ok: false, failure: classifyThrown(error, phase), errorType: logTypeOf(error) };
    }
  };

  const messages = toMessages(input.history, input.input);

  // --- FASE1.
  let recorder: Awaited<ReturnType<typeof generatePhase1>>["recorder"] | undefined;
  const phase1 = await generation("PHASE1", async () => {
    const generated = await generatePhase1({
      agent: deps.agents.phase1,
      messages,
      turn: { actor: input.actor, messages: input.persistedMessages, currentEmployeeText: input.input },
      toolNames: AGENT_TOOL_NAMES,
      clock,
      signal,
    });
    recorder = generated.recorder;
    return generated.generation;
  });
  if (!phase1.ok) return failed("TURN_FAILED", phase1.failure, phase1.errorType);
  try {
    // Nunca depois de cancelamento: a geração cancelada já saiu acima.
    const recorded = recorder?.finish(phase1.generation.steps) ?? { executions: [], diagnostics: [] };
    executions = recorded.executions;
    diagnostics = recorded.diagnostics;
  } catch (error) {
    if (isInstrumentationError(error)) return failed("TURN_FAILED", { class: "INSTRUMENTATION", reason: error.reason }, "ToolInstrumentationError");
    return failed("TURN_FAILED", { class: "FRAMEWORK_ERROR", phase: "PHASE1", errorType: errorTypeOf(error) });
  }
  guard.search = searchStateOf(executions);
  const reads = readsOf(executions, diagnostics);
  advance("PHASE1_DONE");

  // --- FASE2_PRELIMINAR.
  const preliminary = await generation("PRELIMINARY", () =>
    generatePhase2({ agent: deps.agents.phase2, messages, phase1ResponseMessages: phase1.generation.responseMessages, signal }),
  );
  if (!preliminary.ok) return failed("TURN_FAILED", preliminary.failure, preliminary.errorType);
  const parsed = parsePhase2(preliminary.generation.text, preliminary.generation.finishReason);
  if (!parsed.ok) return failed("PHASE2_STRUCTURAL", structural(parsed.failure, "PRELIMINARY"));
  let interpretation = parsed.interpretation;
  guard.intent = interpretation.intent;
  advance("PHASE2_VALID");

  let recovery: Recovery = { applied: false };
  if (current() === "RECUPERACAO") {
    // --- RECUPERACAO: a busca CODE com a mensagem atual (decisão do autor, 2026-11-29).
    if (signal.aborted) return failed("TURN_FAILED", cancelled("RECOVERY"));
    let codeOutcome: SearchArticlesOutcome | { status: "THROWN" };
    let codePair: unknown[];
    try {
      const query = input.input;
      const startedAt = clock();
      // Limite de captura da busca CODE: exatamente esta chamada. O que ela devolve FAILED ou lança é a
      // falha técnica da busca (T8, P-G), como no caminho MODEL.
      try {
        codeOutcome = executeSearchArticles({ query }, { messages: input.persistedMessages }, { articles: deps.articles, logError: deps.logError });
      } catch (error) {
        try {
          deps.logError({ context: "knowledge", errorType: errorTypeOf(error) });
        } catch {
          // O resultado continua a falha técnica da busca.
        }
        codeOutcome = { status: "THROWN" };
      }
      const durationMs = Math.max(0, Math.round(clock() - startedAt));
      const sequence = executions.length;
      const base = { sequence, stepIndex: phase1.generation.steps, name: "searchArticles", durationMs, origin: "CODE" as const, args: { query } };
      if (codeOutcome.status === "SUCCESS") {
        // result: o que vai ao modelo na segunda fase 2, com as chaves na ordem em que o Mastra envia.
        const result = sortKeysDeep(asJson(codeOutcome.result));
        executions = [...executions, { ...base, status: "SUCCESS", result }];
        // SD-KB-001 (F8a-1): os rejeitados pelo filtro, só no diagnóstico em memória.
        const rejected = codeOutcome.meta.rejectedByApplicability;
        diagnostics = [...(diagnostics ?? []), rejected.length > 0 ? { rejectedByApplicability: [...rejected] } : {}];
        const toolCallId = `code-${sequence}`;
        codePair = [
          { role: "assistant", content: [{ type: "tool-call", toolCallId, toolName: "searchArticles", input: { query } }] },
          { role: "tool", content: [{ type: "tool-result", toolCallId, toolName: "searchArticles", output: { type: "json", value: codeOutcome.result } }] },
        ];
        recovery = { applied: true, status: "SUCCESS", articleIds: turnArticleIdsOf([executions[sequence] as ToolExecution]), phase1TextGroundedOnRecovery: false };
      } else {
        // Sem result: nada chegou ao modelo (não há segunda fase 2).
        executions = [...executions, { ...base, status: "FAILED" }];
        diagnostics = [...(diagnostics ?? []), { failureKind: "TECHNICAL", detail: codeOutcome.status === "THROWN" ? "EXECUTE_EXCEPTION" : "OUTCOME_FAILED" }];
        codePair = [];
        recovery = { applied: true, status: "FAILED", phase1TextGroundedOnRecovery: false };
      }
    } catch (error) {
      return failed("ORCHESTRATION_FAILED", { class: "ORCHESTRATION_ERROR", step: "RECOVERY", errorType: errorTypeOf(error) });
    }
    if (recovery.status === "FAILED") {
      advance("CODE_SEARCH_FAILED");
    } else {
      advance("CODE_SEARCH_SUCCESS");
      // --- FASE2_RECUPERACAO.
      const second = await generation("RECOVERY", () =>
        generatePhase2({ agent: deps.agents.phase2, messages, phase1ResponseMessages: phase1.generation.responseMessages, appended: codePair, signal }),
      );
      if (!second.ok) return failed("TURN_FAILED", second.failure, second.errorType);
      const reparsed = parsePhase2(second.generation.text, second.generation.finishReason);
      if (!reparsed.ok) return failed("PHASE2_STRUCTURAL", structural(reparsed.failure, "RECOVERY"));
      interpretation = reparsed.interpretation;
      guard.intent = interpretation.intent;
      advance("PHASE2_VALID");
    }
  }

  // --- AVALIACAO: todas as checagens rodam; a P-G só escolhe o par fixo.
  const turnArticleIds = turnArticleIdsOf(executions);
  const evidenceViolation = interpretation.intent === "ANSWER_KB" && turnArticleIds.length === 0;
  const condition2 = checkCondition2(interpretation, input.persistedMessages);
  guard.evidenceViolation = evidenceViolation;
  guard.condition2Violations = condition2.violations.length;
  advance("EVALUATED");
  const searchFailed = guard.search === "FAILED" || (recovery.applied && recovery.status === "FAILED");
  const appliedRules: AppliedRuleId[] = [
    ...(recovery.applied ? (["SD-SEARCH-001"] as const) : []),
    ...(evidenceViolation ? (["SD-KB-002"] as const) : []),
    ...condition2.violations,
  ];
  const fixedPair: FixedPair | undefined = searchFailed
    ? { outcome: "ANSWER", reasonCode: "TOOL_FAILURE" }
    : evidenceViolation || condition2.violations.length > 0
      ? { outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION" }
      : undefined;
  return {
    kind: "COMPLETED",
    interpretation,
    phase1Text: phase1.generation.text,
    toolExecutions: executions,
    toolDiagnostics: diagnostics ?? [],
    facts: {
      search: guard.search,
      recovery,
      reads,
      turnArticleIds,
      evidenceViolation,
      condition2: { violations: condition2.violations, coverage: "PARTIAL", unverifiedEntities: condition2.unverifiedEntities },
      appliedRules,
    },
    ...(fixedPair === undefined ? {} : { fixedPair }),
    transitions,
  };
}

function structural(failure: Phase2ParseFailure, phase2: Phase2Kind): TurnFailure {
  return failure.class === "INTERPRETATION_NOT_JSON" ? { class: failure.class, phase2, detail: failure.detail } : { class: failure.class, phase2 };
}
