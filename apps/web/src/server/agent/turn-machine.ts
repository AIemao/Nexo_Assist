import type { Intent } from "../../domain/interpretation";
import type { SearchState } from "./turn-facts";

// Máquina de estados do turno (AF D25 e notas de 2026-11-22; plano PW-11; decisões do autor,
// 2026-11-29), como tabela explícita de transições. O orquestrador (turn.ts) só avança por fire(), e o
// caminho percorrido (transitions) vai na saída do turno. Cada transição tem teste próprio
// (agent-turn.test.ts).

export type TurnState =
  | "FASE1"
  | "FASE2_PRELIMINAR"
  | "RECUPERACAO"
  | "FASE2_RECUPERACAO"
  | "AVALIACAO"
  | "CONCLUIDO"
  | "FALHA"
  | "FALHA_ESTRUTURAL";

export type TurnEvent =
  | "PHASE1_DONE"
  | "TURN_FAILED"
  | "PHASE2_STRUCTURAL"
  | "PHASE2_VALID"
  | "CODE_SEARCH_SUCCESS"
  | "CODE_SEARCH_FAILED"
  | "ORCHESTRATION_FAILED"
  | "EVALUATED";

export type TransitionId = "T1" | "T2" | "T3" | "T4" | "T5" | "T6" | "T7" | "T8" | "T8b" | "T9" | "T10" | "T11" | "T12" | "T13";

export interface GuardContext {
  search: SearchState;
  // G1: o turno começa sem fluxo ativo (NONE/IDLE).
  g1: boolean;
  intent?: Intent;
  evidenceViolation: boolean;
  condition2Violations: number;
}

export interface Transition {
  id: TransitionId;
  from: TurnState | "*";
  event: TurnEvent;
  to: TurnState;
  guard?: (context: GuardContext) => boolean;
  effect: string;
}

// G2: a intenção preliminar é ANSWER_KB ou CREATE_TICKET. G3: nenhuma tentativa de searchArticles.
const triggersRecovery = (c: GuardContext) => c.search === "NONE" && c.g1 && (c.intent === "ANSWER_KB" || c.intent === "CREATE_TICKET");

export const TURN_TRANSITIONS: readonly Transition[] = [
  { id: "T1", from: "FASE1", event: "PHASE1_DONE", to: "FASE2_PRELIMINAR", effect: "registro MODEL fechado; estados da busca e das leituras" },
  { id: "T2", from: "*", event: "TURN_FAILED", to: "FALHA", effect: "cancelamento, exceção ou instrumentação: falha classificada" },
  { id: "T3", from: "FASE2_PRELIMINAR", event: "PHASE2_STRUCTURAL", to: "FALHA_ESTRUTURAL", effect: "sem interpretação (JSON ou Zod)" },
  { id: "T4", from: "FASE2_PRELIMINAR", event: "PHASE2_VALID", guard: (c) => c.search === "FAILED", to: "AVALIACAO", effect: "P-G: ANSWER + TOOL_FAILURE; sem recuperação" },
  { id: "T5", from: "FASE2_PRELIMINAR", event: "PHASE2_VALID", guard: triggersRecovery, to: "RECUPERACAO", effect: "G1, G2 e G3: SD-SEARCH-001" },
  { id: "T6", from: "FASE2_PRELIMINAR", event: "PHASE2_VALID", guard: (c) => c.search !== "FAILED" && !triggersRecovery(c), to: "AVALIACAO", effect: "avaliação da interpretação preliminar" },
  { id: "T7", from: "RECUPERACAO", event: "CODE_SEARCH_SUCCESS", to: "FASE2_RECUPERACAO", effect: "item CODE no registro; par no transcript" },
  { id: "T8", from: "RECUPERACAO", event: "CODE_SEARCH_FAILED", to: "AVALIACAO", effect: "P-G; item CODE FAILED sem result; condição 2 sobre I1" },
  { id: "T8b", from: "RECUPERACAO", event: "ORCHESTRATION_FAILED", to: "FALHA", effect: "exceção fora da executeSearchArticles: ORCHESTRATION_ERROR" },
  { id: "T9", from: "FASE2_RECUPERACAO", event: "PHASE2_STRUCTURAL", to: "FALHA_ESTRUTURAL", effect: "sem interpretação na segunda fase 2" },
  { id: "T10", from: "FASE2_RECUPERACAO", event: "PHASE2_VALID", to: "AVALIACAO", effect: "I2 substitui I1" },
  { id: "T11", from: "AVALIACAO", event: "EVALUATED", guard: (c) => !c.evidenceViolation && c.condition2Violations === 0, to: "CONCLUIDO", effect: "sem violação" },
  { id: "T12", from: "AVALIACAO", event: "EVALUATED", guard: (c) => c.evidenceViolation, to: "CONCLUIDO", effect: "ANSWER_KB sem artigo como evidência: SD-KB-002" },
  { id: "T13", from: "AVALIACAO", event: "EVALUATED", guard: (c) => c.condition2Violations > 0, to: "CONCLUIDO", effect: "violação da condição 2" },
];

export class TurnTransitionError extends Error {
  constructor(from: TurnState, event: TurnEvent) {
    super(`nenhuma transição de ${from} com ${event}`);
    this.name = "TurnTransitionError";
  }
}

// Transições que disparam. Na AVALIACAO, T12 e T13 podem valer juntas (as duas entram no caminho); T11
// só sem nenhuma das duas. Nos outros estados, exatamente uma.
export function fire(from: TurnState, event: TurnEvent, context: GuardContext): Transition[] {
  const matching = TURN_TRANSITIONS.filter(
    (transition) => (transition.from === from || transition.from === "*") && transition.event === event && (transition.guard?.(context) ?? true),
  );
  if (matching.length === 0 || (from !== "AVALIACAO" && matching.length > 1)) throw new TurnTransitionError(from, event);
  return matching;
}
