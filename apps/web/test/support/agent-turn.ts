// Turno do agent nos testes (F7a): os Agents e as tools reais do produto, com o Ollama falso no lugar do
// modelo e dependências falsas nas bordas (ticket-service falso, repositório de artigos injetável).
import { createPhaseAgents } from "../../src/server/agent/agent";
import { runPhase1, runPhase2, toMessages, type HistoryTurn, type Phase1Output } from "../../src/server/agent/phases";
import type { Clock } from "../../src/server/agent/tool-executions";
import { AGENT_TOOL_NAMES, createAgentTools } from "../../src/server/agent/tools";
import { bundledArticleRepository, type ArticleRepository } from "../../src/server/knowledge/articles";
import type { ConversationText } from "../../src/server/knowledge/operating-system";
import type { ErrorLogger } from "../../src/server/observability/error-log";
import { createTicketServiceClient, type TicketServiceClient } from "../../src/server/ticket-service/client";
import type { InteractionContext } from "../../src/domain/conversation";
import { runTurn as runAgentTurnInMemory, type TurnOutcome } from "../../src/server/agent/turn";
import type { FakeOllama, ScriptedReply } from "./fake-ollama";

// Interpretação válida no schema da fase 2, como no gerador da referência.
export const VALID_INTERPRETATION = JSON.stringify({ intent: "ANSWER_KB", confidence: "HIGH", entities: {}, missingFields: [] });

export const SESSION_ACTOR = { employeeId: "EMP-A" };

export interface TurnOptions {
  ollama: FakeOllama;
  ticketServiceUrl: string;
  script: ScriptedReply[];
  input?: string;
  history?: HistoryTurn[];
  // Mensagens persistidas da conversa (sistema operacional da searchArticles).
  messages?: ConversationText[];
  articles?: ArticleRepository;
  ticketService?: Pick<TicketServiceClient, "listMyTickets" | "viewTicket">;
  logError?: ErrorLogger;
  clock?: Clock;
  phase2?: boolean;
}

export interface TurnRun {
  phase1: Phase1Output;
  phase2?: { text: string };
}

export async function runTurn(options: TurnOptions): Promise<TurnRun> {
  options.ollama.script(options.script);
  const tools = createAgentTools({
    articles: options.articles ?? bundledArticleRepository,
    ticketService:
      options.ticketService ?? createTicketServiceClient({ baseUrl: options.ticketServiceUrl, sleep: async () => {}, attemptTimeoutMs: 200 }),
    logError: options.logError ?? (() => {}),
  });
  const agents = createPhaseAgents(options.ollama.baseUrl, tools);
  const input = options.input ?? "Qual é o horário de atendimento do service desk?";
  const messages = toMessages(options.history ?? [], input);
  const phase1 = await runPhase1({
    agent: agents.phase1,
    messages,
    // A mensagem atual é o input: a viewMyTicket só lê o chamado confirmado nela (F8a-1).
    turn: { actor: SESSION_ACTOR, messages: options.messages ?? [], currentEmployeeText: input },
    toolNames: AGENT_TOOL_NAMES,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  });
  if (options.phase2 !== true) return { phase1 };
  const phase2 = await runPhase2({ agent: agents.phase2, messages, phase1ResponseMessages: phase1.responseMessages });
  return { phase1, phase2 };
}

// Turno inteiro pelo orquestrador da F7b (src/server/agent/turn.ts), com as mesmas bordas falsas.
export interface AgentTurnOptions extends Omit<TurnOptions, "phase2"> {
  interactionContext?: InteractionContext;
  signal?: AbortSignal;
  deadline?: () => AbortSignal;
}

export async function runAgentTurn(options: AgentTurnOptions): Promise<TurnOutcome> {
  options.ollama.script(options.script);
  const logError = options.logError ?? (() => {});
  const articles = options.articles ?? bundledArticleRepository;
  const tools = createAgentTools({
    articles,
    ticketService:
      options.ticketService ?? createTicketServiceClient({ baseUrl: options.ticketServiceUrl, sleep: async () => {}, attemptTimeoutMs: 200 }),
    logError,
  });
  const input = options.input ?? "Qual é o horário de atendimento do service desk?";
  return runAgentTurnInMemory(
    {
      history: options.history ?? [],
      input,
      persistedMessages: options.messages ?? [{ authorType: "EMPLOYEE", content: input }],
      actor: SESSION_ACTOR,
      interactionContext: options.interactionContext ?? { flow: "NONE", stage: "IDLE" },
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    },
    {
      agents: createPhaseAgents(options.ollama.baseUrl, tools),
      articles,
      logError,
      ...(options.clock === undefined ? {} : { clock: options.clock }),
      ...(options.deadline === undefined ? {} : { deadline: options.deadline }),
    },
  );
}

// Relógio falso: avança passo milissegundos a cada leitura.
export function steppingClock(step: number): Clock {
  let now = 1_000;
  return () => {
    now += step;
    return now;
  };
}
