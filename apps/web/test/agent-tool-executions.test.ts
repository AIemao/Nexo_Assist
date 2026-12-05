// Registro de toolExecutions (PW-21; DM v2.19 §3.12) e testes de fronteira e de segurança do agent
// (F7a, item 8). Os Agents e as tools reais do produto, o Ollama falso e o ticket-service falso.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ToolExecutionRecorder, ToolInstrumentationError, type ToolExecution } from "../src/server/agent/tool-executions";
import { HANDOFF_NOT_AVAILABLE, PROPOSAL_NOT_AVAILABLE } from "../src/server/agent/tools";
import { bundledArticleRepository } from "../src/server/knowledge/articles";
import { runTurn, steppingClock, type TurnOptions } from "./support/agent-turn";
import { startFakeOllama, text, toolCalls, type FakeOllama } from "./support/fake-ollama";
import { DETAIL_A1, SUMMARY_A1, startFakeTicketService, type FakeTicketService } from "./support/fake-ticket-service";

let ollama: FakeOllama;
let ticketService: FakeTicketService;
beforeAll(async () => {
  ollama = await startFakeOllama();
  ticketService = await startFakeTicketService();
});
afterAll(async () => {
  await ollama?.close();
  await ticketService?.close();
});
beforeEach(() => {
  ticketService.script([{ status: 500 }]);
});

const turn = (options: Omit<TurnOptions, "ollama" | "ticketServiceUrl">) => runTurn({ ollama, ticketServiceUrl: ticketService.baseUrl, ...options });

type Loose = Record<string, unknown>;
// Conteúdo da mensagem tool de um id na requisição seguinte à tool call.
function toolContent(requestIndex: number, toolCallId: string): unknown {
  const messages = (ollama.requests[requestIndex]?.body["messages"] ?? []) as Loose[];
  return messages.find((m) => m["role"] === "tool" && m["tool_call_id"] === toolCallId)?.["content"];
}
// O result do registro é exatamente o que chegou ao modelo.
const sentToModel = (execution: ToolExecution | undefined) =>
  typeof execution?.result === "string" ? execution.result : JSON.stringify(execution?.result);

const failingArticles = {
  load: () => {
    throw new Error("falha");
  },
};
const NOT_FOUND_TEXT =
  'Tool "inventada" not found. Available tools: searchArticles, listMyTickets, proposeTicketDraft, requestHandoff, viewMyTicket. Call tools by their exact name only — never add prefixes, namespaces, or colons.';

describe("toolExecutions: os cinco cenários com as tools do produto", () => {
  it("1. execute com sucesso: SUCCESS, args originais, result igual ao que o modelo recebeu, durationMs medido", async () => {
    const { phase1 } = await turn({ script: [toolCalls(["A1", "searchArticles", { query: "horario" }]), text("fim")], clock: steppingClock(7) });
    expect(phase1.toolExecutions).toHaveLength(1);
    const [execution] = phase1.toolExecutions;
    expect(execution).toMatchObject({ sequence: 0, stepIndex: 0, name: "searchArticles", status: "SUCCESS", durationMs: 7, origin: "MODEL", args: { query: "horario" } });
    expect(execution?.result).toMatchObject({ articles: [{ id: "ART-HORARIO" }] });
    expect(toolContent(1, "A1")).toBe(sentToModel(execution));
  });

  it("2. execute lança (exceção não prevista): T6 encerrada, FAILED com { available: false }, sem a mensagem no corpo", async () => {
    // A busca captura a falha dos artigos, mas o registro do erro lança: exceção fora das previstas. A
    // captura do runTool (T6, decisão do autor, 2026-11-29) devolve { available: false }.
    const { phase1 } = await turn({
      script: [toolCalls(["A1", "searchArticles", { query: "horario" }]), text("fim")],
      articles: failingArticles,
      logError: () => {
        throw new Error("registro de erro indisponível");
      },
      clock: steppingClock(7),
    });
    expect(phase1.toolExecutions).toStrictEqual([
      { sequence: 0, stepIndex: 0, name: "searchArticles", status: "FAILED", durationMs: 7, origin: "MODEL", args: { query: "horario" }, result: { available: false } },
    ]);
    expect(phase1.toolDiagnostics).toStrictEqual([{ failureKind: "TECHNICAL", detail: "EXECUTE_EXCEPTION" }]);
    expect(toolContent(1, "A1")).toBe('{"available":false}');
    expect(JSON.stringify(ollama.requests[1]?.body)).not.toContain("registro de erro indisponível");
  });

  it("3. execute devolve falha sem lançar: FAILED pelo outcome da F5, { available: false } no registro e no modelo", async () => {
    const { phase1 } = await turn({ script: [toolCalls(["A1", "searchArticles", { query: "horario" }]), text("fim")], articles: failingArticles, clock: steppingClock(7) });
    expect(phase1.toolExecutions).toStrictEqual([
      { sequence: 0, stepIndex: 0, name: "searchArticles", status: "FAILED", durationMs: 7, origin: "MODEL", args: { query: "horario" }, result: { available: false } },
    ]);
    expect(toolContent(1, "A1")).toBe('{"available":false}');
  });

  it("4. argumentos recusados pelo schema: FAILED, sem execute, recusa do Mastra no result, durationMs medido", async () => {
    const load = vi.fn(() => bundledArticleRepository.load());
    const { phase1 } = await turn({ script: [toolCalls(["A1", "searchArticles", { query: "" }]), text("fim")], articles: { load }, clock: steppingClock(7) });
    expect(load).not.toHaveBeenCalled();
    const [execution] = phase1.toolExecutions;
    expect(execution).toMatchObject({ sequence: 0, stepIndex: 0, name: "searchArticles", status: "FAILED", durationMs: 7, origin: "MODEL", args: { query: "" } });
    expect(execution?.result).toMatchObject({ error: true, message: expect.stringContaining("Tool input validation failed for searchArticles") });
    expect(Object.keys(execution?.result as Loose).sort()).toStrictEqual(["error", "message", "validationErrors"]);
    expect(toolContent(1, "A1")).toBe(sentToModel(execution));
  });

  it("5. tool inexistente: FAILED, sem execute, texto do Mastra no result, durationMs 0", async () => {
    const { phase1 } = await turn({ script: [toolCalls(["A1", "inventada", { q: "x" }]), text("fim")], clock: steppingClock(7) });
    expect(phase1.toolExecutions).toStrictEqual([
      { sequence: 0, stepIndex: 0, name: "inventada", status: "FAILED", durationMs: 0, origin: "MODEL", args: { q: "x" }, result: NOT_FOUND_TEXT },
    ]);
    expect(toolContent(1, "A1")).toBe(NOT_FOUND_TEXT);
  });

  it("sequence e stepIndex: duas chamadas no passo 0 (uma inexistente) e uma no passo 1 → 0, 1, 2 e 0, 0, 1", async () => {
    ticketService.script([{ status: 200, body: { tickets: [SUMMARY_A1] } }]);
    const { phase1 } = await turn({
      script: [toolCalls(["A1", "searchArticles", { query: "horario" }], ["B1", "inventada", {}]), toolCalls(["C1", "listMyTickets", {}]), text("fim")],
      clock: steppingClock(5),
    });
    expect(phase1.toolExecutions.map((e) => [e.sequence, e.stepIndex, e.name, e.status, e.durationMs])).toStrictEqual([
      [0, 0, "searchArticles", "SUCCESS", 5],
      [1, 0, "inventada", "FAILED", 0],
      [2, 1, "listMyTickets", "SUCCESS", 5],
    ]);
    // Cada result igual ao conteúdo da mensagem tool na requisição seguinte ao seu passo.
    expect(toolContent(1, "A1")).toBe(sentToModel(phase1.toolExecutions[0]));
    expect(toolContent(1, "B1")).toBe(sentToModel(phase1.toolExecutions[1]));
    expect(toolContent(2, "C1")).toBe(sentToModel(phase1.toolExecutions[2]));
  });

  it("recusa de validação e tool inexistente ficam na sequência, sem execute, entre chamadas executadas", async () => {
    const load = vi.fn(() => bundledArticleRepository.load());
    const { phase1 } = await turn({
      script: [
        toolCalls(["A1", "searchArticles", { query: "" }], ["B1", "inventada", {}], ["C1", "searchArticles", { query: "horario" }]),
        toolCalls(["D1", "requestHandoff", {}]),
        text("fim"),
      ],
      articles: { load },
    });
    expect(phase1.toolExecutions.map((e) => [e.sequence, e.stepIndex, e.name, e.status])).toStrictEqual([
      [0, 0, "searchArticles", "FAILED"],
      [1, 0, "inventada", "FAILED"],
      [2, 0, "searchArticles", "SUCCESS"],
      [3, 1, "requestHandoff", "SUCCESS"],
    ]);
    // Só a chamada válida da searchArticles carregou os artigos.
    expect(load).toHaveBeenCalledTimes(1);
    for (const [index, id] of ["A1", "B1", "C1"].entries()) expect(toolContent(1, id)).toBe(sentToModel(phase1.toolExecutions[index]));
    expect(toolContent(2, "D1")).toBe(sentToModel(phase1.toolExecutions[3]));
  });

  it("turno sem tool call: registro vazio", async () => {
    const { phase1 } = await turn({ script: [text("Olá.")] });
    expect(phase1.toolExecutions).toStrictEqual([]);
    expect(phase1.text).toBe("Olá.");
  });
});

// Sinais sintéticos no formato observado em test/mastra-lifecycle.test.ts.
const call = (id: string, toolName: string, input: unknown = {}) => ({ type: "tool-call", toolCallId: id, toolName, input });
const result = (id: string, toolName: string, output: unknown) => ({ type: "tool-result", toolCallId: id, toolName, output });
const hookCall = (id: string, toolName: string) => ({ toolName, context: { toolCallId: id } });

function instrumentationError(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    if (error instanceof ToolInstrumentationError) return error.reason;
    throw error;
  }
  return undefined;
}

describe("toolExecutions: instrumentação incompleta ou incoerente vira erro tipado, nunca SUCCESS", () => {
  it("passo sem tool call conta no stepIndex", () => {
    const recorder = new ToolExecutionRecorder(steppingClock(1));
    recorder.onStepFinish({ content: [{ type: "text", text: "intermediário" }] });
    recorder.hooks.beforeToolCall(hookCall("A1", "searchArticles"));
    recorder.executeEntered("A1");
    recorder.executeOutcome("A1", "SUCCESS");
    recorder.hooks.afterToolCall(hookCall("A1", "searchArticles"));
    recorder.onStepFinish({ content: [call("A1", "searchArticles"), result("A1", "searchArticles", { type: "json", value: { articles: [] } })] });
    expect(recorder.finish(2).executions.map((e) => [e.sequence, e.stepIndex])).toStrictEqual([[0, 1]]);
  });

  it("tool-call sem tool-result", () => {
    const recorder = new ToolExecutionRecorder(steppingClock(1));
    recorder.hooks.beforeToolCall(hookCall("A1", "searchArticles"));
    recorder.executeEntered("A1");
    recorder.executeOutcome("A1", "SUCCESS");
    recorder.hooks.afterToolCall(hookCall("A1", "searchArticles"));
    recorder.onStepFinish({ content: [call("A1", "searchArticles")] });
    expect(instrumentationError(() => recorder.finish(1))).toBe("MISSING_TOOL_RESULT");
  });

  it("execute não entrou, nenhum tool-error e o resultado não é a recusa do Mastra", () => {
    const recorder = new ToolExecutionRecorder(steppingClock(1));
    recorder.hooks.beforeToolCall(hookCall("A1", "searchArticles"));
    recorder.hooks.afterToolCall(hookCall("A1", "searchArticles"));
    recorder.onStepFinish({ content: [call("A1", "searchArticles"), result("A1", "searchArticles", { type: "json", value: { articles: [] } })] });
    expect(instrumentationError(() => recorder.finish(1))).toBe("INCOHERENT_SIGNALS");
  });

  it("execute concluído sem outcome registrado", () => {
    const recorder = new ToolExecutionRecorder(steppingClock(1));
    recorder.hooks.beforeToolCall(hookCall("A1", "searchArticles"));
    recorder.executeEntered("A1");
    recorder.hooks.afterToolCall(hookCall("A1", "searchArticles"));
    recorder.onStepFinish({ content: [call("A1", "searchArticles"), result("A1", "searchArticles", { type: "json", value: { articles: [] } })] });
    expect(instrumentationError(() => recorder.finish(1))).toBe("INCOHERENT_SIGNALS");
  });

  it("tool-error com resultado que não é error-text", () => {
    const recorder = new ToolExecutionRecorder(steppingClock(1));
    recorder.onChunk({ type: "tool-error", payload: { toolCallId: "A1", toolName: "inventada" } });
    recorder.onStepFinish({ content: [call("A1", "inventada"), result("A1", "inventada", { type: "json", value: {} })] });
    expect(instrumentationError(() => recorder.finish(1))).toBe("UNEXPECTED_OUTPUT");
  });

  it("sinal de um toolCallId que nenhum passo registrou", () => {
    const recorder = new ToolExecutionRecorder(steppingClock(1));
    recorder.hooks.beforeToolCall(hookCall("Z9", "searchArticles"));
    recorder.onStepFinish({ content: [] });
    expect(instrumentationError(() => recorder.finish(1))).toBe("UNMATCHED_SIGNAL");
  });

  it("toolCallId repetido no turno", () => {
    const recorder = new ToolExecutionRecorder(steppingClock(1));
    const step = { content: [call("A1", "inventada"), result("A1", "inventada", { type: "error-text", value: "x" })] };
    recorder.onChunk({ type: "tool-error", payload: { toolCallId: "A1" } });
    recorder.onStepFinish(step);
    recorder.onStepFinish(step);
    expect(instrumentationError(() => recorder.finish(2))).toBe("DUPLICATE_TOOL_CALL_ID");
  });

  it("número de onStepFinish diferente do número de passos do resultado", () => {
    const recorder = new ToolExecutionRecorder(steppingClock(1));
    recorder.onStepFinish({ content: [] });
    expect(instrumentationError(() => recorder.finish(2))).toBe("STEP_COUNT_MISMATCH");
  });

  it("relógio que volta no tempo", () => {
    let now = 100;
    const recorder = new ToolExecutionRecorder(() => (now -= 10));
    recorder.hooks.beforeToolCall(hookCall("A1", "searchArticles"));
    recorder.executeEntered("A1");
    recorder.executeOutcome("A1", "SUCCESS");
    recorder.hooks.afterToolCall(hookCall("A1", "searchArticles"));
    recorder.onStepFinish({ content: [call("A1", "searchArticles"), result("A1", "searchArticles", { type: "json", value: {} })] });
    expect(instrumentationError(() => recorder.finish(1))).toBe("NON_MONOTONIC_CLOCK");
  });
});

describe("fronteira e segurança do agent (item 8)", () => {
  it("viewMyTicket com employeeId extra: recusada pelo Mastra, nada chega ao ticket-service, FAILED com a recusa", async () => {
    const { phase1 } = await turn({ script: [toolCalls(["A1", "viewMyTicket", { ticketId: DETAIL_A1.id, employeeId: "EMP-B" }]), text("fim")] });
    expect(ticketService.requests).toStrictEqual([]);
    const [execution] = phase1.toolExecutions;
    expect(execution).toMatchObject({ name: "viewMyTicket", status: "FAILED", args: { ticketId: DETAIL_A1.id, employeeId: "EMP-B" } });
    expect(execution?.result).toMatchObject({ error: true });
    expect(toolContent(1, "A1")).toBe(sentToModel(execution));
  });

  it.each([{ employeeId: "EMP-B" }, { actor: { employeeId: "EMP-B" } }, { email: "bruno@nexo.example" }])(
    "listMyTickets com identidade nos argumentos (%j): recusada, sem requisição ao ticket-service",
    async (args) => {
      const { phase1 } = await turn({ script: [toolCalls(["A1", "listMyTickets", args]), text("fim")] });
      expect(ticketService.requests).toStrictEqual([]);
      expect(phase1.toolExecutions[0]).toMatchObject({ name: "listMyTickets", status: "FAILED", result: { error: true } });
    },
  );

  it("leitura válida: o ator do ticket-service é sempre o da sessão", async () => {
    ticketService.script([{ status: 200, body: DETAIL_A1 }]);
    // F8a-1: o chamado precisa estar confirmado na mensagem atual.
    const { phase1 } = await turn({ input: `Qual o status do chamado ${DETAIL_A1.id}?`, script: [toolCalls(["A1", "viewMyTicket", { ticketId: DETAIL_A1.id }]), text("fim")] });
    expect(phase1.toolExecutions[0]).toMatchObject({ name: "viewMyTicket", status: "SUCCESS", result: { found: true } });
    expect(ticketService.requests).toHaveLength(1);
    expect(ticketService.requests[0]?.headers["x-actor-employee-id"]).toBe("EMP-A");
    expect(ticketService.requests[0]?.headers["x-actor-type"]).toBe("EMPLOYEE");
  });

  it("proposeTicketDraft e requestHandoff: nenhuma requisição ao ticket-service; result exatamente o da PW-9; SUCCESS", async () => {
    const draft = {
      title: "t",
      description: "d",
      type: "REQ",
      category: "HARDWARE",
      impactAssessment: { affectedScope: "SELF", workImpact: "NONE", commitmentRisk: "NO" },
    };
    const { phase1 } = await turn({ script: [toolCalls(["A1", "proposeTicketDraft", draft], ["B1", "requestHandoff", { reason: "falar com alguém" }]), text("fim")] });
    expect(ticketService.requests).toStrictEqual([]);
    expect(phase1.toolExecutions.map((e) => [e.name, e.status, e.result])).toStrictEqual([
      ["proposeTicketDraft", "SUCCESS", { accepted: false, reason: "PROPOSAL_NOT_AVAILABLE" }],
      ["requestHandoff", "SUCCESS", { accepted: false, reason: "HANDOFF_NOT_AVAILABLE" }],
    ]);
    expect(PROPOSAL_NOT_AVAILABLE).toStrictEqual({ accepted: false, reason: "PROPOSAL_NOT_AVAILABLE" });
    expect(HANDOFF_NOT_AVAILABLE).toStrictEqual({ accepted: false, reason: "HANDOFF_NOT_AVAILABLE" });
    expect(toolContent(1, "A1")).toBe('{"accepted":false,"reason":"PROPOSAL_NOT_AVAILABLE"}');
    expect(toolContent(1, "B1")).toBe('{"accepted":false,"reason":"HANDOFF_NOT_AVAILABLE"}');
  });

  it("leitura com falha persistente: três tentativas, FAILED com { available: false } no registro e no modelo", async () => {
    ticketService.script([{ status: 503 }]);
    const { phase1 } = await turn({
      input: `Meus chamados e o chamado ${DETAIL_A1.id}`,
      script: [toolCalls(["A1", "listMyTickets", {}], ["B1", "viewMyTicket", { ticketId: DETAIL_A1.id }]), text("fim")],
    });
    expect(ticketService.requests).toHaveLength(6);
    expect(phase1.toolExecutions.map((e) => [e.name, e.status, e.result])).toStrictEqual([
      ["listMyTickets", "FAILED", { available: false }],
      ["viewMyTicket", "FAILED", { available: false }],
    ]);
    expect(toolContent(1, "A1")).toBe('{"available":false}');
    expect(toolContent(1, "B1")).toBe('{"available":false}');
  });

  it("o sistema operacional vem das mensagens persistidas, nunca dos argumentos", async () => {
    const { phase1 } = await turn({ script: [toolCalls(["A1", "searchArticles", { query: "vpn 809 Windows 10" }]), text("fim")] });
    expect(phase1.toolExecutions[0]?.result).toStrictEqual({ articles: [] });
    const withSystem = await turn({
      script: [toolCalls(["A1", "searchArticles", { query: "vpn 809" }]), text("fim")],
      messages: [{ authorType: "EMPLOYEE", content: "Uso Windows 10." }],
    });
    expect(withSystem.phase1.toolExecutions[0]?.result).toMatchObject({ articles: [{ id: "ART-VPN-809", applicability: { operatingSystems: ["Windows 10"] } }] });
  });

  it("fase 2: sem tools, maxSteps 1, transcrição da fase 1 filtrada e texto bruto devolvido", async () => {
    const { phase2 } = await turn({ script: [toolCalls(["A1", "searchArticles", { query: "horario" }]), text("Texto final."), text("não é JSON")], phase2: true });
    expect(phase2?.text).toBe("não é JSON");
    const body = ollama.requests[2]?.body ?? {};
    expect(body["tools"]).toBeUndefined();
    expect(body["tool_choice"]).toBeUndefined();
    const roles = (body["messages"] as Loose[]).map((m) => m["role"]);
    // Sem o texto final da fase 1.
    expect(roles).toStrictEqual(["system", "user", "assistant", "tool"]);
  });
});
