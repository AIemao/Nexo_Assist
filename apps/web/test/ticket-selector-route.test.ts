// GET /api/ticket-selectors/{refId} (F8a-2): verificação na Unit of Work de leitura, allowlist das
// evidências TICKET, dados atuais do ticket-service falso com o ator da sessão, status e Cache-Control.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { MessageAttachment } from "../src/domain/conversation";
import { handleTicketSelector, TICKET_SELECTOR_MESSAGES, type TicketSelectorDeps } from "../src/server/conversation/ticket-selector";
import type { ErrorLogRecord } from "../src/server/observability/error-log";
import { createUnitOfWork, DatabaseUnavailableError, type UnitOfWork, type UnitOfWorkRepositories } from "../src/server/persistence/unit-of-work";
import { createSessionIn } from "../src/server/session/session-service";
import { createTicketServiceClient } from "../src/server/ticket-service/client";
import { startFakeOllama, type FakeOllama } from "./support/fake-ollama";
import { SEED_TICKET_IDS, startFakeTicketService, SUMMARY_A1, SUMMARY_A2, type FakeTicketService } from "./support/fake-ticket-service";
import { createTestDatabase, type TestDatabase } from "./support/test-database";

const clock = { now: () => new Date("2026-12-05T12:00:00.000Z") };
const NOW = "2026-12-05T12:00:00.000Z";
const A1 = SEED_TICKET_IDS["TKT-A1"];
const A2 = SEED_TICKET_IDS["TKT-A2"];
// Um terceiro chamado de EMP-A que não estava na listagem do turno.
const SUMMARY_A3 = { ...SUMMARY_A1, id: "INC-40", title: "Teclado com defeito" };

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

// Conta as chamadas de escrita de todos os repositórios.
const WRITES = new Set(["create", "revoke", "deleteExpiredBefore", "updateInteractionContext", "updateInteractionContextIfActive", "close", "append", "recordInteraction"]);
function counting(inner: UnitOfWork) {
  const counts = { writes: 0, executes: 0 };
  const wrap = <T extends object>(repo: T): T =>
    new Proxy(repo, {
      get(target, property, receiver) {
        const value: unknown = Reflect.get(target, property, receiver);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (WRITES.has(String(property))) counts.writes++;
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
  const unitOfWork: UnitOfWork = {
    execute(work) {
      counts.executes++;
      return inner.execute((repos: UnitOfWorkRepositories) =>
        work({
          sessions: wrap(repos.sessions),
          conversations: wrap(repos.conversations),
          messages: wrap(repos.messages),
          decisionRecords: wrap(repos.decisionRecords),
          conversationTickets: wrap(repos.conversationTickets),
        }),
      );
    },
  };
  return { unitOfWork, counts };
}

let db: TestDatabase;
let base: UnitOfWork;
let counted: ReturnType<typeof counting>;
let token: string;
let logs: Omit<ErrorLogRecord, "event">[];
let seq = 0;
const ids = { generate: () => `id-${++seq}` };

function deps(overrides: Partial<TicketSelectorDeps> = {}): TicketSelectorDeps {
  return {
    unitOfWork: counted.unitOfWork,
    clock,
    ticketService: createTicketServiceClient({ baseUrl: ticketService.baseUrl, sleep: async () => {}, attemptTimeoutMs: 500 }),
    logError: (record) => logs.push(record),
    ...overrides,
  };
}

const get = (refId: string, options: { cookie?: string; headers?: Record<string, string> } = {}, d: TicketSelectorDeps = deps()) =>
  handleTicketSelector(new Request(`http://127.0.0.1/api/ticket-selectors/${encodeURIComponent(refId)}`, { headers: { cookie: options.cookie ?? `nexo_session=${token}`, ...options.headers } }), refId, d);

// Conversa com um turno de listagem gravado: DecisionRecord com a evidence e a mensagem do agent com o
// anexo indicado. Escritas pela Unit of Work real, fora da contagem.
let position = 0;
async function conversation(id: string, owner: string, status: "AI_ACTIVE" | "CLOSED" = "AI_ACTIVE") {
  await db.prisma.conversation.create({
    data: { id, ownerEmployeeId: owner, status, flow: "NONE", stage: "IDLE", createdAt: new Date(NOW), updatedAt: new Date(NOW), openOwnerEmployeeId: status === "CLOSED" ? null : owner, ...(status === "CLOSED" ? { resolutionSource: "AGENT" } : {}) },
  });
}
async function selectorTurn(options: { conversationId: string; recordId: string; evidence?: string[]; attachments?: MessageAttachment[] }) {
  await base.execute(async ({ decisionRecords, messages }) => {
    await decisionRecords.create({
      id: options.recordId,
      conversationId: options.conversationId,
      interpretation: { intent: "LIST_MY_TICKETS", confidence: "HIGH", entities: {}, missingFields: [] },
      policy: { outcome: "ANSWER", reasonCode: "INFORMATION_REQUEST", appliedRules: [] },
      evidence: (options.evidence ?? [A1, A2]).map((referenceId) => ({ type: "TICKET" as const, referenceId })),
      toolExecutions: [],
      createdAt: NOW,
    });
    await messages.append({
      id: `m-${options.recordId}-${++position}`,
      conversationId: options.conversationId,
      author: { type: "AGENT" },
      content: "Encontrei seus chamados.",
      decisionRecordId: options.recordId,
      attachments: options.attachments ?? [{ kind: "TICKET_SELECTOR", refId: options.recordId }],
      createdAt: NOW,
    });
  });
}

beforeEach(async () => {
  db = createTestDatabase();
  base = createUnitOfWork(db.prisma);
  counted = counting(base);
  logs = [];
  ticketService.script([{ status: 500 }]);
  ollama.script([]);
  token = (await base.execute((repos) => createSessionIn(repos, { id: "EMP-A", name: "Ana Souza", role: "EMPLOYEE" }, { clock, ids }))).token;
  await conversation("c-a", "EMP-A");
  await selectorTurn({ conversationId: "c-a", recordId: "dr-a" });
});
afterEach(async () => {
  await db.dispose();
});

const bodyOf = async (response: Response) => ({ status: response.status, cache: response.headers.get("cache-control"), type: response.headers.get("content-type"), text: await response.text() });

describe("seletor: sucesso", () => {
  it("200 com os itens da allowlist, na ordem dela, só com os campos do resumo do contrato §8.2; Cache-Control: private, no-store", async () => {
    ticketService.script([{ status: 200, body: { tickets: [{ ...SUMMARY_A1, description: "não vai", requesterId: "EMP-A" }, SUMMARY_A2] } }]);
    const response = await get("dr-a");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const body = (await response.json()) as { tickets: Record<string, unknown>[] };
    expect(body.tickets.map((ticket) => ticket["id"])).toStrictEqual([A1, A2]);
    expect(Object.keys(body.tickets[0] ?? {})).toStrictEqual(["id", "type", "title", "category", "priority", "status", "createdAt", "updatedAt", "currentDueAt", "isOverdue"]);
    expect(body.tickets[1]).toStrictEqual(SUMMARY_A2);
    expect(ticketService.requests.map((request) => request.path)).toStrictEqual(["/tickets"]);
  });

  it("allowlist × listagem: um item a mais na listagem nunca aparece; a saída segue a ordem da allowlist", async () => {
    await selectorTurn({ conversationId: "c-a", recordId: "dr-b", evidence: [A2, A1] });
    ticketService.script([{ status: 200, body: { tickets: [SUMMARY_A1, SUMMARY_A3, SUMMARY_A2] } }]);
    const body = (await (await get("dr-b")).json()) as { tickets: { id: string }[] };
    expect(body.tickets.map((ticket) => ticket.id)).toStrictEqual([A2, A1]);
    expect(JSON.stringify(body)).not.toContain(SUMMARY_A3.id);
  });

  it("chamado da allowlist que deixou de aparecer na listagem é omitido", async () => {
    ticketService.script([{ status: 200, body: { tickets: [SUMMARY_A2] } }]);
    const body = (await (await get("dr-a")).json()) as { tickets: { id: string }[] };
    expect(body.tickets.map((ticket) => ticket.id)).toStrictEqual([A2]);
  });

  it("conversa em qualquer status (CLOSED) continua legível pelo dono", async () => {
    await conversation("c-a-old", "EMP-A", "CLOSED");
    await selectorTurn({ conversationId: "c-a-old", recordId: "dr-old", evidence: [A1] });
    ticketService.script([{ status: 200, body: { tickets: [SUMMARY_A1, SUMMARY_A2] } }]);
    const body = (await (await get("dr-old")).json()) as { tickets: { id: string }[] };
    expect(body.tickets.map((ticket) => ticket.id)).toStrictEqual([A1]);
  });

  it("identidade da sessão: cabeçalhos do navegador ignorados; o ticket-service recebe EMPLOYEE e o id da sessão", async () => {
    ticketService.script([{ status: 200, body: { tickets: [SUMMARY_A1] } }]);
    const response = await get("dr-a", { headers: { "X-Actor-Type": "ANALYST", "X-Actor-Employee-Id": "EMP-B" } });
    expect(response.status).toBe(200);
    expect(ticketService.requests[0]?.headers["x-actor-type"]).toBe("EMPLOYEE");
    expect(ticketService.requests[0]?.headers["x-actor-employee-id"]).toBe("EMP-A");
  });

  it("nenhuma escrita (contagem igual a zero), nenhum VIEWED nem associação e nenhuma chamada ao modelo", async () => {
    ticketService.script([{ status: 200, body: { tickets: [SUMMARY_A1, SUMMARY_A2] } }]);
    expect((await get("dr-a")).status).toBe(200);
    expect(counted.counts.writes).toBe(0);
    expect([await db.prisma.conversationTicket.count(), await db.prisma.conversationTicketInteraction.count()]).toStrictEqual([0, 0]);
    expect(ollama.requests).toStrictEqual([]);
  });

  it("a Unit of Work de leitura já terminou quando o ticket-service recebe a requisição: uma escrita concorrente, que precisa do lock, termina antes da resposta", async () => {
    ticketService.script([{ status: 200, body: { tickets: [SUMMARY_A1] }, delayMs: 400 }]);
    let responded = false;
    const pending = get("dr-a").then((response) => {
      responded = true;
      return response;
    });
    // Espera o ticket-service receber a requisição.
    for (let attempt = 0; ticketService.requests.length === 0 && attempt < 200; attempt++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(ticketService.requests).toHaveLength(1);
    // Escrita pela mesma Unit of Work (lock global): só passa se a leitura já liberou o lock.
    await base.execute(({ conversations }) => conversations.updateInteractionContextIfActive("c-a", { flow: "NONE", stage: "IDLE" }, NOW));
    expect(responded).toBe(false);
    expect((await pending).status).toBe(200);
  });
});

describe("seletor: negações e falhas", () => {
  it("401 sem cookie ou com sessão inválida, com Cache-Control e sem requisição ao ticket-service", async () => {
    for (const cookie of ["", "nexo_session=invalido"]) {
      const response = await get("dr-a", { cookie });
      expect(await bodyOf(response)).toStrictEqual({ status: 401, cache: "private, no-store", type: "application/json", text: JSON.stringify({ message: TICKET_SELECTOR_MESSAGES.unauthenticated }) });
    }
    expect(ticketService.requests).toStrictEqual([]);
  });

  it("o mesmo 404, byte a byte, sem eco do refId, nos quatro casos, sem nenhuma requisição ao ticket-service", async () => {
    // Outro funcionário.
    await conversation("c-b", "EMP-B");
    await selectorTurn({ conversationId: "c-b", recordId: "dr-de-b" });
    // Mensagem do agent sem TICKET_SELECTOR com esse refId (anexo TICKET).
    await selectorTurn({ conversationId: "c-a", recordId: "dr-ticket", evidence: [A1], attachments: [{ kind: "TICKET", refId: A1 }] });
    // Outra conversa: o DecisionRecord é da conversa de EMP-B, a mensagem com o seletor está na de EMP-A.
    await base.execute(({ decisionRecords }) =>
      decisionRecords.create({
        id: "dr-cruzado",
        conversationId: "c-b",
        interpretation: { intent: "LIST_MY_TICKETS", confidence: "HIGH", entities: {}, missingFields: [] },
        policy: { outcome: "ANSWER", reasonCode: "INFORMATION_REQUEST", appliedRules: [] },
        evidence: [{ type: "TICKET", referenceId: A1 }],
        toolExecutions: [],
        createdAt: NOW,
      }),
    );
    await db.prisma.message.create({
      data: { id: "m-cruzada", conversationId: "c-a", position: 99, authorType: "AGENT", content: "x", decisionRecordId: "dr-cruzado", attachments: [{ kind: "TICKET_SELECTOR", refId: "dr-cruzado" }], createdAt: new Date(NOW) },
    });
    const bodies = [];
    for (const refId of ["dr-inexistente", "dr-de-b", "dr-ticket", "dr-cruzado"]) bodies.push(await bodyOf(await get(refId)));
    for (const body of bodies) expect(body).toStrictEqual(bodies[0]);
    expect(bodies[0]).toStrictEqual({ status: 404, cache: "private, no-store", type: "application/json", text: JSON.stringify({ message: TICKET_SELECTOR_MESSAGES.notFound }) });
    expect(bodies.map((body) => body.text).join()).not.toMatch(/dr-/);
    expect(ticketService.requests).toStrictEqual([]);
  });

  it("DecisionRecord com TICKET_SELECTOR mas sem evidence TICKET: 500, sem requisição ao ticket-service", async () => {
    await selectorTurn({ conversationId: "c-a", recordId: "dr-vazio", evidence: [] });
    const response = await get("dr-vazio");
    expect(await bodyOf(response)).toStrictEqual({ status: 500, cache: "private, no-store", type: "application/json", text: JSON.stringify({ message: TICKET_SELECTOR_MESSAGES.internal }) });
    expect(ticketService.requests).toStrictEqual([]);
    expect(logs).toStrictEqual([{ context: "selectors", errorType: "SelectorWithoutTicketEvidence", step: "READ", status: 500 }]);
  });

  it("ticket-service indisponível depois do retry (PW-12): 503, três tentativas", async () => {
    ticketService.script([{ status: 503 }]);
    const response = await get("dr-a");
    expect(await bodyOf(response)).toStrictEqual({ status: 503, cache: "private, no-store", type: "application/json", text: JSON.stringify({ message: TICKET_SELECTOR_MESSAGES.ticketServiceUnavailable }) });
    expect(ticketService.requests).toHaveLength(3);
    expect(logs).toStrictEqual([{ context: "selectors", errorType: "TicketServiceUnavailable", step: "TICKET_SERVICE", status: 503 }]);
  });

  it.each([
    ["rejeitada (400)", { status: 400, body: { code: "VALIDATION_ERROR" } }],
    ["fora do contrato", { status: 200, body: { itens: [] } }],
  ])("resposta %s: 500, sem nova tentativa", async (_label, reply) => {
    ticketService.script([reply]);
    const response = await get("dr-a");
    expect(await bodyOf(response)).toStrictEqual({ status: 500, cache: "private, no-store", type: "application/json", text: JSON.stringify({ message: TICKET_SELECTOR_MESSAGES.internal }) });
    expect(ticketService.requests).toHaveLength(1);
    expect(logs).toStrictEqual([{ context: "selectors", errorType: "TicketServiceRejected", step: "TICKET_SERVICE", status: 500 }]);
  });

  it("banco indisponível: 503, com Cache-Control, sem requisição ao ticket-service", async () => {
    const unavailable: UnitOfWork = { execute: () => Promise.reject(new DatabaseUnavailableError()) };
    const response = await get("dr-a", {}, deps({ unitOfWork: unavailable }));
    expect(await bodyOf(response)).toStrictEqual({ status: 503, cache: "private, no-store", type: "application/json", text: JSON.stringify({ message: TICKET_SELECTOR_MESSAGES.databaseUnavailable }) });
    expect(ticketService.requests).toStrictEqual([]);
    expect(logs).toStrictEqual([{ context: "selectors", errorType: "DatabaseUnavailableError", step: "SESSION", status: 503 }]);
  });

  it("banco indisponível na leitura do seletor (depois da sessão): 503", async () => {
    let calls = 0;
    const flaky: UnitOfWork = { execute: (work) => (++calls === 1 ? counted.unitOfWork.execute(work) : Promise.reject(new DatabaseUnavailableError())) };
    const response = await get("dr-a", {}, deps({ unitOfWork: flaky }));
    expect(response.status).toBe(503);
    expect(logs).toStrictEqual([{ context: "selectors", errorType: "DatabaseUnavailableError", step: "READ", status: 503 }]);
  });
});
