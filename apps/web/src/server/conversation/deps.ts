import { createPhaseAgents } from "../agent/agent";
import { createAgentTools } from "../agent/tools";
import { runTurn, type TurnDeps } from "../agent/turn";
import { requireConfig } from "../config";
import { bundledArticleRepository } from "../knowledge/articles";
import { logError } from "../observability/error-log";
import { getUnitOfWork } from "../persistence/database";
import { systemClock, uuidGenerator } from "../runtime";
import { createTicketServiceClient } from "../ticket-service/client";
import { inFlightByEmployee } from "./in-flight";
import type { PostMessageDeps } from "./post-message";
import type { TicketSelectorDeps } from "./ticket-selector";

// Dependências de produção da rota POST /api/messages. Os Agents e as tools são criados uma vez por
// processo; construir não chama o modelo nem o ticket-service.
let turnDeps: TurnDeps | undefined;

function productionTurnDeps(): TurnDeps {
  if (turnDeps === undefined) {
    const config = requireConfig();
    const tools = createAgentTools({
      articles: bundledArticleRepository,
      ticketService: createTicketServiceClient({ baseUrl: config.ticketServiceUrl }),
      logError,
    });
    turnDeps = { agents: createPhaseAgents(config.ollamaBaseUrl, tools), articles: bundledArticleRepository, logError };
  }
  return turnDeps;
}

export function productionPostMessageDeps(): PostMessageDeps {
  return {
    unitOfWork: getUnitOfWork(),
    clock: systemClock,
    ids: uuidGenerator,
    logError,
    inFlight: inFlightByEmployee,
    runTurn: (input) => runTurn(input, productionTurnDeps()),
  };
}

// Dependências de produção da rota GET /api/ticket-selectors/{refId} (F8a-2). Construir não chama o
// ticket-service.
let selectorTicketService: TicketSelectorDeps["ticketService"] | undefined;

export function productionTicketSelectorDeps(): TicketSelectorDeps {
  selectorTicketService ??= createTicketServiceClient({ baseUrl: requireConfig().ticketServiceUrl });
  return { unitOfWork: getUnitOfWork(), clock: systemClock, ticketService: selectorTicketService, logError };
}
