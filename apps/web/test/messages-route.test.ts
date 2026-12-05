// POST /api/messages (F7c): o turno de ponta a ponta até a decisão, com o banco de teste, os Agents e as
// tools reais, o Ollama falso e o ticket-service falso. O handler recebe as dependências injetadas.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Prisma } from "../src/generated/prisma/client";
import { createPhaseAgents } from "../src/server/agent/agent";
import { createAgentTools } from "../src/server/agent/tools";
import { runTurn, type TurnInput, type TurnOutcome } from "../src/server/agent/turn";
import { startEmployeeTurn } from "../src/server/conversation/conversation-service";
import { createInFlightTurns } from "../src/server/conversation/in-flight";
import { handlePostMessage, MESSAGE_ROUTE_MESSAGES, type PostMessageDeps } from "../src/server/conversation/post-message";
import { POLICY_TEXTS } from "../src/server/conversation/policy-texts";
import { bundledArticleRepository } from "../src/server/knowledge/articles";
import type { ErrorLogRecord } from "../src/server/observability/error-log";
import { readPrismaCode } from "../src/server/persistence/prisma-errors";
import { createUnitOfWork, DatabaseUnavailableError, type UnitOfWork, type UnitOfWorkRepositories } from "../src/server/persistence/unit-of-work";
import { createSessionIn, revokeSession } from "../src/server/session/session-service";
import { createTicketServiceClient } from "../src/server/ticket-service/client";
import { startFakeOllama, text, toolCalls, type FakeOllama, type ScriptedReply } from "./support/fake-ollama";
import { startFakeTicketService, type FakeTicketService } from "./support/fake-ticket-service";
import { createTestDatabase, type TestDatabase } from "./support/test-database";

const clock = { now: () => new Date("2026-11-30T12:00:00.000Z") };
const interp = (intent: string, extra: Record<string, unknown> = {}) => JSON.stringify({ intent, confidence: "HIGH", entities: {}, missingFields: [], ...extra });
const prismaError = (code: string) => new Prisma.PrismaClientKnownRequestError(`erro ${code}`, { code, clientVersion: "7.10.1" });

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
  const counts = { writes: 0, executes: 0, calls: {} as Record<string, number> };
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
      counts.executes++;
      return inner.execute((repos: UnitOfWorkRepositories) =>
        work({
          sessions: wrap(repos.sessions, "sessions", ["create", "revoke", "deleteExpiredBefore"]),
          conversations: wrap(repos.conversations, "conversations", ["create", "updateInteractionContext", "updateInteractionContextIfActive", "close"]),
          messages: wrap(repos.messages, "messages", ["append"]),
          decisionRecords: wrap(repos.decisionRecords, "decisionRecords", ["create"]),
          conversationTickets: wrap(repos.conversationTickets, "conversationTickets", ["recordInteraction"]),
        }),
      );
    },
  };
  return { unitOfWork, counts, injections };
}

let db: TestDatabase;
let base: UnitOfWork;
let instrumented: ReturnType<typeof instrument>;
let token: string;
let logs: Omit<ErrorLogRecord, "event">[];
let seq = 0;
const ids = { generate: () => `id-${++seq}` };

function deps(overrides: Partial<PostMessageDeps> = {}): PostMessageDeps {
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
}

function post(body: BodyInit | object, options: { cookie?: string; headers?: Record<string, string>; signal?: AbortSignal } = {}): Request {
  const raw = typeof body === "object" && !(body instanceof Uint8Array) && !(body instanceof ReadableStream) ? JSON.stringify(body) : body;
  return new Request("http://127.0.0.1/api/messages", {
    method: "POST",
    headers: { "content-type": "application/json", cookie: options.cookie ?? `nexo_session=${token}`, ...options.headers },
    body: raw as BodyInit,
    ...(raw instanceof ReadableStream ? { duplex: "half" } : {}),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  } as RequestInit);
}

const send = (d: PostMessageDeps, body: BodyInit | object, options?: Parameters<typeof post>[1]) => handlePostMessage(post(body, options), d);
const counts = async () => ({
  conversations: await db.prisma.conversation.count(),
  messages: await db.prisma.message.count(),
  decisionRecords: await db.prisma.decisionRecord.count(),
});
const messagesInDb = () => db.prisma.message.findMany({ orderBy: { position: "asc" } });

beforeEach(async () => {
  db = createTestDatabase();
  base = createUnitOfWork(db.prisma);
  instrumented = instrument(base);
  logs = [];
  ticketService.script([{ status: 500 }]);
  token = (await base.execute((repos) => createSessionIn(repos, { id: "EMP-A", name: "Ana Souza", role: "EMPLOYEE" }, { clock, ids }))).token;
});
afterEach(async () => {
  await db.dispose();
});

const searchTurn: ScriptedReply[] = [toolCalls(["A1", "searchArticles", { query: "horario" }]), text("Atendemos das 8h às 18h."), text(interp("ANSWER_KB"))];

describe("sessão e corpo", () => {
  it("sem cookie ou com sessão revogada → 401, nada gravado", async () => {
    expect((await send(deps(), { content: "oi" }, { cookie: "" })).status).toBe(401);
    await revokeSession(base, token, clock);
    const response = await send(deps(), { content: "oi" });
    expect(response.status).toBe(401);
    expect(await response.json()).toStrictEqual({ message: MESSAGE_ROUTE_MESSAGES.unauthenticated });
    expect(await counts()).toStrictEqual({ conversations: 0, messages: 0, decisionRecords: 0 });
  });

  it.each([
    ["vazio", { content: "" }, MESSAGE_ROUTE_MESSAGES.empty],
    ["só espaços", { content: "  \n\t " }, MESSAGE_ROUTE_MESSAGES.empty],
    ["anexos", { content: "oi", attachments: [] }, MESSAGE_ROUTE_MESSAGES.attachments],
    ["campo extra", { content: "oi", extra: 1 }, MESSAGE_ROUTE_MESSAGES.invalidBody],
    ["content não string", { content: 5 }, MESSAGE_ROUTE_MESSAGES.invalidBody],
    ["JSON inválido", "{content", MESSAGE_ROUTE_MESSAGES.invalidBody],
    ["UTF-8 inválido", new Uint8Array([0x7b, 0x22, 0x63, 0xff, 0x22, 0x7d]), MESSAGE_ROUTE_MESSAGES.invalidBody],
    ["mais de 4000 code points", { content: "😀".repeat(4001) }, MESSAGE_ROUTE_MESSAGES.tooLong],
  ] as const)("%s → 400, nada gravado", async (_label, body, message) => {
    const response = await send(deps(), body as BodyInit | object);
    expect(response.status).toBe(400);
    expect(await response.json()).toStrictEqual({ message });
    expect(await counts()).toStrictEqual({ conversations: 0, messages: 0, decisionRecords: 0 });
  });

  it("4000 code points suplementares passam (o limite é de code points, não de unidades UTF-16)", async () => {
    ollama.script([text("ok"), text(interp("CLARIFY"))]);
    expect((await send(deps(), { content: "😀".repeat(4000) })).status).toBe(200);
  });

  it("Content-Length acima de 64 KiB → 413 sem ler o corpo", async () => {
    // O Request do teste não preenche Content-Length sozinho; no servidor ele vem do cabeçalho HTTP.
    let pulled = false;
    // highWaterMark 0: o pull só roda quando alguém lê o corpo.
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulled = true;
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const response = await send(deps(), stream, { headers: { "content-length": String(64 * 1024 + 1) } });
    expect(response.status).toBe(413);
    expect(await response.json()).toStrictEqual({ message: MESSAGE_ROUTE_MESSAGES.tooLarge });
    expect(pulled).toBe(false);
  });

  it("Content-Length de exatamente 64 KiB não é recusado pelo cabeçalho", async () => {
    const response = await send(deps(), JSON.stringify({ content: "a" }), { headers: { "content-length": String(64 * 1024) } });
    expect(response.status).not.toBe(413);
  });

  it("corpo sem Content-Length que passa de 64 KiB → 413 durante a leitura", async () => {
    const chunk = new TextEncoder().encode("a".repeat(16 * 1024));
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent++ < 6) controller.enqueue(chunk);
        else controller.close();
      },
    });
    const response = await send(deps(), stream);
    expect(response.status).toBe(413);
    expect(await counts()).toStrictEqual({ conversations: 0, messages: 0, decisionRecords: 0 });
  });
});

describe("UoW 1 e concorrência", () => {
  it("turno em andamento para o funcionário → 409, antes de gravar", async () => {
    const d = deps();
    const release = d.inFlight.tryAcquire("EMP-A");
    const response = await send(d, { content: "oi" });
    expect(response.status).toBe(409);
    expect(await response.json()).toStrictEqual({ message: MESSAGE_ROUTE_MESSAGES.turnInProgress });
    expect(await counts()).toStrictEqual({ conversations: 0, messages: 0, decisionRecords: 0 });
    release?.();
  });

  it("conversa que não está AI_ACTIVE → 409, sem gravar a mensagem nem chamar o modelo", async () => {
    await base.execute((repos) => startEmployeeTurn(repos, { ownerEmployeeId: "EMP-A", content: "antes" }, { clock, ids }));
    await db.prisma.conversation.updateMany({ data: { status: "WAITING_ANALYST" } });
    ollama.script([]);
    const response = await send(deps(), { content: "oi" });
    expect(response.status).toBe(409);
    expect(await response.json()).toStrictEqual({ message: MESSAGE_ROUTE_MESSAGES.notActive });
    expect(await db.prisma.message.count()).toBe(1);
    expect(ollama.requests).toStrictEqual([]);
  });

  it("conversa e primeira mensagem na mesma transação: a falha no append desfaz a conversa", async () => {
    instrumented.injections.set("messages.append", () => new Error("falha injetada"));
    const response = await send(deps(), { content: "oi" });
    expect(response.status).toBe(500);
    expect(await counts()).toStrictEqual({ conversations: 0, messages: 0, decisionRecords: 0 });
  });

  it("P2002 na UoW 1 → nova tentativa da UoW inteira, que relê e grava", async () => {
    instrumented.injections.set("conversations.create", (call) => (call === 1 ? prismaError("P2002") : undefined));
    ollama.script([text("ok"), text(interp("CLARIFY"))]);
    const response = await send(deps(), { content: "oi" });
    expect(response.status).toBe(200);
    expect(instrumented.counts.calls["conversations.findOpenByOwner"]).toBe(2);
    expect(await counts()).toMatchObject({ conversations: 1, messages: 2 });
  });

  it("a operação extraída não tem nova tentativa interna", async () => {
    instrumented.injections.set("conversations.create", () => prismaError("P2002"));
    const failure = await instrumented.unitOfWork
      .execute((repos) => startEmployeeTurn(repos, { ownerEmployeeId: "EMP-A", content: "oi" }, { clock, ids }))
      .catch((e: unknown) => e);
    expect(readPrismaCode(failure)).toBe("P2002");
    expect(instrumented.counts.calls["conversations.create"]).toBe(1);
  });

  it("P1008 na UoW 1 → 500, sem nova tentativa", async () => {
    instrumented.injections.set("conversations.create", () => prismaError("P1008"));
    const response = await send(deps(), { content: "oi" });
    expect(response.status).toBe(500);
    expect(instrumented.counts.calls["conversations.create"]).toBe(1);
    expect(logs).toStrictEqual([{ context: "messages", errorType: "PrismaClientKnownRequestError", step: "UOW1", status: 500 }]);
  });

  it("conexão indisponível → 503, com registro só de metadados", async () => {
    const unavailable: UnitOfWork = { execute: () => Promise.reject(new DatabaseUnavailableError()) };
    const response = await send(deps({ unitOfWork: unavailable }), { content: "oi" });
    expect(response.status).toBe(503);
    expect(await response.json()).toStrictEqual({ message: MESSAGE_ROUTE_MESSAGES.unavailable });
    expect(logs).toStrictEqual([{ context: "messages", errorType: "DatabaseUnavailableError", step: "SESSION", status: 503 }]);
  });

  it("o registro é liberado em finally quando o turno ou a UoW lançam", async () => {
    const d = deps({
      runTurn: () => Promise.reject(new Error("falha inesperada")),
    });
    expect((await send(d, { content: "um" })).status).toBe(500);
    instrumented.injections.set("messages.append", (call) => (call === 2 ? new Error("falha injetada") : undefined));
    expect((await send(d, { content: "dois" })).status).toBe(500);
    const release = d.inFlight.tryAcquire("EMP-A");
    expect(release).toBeTypeOf("function");
    release?.();
  });
});

describe("turno concluído", () => {
  it("200 com a resposta pública; DecisionRecord e mensagem do agent na mesma UoW; nenhuma escrita durante o turno", async () => {
    ollama.script(searchTurn);
    let writesBeforeTurn = -1;
    let writesAfterTurn = -1;
    const real = deps();
    const d = deps({
      runTurn: async (input: TurnInput) => {
        writesBeforeTurn = instrumented.counts.writes;
        const outcome = await real.runTurn(input);
        writesAfterTurn = instrumented.counts.writes;
        return outcome;
      },
    });
    const response = await send(d, { content: "Qual é o horário de atendimento?" });
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    // Só os campos públicos: nada de policy, fatos, interpretação, diagnóstico ou PRE_POLICY.
    expect(Object.keys(body).sort()).toStrictEqual(["agentMessage", "conversationId", "employeeMessage"]);
    expect(Object.keys(body["employeeMessage"] as object).sort()).toStrictEqual(["createdAt", "id"]);
    // F8a-1: attachments sempre presente ([] quando não há).
    expect(Object.keys(body["agentMessage"] as object).sort()).toStrictEqual(["attachments", "content", "createdAt", "id"]);
    expect((body["agentMessage"] as { attachments: unknown }).attachments).toStrictEqual([]);
    // Complemento B em todo ANSWER + KNOWLEDGE_ARTICLE.
    expect((body["agentMessage"] as { content: string }).content).toBe(`Atendemos das 8h às 18h.

${POLICY_TEXTS.COMPLEMENTO_KB}`);
    expect(JSON.stringify(body)).not.toMatch(/policy|PRE_POLICY|facts|interpretation|toolExecutions|appliedRules|evidence/);
    // Escritas: UoW 1 (conversa e mensagem), nada durante o turno, UoW 2 (decisão, mensagem e contexto).
    expect(writesBeforeTurn).toBe(2);
    expect(writesAfterTurn).toBe(writesBeforeTurn);
    expect(instrumented.counts.writes).toBe(5);
    const record = await db.prisma.decisionRecord.findFirstOrThrow();
    expect(record.policy).toStrictEqual({ outcome: "ANSWER", reasonCode: "KNOWLEDGE_ARTICLE", appliedRules: [] });
    expect(record.evidence).toStrictEqual([{ type: "ARTICLE", referenceId: "ART-HORARIO" }]);
    const [employee, agent] = await messagesInDb();
    expect(employee?.authorType).toBe("EMPLOYEE");
    expect(agent).toMatchObject({ authorType: "AGENT", decisionRecordId: record.id, position: 2 });
    // toolExecutions gravado igual ao que chegou ao modelo (conteúdo da mensagem tool no corpo HTTP).
    const executions = record.toolExecutions as { result?: unknown }[];
    const tool = (ollama.requests[1]?.body["messages"] as Record<string, unknown>[]).find((m) => m["role"] === "tool");
    expect(tool?.["content"]).toBe(JSON.stringify(executions[0]?.result));
  });

  it("unverifiedEntities: a interpretation é gravada como veio e nada mais as usa", async () => {
    ollama.script([text("Pode dar mais detalhes?"), text(interp("CLARIFY", { entities: { category: "HARDWARE", problem: "notebook lento" } }))]);
    const response = await send(deps(), { content: "Meu notebook está lento." });
    expect(response.status).toBe(200);
    const record = await db.prisma.decisionRecord.findFirstOrThrow();
    expect(record.interpretation).toStrictEqual({ intent: "CLARIFY", confidence: "HIGH", entities: { category: "HARDWARE", problem: "notebook lento" }, missingFields: [] });
    expect(record.policy).toStrictEqual({ outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION", appliedRules: [] });
    const conversation = await db.prisma.conversation.findFirstOrThrow();
    expect([conversation.flow, conversation.stage, conversation.collectedData]).toStrictEqual(["NONE", "IDLE", null]);
  });

  it("TECHNICAL_REJECTION na listagem → ANSWER + TOOL_FAILURE com T_CONSULTA_FALHOU", async () => {
    ticketService.script([{ status: 400, body: { code: "X" } }]);
    ollama.script([toolCalls(["A1", "listMyTickets", {}]), text("fim"), text(interp("LIST_MY_TICKETS"))]);
    const response = await send(deps(), { content: "Quais são meus chamados?" });
    expect(((await response.json()) as { agentMessage: { content: string } }).agentMessage.content).toBe(POLICY_TEXTS.CONSULTA_FALHOU);
    expect((await db.prisma.decisionRecord.findFirstOrThrow()).policy).toMatchObject({ outcome: "ANSWER", reasonCode: "TOOL_FAILURE" });
  });
});

describe("falhas, mensagens abandonadas e histórico", () => {
  it("turno com falha: 200 com T_FALHA, sem DecisionRecord, e fora do histórico do turno seguinte", async () => {
    ollama.script([text("fim"), text("não é JSON")]);
    const failed = await send(deps(), { content: "Primeira." });
    expect(failed.status).toBe(200);
    expect(((await failed.json()) as { agentMessage: { content: string } }).agentMessage.content).toBe(POLICY_TEXTS.FALHA);
    expect(await db.prisma.decisionRecord.count()).toBe(0);
    expect((await messagesInDb())[1]).toMatchObject({ authorType: "AGENT", decisionRecordId: null, content: POLICY_TEXTS.FALHA });
    ollama.script([text("ok"), text(interp("CLARIFY"))]);
    await send(deps(), { content: "Segunda." });
    const roles = (ollama.requests[0]?.body["messages"] as Record<string, unknown>[]).map((m) => [m["role"], m["content"]]);
    expect(roles.slice(1)).toStrictEqual([["user", "Segunda."]]);
  });

  it("falha da UoW 2: a mensagem do funcionário fica abandonada, fora do histórico, e a nova mensagem é processada", async () => {
    instrumented.injections.set("decisionRecords.create", (call) => (call === 1 ? new Error("falha injetada") : undefined));
    ollama.script([text("ok"), text(interp("CLARIFY"))]);
    expect((await send(deps(), { content: "Abandonada." })).status).toBe(500);
    expect((await messagesInDb()).map((m) => [m.authorType, m.content])).toStrictEqual([["EMPLOYEE", "Abandonada."]]);
    ollama.script([text("ok"), text(interp("CLARIFY"))]);
    expect((await send(deps(), { content: "Nova." })).status).toBe(200);
    const sent = (ollama.requests[0]?.body["messages"] as Record<string, unknown>[]).map((m) => m["content"]);
    expect(sent.slice(1)).toStrictEqual(["Nova."]);
  });

  it("a mensagem atual chega ao modelo uma única vez (dois turnos anteriores, um deles com falha)", async () => {
    ollama.script([text("Resposta um."), text(interp("CLARIFY"))]);
    await send(deps(), { content: "Mensagem um." });
    ollama.script([text("fim"), text("não é JSON")]);
    await send(deps(), { content: "Mensagem dois." });
    ollama.script([text("Resposta três."), text(interp("CLARIFY"))]);
    await send(deps(), { content: "Mensagem três." });
    const messages = (ollama.requests[0]?.body["messages"] as Record<string, unknown>[]).map((m) => [m["role"], m["content"]]);
    expect(messages.slice(1)).toStrictEqual([
      ["user", "Mensagem um."],
      ["assistant", "Resposta um."],
      ["user", "Mensagem três."],
    ]);
    expect(JSON.stringify(ollama.requests[0]?.body).split("Mensagem três.").length - 1).toBe(1);
  });
});

describe("cancelamento", () => {
  it("cancelamento durante o turno: nada na UoW 2 e a mensagem do funcionário fica abandonada", async () => {
    ollama.script([{ kind: "delayed", ms: 1_000, reply: text("fim") }]);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const response = await send(deps(), { content: "oi" }, { signal: controller.signal });
    expect(response.status).toBe(499);
    expect(await counts()).toStrictEqual({ conversations: 1, messages: 1, decisionRecords: 0 });
  });

  it("cancelamento durante a UoW 2: o turno já terminou e a mensagem do agent é gravada", async () => {
    ollama.script([text("Pode detalhar?"), text(interp("CLARIFY"))]);
    const controller = new AbortController();
    const real = deps();
    const d = deps({
      runTurn: async (input: TurnInput): Promise<TurnOutcome> => {
        const outcome = await real.runTurn(input);
        controller.abort();
        return outcome;
      },
    });
    const response = await send(d, { content: "oi" }, { signal: controller.signal });
    expect(response.status).toBe(200);
    expect(controller.signal.aborted).toBe(true);
    expect(await counts()).toStrictEqual({ conversations: 1, messages: 2, decisionRecords: 1 });
  });
});
