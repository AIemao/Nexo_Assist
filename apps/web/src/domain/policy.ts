// Catálogos da política (DM §3.12 e §3.15; v2.20). Valores e ordem dos tipos do DM. Não estão no
// @nexo/contracts: só o web os usa. Validados por Zod no documento policy do DecisionRecord.

// DM §3.12, `type PolicyOutcome`.
export const POLICY_OUTCOMES = ["ANSWER", "ASK", "PROPOSE_ACTION", "HANDOFF", "DENY", "REDIRECT", "REQUEST_RESOLUTION_CONFIRMATION"] as const;
export type PolicyOutcome = (typeof POLICY_OUTCOMES)[number];

// DM §3.15, `type PolicyReasonCode`. ACTION_NOT_AVAILABLE entrou na v2.20 (F7c).
export const POLICY_REASON_CODES = [
  "USER_REQUESTED_HANDOFF",
  "CRITICAL_IMPACT",
  "OVERDUE_TICKET",
  "LOW_CONFIDENCE",
  "TOOL_FAILURE",
  "OUT_OF_SCOPE",
  "INSUFFICIENT_INFORMATION",
  "USER_CONFIRMED_RESOLUTION",
  "KNOWLEDGE_ARTICLE",
  "INFORMATION_REQUEST",
  "TICKET_NOT_AVAILABLE",
  "ACTION_NOT_AVAILABLE",
] as const;
export type PolicyReasonCode = (typeof POLICY_REASON_CODES)[number];

// DM §3.15, pares do Bloco 4 (L5 parcial; v2.19 e v2.20). Nenhum outro par é gravado no Bloco 4.
export const BLOCK4_POLICY_PAIRS = [
  ["ANSWER", "KNOWLEDGE_ARTICLE"],
  ["ANSWER", "INFORMATION_REQUEST"],
  ["ASK", "INSUFFICIENT_INFORMATION"],
  ["DENY", "TICKET_NOT_AVAILABLE"],
  ["REDIRECT", "OUT_OF_SCOPE"],
  ["ANSWER", "TOOL_FAILURE"],
  ["ANSWER", "ACTION_NOT_AVAILABLE"],
] as const satisfies readonly (readonly [PolicyOutcome, PolicyReasonCode])[];

export const isBlock4Pair = (outcome: PolicyOutcome, reasonCode: PolicyReasonCode): boolean =>
  BLOCK4_POLICY_PAIRS.some(([o, r]) => o === outcome && r === reasonCode);

// DM §3.15, catálogo de appliedRules (nove IDs iniciais, v2.19; SD-TICKET-001 na v2.21, F8a-1).
export const APPLIED_RULE_IDS = [
  "SD-KB-001",
  "SD-KB-002",
  "SD-SEARCH-001",
  "SD-PRIVACY-001",
  "SD-SCOPE-001",
  "SD-INTERP-001",
  "SD-INTERP-002",
  "SD-INTERP-003",
  "SD-TOOL-001",
  "SD-TICKET-001",
] as const;
export type AppliedRuleId = (typeof APPLIED_RULE_IDS)[number];

// DM §3.12, DecisionRecord.evidence[].type.
export const EVIDENCE_TYPES = ["ARTICLE", "TICKET", "BUSINESS_RULE"] as const;
export type EvidenceType = (typeof EVIDENCE_TYPES)[number];
