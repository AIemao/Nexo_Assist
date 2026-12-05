import type { TicketStatus } from "@nexo/contracts";

// Rótulos de status dos chamados para a interface (F8b). Iguais aos TICKET_STATUS_LABELS do servidor
// (src/server/conversation/policy-texts.ts, nexo-policy-texts-v1), que o cliente não pode importar
// (ADR-013, fronteira do servidor); um teste confere a igualdade.
export const TICKET_STATUS_LABELS_CLIENT = {
  WAITING_ANALYST: "aguardando analista",
  APPROVED: "aprovado",
  RESOLVED: "resolvido",
} as const satisfies Record<TicketStatus, string>;
