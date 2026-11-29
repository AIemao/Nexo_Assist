import type { Agent } from "@mastra/core/agent";
import { AFFECTED_SCOPES, COMMITMENT_RISKS, MISSING_FIELDS, TICKET_CATEGORIES, WORK_IMPACTS } from "@nexo/contracts";
import { z } from "zod";
import { CONFIDENCES, INTENTS } from "../../domain/interpretation";
import { MODEL_SETTINGS, providerOptions } from "./model";
import { ToolExecutionRecorder, type Clock, type JsonValue, type ToolDiagnostics, type ToolExecution, type ToolExecutionStatus } from "./tool-executions";
import { createTurnRequestContext, type TurnToolContext } from "./tools/turn-context";

// Requisições das duas fases do turno (ADR-009, integração D1; nota de 2026-11-22, W8.1), como na V4:
// fase 1 com as tools, maxSteps 5 e toolChoice "auto"; fase 2 sem tools, maxSteps 1 e saída estruturada
// com errorStrategy "warn". A fase 2 devolve o texto bruto do modelo; a validação (JSON.parse e Zod) e
// a D25 ficam no turno (turn.ts).

export const PHASE1_MAX_STEPS = 5;
export const PHASE2_MAX_STEPS = 1;

// ---------------------------------------------------------------------------
// Histórico (PW-7): mensagens persistidas e toolExecutions → mensagens do modelo, no formato do
// toMessages da referência (history-cases.json, H1–H4): por turno do assistant com tool calls, uma
// mensagem assistant só com as tool calls (ordem de sequence), uma mensagem tool com os resultados e o
// texto final numa mensagem própria. Ids hist-<turno>-<chamada>, como na referência. A execução CODE
// da recuperação (D-8) entra como as do modelo. Execução sem result (nada chegou ao modelo: a busca CODE
// que falhou, T8) é omitida. Argumentos que não eram objeto (texto bruto de argumentos malformados)
// voltam como input {}, que é o que o Mastra enviou na requisição seguinte.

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

// O que o modelo recebeu: JSON para objeto; texto quando o result é uma string (tool inexistente ou
// argumentos malformados, error-text no Mastra).
function modelOutputOf(result: JsonValue, status: ToolExecutionStatus) {
  if (typeof result === "string") return { type: status === "FAILED" ? "error-text" : "text", value: result };
  return { type: "json", value: result };
}

const inputOf = (args: JsonValue) => (typeof args === "object" && args !== null && !Array.isArray(args) ? args : {});

export function toMessages(history: readonly HistoryTurn[], input: string): unknown[] {
  const messages: unknown[] = [];
  history.forEach((turn, turnIndex) => {
    if (turn.role === "user") {
      messages.push({ role: "user", content: turn.content });
      return;
    }
    const executions = [...(turn.toolExecutions ?? [])]
      .filter((execution): execution is HistoryToolExecution & { result: JsonValue } => execution.result !== undefined)
      .sort((a, b) => a.sequence - b.sequence);
    if (executions.length > 0) {
      const ids = executions.map((_, index) => `hist-${turnIndex}-${index}`);
      messages.push({
        role: "assistant",
        content: executions.map((execution, index) => ({ type: "tool-call", toolCallId: ids[index], toolName: execution.name, input: inputOf(execution.args) })),
      });
      messages.push({
        role: "tool",
        content: executions.map((execution, index) => ({
          type: "tool-result",
          toolCallId: ids[index],
          toolName: execution.name,
          output: modelOutputOf(execution.result, execution.status),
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

export type Interpretation = z.infer<typeof interpretationSchema>;

// ---------------------------------------------------------------------------
// Execução das fases. O generate pode terminar cancelado (finishReason "aborted", sem exceção e sem
// passos; mastra-lifecycle.test.ts): quem chama confere o sinal antes de usar o resultado.

type GenerateInput = Parameters<Agent["generate"]>[0];

// O que o turno usa do resultado do generate.
export interface PhaseGeneration {
  text: string;
  finishReason: string | undefined;
  steps: number;
  responseMessages: unknown[];
  error: unknown;
}

function generationOf(result: unknown): PhaseGeneration {
  const r = (typeof result === "object" && result !== null ? result : {}) as Record<string, unknown>;
  const response = (typeof r["response"] === "object" && r["response"] !== null ? r["response"] : {}) as Record<string, unknown>;
  return {
    text: typeof r["text"] === "string" ? r["text"] : "",
    finishReason: typeof r["finishReason"] === "string" ? r["finishReason"] : undefined,
    steps: Array.isArray(r["steps"]) ? r["steps"].length : 0,
    responseMessages: Array.isArray(response["messages"]) ? [...response["messages"]] : [],
    error: r["error"],
  };
}

export interface Phase1Input {
  agent: Agent;
  messages: readonly unknown[];
  turn: Omit<TurnToolContext, "recorder">;
  // Nomes das tools registradas (registro: tool inexistente × argumentos malformados).
  toolNames?: readonly string[];
  clock?: Clock;
  signal?: AbortSignal;
}

// Geração da fase 1 sem montar o registro: o turno só chama recorder.finish() se não houve cancelamento.
export async function generatePhase1(input: Phase1Input): Promise<{ generation: PhaseGeneration; recorder: ToolExecutionRecorder }> {
  const recorder = new ToolExecutionRecorder(input.clock, input.toolNames);
  const result = await input.agent.generate([...input.messages] as GenerateInput, {
    maxSteps: PHASE1_MAX_STEPS,
    toolChoice: "auto",
    modelSettings: { ...MODEL_SETTINGS },
    providerOptions: providerOptions(),
    requestContext: createTurnRequestContext({ ...input.turn, recorder }),
    hooks: recorder.hooks,
    onChunk: recorder.onChunk,
    onStepFinish: recorder.onStepFinish,
    ...(input.signal === undefined ? {} : { abortSignal: input.signal }),
  });
  return { generation: generationOf(result), recorder };
}

export interface Phase1Output {
  text: string;
  responseMessages: unknown[];
  toolExecutions: ToolExecution[];
  toolDiagnostics: ToolDiagnostics[];
}

export async function runPhase1(input: Phase1Input): Promise<Phase1Output> {
  const { generation, recorder } = await generatePhase1(input);
  const recorded = recorder.finish(generation.steps);
  return { text: generation.text, responseMessages: generation.responseMessages, toolExecutions: recorded.executions, toolDiagnostics: recorded.diagnostics };
}

export interface Phase2Input {
  agent: Agent;
  // As mesmas mensagens da fase 1 (histórico e input do turno).
  messages: readonly unknown[];
  phase1ResponseMessages: readonly unknown[];
  // Mensagens acrescentadas depois da transcrição filtrada (o par da busca CODE, na recuperação).
  appended?: readonly unknown[];
  signal?: AbortSignal;
}

export async function generatePhase2(input: Phase2Input): Promise<PhaseGeneration> {
  const messages = [...input.messages, ...filterTranscript(input.phase1ResponseMessages), ...(input.appended ?? [])];
  const result = await input.agent.generate(messages as GenerateInput, {
    structuredOutput: { schema: interpretationSchema, errorStrategy: "warn" },
    modelSettings: { ...MODEL_SETTINGS },
    maxSteps: PHASE2_MAX_STEPS,
    providerOptions: providerOptions(),
    ...(input.signal === undefined ? {} : { abortSignal: input.signal }),
  });
  return generationOf(result);
}

export async function runPhase2(input: Phase2Input): Promise<{ text: string }> {
  return { text: (await generatePhase2(input)).text };
}
