import { createTool } from "@mastra/core/tools";
import { AFFECTED_SCOPES, COMMITMENT_RISKS, TICKET_CATEGORIES, TICKET_TYPES, WORK_IMPACTS } from "@nexo/contracts";
import { z } from "zod";
import type { ArticleRepository } from "../../knowledge/articles";
import { executeSearchArticles, type SearchArticlesOutcome } from "../../knowledge/search-articles";
import type { ErrorLogger } from "../../observability/error-log";
import { executeListMyTickets, listMyTicketsInputSchema, type TicketReadDeps } from "../../tickets/list-my-tickets";
import { isTicketReferenceConfirmed } from "../../tickets/ticket-reference";
import { executeViewMyTicket, type ViewMyTicketOutcome } from "../../tickets/view-my-ticket";
import { ARGUMENT_DESCRIPTIONS_V4, TOOL_DESCRIPTIONS_V4 } from "../baseline/v4/descriptions";
import { VIEW_MY_TICKET_DESCRIPTION, VIEW_MY_TICKET_NAME, VIEW_MY_TICKET_NOT_FOUND, viewMyTicketInputSchema } from "../extensions/view-my-ticket";
import { runTool } from "./turn-context";

// Tools do agent (W8.2, W8.5; plano PW-8 e PW-9). Nomes, descrições e schemas das quatro tools da V4
// iguais aos da referência (descrições do descriptions.ts copiado na F3, importado sem alteração;
// schemas montados com Zod e @nexo/contracts, sem código do spike). A viewMyTicket é a extensão da F6
// (desvio D-1), registrada depois das quatro, no fim. Ao modelo vai só o result das funções da F5 e da
// F6; status e meta ficam com o código (registro de toolExecutions). As três tools de leitura capturam
// exceção inesperada (T6, decisão do autor, 2026-11-29): { available: false } e registro só de tipo.

export const searchArticlesInputSchema = z.strictObject({
  query: z.string().min(1).describe(ARGUMENT_DESCRIPTIONS_V4.searchArticles.query),
});

// Sem prioridade nem prazo: vêm do ticket-service (DM §7.1).
export const proposeTicketDraftInputSchema = z.strictObject({
  title: z.string().min(1),
  description: z.string().min(1),
  type: z.enum(TICKET_TYPES),
  category: z.enum(TICKET_CATEGORIES),
  impactAssessment: z.strictObject({
    affectedScope: z.enum(AFFECTED_SCOPES),
    workImpact: z.enum(WORK_IMPACTS),
    commitmentRisk: z.enum(COMMITMENT_RISKS),
  }),
});

export const requestHandoffInputSchema = z.strictObject({
  reason: z.string().min(1).optional().describe(ARGUMENT_DESCRIPTIONS_V4.requestHandoff.reason),
});

// PW-9: execute sem efeito (sem HTTP e sem banco), resultado constante, status SUCCESS.
export const PROPOSAL_NOT_AVAILABLE = Object.freeze({ accepted: false, reason: "PROPOSAL_NOT_AVAILABLE" } as const);
export const HANDOFF_NOT_AVAILABLE = Object.freeze({ accepted: false, reason: "HANDOFF_NOT_AVAILABLE" } as const);

// Leitura não confirmada (F8a-1): a mesma negação constante que o modelo já recebe, sem variante nova;
// unverified só vai ao diagnóstico em memória.
export const VIEW_UNVERIFIED_OUTCOME = Object.freeze({ status: "SUCCESS", result: VIEW_MY_TICKET_NOT_FOUND, unverified: true } as const);

// Ids rejeitados pelo filtro de aplicabilidade, para o diagnóstico em memória (SD-KB-001); ao modelo vai
// só o result.
const withRejections = (outcome: SearchArticlesOutcome) =>
  outcome.status === "SUCCESS" ? { ...outcome, rejectedByApplicability: outcome.meta.rejectedByApplicability } : outcome;

export interface AgentToolDeps {
  articles: ArticleRepository;
  ticketService: TicketReadDeps["ticketService"];
  logError: ErrorLogger;
}

// Ordem de registro = ordem das tools na requisição ao modelo: as quatro da V4 nas posições da
// referência e a viewMyTicket no fim (allowlist, D-1).
export function createAgentTools(deps: AgentToolDeps) {
  const ticketDeps: TicketReadDeps = { ticketService: deps.ticketService, logError: deps.logError };
  return {
    searchArticles: createTool({
      id: "searchArticles",
      description: TOOL_DESCRIPTIONS_V4.searchArticles,
      inputSchema: searchArticlesInputSchema,
      execute: (input, context) =>
        runTool(context, (turn) => withRejections(executeSearchArticles(input, { messages: turn.messages }, { articles: deps.articles, logError: deps.logError })), {
          logContext: "knowledge",
          logError: deps.logError,
        }),
    }),
    listMyTickets: createTool({
      id: "listMyTickets",
      description: TOOL_DESCRIPTIONS_V4.listMyTickets,
      inputSchema: listMyTicketsInputSchema,
      execute: (input, context) =>
        runTool(context, (turn) => executeListMyTickets(input, { actor: turn.actor }, ticketDeps), { logContext: "tickets", logError: deps.logError }),
    }),
    proposeTicketDraft: createTool({
      id: "proposeTicketDraft",
      description: TOOL_DESCRIPTIONS_V4.proposeTicketDraft,
      inputSchema: proposeTicketDraftInputSchema,
      execute: (_input, context) => runTool(context, () => ({ status: "SUCCESS" as const, result: PROPOSAL_NOT_AVAILABLE })),
    }),
    requestHandoff: createTool({
      id: "requestHandoff",
      description: TOOL_DESCRIPTIONS_V4.requestHandoff,
      inputSchema: requestHandoffInputSchema,
      execute: (_input, context) => runTool(context, () => ({ status: "SUCCESS" as const, result: HANDOFF_NOT_AVAILABLE })),
    }),
    viewMyTicket: createTool({
      id: VIEW_MY_TICKET_NAME,
      description: VIEW_MY_TICKET_DESCRIPTION,
      inputSchema: viewMyTicketInputSchema,
      // Confirmação do chamado pedido antes de qualquer chamada ao ticket-service (F8a-1;
      // nexo-agent-contract-v3): argumento não confirmado na mensagem atual → { found: false } sintético.
      execute: (input, context) =>
        runTool(
          context,
          async (turn): Promise<ViewMyTicketOutcome | typeof VIEW_UNVERIFIED_OUTCOME> =>
            isTicketReferenceConfirmed(input.ticketId, turn.currentEmployeeText) ? executeViewMyTicket(input, { actor: turn.actor }, ticketDeps) : VIEW_UNVERIFIED_OUTCOME,
          { logContext: "tickets", logError: deps.logError },
        ),
    }),
  };
}

export type AgentTools = ReturnType<typeof createAgentTools>;

// Nomes das tools registradas, na ordem de registro (o registro de toolExecutions separa a tool
// inexistente dos argumentos malformados por esta lista; teste de igualdade com createAgentTools).
export const AGENT_TOOL_NAMES = ["searchArticles", "listMyTickets", "proposeTicketDraft", "requestHandoff", VIEW_MY_TICKET_NAME] as const;
