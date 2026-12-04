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
