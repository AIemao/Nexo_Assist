// Registro de toolExecutions de um turno, em memória (PW-21; DM v2.19 §3.12). O backend monta o
// registro a partir do que de fato rodou; o modelo não declara nada (README §6).
//
// Mecanismos (API pública do @mastra/core 1.81.0, provados em test/mastra-lifecycle.test.ts):
// - onStepFinish: um por passo, em ordem. A posição dá o stepIndex; as partes tool-call de step.content,
//   na ordem da mensagem do assistant, dão sequence, name e args; a parte tool-result dá o result (o que
//   foi ao modelo: o value quando o tipo é json, com as chaves na ordem em que o Mastra o envia; a
//   string quando é error-text).
// - onChunk: o chunk tool-error marca exceção no execute, tool inexistente e argumentos malformados; os
//   chunks tool-call-delta trazem o texto bruto dos argumentos (F7b).
// - beforeToolCall e afterToolCall: disparam para tool registrada, inclusive na recusa de validação;
//   medem durationMs. Nunca disparam para tool inexistente nem para argumentos malformados.
// - execute das tools do produto: marca a entrada e guarda o outcome das funções da F5 e da F6.
// Correlação sempre por toolCallId, nunca pela ordem de chegada dos callbacks. Convenções (decisões do
// autor, 2026-11-27 e 2026-11-29): sequence e stepIndex com base 0; stepIndex conta também os passos
// sem tool call; durationMs de beforeToolCall a afterToolCall, por relógio injetável e monotônico; tool
// inexistente e argumentos malformados com durationMs 0. Sinais incompletos ou incoerentes lançam
// ToolInstrumentationError, nunca SUCCESS.

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export type ToolExecutionStatus = "SUCCESS" | "FAILED";
// MODEL: emitida pelo modelo na fase 1. CODE: executada pelo código na recuperação da busca (AF D25).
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

// Diagnóstico de cada item, só em memória (F7b): nunca persistido nem enviado ao modelo. Separa a
// falha técnica (pode virar TOOL_FAILURE na política) do erro do modelo (recusa de validação,
// argumentos malformados, tool inexistente) e marca os argumentos que o Mastra reparou.
export type ToolFailureKind = "TECHNICAL" | "MODEL_ERROR";
export type ToolFailureDetail = "OUTCOME_FAILED" | "EXECUTE_EXCEPTION" | "VALIDATION_REFUSAL" | "MALFORMED_ARGUMENTS" | "UNKNOWN_TOOL";
// Motivo da falha técnica das leituras (F6): UNAVAILABLE, a que persiste depois do retry; REJECTED,
// resposta que o BFF não deveria provocar (4xx, corpo fora do contrato), sem retry.
export type TechnicalReason = "UNAVAILABLE" | "REJECTED";

// UNVERIFIED (F8a-1): leitura da viewMyTicket com argumento não confirmado na mensagem atual do
// funcionário. Status SUCCESS, sem chamada ao ticket-service; o modelo recebeu { found: false }. Separa
// esse caso da negação do ticket-service, sempre associado à execução exata (toolCallId).
// rejectedByApplicability (F8a-1): ids dos artigos que o filtro de aplicabilidade tirou do resultado
// de uma searchArticles SUCCESS (SD-KB-001). Nada disso vai ao modelo, à evidence ou ao funcionário.
export interface ToolDiagnostics {
  failureKind?: ToolFailureKind;
  detail?: ToolFailureDetail | "UNVERIFIED";
  technicalReason?: TechnicalReason;
  argumentsRepaired?: true;
  rejectedByApplicability?: string[];
}

// Outcome entregue pelo execute das tools do produto (runTool).
export interface ExecuteOutcome {
  status: ToolExecutionStatus;
  detail?: "OUTCOME_FAILED" | "EXECUTE_EXCEPTION";
  technicalReason?: TechnicalReason;
  // Só com status SUCCESS (F8a-1).
  unverified?: true;
  rejectedByApplicability?: readonly string[];
}

export interface RecordedTurnTools {
  executions: ToolExecution[];
  // Mesmo índice de executions.
  diagnostics: ToolDiagnostics[];
}

type Loose = Record<string, unknown>;
const loose = (value: unknown): Loose => (typeof value === "object" && value !== null ? (value as Loose) : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const idOf = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

// O valor serializado em JSON, como no corpo da requisição.
export const asJson = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value ?? null)) as JsonValue;

// Chaves de objeto ordenadas em todos os níveis; arrays na ordem. O Mastra aplica essa ordenação ao
// value dos resultados json antes de montar a requisição ao modelo (@mastra/core 1.81.0,
// dist/to-prompt-BsDtVXrf.js:488-500, sortKeysDeep, aplicado em :554): o result do registro é o que
// chegou ao modelo, com a mesma ordem de chaves.
export function sortKeysDeep(value: JsonValue): JsonValue {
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

const parsesAsJson = (text: string): boolean => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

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
  // Nomes das tools registradas no Agent: separam a tool inexistente dos argumentos malformados sem
  // depender do texto do Mastra. Sem a lista (testes do registro isolado), a parte tool-call sem input
  // conta como argumentos malformados e a com input como tool inexistente.
  readonly #toolNames: ReadonlySet<string> | undefined;
  readonly #steps: StepPart[][] = [];
  readonly #before = new Map<string, HookSignal>();
  readonly #after = new Map<string, HookSignal>();
  readonly #toolErrors = new Set<string>();
  readonly #entered = new Set<string>();
  readonly #outcomes = new Map<string, ExecuteOutcome>();
  // Texto bruto dos argumentos (argsTextDelta concatenados na ordem), só durante a instrumentação.
  readonly #rawArguments = new Map<string, string>();
  // Anomalia vista num callback: guardada e lançada no finish, para não interferir no ciclo do Mastra.
  #fault: ToolInstrumentationReason | undefined;

  constructor(clock: Clock = () => performance.now(), toolNames?: readonly string[]) {
    this.#clock = clock;
    this.#toolNames = toolNames === undefined ? undefined : new Set(toolNames);
  }

  // Chamados pelo execute das tools do produto.
  executeEntered(toolCallId: string): void {
    this.#entered.add(toolCallId);
  }

  executeOutcome(toolCallId: string, outcome: ToolExecutionStatus | ExecuteOutcome): void {
    this.#outcomes.set(toolCallId, typeof outcome === "string" ? { status: outcome } : outcome);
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
    const payload = loose(c["payload"]);
    if (c["type"] === "tool-call-delta") {
      const id = idOf(payload["toolCallId"]);
      const delta = payload["argsTextDelta"];
      if (id !== undefined && typeof delta === "string") this.#rawArguments.set(id, (this.#rawArguments.get(id) ?? "") + delta);
      return;
    }
    if (c["type"] !== "tool-error") return;
    const id = idOf(payload["toolCallId"]);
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

  #isUnknownTool(name: string, input: unknown): boolean {
    return this.#toolNames === undefined ? input !== undefined : !this.#toolNames.has(name);
  }

  // Monta o registro depois do generate da fase 1. stepsInResult: result.steps.length, conferido com os
  // onStepFinish recebidos. Nunca é chamado depois de cancelamento (o turno já falhou por tempo).
  finish(stepsInResult: number): RecordedTurnTools {
    if (this.#fault !== undefined) throw new ToolInstrumentationError(this.#fault);
    if (stepsInResult !== this.#steps.length) throw new ToolInstrumentationError("STEP_COUNT_MISMATCH");
    const executions: ToolExecution[] = [];
    const diagnostics: ToolDiagnostics[] = [];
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
        const raw = this.#rawArguments.get(id);
        const diagnostic: ToolDiagnostics = {};
        // Argumentos (decisão do autor, 2026-11-29): o objeto que o execute recebeu, reparado pelo Mastra
        // se for o caso (argumentsRepaired); sem objeto (não reparável), o texto bruto do modelo, "" sem
        // delta. O texto bruto não vira campo.
        const args: JsonValue = call.input === undefined ? (raw ?? "") : asJson(call.input);
        if (call.input !== undefined && raw !== undefined && !parsesAsJson(raw)) diagnostic.argumentsRepaired = true;
        let status: ToolExecutionStatus;
        let durationMs: number;
        let result: JsonValue;
        if (errored) {
          if (outputType !== "error-text" || typeof output["value"] !== "string") throw new ToolInstrumentationError("UNEXPECTED_OUTPUT");
          if (hooked && entered) {
            // Exceção que escapou do execute (tools sem a captura do T6: as sem efeito).
            durationMs = this.#duration(id, call.toolName);
            diagnostic.failureKind = "TECHNICAL";
            diagnostic.detail = "EXECUTE_EXCEPTION";
          } else if (!hooked && !entered && !this.#after.has(id)) {
            durationMs = 0;
            diagnostic.failureKind = "MODEL_ERROR";
            const unknownTool = this.#isUnknownTool(call.toolName, call.input);
            // Tool registrada, com argumentos lidos, sem hooks e com tool-error: sinais incoerentes.
            if (!unknownTool && call.input !== undefined) throw new ToolInstrumentationError("INCOHERENT_SIGNALS");
            diagnostic.detail = unknownTool ? "UNKNOWN_TOOL" : "MALFORMED_ARGUMENTS";
          } else {
            throw new ToolInstrumentationError("INCOHERENT_SIGNALS");
          }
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
            status = outcome.status;
            if (status === "FAILED") {
              diagnostic.failureKind = "TECHNICAL";
              diagnostic.detail = outcome.detail ?? "OUTCOME_FAILED";
              if (outcome.technicalReason !== undefined) diagnostic.technicalReason = outcome.technicalReason;
            } else {
              if (outcome.unverified === true) diagnostic.detail = "UNVERIFIED";
              if (outcome.rejectedByApplicability !== undefined && outcome.rejectedByApplicability.length > 0) {
                diagnostic.rejectedByApplicability = [...outcome.rejectedByApplicability];
              }
            }
          } else if (isValidationRefusal(result)) {
            // Recusa de validação do Mastra: hooks vistos, execute não entrou, nenhum tool-error.
            status = "FAILED";
            diagnostic.failureKind = "MODEL_ERROR";
            diagnostic.detail = "VALIDATION_REFUSAL";
          } else {
            throw new ToolInstrumentationError("INCOHERENT_SIGNALS");
          }
        }
        executions.push({ sequence: executions.length, stepIndex, name: call.toolName, status, durationMs, origin: "MODEL", args, result });
        diagnostics.push(diagnostic);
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
    return { executions, diagnostics };
  }
}
