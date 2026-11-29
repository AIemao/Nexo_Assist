// F7a, item 0d (experimento): ciclo de vida de uma tool call no @mastra/core 1.81.0, com o Ollama
// falso e tools mínimas criadas só aqui. Cada teste fixa o comportamento observado em cada mecanismo
// (beforeToolCall, afterToolCall, onChunk, onStepFinish, resultado do generate) e o que voltou ao
// modelo na requisição seguinte. Não é código de produção; serve de base para a instrumentação de
// toolExecutions e falha se uma atualização do Mastra mudar o ciclo.
import { Agent } from "@mastra/core/agent";
import { createTool } from "@mastra/core/tools";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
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
