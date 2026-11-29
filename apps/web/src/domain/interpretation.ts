// Catálogos da interpretação do turno (DM v2.19 §3.12, DecisionRecord.interpretation). Valores e ordem
// dos tipos do DM e do response_format da fase 2 na referência da V4 (test/baseline/v4/projection.json).
// Sem Prisma nesta fatia: a persistência e o teste de tipo com o enum entram na F7c, com o DecisionRecord.

// DM §3.12, `type Intent`.
export const INTENTS = [
  "ANSWER_KB",
  "LIST_MY_TICKETS",
  "VIEW_TICKET",
  "CREATE_TICKET",
  "UPDATE_TICKET",
  "REOPEN_TICKET",
  "HANDOFF",
  "CLOSE_CONVERSATION",
  "OUT_OF_SCOPE",
  "CLARIFY",
] as const;
export type Intent = (typeof INTENTS)[number];

// DM §3.12, `interpretation.confidence`: sinal auxiliar, não probabilidade.
export const CONFIDENCES = ["LOW", "MEDIUM", "HIGH"] as const;
export type Confidence = (typeof CONFIDENCES)[number];
