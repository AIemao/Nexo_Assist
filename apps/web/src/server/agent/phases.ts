import type { Agent } from "@mastra/core/agent";
import { AFFECTED_SCOPES, COMMITMENT_RISKS, MISSING_FIELDS, TICKET_CATEGORIES, WORK_IMPACTS } from "@nexo/contracts";
import { z } from "zod";
import { CONFIDENCES, INTENTS } from "../../domain/interpretation";
import { MODEL_SETTINGS, providerOptions } from "./model";
import { ToolExecutionRecorder, type Clock, type JsonValue, type ToolExecution, type ToolExecutionStatus } from "./tool-executions";
import { createTurnRequestContext, type TurnToolContext } from "./tools/turn-context";

// Requisições das duas fases do turno (ADR-009, integração D1; nota de 2026-11-22, W8.1), como na V4:
// fase 1 com as tools, maxSteps 5 e toolChoice "auto"; fase 2 sem tools, maxSteps 1 e saída estruturada
// com errorStrategy "warn". A fase 2 devolve o texto bruto do modelo: validar e decidir é da F7b.

export const PHASE1_MAX_STEPS = 5;
export const PHASE2_MAX_STEPS = 1;

// ---------------------------------------------------------------------------
// Histórico (PW-7): mensagens persistidas e toolExecutions → mensagens do modelo, no formato do
// toMessages da referência (history-cases.json, H1–H4): por turno do assistant com tool calls, uma
// mensagem assistant só com as tool calls (ordem de sequence), uma mensagem tool com os resultados e o
// texto final numa mensagem própria. Ids hist-<turno>-<chamada>, como na referência.

export interface HistoryToolExecution {
  sequence: number;
  name: string;
  status: ToolExecutionStatus;
  args: JsonValue;
  result?: JsonValue;
}

export type HistoryTurn =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; toolExecutions?: readonly HistoryToolExecution[] };

// Execução sem result: nada chegou ao modelo, e o histórico não pode representar uma tool call sem
// resultado. Não ocorre nesta fatia (o registro sempre tem result); se ocorrer, é falha, não omissão.
export class HistoryReconstructionError extends Error {
  constructor() {
    super("toolExecution sem result no histórico");
    this.name = "HistoryReconstructionError";
  }
}

// O que o modelo recebeu: JSON para objeto; texto quando o result é uma string (tool inexistente ou
// exceção, error-text no Mastra).
function modelOutputOf(execution: HistoryToolExecution) {
  const { result } = execution;
  if (result === undefined) throw new HistoryReconstructionError();
  if (typeof result === "string") return { type: execution.status === "FAILED" ? "error-text" : "text", value: result };
  return { type: "json", value: result };
}

export function toMessages(history: readonly HistoryTurn[], input: string): unknown[] {
  const messages: unknown[] = [];
  history.forEach((turn, turnIndex) => {
    if (turn.role === "user") {
      messages.push({ role: "user", content: turn.content });
      return;
    }
    const executions = [...(turn.toolExecutions ?? [])].sort((a, b) => a.sequence - b.sequence);
    if (executions.length > 0) {
      const ids = executions.map((_, index) => `hist-${turnIndex}-${index}`);
      messages.push({
        role: "assistant",
        content: executions.map((execution, index) => ({ type: "tool-call", toolCallId: ids[index], toolName: execution.name, input: execution.args })),
      });
      messages.push({
        role: "tool",
        content: executions.map((execution, index) => ({
          type: "tool-result",
          toolCallId: ids[index],
          toolName: execution.name,
          output: modelOutputOf(execution),
        })),
      });
    }
    messages.push({ role: "assistant", content: turn.content });
  });
  messages.push({ role: "user", content: input });
  return messages;
}

// ---------------------------------------------------------------------------
// Transcrição da fase 1 para a fase 2 (history-cases.json, F1–F5): mensagens de resposta da fase 1 sem
// as partes de raciocínio; sem a última mensagem assistant sem tool call (o texto final da fase 1); sem
// mensagem assistant que ficou vazia (só tinha raciocínio). O texto intermediário junto da tool call fica.

type Loose = Record<string, unknown>;
const loose = (value: unknown): Loose => (typeof value === "object" && value !== null ? (value as Loose) : {});
const partsOf = (message: Loose): unknown[] => (Array.isArray(message["content"]) ? message["content"] : []);
const hasToolCall = (message: Loose) => partsOf(message).some((part) => loose(part)["type"] === "tool-call");

export function filterTranscript(responseMessages: readonly unknown[]): unknown[] {
  const filtered: Loose[] = responseMessages.map((message) => {
    const m = loose(message);
    if (!Array.isArray(m["content"])) return { ...m };
    return { ...m, content: m["content"].filter((part: unknown) => loose(part)["type"] !== "reasoning") };
  });
  const last = filtered.at(-1);
  if (last !== undefined && last["role"] === "assistant" && !hasToolCall(last)) filtered.pop();
  return filtered.filter((m) => !(m["role"] === "assistant" && Array.isArray(m["content"]) && m["content"].length === 0));
}

// ---------------------------------------------------------------------------
// Saída estruturada da fase 2 (DM §3.12, interpretation): a estrutura do response_format da referência,
// com os catálogos do @nexo/contracts e do web. A F7b usa o mesmo schema para validar.

export const interpretationSchema = z.strictObject({
  intent: z.enum(INTENTS),
  confidence: z.enum(CONFIDENCES),
  entities: z.strictObject({
    problem: z.string().optional(),
    category: z.enum(TICKET_CATEGORIES).optional(),
    operatingSystem: z.string().optional(),
    impact: z
      .strictObject({
        affectedScope: z.enum(AFFECTED_SCOPES).optional(),
        workImpact: z.enum(WORK_IMPACTS).optional(),
        commitmentRisk: z.enum(COMMITMENT_RISKS).optional(),
      })
      .optional(),
  }),
  missingFields: z.array(z.enum(MISSING_FIELDS)),
});

// ---------------------------------------------------------------------------
// Execução das fases.

type GenerateInput = Parameters<Agent["generate"]>[0];

export interface Phase1Input {
  agent: Agent;
  messages: readonly unknown[];
  turn: Omit<TurnToolContext, "recorder">;
  clock?: Clock;
}

export interface Phase1Output {
  text: string;
  responseMessages: unknown[];
  toolExecutions: ToolExecution[];
}

export async function runPhase1(input: Phase1Input): Promise<Phase1Output> {
  const recorder = new ToolExecutionRecorder(input.clock);
  const result = await input.agent.generate([...input.messages] as GenerateInput, {
    maxSteps: PHASE1_MAX_STEPS,
    toolChoice: "auto",
    modelSettings: { ...MODEL_SETTINGS },
    providerOptions: providerOptions(),
    requestContext: createTurnRequestContext({ ...input.turn, recorder }),
    hooks: recorder.hooks,
    onChunk: recorder.onChunk,
    onStepFinish: recorder.onStepFinish,
  });
  const toolExecutions = recorder.finish(result.steps.length);
  return { text: result.text, responseMessages: [...(result.response?.messages ?? [])], toolExecutions };
}

export interface Phase2Input {
  agent: Agent;
  // As mesmas mensagens da fase 1 (histórico e input do turno).
  messages: readonly unknown[];
  phase1ResponseMessages: readonly unknown[];
}

export async function runPhase2(input: Phase2Input): Promise<{ text: string }> {
  const result = await input.agent.generate([...input.messages, ...filterTranscript(input.phase1ResponseMessages)] as GenerateInput, {
    structuredOutput: { schema: interpretationSchema, errorStrategy: "warn" },
    modelSettings: { ...MODEL_SETTINGS },
    maxSteps: PHASE2_MAX_STEPS,
    providerOptions: providerOptions(),
  });
  return { text: result.text };
}
