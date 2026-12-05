// Estado do anexo TICKET_SELECTOR na interface (F8b; DM §3.8; ADR-013, nota de 2026-12-05): leitura sob
// demanda da rota GET /api/ticket-selectors/{refId}, uma vez por montagem. Função pura; o componente só
// observa a visibilidade (IntersectionObserver) e faz o fetch quando o estado entra em LOADING. A lista
// é só informativa: nenhuma escolha pela interface (Bloco 6).
import { TICKET_STATUSES, type TicketStatus } from "@nexo/contracts";
import { CHAT_TEXTS } from "./chat-texts";

export interface SelectorTicket {
  id: string;
  title: string;
  status: TicketStatus;
  isOverdue: boolean | null;
}

export type SelectorState =
  // Ainda fora da área visível: nenhuma requisição.
  | { kind: "DEFERRED" }
  | { kind: "LOADING" }
  | { kind: "LIST"; tickets: SelectorTicket[] }
  | { kind: "ERROR"; message: string }
  // 401: o componente redireciona ao login.
  | { kind: "REDIRECTING" };

export type SelectorEvent =
  // Visível (IntersectionObserver) ou navegador sem IntersectionObserver.
  | { type: "VISIBLE" }
  | { type: "RESPONSE"; status: number; body: unknown }
  | { type: "NETWORK_FAILURE" };

export const initialSelectorState: SelectorState = { kind: "DEFERRED" };

type Loose = Record<string, unknown>;
const isObject = (value: unknown): value is Loose => typeof value === "object" && value !== null && !Array.isArray(value);
const isTicketStatus = (value: unknown): value is TicketStatus => typeof value === "string" && (TICKET_STATUSES as readonly string[]).includes(value);

// Corpo 200 da rota: { tickets: [...] } com os campos do resumo do contrato §8.2; só os usados aqui.
function ticketsOf(body: unknown): SelectorTicket[] | undefined {
  const tickets = isObject(body) ? body["tickets"] : undefined;
  if (!Array.isArray(tickets)) return undefined;
  const parsed: SelectorTicket[] = [];
  for (const ticket of tickets) {
    if (!isObject(ticket) || typeof ticket["id"] !== "string" || typeof ticket["title"] !== "string" || !isTicketStatus(ticket["status"])) return undefined;
    const isOverdue = ticket["isOverdue"];
    if (isOverdue !== true && isOverdue !== false && isOverdue !== null) return undefined;
    parsed.push({ id: ticket["id"], title: ticket["title"], status: ticket["status"], isOverdue });
  }
  return parsed;
}

export function selectorReducer(state: SelectorState, event: SelectorEvent): SelectorState {
  switch (event.type) {
    case "VISIBLE":
      // Só sai de DEFERRED: depois de carregado (ou durante o carregamento), nunca busca de novo.
      return state.kind === "DEFERRED" ? { kind: "LOADING" } : state;
    case "RESPONSE": {
      if (state.kind !== "LOADING") return state;
      if (event.status === 200) {
        const tickets = ticketsOf(event.body);
        return tickets === undefined ? { kind: "ERROR", message: CHAT_TEXTS.selectorUnreadable } : { kind: "LIST", tickets };
      }
      if (event.status === 401) return { kind: "REDIRECTING" };
      // 404, 500, 503 (e qualquer outro): o { message } recebido, como veio.
      const message = isObject(event.body) && typeof event.body["message"] === "string" && event.body["message"] !== "" ? event.body["message"] : CHAT_TEXTS.selectorUnreadable;
      return { kind: "ERROR", message };
    }
    case "NETWORK_FAILURE":
      return state.kind === "LOADING" ? { kind: "ERROR", message: CHAT_TEXTS.selectorNetwork } : state;
  }
}
