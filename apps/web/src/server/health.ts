import { TICKET_TYPES } from "@nexo/contracts";
import { createPhaseAgents } from "./agent/agent";
import { createAgentTools } from "./agent/tools";
import { requireConfig } from "./config";
import { bundledArticleRepository } from "./knowledge/articles";
import { logError } from "./observability/error-log";
import { getUnitOfWork } from "./persistence/database";
import { createTicketServiceClient } from "./ticket-service/client";

export interface Health {
  db: "ok";
  contracts: { ticketTypes: number };
  agent: "loaded";
}

// Saúde do esqueleto (F2): uma leitura real no banco do web (o resultado não sai na resposta),
// o pacote de catálogos carregado e os Agents das duas fases construídos (F7a), sem chamar o modelo nem
// o ticket-service.
export async function checkHealth(): Promise<Health> {
  await getUnitOfWork().execute(({ sessions }) => sessions.count());
  const config = requireConfig();
  const tools = createAgentTools({
    articles: bundledArticleRepository,
    ticketService: createTicketServiceClient({ baseUrl: config.ticketServiceUrl }),
    logError,
  });
  createPhaseAgents(config.ollamaBaseUrl, tools);
  return { db: "ok", contracts: { ticketTypes: TICKET_TYPES.length }, agent: "loaded" };
}
