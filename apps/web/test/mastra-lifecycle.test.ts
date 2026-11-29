// F7a, item 0d (experimento): ciclo de vida de uma tool call no @mastra/core 1.81.0, com o Ollama
// falso e tools mínimas criadas só aqui. Cada teste fixa o comportamento observado em cada mecanismo
// (beforeToolCall, afterToolCall, onChunk, onStepFinish, resultado do generate) e o que voltou ao
// modelo na requisição seguinte. Não é código de produção; serve de base para a instrumentação de
// toolExecutions e falha se uma atualização do Mastra mudar o ciclo.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Agent } from "@mastra/core/agent";
import { createTool } from "@mastra/core/tools";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { ToolExecutionRecorder } from "../src/server/agent/tool-executions";
import projection from "./baseline/v4/projection.json";
import { startFakeOllama, text, toolCalls, type FakeOllama, type ScriptedReply } from "./support/fake-ollama";

let fake: FakeOllama;
beforeAll(async () => {
  fake = await startFakeOllama();
});
afterAll(async () => {
  await fake?.close();
});

// toolCallIds que de fato entraram no execute (o contexto do execute traz agent.toolCallId).
const entered: string[] = [];
const toolCallIdOf = (context: unknown) => (context as { agent?: { toolCallId?: string } } | undefined)?.agent?.toolCallId ?? "?";
const schema = z.strictObject({ q: z.string().min(1) });
const okTool = createTool({
  id: "okTool",
  description: "sucesso",
  inputSchema: schema,
  execute: async (_input, context) => {
    entered.push(toolCallIdOf(context));
    return { items: ["ok"] };
  },
});
const throwTool = createTool({
  id: "throwTool",
  description: "lança",
  inputSchema: schema,
  execute: async (_input, context) => {
    entered.push(toolCallIdOf(context));
    throw new Error("boom");
  },
});
const failTool = createTool({
  id: "failTool",
  description: "falha sem lançar",
  inputSchema: schema,
  execute: async (_input, context) => {
    entered.push(toolCallIdOf(context));
    return { available: false };
  },
});
const valueTool = createTool({
  id: "valueTool",
  description: "resultado com a chave value",
  inputSchema: schema,
  execute: async () => ({ value: "ok" }),
});

const MODEL_SETTINGS = {
  temperature: 0,
  seed: 42,
  maxOutputTokens: 512,
  maxRetries: 0,
} as const;
const PROVIDER_OPTIONS = { ollama: { reasoningEffort: "none" } };

type Loose = Record<string, unknown>;
const loose = (value: unknown): Loose => (typeof value === "object" && value !== null ? (value as Loose) : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const payload = (value: unknown) => loose(loose(value)["payload"]);

interface Observed {
  entered: string[];
  before: { toolName: string; input: unknown; toolCallId: unknown }[];
  after: {
    toolName: string;
    input: unknown;
    output: unknown;
    error: unknown;
    toolCallId: unknown;
  }[];
  chunks: {
    type: string;
    toolCallId: unknown;
    toolName: unknown;
    result?: unknown;
    error?: unknown;
  }[];
  steps: {
    toolCalls: unknown[];
    toolResults: unknown[];
    content: { type: unknown; toolCallId: unknown; output?: unknown }[];
  }[];
  result: {
    toolCalls: unknown[];
    toolResults: unknown[];
    steps: number;
    text: string;
  };
  toolMessages: unknown[][];
}

async function observe(
  script: ScriptedReply[],
  tools: Record<string, typeof okTool | typeof throwTool | typeof failTool | typeof valueTool> = { okTool, throwTool, failTool },
): Promise<Observed> {
  entered.length = 0;
  fake.script(script);
  const agent = new Agent({
    id: "experimento",
    name: "experimento",
    instructions: "sistema",
    model: { id: "ollama/qwen3:8b", url: fake.baseUrl },
    tools,
  });
  const seen: Omit<Observed, "entered" | "result" | "toolMessages"> = {
    before: [],
    after: [],
    chunks: [],
    steps: [],
  };
  const result = await agent.generate([{ role: "user", content: "oi" }], {
    maxSteps: 5,
    toolChoice: "auto",
    modelSettings: { ...MODEL_SETTINGS },
    providerOptions: PROVIDER_OPTIONS,
    hooks: {
      beforeToolCall: (call) => {
        seen.before.push({
          toolName: call.toolName,
          input: call.input,
          toolCallId: loose(call.context)["toolCallId"],
        });
      },
      afterToolCall: (call) => {
        seen.after.push({
          toolName: call.toolName,
          input: call.input,
          output: call.output,
          error: call.error,
          toolCallId: loose(call.context)["toolCallId"],
        });
      },
    },
    onChunk: (chunk) => {
      const type = String(loose(chunk)["type"]);
      if (type !== "tool-call" && type !== "tool-result" && type !== "tool-error") return;
      const p = payload(chunk);
      seen.chunks.push({
        type,
        toolCallId: p["toolCallId"],
        toolName: p["toolName"],
        ...(type === "tool-result" ? { result: p["result"] } : {}),
        ...(type === "tool-error" ? { error: p["error"] } : {}),
      });
    },
    onStepFinish: (step) => {
      const s = loose(step);
      seen.steps.push({
        toolCalls: list(s["toolCalls"]).map((c) => payload(c)["toolCallId"]),
        toolResults: list(s["toolResults"]).map((c) => payload(c)["toolCallId"]),
        content: list(s["content"]).map((part) => {
          const p = loose(part);
          return {
            type: p["type"],
            toolCallId: p["toolCallId"],
            ...(p["type"] === "tool-result" ? { output: p["output"] } : {}),
          };
        }),
      });
    },
  });
  return {
    entered: [...entered],
    ...seen,
    result: {
      toolCalls: list(result.toolCalls).map((c) => payload(c)["toolCallId"]),
      toolResults: list(result.toolResults).map((c) => payload(c)["toolCallId"]),
      steps: list(result.steps).length,
      text: result.text,
    },
    // Mensagens role "tool" de cada requisição capturada pelo Ollama falso (o que voltou ao modelo).
    toolMessages: fake.requests.map((request) => list(request.body["messages"]).filter((m) => loose(m)["role"] === "tool")),
  };
}

const errorMessage = (value: unknown) => (value instanceof Error ? value.message : undefined);

describe("ciclo de vida de uma tool call no Mastra (Ollama falso)", () => {
  it("1. tool válida, execute com sucesso: todos os mecanismos registram; o resultado volta como JSON", async () => {
    const o = await observe([toolCalls(["A1", "okTool", { q: "x" }]), text("fim")]);
    expect(o.entered).toStrictEqual(["A1"]);
    expect(o.before).toStrictEqual([{ toolName: "okTool", input: { q: "x" }, toolCallId: "A1" }]);
    expect(o.after).toStrictEqual([
      {
        toolName: "okTool",
        input: { q: "x" },
        output: { items: ["ok"] },
        error: undefined,
        toolCallId: "A1",
      },
    ]);
    expect(o.chunks).toStrictEqual([
      { type: "tool-call", toolCallId: "A1", toolName: "okTool" },
      {
        type: "tool-result",
        toolCallId: "A1",
        toolName: "okTool",
        result: { items: ["ok"] },
      },
    ]);
    expect(o.steps.map((s) => [s.toolCalls, s.toolResults])).toStrictEqual([
      [["A1"], ["A1"]],
      [[], []],
    ]);
    expect(o.steps[0]?.content).toStrictEqual([
      { type: "tool-call", toolCallId: "A1" },
      {
        type: "tool-result",
        toolCallId: "A1",
        output: { type: "json", value: { items: ["ok"] } },
      },
    ]);
    expect(o.result).toStrictEqual({
      toolCalls: ["A1"],
      toolResults: ["A1"],
      steps: 2,
      text: "fim",
    });
    expect(o.toolMessages).toStrictEqual([[], [{ role: "tool", tool_call_id: "A1", content: '{"items":["ok"]}' }]]);
  });

  it("2. tool válida, execute lança: afterToolCall traz error; tool-error no stream; nenhum toolResult; volta a mensagem do erro", async () => {
    const o = await observe([toolCalls(["A1", "throwTool", { q: "x" }]), text("fim")]);
    expect(o.entered).toStrictEqual(["A1"]);
    expect(o.before).toStrictEqual([{ toolName: "throwTool", input: { q: "x" }, toolCallId: "A1" }]);
    expect(o.after).toHaveLength(1);
    expect(o.after[0]).toMatchObject({
      toolName: "throwTool",
      input: { q: "x" },
      output: undefined,
      toolCallId: "A1",
    });
    expect(errorMessage(o.after[0]?.error)).toBe("boom");
    expect(loose(o.after[0]?.error)).toMatchObject({
      domain: "TOOL",
      category: "USER",
    });
    expect(o.chunks.map((c) => [c.type, c.toolCallId])).toStrictEqual([
      ["tool-call", "A1"],
      ["tool-error", "A1"],
    ]);
    expect(errorMessage(o.chunks[1]?.error)).toBe("boom");
    expect(o.steps.map((s) => [s.toolCalls, s.toolResults])).toStrictEqual([
      [["A1"], []],
      [[], []],
    ]);
    expect(o.steps[0]?.content[1]).toStrictEqual({
      type: "tool-result",
      toolCallId: "A1",
      output: { type: "error-text", value: "boom" },
    });
    expect(o.result).toStrictEqual({
      toolCalls: ["A1"],
      toolResults: [],
      steps: 2,
      text: "fim",
    });
    expect(o.toolMessages[1]).toStrictEqual([{ role: "tool", tool_call_id: "A1", content: "boom" }]);
  });

  it("3. tool válida, execute devolve falha sem lançar: indistinguível do sucesso em todos os mecanismos", async () => {
    const o = await observe([toolCalls(["A1", "failTool", { q: "x" }]), text("fim")]);
    expect(o.entered).toStrictEqual(["A1"]);
    expect(o.before).toStrictEqual([{ toolName: "failTool", input: { q: "x" }, toolCallId: "A1" }]);
    expect(o.after).toStrictEqual([
      {
        toolName: "failTool",
        input: { q: "x" },
        output: { available: false },
        error: undefined,
        toolCallId: "A1",
      },
    ]);
    expect(o.chunks).toStrictEqual([
      { type: "tool-call", toolCallId: "A1", toolName: "failTool" },
      {
        type: "tool-result",
        toolCallId: "A1",
        toolName: "failTool",
        result: { available: false },
      },
    ]);
    expect(o.steps.map((s) => [s.toolCalls, s.toolResults])).toStrictEqual([
      [["A1"], ["A1"]],
      [[], []],
    ]);
    expect(o.result).toStrictEqual({
      toolCalls: ["A1"],
      toolResults: ["A1"],
      steps: 2,
      text: "fim",
    });
    expect(o.toolMessages[1]).toStrictEqual([{ role: "tool", tool_call_id: "A1", content: '{"available":false}' }]);
  });

  it("4. argumentos recusados pelo schema: execute não roda, mas os hooks disparam e a recusa sai como resultado comum", async () => {
    const o = await observe([toolCalls(["A1", "okTool", { q: "" }]), text("fim")]);
    expect(o.entered).toStrictEqual([]);
    expect(o.before).toStrictEqual([{ toolName: "okTool", input: { q: "" }, toolCallId: "A1" }]);
    const refusal = {
      error: true,
      message:
        'Tool input validation failed for okTool. Please fix the following errors and try again:\n- q: Too small: expected string to have >=1 characters\n\nProvided arguments: {\n  "q": ""\n}',
      validationErrors: {
        errors: [],
        fields: {
          q: {
            errors: ["Too small: expected string to have >=1 characters"],
            fields: {},
          },
        },
      },
    };
    expect(o.after).toStrictEqual([
      {
        toolName: "okTool",
        input: { q: "" },
        output: refusal,
        error: undefined,
        toolCallId: "A1",
      },
    ]);
    expect(o.chunks).toStrictEqual([
      { type: "tool-call", toolCallId: "A1", toolName: "okTool" },
      {
        type: "tool-result",
        toolCallId: "A1",
        toolName: "okTool",
        result: refusal,
      },
    ]);
    expect(o.steps.map((s) => [s.toolCalls, s.toolResults])).toStrictEqual([
      [["A1"], ["A1"]],
      [[], []],
    ]);
    expect(o.result).toStrictEqual({
      toolCalls: ["A1"],
      toolResults: ["A1"],
      steps: 2,
      text: "fim",
    });
    expect(o.toolMessages[1]).toStrictEqual([{ role: "tool", tool_call_id: "A1", content: JSON.stringify(refusal) }]);
  });

  it("5. tool inexistente: nenhum hook dispara; só o stream (tool-error) e o conteúdo do passo registram", async () => {
    const o = await observe([toolCalls(["A1", "inventada", { q: "x" }]), text("fim")]);
    const notFound =
      'Tool "inventada" not found. Available tools: okTool, throwTool, failTool. Call tools by their exact name only — never add prefixes, namespaces, or colons.';
    expect(o.entered).toStrictEqual([]);
    expect(o.before).toStrictEqual([]);
    expect(o.after).toStrictEqual([]);
    expect(o.chunks.map((c) => [c.type, c.toolCallId, c.toolName])).toStrictEqual([
      ["tool-call", "A1", "inventada"],
      ["tool-error", "A1", "inventada"],
    ]);
    expect(o.chunks[1]?.error).toBeInstanceOf(Error);
    expect(loose(o.chunks[1]?.error)["name"]).toBe("ToolNotFoundError");
    expect(errorMessage(o.chunks[1]?.error)).toBe(notFound);
    expect(o.steps.map((s) => [s.toolCalls, s.toolResults])).toStrictEqual([
      [["A1"], []],
      [[], []],
    ]);
    expect(o.steps[0]?.content[1]).toStrictEqual({
      type: "tool-result",
      toolCallId: "A1",
      output: { type: "error-text", value: notFound },
    });
    expect(o.result).toStrictEqual({
      toolCalls: ["A1"],
      toolResults: [],
      steps: 2,
      text: "fim",
    });
    expect(o.toolMessages[1]).toStrictEqual([{ role: "tool", tool_call_id: "A1", content: notFound }]);
  });

  it("observação lateral: resultado com a chave value é desembrulhado; ao modelo vai só o valor, como texto", async () => {
    const o = await observe([toolCalls(["A1", "valueTool", { q: "x" }]), text("fim")], { valueTool });
    expect(o.after[0]?.output).toStrictEqual({ value: "ok" });
    expect(o.chunks[1]?.result).toStrictEqual({ value: "ok" });
    expect(o.steps[0]?.content[1]?.output).toStrictEqual({
      type: "text",
      value: "ok",
    });
    expect(o.toolMessages[1]).toStrictEqual([{ role: "tool", tool_call_id: "A1", content: "ok" }]);
  });

  it("passo e ordem: onStepFinish dispara um por passo, na ordem; toolCalls do passo seguem a mensagem do assistant", async () => {
    const o = await observe([
      toolCalls(["A1", "okTool", { q: "x" }], ["B1", "inventada", { q: "y" }], ["C1", "failTool", { q: "z" }]),
      toolCalls(["D1", "okTool", { q: "w" }]),
      text("fim"),
    ]);
    // Índice do passo = posição do onStepFinish; ordem na mensagem = posição em toolCalls do passo.
    expect(o.steps.map((s) => s.toolCalls)).toStrictEqual([["A1", "B1", "C1"], ["D1"], []]);
    expect(o.steps.map((s) => s.toolResults)).toStrictEqual([["A1", "C1"], ["D1"], []]);
    expect(o.steps[0]?.content.map((p) => [p.type, p.toolCallId])).toStrictEqual([
      ["tool-call", "A1"],
      ["tool-call", "B1"],
      ["tool-call", "C1"],
      ["tool-result", "A1"],
      ["tool-result", "B1"],
      ["tool-result", "C1"],
    ]);
    expect(o.before.map((b) => b.toolCallId)).toStrictEqual(["A1", "C1", "D1"]);
    expect(o.entered).toStrictEqual(["A1", "C1", "D1"]);
    expect(o.toolMessages[1]?.map((m) => loose(m)["tool_call_id"])).toStrictEqual(["A1", "B1", "C1"]);
  });
});

// F7b, rodada 1 (experimento): cenário 6, arguments da tool call que não são JSON válido. O corpo da
// resposta do falso continua JSON válido; só a string tool_calls[].function.arguments fica inválida.
// O Mastra recusa antes dos hooks e do execute (@mastra/core 1.81.0, dist/agent-DtdQ6un6.js:37535-37538).
const emptyTool = createTool({
  id: "emptyTool",
  description: "schema vazio, como a listMyTickets",
  inputSchema: z.strictObject({}),
  execute: async (_input, context) => {
    entered.push(toolCallIdOf(context));
    return { items: [] };
  },
});

async function observeRawArguments(toolName: "okTool" | "emptyTool", rawArguments: string) {
  entered.length = 0;
  fake.script([toolCalls(["A1", toolName, rawArguments]), text("fim")]);
  const agent = new Agent({
    id: "experimento",
    name: "experimento",
    instructions: "sistema",
    model: { id: "ollama/qwen3:8b", url: fake.baseUrl },
    tools: { okTool, emptyTool },
  });
  // O registro da F7a, alimentado pelos mesmos callbacks.
  const recorder = new ToolExecutionRecorder(() => 0);
  const hooks: string[] = [];
  const chunks: { type: string; payload: Loose }[] = [];
  const steps: Loose[][] = [];
  const result = await agent.generate([{ role: "user", content: "oi" }], {
    maxSteps: 5,
    toolChoice: "auto",
    modelSettings: { ...MODEL_SETTINGS },
    providerOptions: PROVIDER_OPTIONS,
    hooks: {
      beforeToolCall: (call) => {
        hooks.push(`before:${call.toolName}`);
        recorder.hooks.beforeToolCall(call);
      },
      afterToolCall: (call) => {
        hooks.push(`after:${call.toolName}`);
        recorder.hooks.afterToolCall(call);
      },
    },
    onChunk: (chunk) => {
      const type = String(loose(chunk)["type"]);
      if (type.startsWith("tool-")) chunks.push({ type, payload: payload(chunk) });
      recorder.onChunk(chunk);
    },
    onStepFinish: (step) => {
      steps.push(list(loose(step)["content"]).map(loose));
      recorder.onStepFinish(step);
    },
  });
  let recorded: unknown;
  try {
    recorded = recorder.finish(result.steps.length);
  } catch (error) {
    recorded = error;
  }
  return { result, hooks, chunks, steps, recorded, entered: [...entered] };
}

const INVALID_ARGUMENTS = (tool: string) =>
  `Tool "${tool}" received invalid arguments — the provided JSON could not be parsed. Please provide valid JSON arguments.`;

describe("6. arguments da tool call que não são JSON válido", () => {
  it.each([
    ["okTool", '{"q":"x"'],
    ["okTool", "não é json"],
    ["emptyTool", "{"],
  ] as const)("%s com %j: sem hooks e sem execute, tool-error, e ao modelo volta {} e o texto do Mastra", async (toolName, raw) => {
    const o = await observeRawArguments(toolName, raw);
    // (1) O texto bruto saiu do falso como roteirizado, e o provider o recebeu inteiro (delta do stream).
    const response = JSON.parse(fake.requests[0]?.rawResponse ?? "{}") as { choices: { message: { tool_calls: { function: { arguments: string } }[] } }[] };
    expect(response.choices[0]?.message.tool_calls[0]?.function.arguments).toBe(raw);
    expect(o.chunks.filter((c) => c.type === "tool-call-delta").map((c) => c.payload["argsTextDelta"])).toStrictEqual([raw]);
    // (2) Mecanismos: nenhum hook; tool-call sem args e tool-error com Error comum (não ToolNotFoundError).
    expect(o.hooks).toStrictEqual([]);
    const call = o.chunks.find((c) => c.type === "tool-call");
    expect(call?.payload).toMatchObject({ toolCallId: "A1", toolName });
    expect(call?.payload["args"]).toBeUndefined();
    const failure = o.chunks.find((c) => c.type === "tool-error");
    expect(failure?.payload["error"]).toBeInstanceOf(Error);
    expect(loose(failure?.payload["error"])["name"]).toBe("Error");
    expect(errorMessage(failure?.payload["error"])).toBe(INVALID_ARGUMENTS(toolName));
    expect(failure?.payload["args"]).toBeUndefined();
    // onStepFinish: a parte tool-call sem input; a tool-result com input {} e error-text.
    const [callPart, resultPart] = o.steps[0] ?? [];
    expect(callPart).toMatchObject({ type: "tool-call", toolCallId: "A1", toolName });
    expect(callPart?.["input"]).toBeUndefined();
    expect(resultPart).toMatchObject({ type: "tool-result", toolCallId: "A1", input: {}, output: { type: "error-text", value: INVALID_ARGUMENTS(toolName) } });
    // O Mastra escreve no console só toolCallId, toolName e o tamanho do texto (nunca o conteúdo):
    // "Error converting tool call input to JSON { toolCallId, toolName, inputLength }".
    // Resultado do generate: a tool call aparece, sem toolResult; o turno segue.
    expect(list(o.result.toolCalls).map((c) => payload(c)["toolCallId"])).toStrictEqual(["A1"]);
    expect(o.result.toolResults).toStrictEqual([]);
    expect(o.result.steps).toHaveLength(2);
    expect(o.result.text).toBe("fim");
    // (5) O execute não roda.
    expect(o.entered).toStrictEqual([]);
    // (4) Na requisição seguinte: arguments trocado por "{}" e a mensagem tool com o texto do Mastra.
    const messages = list(fake.requests[1]?.body["messages"]).map(loose);
    expect(messages.slice(2)).toStrictEqual([
      { role: "assistant", content: null, tool_calls: [{ id: "A1", type: "function", function: { name: toolName, arguments: "{}" } }] },
      { role: "tool", tool_call_id: "A1", content: INVALID_ARGUMENTS(toolName) },
    ]);
    // (3) Registro (ajuste da F7b, decisão do autor, 2026-11-29): FAILED, durationMs 0, args com o
    // texto bruto do modelo (os argsTextDelta concatenados), MODEL_ERROR com MALFORMED_ARGUMENTS e
    // result igual ao que chegou ao modelo. Não é erro de instrumentação.
    expect(o.recorded).toStrictEqual({
      executions: [{ sequence: 0, stepIndex: 0, name: toolName, status: "FAILED", durationMs: 0, origin: "MODEL", args: raw, result: INVALID_ARGUMENTS(toolName) }],
      diagnostics: [{ failureKind: "MODEL_ERROR", detail: "MALFORMED_ARGUMENTS" }],
    });
  });

  it("arguments vazio na tool de schema vazio: mesmo caminho, sem delta de texto", async () => {
    const o = await observeRawArguments("emptyTool", "");
    expect(o.chunks.filter((c) => c.type === "tool-call-delta")).toStrictEqual([]);
    expect(o.hooks).toStrictEqual([]);
    expect(o.entered).toStrictEqual([]);
    expect(errorMessage(o.chunks.find((c) => c.type === "tool-error")?.payload["error"])).toBe(INVALID_ARGUMENTS("emptyTool"));
    // Sem delta, args é a string vazia.
    expect(o.recorded).toMatchObject({
      executions: [{ name: "emptyTool", status: "FAILED", durationMs: 0, args: "" }],
      diagnostics: [{ failureKind: "MODEL_ERROR", detail: "MALFORMED_ARGUMENTS" }],
    });
  });
});

// F7b, rodada 1 (experimento): cancelamento e falhas do provider, base da classificação das falhas do
// turno. Agent mínimo, sem tools, uma chamada por teste.
async function generateOnce(options: { signal?: AbortSignal; structured?: boolean; noErrorDefaults?: boolean; url?: string }) {
  const agent = new Agent({
    id: "experimento-falhas",
    name: "experimento-falhas",
    instructions: "sistema",
    model: { id: "ollama/qwen3:8b", url: options.url ?? fake.baseUrl },
    ...(options.noErrorDefaults === true ? { errorProcessorDefaults: false } : {}),
  });
  try {
    const base = {
      maxSteps: 1,
      modelSettings: { ...MODEL_SETTINGS },
      ...(options.signal === undefined ? {} : { abortSignal: options.signal }),
    };
    const messages = [{ role: "user" as const, content: "oi" }];
    const result =
      options.structured === true
        ? await agent.generate(messages, { ...base, structuredOutput: { schema: z.strictObject({ a: z.string() }), errorStrategy: "warn" } })
        : await agent.generate(messages, base);
    return { thrown: undefined, result: { finishReason: result.finishReason, steps: result.steps, text: result.text } };
  } catch (error) {
    return { thrown: error, result: undefined };
  }
}

describe("cancelamento e falhas do provider (F7b, rodada 1)", () => {
  it.each([false, true])("prazo (AbortSignal.timeout), saída estruturada %s: sem exceção, finishReason aborted, sem passos", async (structured) => {
    fake.script([{ kind: "delayed", ms: 1_000, reply: text('{"a":"x"}') }]);
    const signal = AbortSignal.timeout(100);
    const { thrown, result } = await generateOnce({ signal, structured });
    expect(thrown).toBeUndefined();
    expect(result?.finishReason).toBe("aborted");
    expect(result?.steps).toStrictEqual([]);
    expect(result?.text).toBe("");
    expect(loose(signal.reason)["name"]).toBe("TimeoutError");
  });

  it("cancelamento por outra causa: o resultado é o mesmo; só o sinal distingue a causa", async () => {
    fake.script([{ kind: "delayed", ms: 1_000, reply: text("fim") }]);
    const deadline = AbortSignal.timeout(5_000);
    const caller = new AbortController();
    setTimeout(() => caller.abort(), 100);
    const { thrown, result } = await generateOnce({ signal: AbortSignal.any([deadline, caller.signal]) });
    expect(thrown).toBeUndefined();
    expect(result?.finishReason).toBe("aborted");
    expect(result?.steps).toStrictEqual([]);
    expect(deadline.aborted).toBe(false);
    expect(loose(caller.signal.reason)["name"]).toBe("AbortError");
  });

  // Espera cerca de 6 s (duas novas tentativas com 3 s entre elas): timeout próprio de 15 s.
  it("HTTP 500 com os processadores de erro padrão do Agent: três requisições, apesar de maxRetries 0", { timeout: 15_000 }, async () => {
    fake.script([{ kind: "http_error", status: 500 }, { kind: "http_error", status: 500 }, { kind: "http_error", status: 500 }]);
    const { thrown } = await generateOnce({});
    // StreamErrorRetryProcessor padrão (dist/agent-DtdQ6un6.js:2350-2372): maxRetries 2, 3 s entre elas.
    expect(fake.requests).toHaveLength(3);
    expect(loose(thrown)["name"]).toBe("AI_APICallError");
    expect(loose(thrown)["statusCode"]).toBe(500);
  });

  it("HTTP 500 com errorProcessorDefaults false: uma requisição e a exceção do provider", async () => {
    fake.script([{ kind: "http_error", status: 500 }]);
    const { thrown } = await generateOnce({ noErrorDefaults: true });
    expect(fake.requests).toHaveLength(1);
    expect(loose(thrown)["name"]).toBe("AI_APICallError");
    expect(loose(thrown)["statusCode"]).toBe(500);
  });

  it("conexão recusada com errorProcessorDefaults false: exceção do provider sem statusCode", async () => {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const { port } = probe.address() as AddressInfo;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const { thrown } = await generateOnce({ noErrorDefaults: true, url: `http://127.0.0.1:${port}/v1` });
    expect(loose(thrown)["name"]).toBe("AI_APICallError");
    expect(loose(thrown)["statusCode"]).toBeUndefined();
    expect(errorMessage(thrown)).toMatch(/^Cannot connect to API: connect ECONNREFUSED/);
  });

  it("fase 2 com cercas de código: o texto bruto vem com as cercas (o JSON.parse dele falha)", async () => {
    fake.script([text('```json\n{"a":"x"}\n```')]);
    const { result } = await generateOnce({ structured: true, noErrorDefaults: true });
    expect(result?.text).toBe('```json\n{"a":"x"}\n```');
    expect(() => JSON.parse(result?.text ?? "")).toThrow(SyntaxError);
  });
});

// Item 0e: a requisição real, capturada no servidor falso, comparada com os três corpos da projection.json.
describe("requisição efetiva ao provider (item 0e)", () => {
  const keysOf = (value: unknown) => Object.keys(loose(value)).sort();
  const projected = projection.requests;

  it("fase 1: POST /v1/chat/completions, JSON sem stream, mesmas chaves dos dois corpos da fase 1", async () => {
    await observe([toolCalls(["A1", "okTool", { q: "x" }]), text("fim")]);
    expect(fake.requests).toHaveLength(2);
    for (const [index, request] of fake.requests.entries()) {
      expect(request.method).toBe(projected[index]?.method);
      expect(request.path).toBe(projected[index]?.path);
      expect(request.headers["content-type"]).toBe("application/json");
      expect(request.body["stream"]).toBeUndefined();
      expect(keysOf(request.body)).toStrictEqual(keysOf(projected[index]?.body));
      expect(request.body).toMatchObject({
        model: "qwen3:8b",
        max_tokens: 512,
        temperature: 0,
        seed: 42,
        reasoning_effort: "none",
        tool_choice: "auto",
      });
      expect(keysOf(list(request.body["tools"])[0])).toStrictEqual(keysOf(projected[index]?.body.tools?.[0]));
    }
    expect(list(fake.requests[1]?.body["messages"]).map((m) => keysOf(m))).toStrictEqual(projected[1]?.body.messages.map((m) => keysOf(m)));
  });

  it("fase 2: structuredOutput sem tools gera response_format json_schema e as mesmas chaves do corpo da fase 2", async () => {
    fake.script([text('{"answer":"oi","confidence":"LOW"}')]);
    const agent = new Agent({
      id: "fase2",
      name: "fase2",
      instructions: "sistema",
      model: { id: "ollama/qwen3:8b", url: fake.baseUrl },
    });
    const result = await agent.generate([{ role: "user", content: "oi" }], {
      structuredOutput: {
        schema: z.strictObject({
          answer: z.string(),
          confidence: z.enum(["LOW", "HIGH"]),
        }),
        errorStrategy: "warn",
      },
      modelSettings: { ...MODEL_SETTINGS },
      maxSteps: 1,
      providerOptions: PROVIDER_OPTIONS,
    });
    expect(result.text).toBe('{"answer":"oi","confidence":"LOW"}');
    expect(fake.requests).toHaveLength(1);
    const request = fake.requests[0];
    expect(request?.path).toBe(projected[2]?.path);
    expect(request?.body["stream"]).toBeUndefined();
    expect(keysOf(request?.body)).toStrictEqual(keysOf(projected[2]?.body));
    const format = loose(request?.body["response_format"]);
    expect(keysOf(format)).toStrictEqual(keysOf(projected[2]?.body.response_format));
    expect(keysOf(format["json_schema"])).toStrictEqual(keysOf(projected[2]?.body.response_format?.json_schema));
    expect(format).toMatchObject({
      type: "json_schema",
      json_schema: { name: "response", strict: true },
    });
  });
});
