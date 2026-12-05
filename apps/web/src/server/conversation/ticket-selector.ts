import { errorTypeOf, type ErrorLogger } from "../observability/error-log";
import { DatabaseUnavailableError, type UnitOfWork } from "../persistence/unit-of-work";
import type { Clock } from "../runtime";
import { readSessionCookie } from "../session/cookie";
import { findValidSession } from "../session/session-service";
import type { TicketServiceClient, TicketSummary } from "../ticket-service/client";

// GET /api/ticket-selectors/{refId} (F8a-2; DM §3.8, PW-22; ADR-013, nota de 2026-12-05): dados atuais
// dos chamados do anexo TICKET_SELECTOR. Ordem:
// 1. sessão pelo cookie (401); a identidade vem sempre da sessão, nunca do navegador;
// 2. uma Unit of Work só de leitura: a mensagem do agent com decisionRecordId = refId e o anexo
//    TICKET_SELECTOR com esse refId; o DecisionRecord da mesma conversa; a conversa do funcionário da
//    sessão (em qualquer status); a allowlist = evidence TICKET do DecisionRecord, na ordem gravada;
// 3. a Unit of Work termina antes da chamada ao ticket-service (a transação do SQLite nunca fica aberta
//    durante a espera);
// 4. listMyTickets com o ator da sessão e o retry da PW-12, filtrada pela allowlist, na ordem dela.
// A allowlist é a única fonte dos itens: nada da listagem fora dela chega à resposta; o que deixou de
// aparecer na listagem é omitido. Nenhuma escrita: não grava VIEWED, não associa e não chama o modelo.
// Toda resposta leva Cache-Control: private, no-store; as de erro levam só { message }.

export const TICKET_SELECTOR_MESSAGES = Object.freeze({
  unauthenticated: "Sessão inválida. Entre novamente para continuar.",
  notFound: "Lista de chamados não encontrada.",
  ticketServiceUnavailable: "Não foi possível consultar seus chamados agora. Tente novamente em instantes.",
  internal: "Não foi possível carregar a lista de chamados.",
  databaseUnavailable: "Serviço temporariamente indisponível. Tente novamente em instantes.",
});

export interface TicketSelectorDeps {
  unitOfWork: UnitOfWork;
  clock: Clock;
  ticketService: Pick<TicketServiceClient, "listMyTickets">;
  logError: ErrorLogger;
}

// Contrato HTTP §8.2: só os campos do resumo, nesta ordem.
export interface TicketSelectorItem {
  id: string;
  type: string;
  title: string;
  category: string;
  priority: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string;
  currentDueAt: string;
  isOverdue: boolean | null;
}

const NO_STORE = { "Cache-Control": "private, no-store" } as const;
const json = (status: number, body: unknown): Response => Response.json(body, { status, headers: NO_STORE });
const failure = (status: number, message: string): Response => json(status, { message });

type Step = "SESSION" | "READ" | "TICKET_SERVICE";

function logged(deps: TicketSelectorDeps, step: Step, status: number, errorType: string): void {
  try {
    deps.logError({ context: "selectors", errorType, step, status });
  } catch {
    // O registro não muda a resposta.
  }
}

// Falha do banco ou erro inesperado: 503 com o banco indisponível; 500 nos demais.
function persistenceFailure(deps: TicketSelectorDeps, step: Step, error: unknown): Response {
  const unavailable = error instanceof DatabaseUnavailableError;
  const status = unavailable ? 503 : 500;
  logged(deps, step, status, errorTypeOf(error));
  return failure(status, unavailable ? TICKET_SELECTOR_MESSAGES.databaseUnavailable : TICKET_SELECTOR_MESSAGES.internal);
}

const toItem = (ticket: TicketSummary): TicketSelectorItem => ({
  id: ticket.id,
  type: ticket.type,
  title: ticket.title,
  category: ticket.category,
  priority: ticket.priority,
  status: ticket.status,
  createdAt: ticket.createdAt,
  updatedAt: ticket.updatedAt,
  ...(ticket.resolvedAt === undefined ? {} : { resolvedAt: ticket.resolvedAt }),
  currentDueAt: ticket.currentDueAt,
  isOverdue: ticket.isOverdue,
});

type Lookup = { kind: "NOT_FOUND" } | { kind: "NO_EVIDENCE" } | { kind: "FOUND"; allowlist: string[] };

export async function handleTicketSelector(request: Request, refId: string, deps: TicketSelectorDeps): Promise<Response> {
  // 1. Sessão.
  const token = readSessionCookie(request.headers.get("cookie"));
  let employeeId: string | undefined;
  if (token !== undefined) {
    try {
      employeeId = (await findValidSession(deps.unitOfWork, token, deps.clock))?.employeeId;
    } catch (error) {
      return persistenceFailure(deps, "SESSION", error);
    }
  }
  if (employeeId === undefined) return failure(401, TICKET_SELECTOR_MESSAGES.unauthenticated);
  const owner = employeeId;

  // 2 e 3. Unit of Work só de leitura, encerrada antes do ticket-service.
  let lookup: Lookup;
  try {
    lookup = await deps.unitOfWork.execute(async ({ messages, decisionRecords, conversations }): Promise<Lookup> => {
      const message = await messages.findByDecisionRecordId(refId);
      if (message === undefined || message.author.type !== "AGENT" || !message.attachments.some((attachment) => attachment.kind === "TICKET_SELECTOR" && attachment.refId === refId)) {
        return { kind: "NOT_FOUND" };
      }
      const [record] = await decisionRecords.findByIds([refId]);
      if (record === undefined || record.conversationId !== message.conversationId) return { kind: "NOT_FOUND" };
      const conversation = await conversations.findById(message.conversationId);
      if (conversation === undefined || conversation.ownerEmployeeId !== owner) return { kind: "NOT_FOUND" };
      const allowlist = [...new Set(record.evidence.filter((evidence) => evidence.type === "TICKET").map((evidence) => evidence.referenceId))];
      return allowlist.length === 0 ? { kind: "NO_EVIDENCE" } : { kind: "FOUND", allowlist };
    });
  } catch (error) {
    return persistenceFailure(deps, "READ", error);
  }
  // 404 idêntico em todos os casos, sem eco do refId e sem chamar o ticket-service.
  if (lookup.kind === "NOT_FOUND") return failure(404, TICKET_SELECTOR_MESSAGES.notFound);
  if (lookup.kind === "NO_EVIDENCE") {
    // Seletor sem evidence TICKET: inconsistência interna, sem buscar nenhuma listagem.
    logged(deps, "READ", 500, "SelectorWithoutTicketEvidence");
    return failure(500, TICKET_SELECTOR_MESSAGES.internal);
  }

  // 4. Dados atuais, com o ator da sessão.
  let listing: Awaited<ReturnType<TicketSelectorDeps["ticketService"]["listMyTickets"]>>;
  try {
    listing = await deps.ticketService.listMyTickets({ employeeId: owner });
  } catch (error) {
    logged(deps, "TICKET_SERVICE", 500, errorTypeOf(error));
    return failure(500, TICKET_SELECTOR_MESSAGES.internal);
  }
  if (listing.kind === "unavailable") {
    logged(deps, "TICKET_SERVICE", 503, "TicketServiceUnavailable");
    return failure(503, TICKET_SELECTOR_MESSAGES.ticketServiceUnavailable);
  }
  if (listing.kind === "rejected") {
    logged(deps, "TICKET_SERVICE", 500, "TicketServiceRejected");
    return failure(500, TICKET_SELECTOR_MESSAGES.internal);
  }
  const byId = new Map(listing.tickets.map((ticket) => [ticket.id, ticket]));
  const tickets = lookup.allowlist.flatMap((id) => {
    const ticket = byId.get(id);
    return ticket === undefined ? [] : [toItem(ticket)];
  });
  return json(200, { tickets });
}
