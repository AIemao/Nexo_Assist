// Registro de toolExecutions de um turno, em memória (PW-21; DM v2.19 §3.12). O backend monta o
// registro a partir do que de fato rodou; o modelo não declara nada (README §6).
//
// Mecanismos (API pública do @mastra/core 1.81.0, provados em test/mastra-lifecycle.test.ts):
// - onStepFinish: um por passo, em ordem. A posição dá o stepIndex; as partes tool-call de step.content,
//   na ordem da mensagem do assistant, dão sequence, name e args (como o modelo enviou); a parte
//   tool-result dá o result (o que foi ao modelo: o value quando o tipo é json, com as chaves na ordem
//   em que o Mastra o envia; a string quando é error-text).
// - onChunk: o chunk tool-error marca exceção no execute e tool inexistente.
// - beforeToolCall e afterToolCall: disparam para tool registrada, inclusive na recusa de validação;
//   medem durationMs. Nunca disparam para tool inexistente.
// - execute das tools do produto: marca a entrada e guarda o outcome das funções da F5 e da F6.
// Correlação sempre por toolCallId, nunca pela ordem de chegada dos callbacks. Convenções (decisões do
// autor, 2026-11-27): sequence e stepIndex com base 0; stepIndex conta também os passos sem tool call;
// durationMs de beforeToolCall a afterToolCall, por relógio injetável e monotônico; tool inexistente com
// durationMs 0. Sinais incompletos ou incoerentes lançam ToolInstrumentationError, nunca SUCCESS.

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export type ToolExecutionStatus = "SUCCESS" | "FAILED";
// MODEL: emitida pelo modelo na fase 1. CODE: executada pelo código (D25, F7b); não produzida nesta fatia.
export type ToolExecutionOrigin = "MODEL" | "CODE";

export interface ToolExecution {
  sequence: number;
  stepIndex: number;
  name: string;
  status: ToolExecutionStatus;
  durationMs: number;
  origin: ToolExecutionOrigin;
  args: JsonValue;
  result?: JsonValue;
}

export type ToolInstrumentationReason =
  | "DUPLICATE_TOOL_CALL_ID"
  | "MISSING_TOOL_RESULT"
  | "UNEXPECTED_OUTPUT"
  | "INCOHERENT_SIGNALS"
  | "UNMATCHED_SIGNAL"
  | "STEP_COUNT_MISMATCH"
  | "NON_MONOTONIC_CLOCK";

// Instrumentação incompleta ou incoerente: o turno não tem registro fiel. A F7b trata como falha do
// turno. A mensagem é fixa por motivo: nunca args, resultados nem texto do turno.
export class ToolInstrumentationError extends Error {
  readonly reason: ToolInstrumentationReason;
  constructor(reason: ToolInstrumentationReason) {
    super(`registro de toolExecutions incompleto ou incoerente: ${reason}`);
    this.name = "ToolInstrumentationError";
    this.reason = reason;
  }
}

// Relógio monotônico em milissegundos.
export type Clock = () => number;

type Loose = Record<string, unknown>;
const loose = (value: unknown): Loose => (typeof value === "object" && value !== null ? (value as Loose) : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const idOf = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

// O valor serializado em JSON, como no corpo da requisição.
const asJson = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value ?? null)) as JsonValue;

// Chaves de objeto ordenadas em todos os níveis; arrays na ordem. O Mastra aplica essa ordenação ao
// value dos resultados json antes de montar a requisição ao modelo (@mastra/core 1.81.0,
// dist/to-prompt-BsDtVXrf.js:488-500, sortKeysDeep, aplicado em :554): o result do registro é o que
// chegou ao modelo, com a mesma ordem de chaves.
function sortKeysDeep(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value === null || typeof value !== "object") return value;
  const sorted: { [key: string]: JsonValue } = {};
  for (const key of Object.keys(value).sort()) sorted[key] = sortKeysDeep(value[key] as JsonValue);
  return sorted;
}

// Forma exata da recusa de validação do Mastra antes do execute.
function isValidationRefusal(value: unknown): boolean {
  const v = loose(value);
  return (
    Object.keys(v).sort().join(",") === "error,message,validationErrors" &&
    v["error"] === true &&
    typeof v["message"] === "string" &&
    typeof v["validationErrors"] === "object" &&
    v["validationErrors"] !== null
  );
}

interface StepPart {
  type: "tool-call" | "tool-result";
  toolCallId: string;
  toolName: unknown;
  input?: unknown;
  output?: unknown;
}

interface HookSignal {
  toolName: unknown;
  at: number;
}

export class ToolExecutionRecorder {
  readonly #clock: Clock;
  readonly #steps: StepPart[][] = [];
  readonly #before = new Map<string, HookSignal>();
  readonly #after = new Map<string, HookSignal>();
  readonly #toolErrors = new Set<string>();
  readonly #entered = new Set<string>();
  readonly #outcomes = new Map<string, ToolExecutionStatus>();
  // Anomalia vista num callback: guardada e lançada no finish, para não interferir no ciclo do Mastra.
  #fault: ToolInstrumentationReason | undefined;

  constructor(clock: Clock = () => performance.now()) {
    this.#clock = clock;
  }

  // Chamados pelo execute das tools do produto.
  executeEntered(toolCallId: string): void {
    this.#entered.add(toolCallId);
  }

  executeOutcome(toolCallId: string, status: ToolExecutionStatus): void {
    this.#outcomes.set(toolCallId, status);
  }

  // Opções do agent.generate da fase 1.
  readonly hooks = {
    beforeToolCall: (call: { toolName: string; context?: unknown }): void => {
      this.#hook(this.#before, call);
    },
    afterToolCall: (call: { toolName: string; context?: unknown }): void => {
      this.#hook(this.#after, call);
    },
  };

  readonly onChunk = (chunk: unknown): void => {
    const c = loose(chunk);
    if (c["type"] !== "tool-error") return;
    const id = idOf(loose(c["payload"])["toolCallId"]);
    if (id === undefined) this.#fault ??= "UNMATCHED_SIGNAL";
    else this.#toolErrors.add(id);
  };

  readonly onStepFinish = (step: unknown): void => {
    const parts: StepPart[] = [];
    for (const part of list(loose(step)["content"])) {
      const p = loose(part);
      if (p["type"] !== "tool-call" && p["type"] !== "tool-result") continue;
      const id = idOf(p["toolCallId"]);
      if (id === undefined) {
        this.#fault ??= "UNMATCHED_SIGNAL";
        continue;
      }
      parts.push({ type: p["type"], toolCallId: id, toolName: p["toolName"], input: p["input"], output: p["output"] });
    }
    this.#steps.push(parts);
  };

  #hook(target: Map<string, HookSignal>, call: { toolName: string; context?: unknown }): void {
    const id = idOf(loose(call.context)["toolCallId"]);
    if (id === undefined || target.has(id)) {
      this.#fault ??= "UNMATCHED_SIGNAL";
      return;
    }
    target.set(id, { toolName: call.toolName, at: this.#clock() });
  }

  #duration(id: string, name: unknown): number {
    const before = this.#before.get(id);
    const after = this.#after.get(id);
    if (before === undefined || after === undefined || before.toolName !== name || after.toolName !== name) {
      throw new ToolInstrumentationError("INCOHERENT_SIGNALS");
    }
    if (after.at < before.at) throw new ToolInstrumentationError("NON_MONOTONIC_CLOCK");
    return Math.round(after.at - before.at);
  }

  // Monta o registro depois do generate da fase 1. stepsInResult: result.steps.length, conferido com os
  // onStepFinish recebidos.
  finish(stepsInResult: number): ToolExecution[] {
    if (this.#fault !== undefined) throw new ToolInstrumentationError(this.#fault);
    if (stepsInResult !== this.#steps.length) throw new ToolInstrumentationError("STEP_COUNT_MISMATCH");
    const executions: ToolExecution[] = [];
    const seen = new Set<string>();
    this.#steps.forEach((parts, stepIndex) => {
      for (const call of parts.filter((part) => part.type === "tool-call")) {
        const id = call.toolCallId;
        if (seen.has(id)) throw new ToolInstrumentationError("DUPLICATE_TOOL_CALL_ID");
        seen.add(id);
        const results = parts.filter((part) => part.type === "tool-result" && part.toolCallId === id);
        const resultPart = results[0];
        if (resultPart === undefined || results.length > 1) throw new ToolInstrumentationError("MISSING_TOOL_RESULT");
        if (typeof call.toolName !== "string" || resultPart.toolName !== call.toolName) {
          throw new ToolInstrumentationError("INCOHERENT_SIGNALS");
        }
        const output = loose(resultPart.output);
        const outputType = output["type"];
        const errored = this.#toolErrors.has(id);
        const entered = this.#entered.has(id);
        const hooked = this.#before.has(id);
        let status: ToolExecutionStatus;
        let durationMs: number;
        let result: JsonValue;
        if (errored) {
          // Exceção no execute (hooks e execute vistos) ou tool inexistente (nenhum dos dois).
          if (outputType !== "error-text" || typeof output["value"] !== "string") throw new ToolInstrumentationError("UNEXPECTED_OUTPUT");
          if (hooked && entered) durationMs = this.#duration(id, call.toolName);
          else if (!hooked && !entered && !this.#after.has(id)) durationMs = 0;
          else throw new ToolInstrumentationError("INCOHERENT_SIGNALS");
          status = "FAILED";
          result = output["value"];
        } else {
          if (outputType !== "json") throw new ToolInstrumentationError("UNEXPECTED_OUTPUT");
          result = sortKeysDeep(asJson(output["value"]));
          durationMs = this.#duration(id, call.toolName);
          if (entered) {
            // Execute concluído: o outcome das funções da F5 e da F6 (ou SUCCESS das tools sem efeito).
            const outcome = this.#outcomes.get(id);
            if (outcome === undefined) throw new ToolInstrumentationError("INCOHERENT_SIGNALS");
            status = outcome;
          } else if (isValidationRefusal(result)) {
            // Recusa de validação do Mastra: hooks vistos, execute não entrou, nenhum tool-error.
            status = "FAILED";
          } else {
            throw new ToolInstrumentationError("INCOHERENT_SIGNALS");
          }
        }
        executions.push({
          sequence: executions.length,
          stepIndex,
          name: call.toolName,
          status,
          durationMs,
          origin: "MODEL",
          args: asJson(call.input),
          result,
        });
      }
      // Resultado sem tool-call no mesmo passo.
      if (parts.some((part) => part.type === "tool-result" && !seen.has(part.toolCallId))) {
        throw new ToolInstrumentationError("MISSING_TOOL_RESULT");
      }
    });
    // Sinal de um toolCallId que nenhum passo registrou.
    for (const id of [...this.#before.keys(), ...this.#after.keys(), ...this.#toolErrors, ...this.#entered, ...this.#outcomes.keys()]) {
      if (!seen.has(id)) throw new ToolInstrumentationError("UNMATCHED_SIGNAL");
    }
    return executions;
  }
}
