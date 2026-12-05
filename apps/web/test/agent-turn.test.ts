// Turno do agent em memória (F7b): a máquina de estados da AF D25 (uma transição por teste), os fatos do
// turno, a classificação das falhas, o prazo, a PW-19, o logger e a captura do T6. Os Agents e as tools
// reais do produto, com o Ollama falso e o ticket-service falso.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createPhaseAgents } from "../src/server/agent/agent";
import { toMessages } from "../src/server/agent/phases";
import { AGENT_TOOL_NAMES, createAgentTools } from "../src/server/agent/tools";
import { TurnContextMissingError } from "../src/server/agent/tools/turn-context";
import { runTurn, type TurnOutcome } from "../src/server/agent/turn";
import { fire, TURN_TRANSITIONS, TurnTransitionError } from "../src/server/agent/turn-machine";
import { bundledArticleRepository } from "../src/server/knowledge/articles";
import { logError } from "../src/server/observability/error-log";
import { createTicketServiceClient } from "../src/server/ticket-service/client";
import { runAgentTurn, SESSION_ACTOR, VALID_INTERPRETATION, type AgentTurnOptions } from "./support/agent-turn";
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
afterEach(() => {
  vi.restoreAllMocks();
});

const turn = (options: Omit<AgentTurnOptions, "ollama" | "ticketServiceUrl">) => runAgentTurn({ ollama, ticketServiceUrl: ticketService.baseUrl, ...options });
const interp = (intent: string, extra: Record<string, unknown> = {}) => JSON.stringify({ intent, confidence: "HIGH", entities: {}, missingFields: [], ...extra });
const failingArticles = {
  load: () => {
    throw new Error("falha");
  },
};
const HORARIO = "Qual é o horário de atendimento do service desk?";

function completed(outcome: TurnOutcome) {
  if (outcome.kind !== "COMPLETED") throw new Error(`turno falhou: ${JSON.stringify(outcome.failure)}`);
  return outcome;
}
function failedOutcome(outcome: TurnOutcome) {
  if (outcome.kind !== "FAILED") throw new Error("turno concluído quando devia falhar");
  return outcome;
}

describe("tabela de transições", () => {
  it("cada estado e evento tem uma única transição, salvo a avaliação (T11, T12, T13)", () => {
    expect(TURN_TRANSITIONS.map((t) => t.id)).toStrictEqual(["T1", "T2", "T3", "T4", "T5", "T6", "T7", "T8", "T8b", "T9", "T10", "T11", "T12", "T13"]);
    const base = { search: "NONE" as const, g1: true, evidenceViolation: false, condition2Violations: 0 };
    expect(fire("AVALIACAO", "EVALUATED", { ...base, evidenceViolation: true, condition2Violations: 1 }).map((t) => t.id)).toStrictEqual(["T12", "T13"]);
    expect(() => fire("CONCLUIDO", "PHASE1_DONE", base)).toThrow(TurnTransitionError);
  });
});

describe("máquina de estados da D25: uma transição por teste", () => {
  it("T1: fase 1 concluída → fase 2 preliminar, com o registro MODEL e os estados da busca e das leituras", async () => {
    const outcome = completed(await turn({ script: [toolCalls(["A1", "searchArticles", { query: "horario" }]), text("fim"), text(interp("ANSWER_KB"))] }));
    expect(outcome.transitions[0]).toBe("T1");
    expect(outcome.toolExecutions.map((e) => [e.name, e.origin, e.status])).toStrictEqual([["searchArticles", "MODEL", "SUCCESS"]]);
    expect(outcome.facts.search).toBe("COMPLETED");
    expect(outcome.facts.reads).toStrictEqual({ listMyTickets: "NONE", viewMyTicket: [] });
  });

  it("T2: falha na fase 1 (provider 500) → FALHA, sem interpretação, uma requisição", async () => {
    const outcome = failedOutcome(await turn({ script: [{ kind: "http_error", status: 500 }] }));
    expect(outcome.transitions).toStrictEqual(["T2"]);
    expect(outcome.failure).toStrictEqual({ class: "PROVIDER_UNAVAILABLE", phase: "PHASE1", status: 500 });
    expect(outcome.diagnostics).toStrictEqual({ toolExecutions: null, toolDiagnostics: null, persistable: false });
    expect(ollama.requests).toHaveLength(1);
  });

  it("T3: fase 2 preliminar sem JSON → FALHA_ESTRUTURAL, com o registro só para diagnóstico", async () => {
    const outcome = failedOutcome(await turn({ script: [toolCalls(["A1", "searchArticles", { query: "horario" }]), text("fim"), text("não é JSON")] }));
    expect(outcome.transitions).toStrictEqual(["T1", "T3"]);
    expect(outcome.failure).toStrictEqual({ class: "INTERPRETATION_NOT_JSON", phase2: "PRELIMINARY", detail: "INVALID_JSON" });
    expect(outcome.diagnostics.persistable).toBe(false);
    expect(outcome.diagnostics.toolExecutions?.map((e) => e.name)).toStrictEqual(["searchArticles"]);
  });

  it("T4: busca do modelo falhou → P-G, sem recuperação; a condição 2 é avaliada mesmo assim", async () => {
    // Decisão 6 do adendo: busca MODEL falhou e I1 viola SD-INTERP-001.
    const i1 = interp("CREATE_TICKET", { entities: { category: "NETWORK_VPN" }, missingFields: ["CATEGORY"] });
    const outcome = completed(await turn({ script: [toolCalls(["A1", "searchArticles", { query: "vpn" }]), text("fim"), text(i1)], articles: failingArticles }));
    expect(outcome.transitions).toStrictEqual(["T1", "T4", "T13"]);
    expect(outcome.facts.search).toBe("FAILED");
    expect(outcome.facts.recovery).toStrictEqual({ applied: false });
    expect(outcome.fixedPair).toStrictEqual({ outcome: "ANSWER", reasonCode: "TOOL_FAILURE" });
    expect(outcome.facts.condition2.violations).toStrictEqual(["SD-INTERP-001"]);
    expect(outcome.facts.appliedRules).toStrictEqual(["SD-INTERP-001"]);
    expect(ollama.requests).toHaveLength(3);
  });

  it("T4: recusa de validação da searchArticles conta como busca que falhou (AF :381)", async () => {
    const outcome = completed(await turn({ script: [toolCalls(["A1", "searchArticles", { query: "" }]), text("fim"), text(interp("CREATE_TICKET"))] }));
    expect(outcome.transitions).toStrictEqual(["T1", "T4", "T11"]);
    expect(outcome.toolDiagnostics).toStrictEqual([{ failureKind: "MODEL_ERROR", detail: "VALIDATION_REFUSAL" }]);
  });

  it("T4: argumentos malformados na searchArticles também contam como busca que falhou", async () => {
    const outcome = completed(await turn({ script: [toolCalls(["A1", "searchArticles", '{"query":"vpn"']), text("fim"), text(interp("CREATE_TICKET"))] }));
    expect(outcome.transitions).toStrictEqual(["T1", "T4", "T11"]);
    expect(outcome.toolExecutions[0]).toMatchObject({ status: "FAILED", durationMs: 0, args: '{"query":"vpn"' });
    expect(outcome.toolDiagnostics).toStrictEqual([{ failureKind: "MODEL_ERROR", detail: "MALFORMED_ARGUMENTS" }]);
    expect(outcome.fixedPair).toStrictEqual({ outcome: "ANSWER", reasonCode: "TOOL_FAILURE" });
  });

  it("T5: G1, G2 e G3 → recuperação, com SD-SEARCH-001 e a consulta igual à mensagem atual", async () => {
    const outcome = completed(await turn({ script: [text("Vou verificar."), text(interp("ANSWER_KB")), text(interp("ANSWER_KB"))], input: HORARIO }));
    expect(outcome.transitions.slice(0, 2)).toStrictEqual(["T1", "T5"]);
    expect(outcome.facts.appliedRules).toContain("SD-SEARCH-001");
    expect(outcome.toolExecutions).toMatchObject([{ sequence: 0, stepIndex: 1, name: "searchArticles", origin: "CODE", status: "SUCCESS", args: { query: HORARIO } }]);
  });

  it("T5: pedido expresso de chamado (CREATE_TICKET) sem busca também dispara a recuperação", async () => {
    const outcome = completed(await turn({ script: [text("Vou abrir."), text(interp("CREATE_TICKET")), text(interp("CREATE_TICKET"))], input: "Quero abrir um chamado." }));
    expect(outcome.transitions).toStrictEqual(["T1", "T5", "T7", "T10", "T11"]);
    expect(outcome.interpretation.intent).toBe("CREATE_TICKET");
  });

  it("T7: busca CODE com sucesso → segunda fase 2; item CODE com o result enviado ao modelo", async () => {
    const outcome = completed(await turn({ script: [text("Vou verificar."), text(interp("ANSWER_KB")), text(interp("ANSWER_KB"))], input: HORARIO }));
    expect(outcome.transitions).toStrictEqual(["T1", "T5", "T7", "T10", "T11"]);
    expect(ollama.requests).toHaveLength(3);
    const code = outcome.toolExecutions[0];
    const tool = (ollama.requests[2]?.body["messages"] as Record<string, unknown>[]).find((m) => m["role"] === "tool");
    expect(tool?.["content"]).toBe(JSON.stringify(code?.result));
    expect(outcome.facts.recovery).toStrictEqual({ applied: true, status: "SUCCESS", articleIds: ["ART-HORARIO"], phase1TextGroundedOnRecovery: false });
    expect(outcome.phase1Text).toBe("Vou verificar.");
  });

  it("T8: busca CODE que falha → P-G, item CODE sem result, condição 2 sobre I1, sem segunda fase 2", async () => {
    const i1 = interp("ANSWER_KB", { entities: { category: "HARDWARE" }, missingFields: ["CATEGORY"] });
    const outcome = completed(await turn({ script: [text("Vou verificar."), text(i1)], input: HORARIO, articles: failingArticles }));
    expect(outcome.transitions).toStrictEqual(["T1", "T5", "T8", "T12", "T13"]);
    expect(ollama.requests).toHaveLength(2);
    expect(outcome.toolExecutions).toStrictEqual([{ sequence: 0, stepIndex: 1, name: "searchArticles", status: "FAILED", durationMs: expect.any(Number), origin: "CODE", args: { query: HORARIO } }]);
    expect(outcome.toolDiagnostics).toStrictEqual([{ failureKind: "TECHNICAL", detail: "OUTCOME_FAILED" }]);
    expect(outcome.facts.recovery).toStrictEqual({ applied: true, status: "FAILED", phase1TextGroundedOnRecovery: false });
    expect(outcome.fixedPair).toStrictEqual({ outcome: "ANSWER", reasonCode: "TOOL_FAILURE" });
    expect(outcome.facts.condition2.violations).toStrictEqual(["SD-INTERP-001"]);
    expect(outcome.facts.appliedRules).toStrictEqual(["SD-SEARCH-001", "SD-KB-002", "SD-INTERP-001"]);
    // No histórico, a execução sem result é omitida.
    expect(toMessages([{ role: "user", content: HORARIO }, { role: "assistant", content: outcome.phase1Text, toolExecutions: outcome.toolExecutions }], "E agora?")).toStrictEqual([
      { role: "user", content: HORARIO },
      { role: "assistant", content: "Vou verificar." },
      { role: "user", content: "E agora?" },
    ]);
  });

  it("T8: exceção dentro da executeSearchArticles (registro de erro que lança) também é T8, sem vazar", async () => {
    const outcome = completed(
      await turn({
        script: [text("Vou verificar."), text(interp("ANSWER_KB"))],
        input: HORARIO,
        articles: failingArticles,
        logError: () => {
          throw new Error("registro indisponível");
        },
      }),
    );
    expect(outcome.transitions.slice(0, 3)).toStrictEqual(["T1", "T5", "T8"]);
    expect(outcome.toolDiagnostics).toStrictEqual([{ failureKind: "TECHNICAL", detail: "EXECUTE_EXCEPTION" }]);
  });

  it("T8b: exceção fora da executeSearchArticles → ORCHESTRATION_ERROR (step RECOVERY)", async () => {
    // O relógio só é lido no passo da recuperação (a fase 1 não chamou tool).
    const outcome = failedOutcome(
      await turn({
        script: [text("Vou verificar."), text(interp("ANSWER_KB"))],
        input: HORARIO,
        clock: () => {
          throw new Error("relógio");
        },
      }),
    );
    expect(outcome.transitions).toStrictEqual(["T1", "T5", "T8b"]);
    expect(outcome.failure).toStrictEqual({ class: "ORCHESTRATION_ERROR", step: "RECOVERY", errorType: "Error" });
  });

  it("T9: segunda fase 2 recusada pelo Zod → FALHA_ESTRUTURAL na recuperação", async () => {
    const outcome = failedOutcome(await turn({ script: [text("Vou verificar."), text(interp("ANSWER_KB")), text('{"intent":"QUALQUER"}')], input: HORARIO }));
    expect(outcome.transitions).toStrictEqual(["T1", "T5", "T7", "T9"]);
    expect(outcome.failure).toStrictEqual({ class: "INTERPRETATION_SCHEMA", phase2: "RECOVERY" });
    expect(outcome.diagnostics.toolExecutions?.map((e) => e.origin)).toStrictEqual(["CODE"]);
  });

  it("T10: a interpretação da segunda fase 2 substitui a preliminar", async () => {
    const outcome = completed(await turn({ script: [text("Vou verificar."), text(interp("ANSWER_KB")), text(interp("CLARIFY"))], input: HORARIO }));
    expect(outcome.transitions).toStrictEqual(["T1", "T5", "T7", "T10", "T11"]);
    expect(outcome.interpretation.intent).toBe("CLARIFY");
  });

  it("T11: sem violação → concluído sem par fixo", async () => {
    const outcome = completed(await turn({ script: [toolCalls(["A1", "searchArticles", { query: "horario" }]), text("fim"), text(interp("ANSWER_KB"))] }));
    expect(outcome.transitions).toStrictEqual(["T1", "T6", "T11"]);
    expect(outcome.fixedPair).toBeUndefined();
    expect(outcome.facts.turnArticleIds).toStrictEqual(["ART-HORARIO"]);
    expect(outcome.facts.appliedRules).toStrictEqual([]);
  });

  it("T13: violação da condição 2 → ASK + INSUFFICIENT_INFORMATION, com o ID violado", async () => {
    const i1 = interp("CLARIFY", { entities: { operatingSystem: "Windows 11" } });
    const outcome = completed(await turn({ script: [text("Qual sistema?"), text(i1)], messages: [{ authorType: "EMPLOYEE", content: "Uso Windows 10." }] }));
    expect(outcome.transitions).toStrictEqual(["T1", "T6", "T13"]);
    expect(outcome.fixedPair).toStrictEqual({ outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION" });
    expect(outcome.facts.appliedRules).toStrictEqual(["SD-INTERP-002"]);
  });

  it("T6: G1 falso (fluxo ativo) → sem recuperação, mesmo sem busca e com ANSWER_KB", async () => {
    const outcome = completed(
      await turn({
        script: [text("Certo."), text(interp("ANSWER_KB"))],
        input: HORARIO,
        interactionContext: { flow: "CREATE_TICKET", stage: "COLLECTING_DETAILS" },
      }),
    );
    expect(outcome.transitions).toStrictEqual(["T1", "T6", "T12"]);
    expect(outcome.facts.recovery).toStrictEqual({ applied: false });
    expect(ollama.requests).toHaveLength(2);
  });

  it("T6: intenção fora de G2 (HANDOFF) nunca dispara a recuperação", async () => {
    const outcome = completed(await turn({ script: [text("Vou chamar."), text(interp("HANDOFF"))], input: "Quero falar com uma pessoa." }));
    expect(outcome.transitions).toStrictEqual(["T1", "T6", "T11"]);
  });
});

describe("T12: ANSWER_KB sem artigo como evidência no turno (guarda geral)", () => {
  it("(1) nenhuma busca, sem recuperação (G1 falso), ANSWER_KB", async () => {
    const outcome = completed(await turn({ script: [text("Certo."), text(interp("ANSWER_KB"))], interactionContext: { flow: "TICKET_LOOKUP", stage: "SELECTING_TICKET" } }));
    expect(outcome.transitions).toStrictEqual(["T1", "T6", "T12"]);
    expect(outcome.facts.evidenceViolation).toBe(true);
    expect(outcome.facts.appliedRules).toStrictEqual(["SD-KB-002"]);
    expect(outcome.fixedPair).toStrictEqual({ outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION" });
  });

  it("(2) busca MODEL SUCCESS sem artigo (SUCCESS com zero artigos não é P-G)", async () => {
    const outcome = completed(await turn({ script: [toolCalls(["A1", "searchArticles", { query: "saldo de ferias" }]), text("fim"), text(interp("ANSWER_KB"))] }));
    expect(outcome.facts.search).toBe("COMPLETED");
    expect(outcome.transitions).toStrictEqual(["T1", "T6", "T12"]);
  });

  it("(3) recuperação CODE SUCCESS sem artigo", async () => {
    const outcome = completed(await turn({ script: [text("Vou ver."), text(interp("ANSWER_KB")), text(interp("ANSWER_KB"))], input: "A impressora não imprime." }));
    expect(outcome.transitions).toStrictEqual(["T1", "T5", "T7", "T10", "T12"]);
    expect(outcome.facts.appliedRules).toStrictEqual(["SD-SEARCH-001", "SD-KB-002"]);
  });

  it("(4) recuperação CODE SUCCESS com artigo: sem violação", async () => {
    const outcome = completed(await turn({ script: [text("Vou ver."), text(interp("ANSWER_KB")), text(interp("ANSWER_KB"))], input: HORARIO }));
    expect(outcome.transitions).toStrictEqual(["T1", "T5", "T7", "T10", "T11"]);
    expect(outcome.facts.evidenceViolation).toBe(false);
  });
});

describe("busca CODE e histórico", () => {
  it("a consulta CODE é só a mensagem atual (a anterior falava de VPN, a atual de impressora)", async () => {
    const outcome = completed(
      await turn({
        script: [text("Vou ver."), text(interp("CREATE_TICKET")), text(interp("CREATE_TICKET"))],
        history: [
          { role: "user", content: "Minha VPN dá erro 809 no Windows 10." },
          { role: "assistant", content: "Entendi." },
        ],
        input: "A impressora não imprime.",
        messages: [
          { authorType: "EMPLOYEE", content: "Minha VPN dá erro 809 no Windows 10." },
          { authorType: "AGENT", content: "Entendi." },
          { authorType: "EMPLOYEE", content: "A impressora não imprime." },
        ],
      }),
    );
    expect(outcome.toolExecutions[0]).toMatchObject({ origin: "CODE", args: { query: "A impressora não imprime." }, result: { articles: [] } });
  });

  it("argumentos malformados no histórico voltam como input {}", () => {
    const messages = toMessages(
      [{ role: "assistant", content: "fim", toolExecutions: [{ sequence: 0, name: "searchArticles", status: "FAILED", args: '{"query":"x"', result: "erro do Mastra" }] }],
      "oi",
    );
    expect(messages[0]).toStrictEqual({ role: "assistant", content: [{ type: "tool-call", toolCallId: "hist-0-0", toolName: "searchArticles", input: {} }] });
  });
});

describe("registro: argumentos reparados, malformados e tool inexistente", () => {
  it("argumentos reparados pelo Mastra: args é o objeto que o execute recebeu, com argumentsRepaired", async () => {
    const outcome = completed(await turn({ script: [toolCalls(["A1", "searchArticles", "{'query':'horario'}"]), text("fim"), text(interp("ANSWER_KB"))] }));
    expect(outcome.toolExecutions[0]).toMatchObject({ status: "SUCCESS", args: { query: "horario" } });
    expect(outcome.toolDiagnostics).toStrictEqual([{ argumentsRepaired: true }]);
  });

  it.each([
    ["chaves sem aspas", '{query:"horario"}'],
    ["vírgula final", '{"query":"horario",}'],
    ["prefixo <|…|>", '<|call|>{"query":"horario"}'],
  ])("reparo com %s", async (_label, raw) => {
    const outcome = completed(await turn({ script: [toolCalls(["A1", "searchArticles", raw]), text("fim"), text(interp("ANSWER_KB"))] }));
    expect(outcome.toolExecutions[0]?.args).toStrictEqual({ query: "horario" });
    expect(outcome.toolDiagnostics[0]?.argumentsRepaired).toBe(true);
  });

  it("tool inexistente: UNKNOWN_TOOL pela lista de nomes registrados", async () => {
    const outcome = completed(await turn({ script: [toolCalls(["A1", "inventada", {}]), text("fim"), text(interp("CLARIFY"))] }));
    expect(outcome.toolDiagnostics).toStrictEqual([{ failureKind: "MODEL_ERROR", detail: "UNKNOWN_TOOL" }]);
  });

  it("tool inexistente com argumentos malformados: UNKNOWN_TOOL, args com o texto bruto", async () => {
    const outcome = completed(await turn({ script: [toolCalls(["A1", "inventada", "{"]), text("fim"), text(interp("CLARIFY"))] }));
    expect(outcome.toolExecutions[0]).toMatchObject({ name: "inventada", status: "FAILED", durationMs: 0 });
    expect(outcome.toolDiagnostics).toStrictEqual([{ failureKind: "MODEL_ERROR", detail: "UNKNOWN_TOOL" }]);
  });

  it("AGENT_TOOL_NAMES é a lista das tools registradas, na ordem", () => {
    const tools = createAgentTools({ articles: bundledArticleRepository, ticketService: createTicketServiceClient({ baseUrl: ticketService.baseUrl }), logError: () => {} });
    expect([...AGENT_TOOL_NAMES]).toStrictEqual(Object.keys(tools));
  });
});

describe("leituras: R1–R4 (com TECHNICAL_REJECTION)", () => {
  it("R1 NONE e R2 COMPLETED", async () => {
    ticketService.script([{ status: 200, body: { tickets: [SUMMARY_A1] } }]);
    const outcome = completed(await turn({ script: [toolCalls(["A1", "listMyTickets", {}]), text("fim"), text(interp("LIST_MY_TICKETS"))] }));
    expect(outcome.facts.reads).toStrictEqual({ listMyTickets: "COMPLETED", viewMyTicket: [] });
  });

  it("R3 TECHNICAL_FAILURE: falha que persiste depois do retry (503)", async () => {
    ticketService.script([{ status: 503 }]);
    const outcome = completed(await turn({ script: [toolCalls(["A1", "listMyTickets", {}]), text("fim"), text(interp("LIST_MY_TICKETS"))] }));
    expect(outcome.facts.reads.listMyTickets).toBe("TECHNICAL_FAILURE");
    expect(outcome.toolDiagnostics).toStrictEqual([{ failureKind: "TECHNICAL", detail: "OUTCOME_FAILED", technicalReason: "UNAVAILABLE" }]);
    // A F7b não decide par para leituras: fica para a F8.
    expect(outcome.fixedPair).toBeUndefined();
  });

  it("R3b TECHNICAL_REJECTION: 4xx, sem retry, distinto da falha persistente", async () => {
    ticketService.script([{ status: 400, body: { code: "X" } }]);
    const outcome = completed(await turn({ script: [toolCalls(["A1", "listMyTickets", {}]), text("fim"), text(interp("LIST_MY_TICKETS"))] }));
    expect(outcome.facts.reads.listMyTickets).toBe("TECHNICAL_REJECTION");
    expect(outcome.toolDiagnostics[0]).toStrictEqual({ failureKind: "TECHNICAL", detail: "OUTCOME_FAILED", technicalReason: "REJECTED" });
    expect(ticketService.requests).toHaveLength(1);
  });

  it("R4 MODEL_ERROR: só recusa de validação (identidade nos argumentos)", async () => {
    const outcome = completed(await turn({ script: [toolCalls(["A1", "listMyTickets", { employeeId: "EMP-B" }]), text("fim"), text(interp("LIST_MY_TICKETS"))] }));
    expect(outcome.facts.reads.listMyTickets).toBe("MODEL_ERROR");
  });

  it("viewMyTicket por ticketId; uma SUCCESS e uma falha da mesma leitura → COMPLETED", async () => {
    ticketService.script([{ status: 200, body: DETAIL_A1 }, { status: 503 }]);
    const outcome = completed(
      await turn({
        // F8a-1: os dois chamados confirmados na mensagem atual (forma a).
        input: `Quero ver o chamado ${DETAIL_A1.id} e o chamado INC-2.`,
        script: [toolCalls(["A1", "viewMyTicket", { ticketId: DETAIL_A1.id }], ["B1", "viewMyTicket", { ticketId: "INC-2" }], ["C1", "viewMyTicket", { ticketId: "INC-2", x: 1 }]), text("fim"), text(interp("VIEW_TICKET"))],
      }),
    );
    expect(outcome.facts.reads.viewMyTicket).toStrictEqual([
      { ticketId: DETAIL_A1.id, state: "COMPLETED" },
      { ticketId: "INC-2", state: "TECHNICAL_FAILURE" },
    ]);
  });

  it("precedência: falha persistente prevalece sobre rejeição e sobre erro do modelo", async () => {
    const { readStateOf } = await import("../src/server/agent/turn-facts");
    const item = (status: "SUCCESS" | "FAILED", diagnostic: Record<string, unknown>) => ({
      execution: { sequence: 0, stepIndex: 0, name: "listMyTickets", status, durationMs: 0, origin: "MODEL" as const, args: {} },
      diagnostic,
    });
    expect(readStateOf([])).toBe("NONE");
    expect(readStateOf([item("FAILED", { failureKind: "MODEL_ERROR" }), item("FAILED", { failureKind: "TECHNICAL", technicalReason: "REJECTED" })])).toBe("TECHNICAL_REJECTION");
    expect(readStateOf([item("FAILED", { failureKind: "TECHNICAL", technicalReason: "REJECTED" }), item("FAILED", { failureKind: "TECHNICAL", detail: "EXECUTE_EXCEPTION" })])).toBe("TECHNICAL_FAILURE");
    expect(readStateOf([item("FAILED", { failureKind: "TECHNICAL" }), item("SUCCESS", {})])).toBe("COMPLETED");
  });
});

describe("T6: exceção inesperada nas tools de leitura (decisão de 2026-11-29)", () => {
  it.each([
    ["searchArticles", "knowledge", toolCalls(["A1", "searchArticles", { query: "horario" }])],
    ["listMyTickets", "tickets", toolCalls(["A1", "listMyTickets", {}])],
    ["viewMyTicket", "tickets", toolCalls(["A1", "viewMyTicket", { ticketId: "INC-1" }])],
  ] as const)("%s: { available: false }, FAILED com EXECUTE_EXCEPTION e registro só de tipo", async (tool, context, call) => {
    // O registro do erro lança na primeira chamada (dentro da função da F5/F6): a exceção escapa da
    // execução e o runTool a captura; o segundo registro (o do runTool) funciona.
    const records: unknown[] = [];
    let calls = 0;
    const outcome = completed(
      await turn({
        script: [call, text("fim"), text(interp("CLARIFY"))],
        // F8a-1: a viewMyTicket só lê o chamado confirmado na mensagem atual.
        ...(tool === "viewMyTicket" ? { input: "Qual o status do chamado INC-1?" } : {}),
        articles: failingArticles,
        ticketService: { listMyTickets: async () => ({ kind: "unavailable" }), viewTicket: async () => ({ kind: "unavailable" }) },
        logError: (record) => {
          calls++;
          if (calls === 1) throw new Error("mensagem do logger");
          records.push(record);
        },
      }),
    );
    expect(outcome.toolExecutions[0]).toMatchObject({ status: "FAILED", result: { available: false } });
    expect(outcome.toolDiagnostics).toStrictEqual([{ failureKind: "TECHNICAL", detail: "EXECUTE_EXCEPTION" }]);
    expect(records).toStrictEqual([{ context, errorType: "Error" }]);
    expect(JSON.stringify(ollama.requests[1]?.body)).not.toContain("mensagem do logger");
  });

  it("logError que sempre lança: nada escapa para o Mastra e o resultado continua { available: false }", async () => {
    const outcome = completed(
      await turn({
        script: [toolCalls(["A1", "listMyTickets", {}]), text("fim"), text(interp("CLARIFY"))],
        ticketService: { listMyTickets: async () => ({ kind: "unavailable" }), viewTicket: async () => ({ kind: "unavailable" }) },
        logError: () => {
          throw new Error("logger quebrado");
        },
      }),
    );
    expect(outcome.toolExecutions[0]).toMatchObject({ status: "FAILED", result: { available: false } });
    expect(JSON.stringify(ollama.requests[1]?.body)).not.toContain("logger quebrado");
  });

  it("sem contexto do turno ou sem toolCallId: erro de programação, fora da captura", async () => {
    const tools = createAgentTools({ articles: bundledArticleRepository, ticketService: createTicketServiceClient({ baseUrl: ticketService.baseUrl }), logError: () => {} });
    const execute = tools.listMyTickets.execute as (input: unknown, context: unknown) => Promise<unknown>;
    await expect(execute({}, {})).rejects.toBeInstanceOf(TurnContextMissingError);
    await expect(execute({}, { requestContext: { get: () => ({}) } })).rejects.toBeInstanceOf(TurnContextMissingError);
  });

  it("as tools sem efeito não ganham a captura (comportamento inalterado)", async () => {
    const outcome = completed(await turn({ script: [toolCalls(["A1", "requestHandoff", {}]), text("fim"), text(interp("HANDOFF"))] }));
    expect(outcome.toolExecutions[0]).toMatchObject({ status: "SUCCESS", result: { accepted: false, reason: "HANDOFF_NOT_AVAILABLE" } });
  });
});

describe("prazo do turno e cancelamento", () => {
  const deadlineOf = (ms: number) => () => AbortSignal.timeout(ms);

  it("TURN_TIMEOUT na fase 1", async () => {
    const outcome = failedOutcome(await turn({ script: [{ kind: "delayed", ms: 1_000, reply: text("fim") }], deadline: deadlineOf(100) }));
    expect(outcome.failure).toStrictEqual({ class: "TURN_TIMEOUT", phase: "PHASE1" });
    expect(outcome.transitions).toStrictEqual(["T2"]);
  });

  it("cancelamento depois de uma tool executada: finish() não é chamado (sem falso erro de instrumentação)", async () => {
    ticketService.script([{ status: 200, body: { tickets: [] } }]);
    const outcome = failedOutcome(
      await turn({ script: [toolCalls(["A1", "listMyTickets", {}]), { kind: "delayed", ms: 1_000, reply: text("fim") }], deadline: deadlineOf(300) }),
    );
    expect(outcome.failure).toStrictEqual({ class: "TURN_TIMEOUT", phase: "PHASE1" });
    expect(outcome.diagnostics.toolExecutions).toBeNull();
  });

  it("TURN_TIMEOUT na fase 2 preliminar; a busca CODE não roda depois do cancelamento", async () => {
    const load = vi.fn(() => bundledArticleRepository.load());
    const outcome = failedOutcome(
      await turn({ script: [text("Vou ver."), { kind: "delayed", ms: 1_000, reply: text(interp("ANSWER_KB")) }], input: HORARIO, articles: { load }, deadline: deadlineOf(300) }),
    );
    expect(outcome.failure).toStrictEqual({ class: "TURN_TIMEOUT", phase: "PRELIMINARY" });
    expect(outcome.transitions).toStrictEqual(["T1", "T2"]);
    expect(load).not.toHaveBeenCalled();
  });

  it("TURN_TIMEOUT na segunda fase 2 (recuperação), com o mesmo sinal do turno", async () => {
    const outcome = failedOutcome(
      await turn({ script: [text("Vou ver."), text(interp("ANSWER_KB")), { kind: "delayed", ms: 1_000, reply: text(VALID_INTERPRETATION) }], input: HORARIO, deadline: deadlineOf(400) }),
    );
    expect(outcome.failure).toStrictEqual({ class: "TURN_TIMEOUT", phase: "RECOVERY" });
    expect(outcome.transitions).toStrictEqual(["T1", "T5", "T7", "T2"]);
  });

  it("TURN_CANCELLED pelo sinal externo (o prazo não estourou)", async () => {
    const caller = new AbortController();
    setTimeout(() => caller.abort(), 100);
    const outcome = failedOutcome(await turn({ script: [{ kind: "delayed", ms: 1_000, reply: text("fim") }], signal: caller.signal }));
    expect(outcome.failure).toStrictEqual({ class: "TURN_CANCELLED", phase: "PHASE1" });
  });
});

describe("PW-19: uma tentativa só, nas duas fases", () => {
  it("HTTP 500 na fase 2 preliminar: uma requisição dessa fase", async () => {
    const outcome = failedOutcome(await turn({ script: [text("fim"), { kind: "http_error", status: 500 }] }));
    expect(outcome.failure).toStrictEqual({ class: "PROVIDER_UNAVAILABLE", phase: "PRELIMINARY", status: 500 });
    expect(ollama.requests).toHaveLength(2);
  });

  it("HTTP 400 → PROVIDER_REJECTED", async () => {
    const outcome = failedOutcome(await turn({ script: [{ kind: "http_error", status: 400 }] }));
    expect(outcome.failure).toStrictEqual({ class: "PROVIDER_REJECTED", phase: "PHASE1", status: 400 });
    expect(ollama.requests).toHaveLength(1);
  });

  async function refusedUrl(): Promise<string> {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const { port } = probe.address() as AddressInfo;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    return `http://127.0.0.1:${port}/v1`;
  }

  it.each(["PHASE1", "PRELIMINARY"] as const)("conexão recusada na %s: uma tentativa, sem a espera de 3 s", async (phase) => {
    const tools = createAgentTools({ articles: bundledArticleRepository, ticketService: createTicketServiceClient({ baseUrl: ticketService.baseUrl }), logError: () => {} });
    const refused = createPhaseAgents(await refusedUrl(), tools);
    const working = createPhaseAgents(ollama.baseUrl, tools);
    ollama.script([text("fim")]);
    const started = performance.now();
    const outcome = await runTurn(
      { history: [], input: "oi", persistedMessages: [], actor: SESSION_ACTOR, interactionContext: { flow: "NONE", stage: "IDLE" } },
      { agents: phase === "PHASE1" ? refused : { phase1: working.phase1, phase2: refused.phase2 }, articles: bundledArticleRepository, logError: () => {} },
    );
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(failedOutcome(outcome).failure).toStrictEqual({ class: "PROVIDER_UNAVAILABLE", phase });
  });
});

describe("logs e console: nada de mensagem do provider, stack ou argumentos", () => {
  function captureOutput() {
    const lines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => (lines.push(String(chunk)), true));
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => (lines.push(String(chunk)), true));
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void lines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")));
    }
    return lines;
  }

  it("5xx do provider: só a linha do registro técnico, sem a mensagem nem o stack", async () => {
    const lines = captureOutput();
    await turn({ script: [{ kind: "http_error", status: 500 }], logError });
    const output = lines.join("\n");
    expect(output).not.toContain("erro roteirizado do Ollama falso");
    expect(output).not.toMatch(/\n\s+at /);
    expect(output).not.toContain("Upstream LLM API error");
    expect(lines.map((line) => JSON.parse(line))).toStrictEqual([
      { event: "unexpected_error", context: "agent", errorType: "AI_APICallError", failureClass: "PROVIDER_UNAVAILABLE", phase: "PHASE1", status: 500 },
    ]);
  });

  it("argumento malformado: só o console.error do Mastra com toolCallId, toolName e inputLength", async () => {
    const lines = captureOutput();
    const raw = '{"query":"segredo-do-turno"';
    await turn({ script: [toolCalls(["A1", "searchArticles", raw]), text("fim"), text(interp("CREATE_TICKET"))], logError });
    const output = lines.join("\n");
    expect(output).not.toContain("segredo-do-turno");
    expect(lines).toStrictEqual([`Error converting tool call input to JSON {"toolCallId":"A1","toolName":"searchArticles","inputLength":${raw.length}}`]);
  });
});

describe("missingFields nunca é autoridade", () => {
  it("só a SD-INTERP-001 olha o missingFields: o resto do turno é igual", async () => {
    const base = { entities: { category: "NETWORK_VPN" } };
    const script = (missingFields: string[]) => [toolCalls(["A1", "searchArticles", { query: "horario" }]), text("fim"), text(interp("ANSWER_KB", { ...base, missingFields }))];
    const a = completed(await turn({ script: script(["TITLE", "DESCRIPTION", "TYPE"]) }));
    const b = completed(await turn({ script: script(["CATEGORY"]) }));
    expect(a.facts.condition2.violations).toStrictEqual([]);
    expect(b.facts.condition2.violations).toStrictEqual(["SD-INTERP-001"]);
    const without001 = (o: typeof a) => ({ ...o.facts, condition2: { ...o.facts.condition2, violations: [] }, appliedRules: o.facts.appliedRules.filter((r) => r !== "SD-INTERP-001") });
    expect(without001(b)).toStrictEqual(without001(a));
    expect(b.transitions.filter((t) => t !== "T13")).toStrictEqual(a.transitions.filter((t) => t !== "T11"));
  });
});
