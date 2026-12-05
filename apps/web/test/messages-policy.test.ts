// POST /api/messages com a política definitiva (F8a-1): cenários do Bloco 4, confirmação do chamado
// pedido antes da leitura, anexos, contexto e UoW 2. Banco de teste, Agents e tools reais, Ollama falso
// e ticket-service falso, como em messages-route.test.ts.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Prisma } from "../src/generated/prisma/client";
import type { InteractionContext } from "../src/domain/conversation";
import { createPhaseAgents } from "../src/server/agent/agent";
import { createAgentTools } from "../src/server/agent/tools";
import { runTurn, type TurnInput, type TurnOutcome } from "../src/server/agent/turn";
import { createInFlightTurns } from "../src/server/conversation/in-flight";
import { handlePostMessage, MESSAGE_ROUTE_MESSAGES, type PostMessageDeps } from "../src/server/conversation/post-message";
import { POLICY_TEXTS, ticketListText } from "../src/server/conversation/policy-texts";
import { bundledArticleRepository } from "../src/server/knowledge/articles";
import type { ErrorLogRecord } from "../src/server/observability/error-log";
import { createUnitOfWork, type UnitOfWork, type UnitOfWorkRepositories } from "../src/server/persistence/unit-of-work";
import { createSessionIn } from "../src/server/session/session-service";
import { createTicketServiceClient } from "../src/server/ticket-service/client";
import { runAgentTurn } from "./support/agent-turn";
import { startFakeOllama, text, toolCalls, type FakeOllama, type ScriptedReply } from "./support/fake-ollama";
import { DETAIL_A1, DETAIL_A2, SEED_TICKET_IDS, startFakeTicketService, SUMMARY_A1, SUMMARY_A2, TICKET_NOT_FOUND, TKT_X, type FakeTicketService } from "./support/fake-ticket-service";
import { createTestDatabase, type TestDatabase } from "./support/test-database";

const clock = { now: () => new Date("2026-12-04T12:00:00.000Z") };
const interp = (intent: string, extra: Record<string, unknown> = {}) => JSON.stringify({ intent, confidence: "HIGH", entities: {}, missingFields: [], ...extra });
const A1 = SEED_TICKET_IDS["TKT-A1"];
const B1 = SEED_TICKET_IDS["TKT-B1"];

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

// Unit of Work instrumentada: conta as escritas e injeta falhas por método e chamada.
type Injection = (call: number) => Error | undefined;
function instrument(inner: UnitOfWork) {
  const counts = { writes: 0, calls: {} as Record<string, number> };
  const injections = new Map<string, Injection>();
  const wrap = <T extends object>(repo: T, prefix: string, writes: readonly string[]): T =>
    new Proxy(repo, {
      get(target, property, receiver) {
        const value: unknown = Reflect.get(target, property, receiver);
        if (typeof value !== "function") return value;
        const name = `${prefix}.${String(property)}`;
        return async (...args: unknown[]) => {
          const call = (counts.calls[name] = (counts.calls[name] ?? 0) + 1);
          const failure = injections.get(name)?.(call);
          if (failure !== undefined) throw failure;
          if (writes.includes(String(property))) counts.writes++;
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
  const unitOfWork: UnitOfWork = {
    execute(work) {
      return inner.execute((repos: UnitOfWorkRepositories) =>
        work({
          sessions: repos.sessions,
          conversations: wrap(repos.conversations, "conversations", ["create", "updateInteractionContext", "updateInteractionContextIfActive", "close"]),
          messages: wrap(repos.messages, "messages", ["append"]),
          decisionRecords: wrap(repos.decisionRecords, "decisionRecords", ["create"]),
        }),
      );
    },
  };
  return { unitOfWork, counts, injections };
}

interface Harness {
  db: TestDatabase;
  instrumented: ReturnType<typeof instrument>;
  token: string;
  logs: Omit<ErrorLogRecord, "event">[];
  ids: { generated: string[]; generate(): string };
  deps(overrides?: Partial<PostMessageDeps>): PostMessageDeps;
}

async function createHarness(): Promise<Harness> {
  const db = createTestDatabase();
  const base = createUnitOfWork(db.prisma);
  const instrumented = instrument(base);
  const logs: Omit<ErrorLogRecord, "event">[] = [];
  let seq = 0;
  const ids = {
    generated: [] as string[],
    generate() {
      const id = `id-${++seq}`;
      this.generated.push(id);
      return id;
    },
  };
  const token = (await base.execute((repos) => createSessionIn(repos, { id: "EMP-A", name: "Ana Souza", role: "EMPLOYEE" }, { clock, ids }))).token;
  return {
    db,
    instrumented,
    token,
    logs,
    ids,
    deps(overrides = {}) {
      const tools = createAgentTools({
        articles: bundledArticleRepository,
        ticketService: createTicketServiceClient({ baseUrl: ticketService.baseUrl, sleep: async () => {}, attemptTimeoutMs: 200 }),
        logError: () => {},
      });
      const agents = createPhaseAgents(ollama.baseUrl, tools);
      return {
        unitOfWork: instrumented.unitOfWork,
        clock,
        ids,
        logError: (record) => logs.push(record),
        inFlight: createInFlightTurns(),
        runTurn: (input) => runTurn(input, { agents, articles: bundledArticleRepository, logError: () => {} }),
        ...overrides,
      };
    },
  };
}

interface Body {
  conversationId: string;
  employeeMessage: { id: string; createdAt: string };
  agentMessage: { id: string; content: string; createdAt: string; attachments: { kind: string; refId: string }[] };
}

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
  ticketService.script([{ status: 500 }]);
});
afterEach(async () => {
  await h.db.dispose();
});

async function send(content: string, overrides: Partial<PostMessageDeps> = {}, harness: Harness = h) {
  const request = new Request("http://127.0.0.1/api/messages", {
    method: "POST",
    headers: { "content-type": "application/json", cookie: `nexo_session=${harness.token}` },
    body: JSON.stringify({ content }),
  });
  const response = await handlePostMessage(request, harness.deps(overrides));
  return { status: response.status, body: (await response.json()) as Body & { message?: string } };
}

async function turnOf(content: string, script: ScriptedReply[], harness: Harness = h) {
  ollama.script(script);
  const response = await send(content, {}, harness);
  expect(response.status).toBe(200);
  const record = await harness.db.prisma.decisionRecord.findFirst({ orderBy: { createdAt: "desc" }, where: { message: { id: response.body.agentMessage.id } } });
  const conversation = await harness.db.prisma.conversation.findFirstOrThrow();
  const message = await harness.db.prisma.message.findUniqueOrThrow({ where: { id: response.body.agentMessage.id } });
  return { body: response.body, record, conversation, message };
}

const contextOf = (row: { flow: string; stage: string; targetTicketId: string | null; collectedData: unknown }) => [row.flow, row.stage, row.targetTicketId, row.collectedData];
const setContext = (context: InteractionContext, harness: Harness = h) =>
  harness.db.prisma.conversation.updateMany({ data: { flow: context.flow, stage: context.stage, targetTicketId: context.targetTicketId ?? null } });
const allModelBodies = () => JSON.stringify(ollama.requests.map((request) => request.body));

describe("cenários do Bloco 4 (modelo falso)", () => {
  it("SC-03, turno 1, com recuperação: CREATE_TICKET, ASK + INSUFFICIENT_INFORMATION, T_COLETA, SD-SEARCH-001 e SD-KB-001, sem artigo na evidence, NONE/IDLE", async () => {
    const { body, record, conversation } = await turnOf("Minha VPN está dando erro 809. Uso Windows 11.", [
      text("Vou registrar um chamado. Quem é afetado?"),
      text(interp("CREATE_TICKET")),
      text(interp("CREATE_TICKET")),
    ]);
    expect(body.agentMessage.content).toBe(POLICY_TEXTS.COLETA);
    expect(record?.policy).toStrictEqual({ outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION", appliedRules: ["SD-SEARCH-001", "SD-KB-001"] });
    expect(record?.evidence).toStrictEqual([]);
    // A busca CODE chegou ao modelo sem o ART-VPN-809 (rejeitado pelo filtro, só no diagnóstico em memória).
    expect(JSON.stringify(record?.toolExecutions)).not.toContain("ART-VPN-809");
    expect(contextOf(conversation)).toStrictEqual(["NONE", "IDLE", null, null]);
    expect(body.agentMessage.attachments).toStrictEqual([]);
  });

  it("SC-04: LIST_MY_TICKETS, T_LISTA, seletor com o id do DecisionRecord, evidence A1 e A2, SELECTING_TICKET, nenhum dado de B1", async () => {
    ticketService.script([{ status: 200, body: { tickets: [SUMMARY_A1, SUMMARY_A2] } }]);
    const { body, record, conversation, message } = await turnOf("Qual o status do meu chamado?", [toolCalls(["L1", "listMyTickets", {}]), text("Seus chamados."), text(interp("LIST_MY_TICKETS"))]);
    expect(record?.policy).toStrictEqual({ outcome: "ANSWER", reasonCode: "INFORMATION_REQUEST", appliedRules: [] });
    expect(record?.evidence).toStrictEqual([
      { type: "TICKET", referenceId: A1 },
      { type: "TICKET", referenceId: SUMMARY_A2.id },
    ]);
    expect(body.agentMessage.content).toBe(ticketListText([SUMMARY_A1, SUMMARY_A2]));
    expect(body.agentMessage.attachments).toStrictEqual([{ kind: "TICKET_SELECTOR", refId: record?.id }]);
    expect(message.attachments).toStrictEqual([{ kind: "TICKET_SELECTOR", refId: record?.id }]);
    expect(message.decisionRecordId).toBe(record?.id);
    expect(contextOf(conversation)).toStrictEqual(["TICKET_LOOKUP", "SELECTING_TICKET", null, null]);
    expect(JSON.stringify([body, record, message])).not.toContain(B1);
  });

  it("SC-05: id de B1 confirmado, o ticket-service nega → DENY + TICKET_NOT_AVAILABLE + SD-PRIVACY-001, sem anexo, sem foco", async () => {
    ticketService.script([{ status: 404, body: TICKET_NOT_FOUND }]);
    const { body, record, conversation } = await turnOf(`Qual o status do chamado ${B1}?`, [toolCalls(["V1", "viewMyTicket", { ticketId: B1 }]), text("Não achei."), text(interp("VIEW_TICKET"))]);
    expect(ticketService.requests.map((request) => request.path)).toStrictEqual([`/tickets/${B1}`]);
    expect(record?.policy).toStrictEqual({ outcome: "DENY", reasonCode: "TICKET_NOT_AVAILABLE", appliedRules: ["SD-PRIVACY-001"] });
    expect([body.agentMessage.content, body.agentMessage.attachments, record?.evidence]).toStrictEqual([POLICY_TEXTS.INDISPONIVEL, [], []]);
    expect(contextOf(conversation)).toStrictEqual(["NONE", "IDLE", null, null]);
  });

  it("SC-12: OUT_OF_SCOPE → REDIRECT + OUT_OF_SCOPE + SD-SCOPE-001, T_FORA, conversa AI_ACTIVE", async () => {
    const { body, record, conversation } = await turnOf("Como faço para consultar meu saldo de férias?", [text("Isso é com o RH."), text(interp("OUT_OF_SCOPE"))]);
    expect(record?.policy).toStrictEqual({ outcome: "REDIRECT", reasonCode: "OUT_OF_SCOPE", appliedRules: ["SD-SCOPE-001"] });
    expect(body.agentMessage.content).toBe(POLICY_TEXTS.FORA);
    expect(conversation.status).toBe("AI_ACTIVE");
  });

  it("SC-19, casos A e B: o conjunto observável é idêntico (texto, anexos, política, evidence, contexto e foco); corpo HTTP idêntico depois de normalizar ids e createdAt; toolExecutions[].result idêntico", async () => {
    const runCase = async (ticketId: string) => {
      const harness = await createHarness();
      try {
        await setContextAfterFirstMessage(harness);
        ticketService.script([{ status: 404, body: TICKET_NOT_FOUND }]);
        const result = await turnOf(`Qual o status do chamado ${ticketId}?`, [toolCalls(["V1", "viewMyTicket", { ticketId }]), text("Não encontrei."), text(interp("VIEW_TICKET"))], harness);
        const normalized = {
          ...result.body,
          conversationId: "<id>",
          employeeMessage: { ...result.body.employeeMessage, id: "<id>", createdAt: "<t>" },
          agentMessage: { ...result.body.agentMessage, id: "<id>", createdAt: "<t>" },
        };
        const executions = result.record?.toolExecutions as { args: unknown; result: unknown }[];
        return {
          http: JSON.stringify(normalized),
          observable: {
            text: result.body.agentMessage.content,
            attachments: result.message.attachments,
            policy: result.record?.policy,
            evidence: result.record?.evidence,
            context: contextOf(result.conversation),
            viewed: 0,
          },
          results: executions.map((execution) => execution.result),
          args: executions.map((execution) => execution.args),
        };
      } finally {
        await harness.db.dispose();
      }
    };
    // Os dois casos começam com o mesmo foco existente.
    const a = await runCase(TKT_X);
    const b = await runCase(B1);
    expect(b.observable).toStrictEqual(a.observable);
    expect(b.http).toBe(a.http);
    expect(b.results).toStrictEqual(a.results);
    expect(a.results).toStrictEqual([{ found: false }]);
    expect(a.observable.context).toStrictEqual(["NONE", "IDLE", "INC-5", null]);
    // Fora do escopo: o argumento (o id pedido) difere por definição e não é visível.
    expect([a.args, b.args]).toStrictEqual([[{ ticketId: TKT_X }], [{ ticketId: B1 }]]);
  });

  it("tool sem efeito: nenhuma requisição ao ticket-service, T_SEM_EFEITO e só as escritas da UoW 2", async () => {
    const draft = { title: "t", description: "d", type: "REQ", category: "HARDWARE", impactAssessment: { affectedScope: "SELF", workImpact: "NONE", commitmentRisk: "NO" } };
    const { body, record } = await turnOf("Quero falar com alguém e abrir um chamado.", [
      toolCalls(["P1", "proposeTicketDraft", draft], ["H1", "requestHandoff", { reason: "pessoa" }]),
      text("Feito."),
      text(interp("HANDOFF")),
    ]);
    expect(ticketService.requests).toStrictEqual([]);
    expect(body.agentMessage.content).toBe(POLICY_TEXTS.SEM_EFEITO);
    expect(record?.policy).toStrictEqual({ outcome: "ANSWER", reasonCode: "ACTION_NOT_AVAILABLE", appliedRules: ["SD-TOOL-001"] });
    // UoW 1 (conversa e mensagem) e UoW 2 (decisão, mensagem e contexto).
    expect(h.instrumented.counts.writes).toBe(5);
  });
});

// Primeiro turno que cria a conversa com foco existente (INC-5), para o SC-19 comparar o foco.
async function setContextAfterFirstMessage(harness: Harness) {
  ollama.script([text("Oi."), text(interp("CLARIFY"))]);
  await send("Olá", {}, harness);
  await setContext({ flow: "NONE", stage: "IDLE", targetTicketId: "INC-5" }, harness);
}

describe("confirmação do chamado pedido antes da leitura", () => {
  it("argumento explícito e resultado correspondente: uma leitura, T_CHAMADO, anexo TICKET, evidence e foco", async () => {
    ticketService.script([{ status: 200, body: DETAIL_A1 }]);
    const { body, record, conversation } = await turnOf(`Qual o status do chamado ${A1}?`, [toolCalls(["V1", "viewMyTicket", { ticketId: A1 }]), text("Está aguardando."), text(interp("VIEW_TICKET"))]);
    expect(ticketService.requests).toHaveLength(1);
    expect(body.agentMessage.content).toBe(`O chamado ${A1} («Notebook lento») está aguardando analista.`);
    expect(body.agentMessage.attachments).toStrictEqual([{ kind: "TICKET", refId: A1 }]);
    expect(record?.evidence).toStrictEqual([{ type: "TICKET", referenceId: A1 }]);
    expect(contextOf(conversation)).toStrictEqual(["NONE", "IDLE", A1, null]);
  });

  it("argumento não mencionado na mensagem atual: nenhuma requisição, { found: false } ao modelo, ASK + SD-TICKET-001, T_IDENTIFICAR; o histórico seguinte não tem dado do chamado", async () => {
    ticketService.script([{ status: 200, body: DETAIL_A1 }]);
    const { body, record } = await turnOf("Qual o status do meu chamado?", [toolCalls(["V1", "viewMyTicket", { ticketId: A1 }]), text("x"), text(interp("VIEW_TICKET"))]);
    expect(ticketService.requests).toStrictEqual([]);
    expect(record?.toolExecutions).toMatchObject([{ name: "viewMyTicket", status: "SUCCESS", args: { ticketId: A1 }, result: { found: false } }]);
    expect(record?.policy).toStrictEqual({ outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION", appliedRules: ["SD-TICKET-001"] });
    expect(body.agentMessage.content).toBe(POLICY_TEXTS.IDENTIFICAR);
    // Turno seguinte: o corpo enviado ao modelo não tem nenhum dado do chamado não confirmado.
    await turnOf("Obrigado.", [text("De nada."), text(interp("CLARIFY"))]);
    expect(allModelBodies()).not.toContain("Notebook lento");
  });

  it("id citado só numa mensagem anterior não confirma a leitura do turno atual", async () => {
    ticketService.script([{ status: 200, body: DETAIL_A1 }]);
    await turnOf(`Tenho o chamado ${A1}.`, [text("Certo."), text(interp("CLARIFY"))]);
    const { record } = await turnOf("E o status dele?", [toolCalls(["V1", "viewMyTicket", { ticketId: A1 }]), text("x"), text(interp("VIEW_TICKET"))]);
    expect(ticketService.requests).toStrictEqual([]);
    expect(record?.policy).toMatchObject({ outcome: "ASK", appliedRules: ["SD-TICKET-001"] });
  });

  it("forma (b): a mensagem só com o id (resposta curta depois do T_LISTA)", async () => {
    ticketService.script([{ status: 200, body: DETAIL_A1 }]);
    const { body } = await turnOf(A1, [toolCalls(["V1", "viewMyTicket", { ticketId: A1 }]), text("x"), text(interp("VIEW_TICKET"))]);
    expect(ticketService.requests).toHaveLength(1);
    expect(body.agentMessage.attachments).toStrictEqual([{ kind: "TICKET", refId: A1 }]);
  });

  it.each([
    ["marcador como argumento (forma a)", "Qual o status do chamado?", "chamado"],
    ["marcador isolado (forma b)", "chamado", "chamado"],
    ["conector isolado (forma b)", "do", "do"],
  ])("%s: recusado sem requisição ao ticket-service → ASK + SD-TICKET-001", async (_label, content, argument) => {
    const { record } = await turnOf(content, [toolCalls(["V1", "viewMyTicket", { ticketId: argument }]), text("x"), text(interp("VIEW_TICKET"))]);
    expect(ticketService.requests).toStrictEqual([]);
    expect(record?.policy).toStrictEqual({ outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION", appliedRules: ["SD-TICKET-001"] });
  });

  it.each([
    ["'meu' isolado (forma b)", "meu", "meu"],
    ["'status' isolado (forma b)", "status", "status"],
    ["'meu' depois de marcador (forma a)", "chamado meu", "meu"],
  ])("palavra comum %s: risco aceito, vai ao ticket-service, que nega → DENY, sem dado nenhum", async (_label, content, argument) => {
    ticketService.script([{ status: 404, body: TICKET_NOT_FOUND }]);
    const { body, record } = await turnOf(content, [toolCalls(["V1", "viewMyTicket", { ticketId: argument }]), text("x"), text(interp("VIEW_TICKET"))]);
    expect(ticketService.requests.map((request) => request.path)).toStrictEqual([`/tickets/${argument}`]);
    expect(record?.policy).toStrictEqual({ outcome: "DENY", reasonCode: "TICKET_NOT_AVAILABLE", appliedRules: ["SD-PRIVACY-001"] });
    expect([body.agentMessage.content, body.agentMessage.attachments]).toStrictEqual([POLICY_TEXTS.INDISPONIVEL, []]);
  });

  it("result.ticket.id diferente do argumento: TECHNICAL_REJECTION, { available: false } ao modelo, TOOL_FAILURE; o turno seguinte não tem dado do chamado", async () => {
    ticketService.script([{ status: 200, body: DETAIL_A2 }]);
    const { body, record } = await turnOf(`Qual o status do chamado ${A1}?`, [toolCalls(["V1", "viewMyTicket", { ticketId: A1 }]), text("x"), text(interp("VIEW_TICKET"))]);
    expect(record?.toolExecutions).toMatchObject([{ status: "FAILED", result: { available: false } }]);
    expect(record?.policy).toMatchObject({ outcome: "ANSWER", reasonCode: "TOOL_FAILURE" });
    expect(body.agentMessage.content).toBe(POLICY_TEXTS.CONSULTA_FALHOU);
    await turnOf("Tudo bem.", [text("Ok."), text(interp("CLARIFY"))]);
    expect(allModelBodies()).not.toContain(DETAIL_A2.title);
  });

  it("várias leituras, uma não confirmada: só a confirmada vai ao ticket-service; ANSWER com SD-TICKET-001", async () => {
    ticketService.script([{ status: 200, body: DETAIL_A1 }]);
    const { body, record } = await turnOf(`Qual o status do chamado ${A1}?`, [
      toolCalls(["V1", "viewMyTicket", { ticketId: "INC-77" }], ["V2", "viewMyTicket", { ticketId: A1 }]),
      text("x"),
      text(interp("VIEW_TICKET")),
    ]);
    expect(ticketService.requests.map((request) => request.path)).toStrictEqual([`/tickets/${A1}`]);
    expect(record?.policy).toStrictEqual({ outcome: "ANSWER", reasonCode: "INFORMATION_REQUEST", appliedRules: ["SD-TICKET-001"] });
    expect(body.agentMessage.attachments).toStrictEqual([{ kind: "TICKET", refId: A1 }]);
  });

  it("diagnóstico UNVERIFIED associado à execução exata (toolCallId), num turno com uma leitura confirmada e outra não", async () => {
    ticketService.script([{ status: 200, body: DETAIL_A1 }]);
    const outcome = await runAgentTurn({
      ollama,
      ticketServiceUrl: ticketService.baseUrl,
      input: `chamado ${A1}`,
      script: [toolCalls(["V1", "viewMyTicket", { ticketId: A1 }], ["V2", "viewMyTicket", { ticketId: "INC-77" }]), text("x"), text(interp("VIEW_TICKET"))],
    });
    if (outcome.kind !== "COMPLETED") throw new Error("turno com falha");
    expect(outcome.toolExecutions.map((execution) => [execution.args, execution.result])).toMatchObject([
      [{ ticketId: A1 }, { found: true }],
      [{ ticketId: "INC-77" }, { found: false }],
    ]);
    expect(outcome.toolDiagnostics).toStrictEqual([{}, { detail: "UNVERIFIED" }]);
  });
});

describe("complemento B e histórico", () => {
  it("o texto composto fica em Message.content e vai ao histórico do turno seguinte; os anexos não vão", async () => {
    const { message } = await turnOf("Qual é o horário de atendimento?", [toolCalls(["S1", "searchArticles", { query: "horario" }]), text("Das 8h às 18h."), text(interp("ANSWER_KB"))]);
    expect(message.content).toBe(`Das 8h às 18h.\n\n${POLICY_TEXTS.COMPLEMENTO_KB}`);
    ticketService.script([{ status: 200, body: { tickets: [SUMMARY_A1] } }]);
    await turnOf("Meus chamados", [toolCalls(["L1", "listMyTickets", {}]), text("x"), text(interp("LIST_MY_TICKETS"))]);
    await turnOf("Obrigado.", [text("Ok."), text(interp("CLARIFY"))]);
    const messages = ollama.requests[0]?.body["messages"] as { role: string; content: unknown }[];
    expect(messages.some((m) => m.role === "assistant" && m.content === `Das 8h às 18h.\n\n${POLICY_TEXTS.COMPLEMENTO_KB}`)).toBe(true);
    expect(JSON.stringify(messages)).not.toMatch(/TICKET_SELECTOR|attachments|refId/);
  });
});

describe("UoW 2: contexto condicional e nova tentativa", () => {
  it("a conversa deixa de estar AI_ACTIVE durante o turno → 409 e nada gravado na UoW 2", async () => {
    ticketService.script([{ status: 200, body: { tickets: [SUMMARY_A1] } }]);
    ollama.script([toolCalls(["L1", "listMyTickets", {}]), text("x"), text(interp("LIST_MY_TICKETS"))]);
    const real = h.deps();
    const response = await send("Meus chamados", {
      runTurn: async (input: TurnInput): Promise<TurnOutcome> => {
        const outcome = await real.runTurn(input);
        await h.db.prisma.conversation.updateMany({ data: { status: "WAITING_ANALYST" } });
        return outcome;
      },
    });
    expect(response.status).toBe(409);
    expect(response.body).toStrictEqual({ message: MESSAGE_ROUTE_MESSAGES.conversationChanged });
    expect(await h.db.prisma.decisionRecord.count()).toBe(0);
    expect((await h.db.prisma.message.findMany()).map((m) => m.authorType)).toStrictEqual(["EMPLOYEE"]);
    expect(contextOf(await h.db.prisma.conversation.findFirstOrThrow())).toStrictEqual(["NONE", "IDLE", null, null]);
    expect(h.logs).toStrictEqual([{ context: "messages", errorType: "ConversationChangedError", step: "UOW2", status: 409 }]);
  });

  it("nova tentativa (P2002) recalcula o id do DecisionRecord e o refId do seletor do zero", async () => {
    ticketService.script([{ status: 200, body: { tickets: [SUMMARY_A1] } }]);
    // append 1 = mensagem do funcionário (UoW 1); append 2 = primeira tentativa da UoW 2.
    h.instrumented.injections.set("messages.append", (call) =>
      call === 2 ? new Prisma.PrismaClientKnownRequestError("erro P2002", { code: "P2002", clientVersion: "7.10.1" }) : undefined,
    );
    const { body, record, message } = await turnOf("Meus chamados", [toolCalls(["L1", "listMyTickets", {}]), text("x"), text(interp("LIST_MY_TICKETS"))]);
    expect(await h.db.prisma.decisionRecord.count()).toBe(1);
    // ids: sessão, conversa, mensagem do funcionário, DR da 1ª tentativa, DR da 2ª tentativa, mensagem.
    const [firstAttemptRecord, secondAttemptRecord] = h.ids.generated.slice(-3, -1);
    expect(record?.id).toBe(secondAttemptRecord);
    expect(record?.id).not.toBe(firstAttemptRecord);
    expect(message.attachments).toStrictEqual([{ kind: "TICKET_SELECTOR", refId: secondAttemptRecord }]);
    expect(body.agentMessage.attachments).toStrictEqual([{ kind: "TICKET_SELECTOR", refId: secondAttemptRecord }]);
  });

  it.each([
    ["turno com falha (fase 2 sem JSON)", [text("fim"), text("não é JSON")] as ScriptedReply[]],
  ])("contexto inalterado no %s: só a mensagem T_FALHA, sem DecisionRecord", async (_label, script) => {
    await setContextAfterFirstMessage(h);
    await setContext({ flow: "TICKET_LOOKUP", stage: "SELECTING_TICKET", targetTicketId: "INC-5" });
    const before = await h.db.prisma.conversation.findFirstOrThrow();
    ollama.script(script);
    const response = await send("Outra coisa");
    expect(response.body.agentMessage.content).toBe(POLICY_TEXTS.FALHA);
    expect(response.body.agentMessage.attachments).toStrictEqual([]);
    const after = await h.db.prisma.conversation.findFirstOrThrow();
    expect(contextOf(after)).toStrictEqual(["TICKET_LOOKUP", "SELECTING_TICKET", "INC-5", null]);
    expect(after.updatedAt).toStrictEqual(before.updatedAt);
  });

  it("contexto inalterado no cancelamento: nada na UoW 2", async () => {
    await setContextAfterFirstMessage(h);
    await setContext({ flow: "TICKET_LOOKUP", stage: "SELECTING_TICKET", targetTicketId: "INC-5" });
    ollama.script([{ kind: "delayed", ms: 1_000, reply: text("fim") }]);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const request = new Request("http://127.0.0.1/api/messages", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `nexo_session=${h.token}` },
      body: JSON.stringify({ content: "Outra coisa" }),
      signal: controller.signal,
    });
    expect((await handlePostMessage(request, h.deps())).status).toBe(499);
    expect(contextOf(await h.db.prisma.conversation.findFirstOrThrow())).toStrictEqual(["TICKET_LOOKUP", "SELECTING_TICKET", "INC-5", null]);
  });

  // Tabela de transições (AF v1.11), uma linha por teste, de ponta a ponta: estado inicial explícito,
  // turno roteirizado e contexto gravado pela UoW 2. Foco existente: INC-5.
  type Row = { label: string; pair: string; content: string; script: ScriptedReply[]; tickets?: { status: number; body?: unknown }[]; fromIdle: InteractionContext; fromSelecting: InteractionContext };
  const IDLE5: InteractionContext = { flow: "NONE", stage: "IDLE", targetTicketId: "INC-5" };
  const SEL5: InteractionContext = { flow: "TICKET_LOOKUP", stage: "SELECTING_TICKET", targetTicketId: "INC-5" };
  const rows: Row[] = [
    { label: "TOOL_FAILURE (P-G: busca recusada)", pair: "ANSWER/TOOL_FAILURE", content: "Minha VPN caiu.", script: [toolCalls(["S1", "searchArticles", {}]), text("x"), text(interp("ANSWER_KB"))], fromIdle: IDLE5, fromSelecting: SEL5 },
    { label: "TOOL_FAILURE (leitura)", pair: "ANSWER/TOOL_FAILURE", content: "Meus chamados", script: [toolCalls(["L1", "listMyTickets", {}]), text("x"), text(interp("LIST_MY_TICKETS"))], tickets: [{ status: 503 }], fromIdle: IDLE5, fromSelecting: SEL5 },
    { label: "PW-11 (SD-INTERP-001)", pair: "ASK/INSUFFICIENT_INFORMATION", content: "Meu notebook está lento.", script: [text("x"), text(interp("CLARIFY", { entities: { category: "HARDWARE" }, missingFields: ["CATEGORY"] }))], fromIdle: IDLE5, fromSelecting: SEL5 },
    { label: "ASK T_REPETIR", pair: "ASK/INSUFFICIENT_INFORMATION", content: "Meus chamados", script: [text("x"), text(interp("LIST_MY_TICKETS"))], fromIdle: IDLE5, fromSelecting: SEL5 },
    { label: "ASK T_IDENTIFICAR", pair: "ASK/INSUFFICIENT_INFORMATION", content: "Qual o status?", script: [text("x"), text(interp("VIEW_TICKET"))], fromIdle: IDLE5, fromSelecting: SEL5 },
    { label: "LIST com chamados", pair: "ANSWER/INFORMATION_REQUEST", content: "Meus chamados", script: [toolCalls(["L1", "listMyTickets", {}]), text("x"), text(interp("LIST_MY_TICKETS"))], tickets: [{ status: 200, body: { tickets: [SUMMARY_A1] } }], fromIdle: SEL5, fromSelecting: SEL5 },
    { label: "LIST vazia", pair: "ANSWER/INFORMATION_REQUEST", content: "Meus chamados", script: [toolCalls(["L1", "listMyTickets", {}]), text("x"), text(interp("LIST_MY_TICKETS"))], tickets: [{ status: 200, body: { tickets: [] } }], fromIdle: IDLE5, fromSelecting: IDLE5 },
    { label: "VIEW confirmada", pair: "ANSWER/INFORMATION_REQUEST", content: A1, script: [toolCalls(["V1", "viewMyTicket", { ticketId: A1 }]), text("x"), text(interp("VIEW_TICKET"))], tickets: [{ status: 200, body: DETAIL_A1 }], fromIdle: { flow: "NONE", stage: "IDLE", targetTicketId: A1 }, fromSelecting: { flow: "NONE", stage: "IDLE", targetTicketId: A1 } },
    { label: "DENY", pair: "DENY/TICKET_NOT_AVAILABLE", content: `chamado ${TKT_X}`, script: [toolCalls(["V1", "viewMyTicket", { ticketId: TKT_X }]), text("x"), text(interp("VIEW_TICKET"))], tickets: [{ status: 404, body: TICKET_NOT_FOUND }], fromIdle: IDLE5, fromSelecting: IDLE5 },
    { label: "ANSWER_KB", pair: "ANSWER/KNOWLEDGE_ARTICLE", content: "Qual é o horário?", script: [toolCalls(["S1", "searchArticles", { query: "horario" }]), text("x"), text(interp("ANSWER_KB"))], fromIdle: IDLE5, fromSelecting: IDLE5 },
    // Em NONE/IDLE a recuperação roda (G1); em SELECTING_TICKET não (a terceira resposta sobra).
    { label: "CREATE_TICKET", pair: "ASK/INSUFFICIENT_INFORMATION", content: "Preciso de um monitor.", script: [text("x"), text(interp("CREATE_TICKET")), text(interp("CREATE_TICKET"))], fromIdle: IDLE5, fromSelecting: IDLE5 },
    { label: "CLARIFY", pair: "ASK/INSUFFICIENT_INFORMATION", content: "Pode me ajudar?", script: [text("x"), text(interp("CLARIFY"))], fromIdle: IDLE5, fromSelecting: IDLE5 },
    { label: "REDIRECT", pair: "REDIRECT/OUT_OF_SCOPE", content: "Saldo de férias?", script: [text("x"), text(interp("OUT_OF_SCOPE"))], fromIdle: IDLE5, fromSelecting: IDLE5 },
    { label: "ACTION_NOT_AVAILABLE", pair: "ANSWER/ACTION_NOT_AVAILABLE", content: "Quero falar com uma pessoa.", script: [text("x"), text(interp("HANDOFF"))], fromIdle: IDLE5, fromSelecting: IDLE5 },
  ];
  const transitionCases = rows.flatMap((row) => [
    [`NONE/IDLE + ${row.label}`, IDLE5, row, row.fromIdle] as const,
    [`TICKET_LOOKUP/SELECTING_TICKET + ${row.label}`, SEL5, row, row.fromSelecting] as const,
  ]);
  it.each(transitionCases)("transição gravada: %s", async (_label, initial, row, expected) => {
    await setContextAfterFirstMessage(h);
    await setContext(initial);
    ticketService.script(row.tickets ?? [{ status: 500 }]);
    const { conversation, record } = await turnOf(row.content, row.script);
    const policy = record?.policy as { outcome: string; reasonCode: string };
    expect(`${policy.outcome}/${policy.reasonCode}`).toBe(row.pair);
    expect(contextOf(conversation)).toStrictEqual([expected.flow, expected.stage, expected.targetTicketId ?? null, null]);
  });

  it("transição gravada na mesma UoW: SELECTING_TICKET + VIEW confirmada (forma b) → NONE/IDLE com foco no chamado", async () => {
    await setContextAfterFirstMessage(h);
    await setContext({ flow: "TICKET_LOOKUP", stage: "SELECTING_TICKET", targetTicketId: "INC-5" });
    ticketService.script([{ status: 200, body: DETAIL_A1 }]);
    const { conversation } = await turnOf(A1, [toolCalls(["V1", "viewMyTicket", { ticketId: A1 }]), text("x"), text(interp("VIEW_TICKET"))]);
    expect(contextOf(conversation)).toStrictEqual(["NONE", "IDLE", A1, null]);
  });
});
