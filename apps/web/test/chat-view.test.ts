// Carregador do Server Component do chat (F8b): loadChatView e readPageSession com o banco de teste.
// Estado controlado, projeção MessageView com exatamente cinco campos, nenhuma escrita.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadChatView, readPageSession } from "../src/server/conversation/chat-view";
import type { ErrorLogRecord } from "../src/server/observability/error-log";
import { createUnitOfWork, DatabaseUnavailableError, type UnitOfWork, type UnitOfWorkRepositories } from "../src/server/persistence/unit-of-work";
import { createTestDatabase, type TestDatabase } from "./support/test-database";

const NOW = new Date("2026-12-05T12:00:00.000Z");
let db: TestDatabase;
let uow: UnitOfWork;
let logs: Omit<ErrorLogRecord, "event">[];
let seq = 0;
const deps = () => ({ logError: (record: Omit<ErrorLogRecord, "event">) => logs.push(record), ids: { generate: () => `snap-${++seq}` } });

// Conta as chamadas de escrita de todos os repositórios.
const WRITES = new Set(["create", "revoke", "deleteExpiredBefore", "updateInteractionContext", "updateInteractionContextIfActive", "close", "append", "recordInteraction"]);
function counting(inner: UnitOfWork) {
  const counts = { writes: 0 };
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
    execute: (work) =>
      inner.execute((repos: UnitOfWorkRepositories) =>
        work({ sessions: wrap(repos.sessions), conversations: wrap(repos.conversations), messages: wrap(repos.messages), decisionRecords: wrap(repos.decisionRecords), conversationTickets: wrap(repos.conversationTickets) }),
      ),
  };
  return { unitOfWork, counts };
}

async function conversation(id: string, status: "AI_ACTIVE" | "WAITING_ANALYST" | "CLOSED", owner = "EMP-A") {
  await db.prisma.conversation.create({
    data: { id, ownerEmployeeId: owner, status, flow: "NONE", stage: "IDLE", createdAt: NOW, updatedAt: NOW, openOwnerEmployeeId: status === "CLOSED" ? null : owner, ...(status === "CLOSED" ? { resolutionSource: "AGENT" } : {}) },
  });
}
async function message(conversationId: string, position: number, author: "EMPLOYEE" | "AGENT", content: string, extra: { decisionRecordId?: string; attachments?: unknown[] } = {}) {
  await db.prisma.message.create({
    data: {
      id: `${conversationId}-m${position}`,
      conversationId,
      position,
      authorType: author,
      authorEmployeeId: author === "EMPLOYEE" ? "EMP-A" : null,
      content,
      decisionRecordId: extra.decisionRecordId ?? null,
      attachments: JSON.parse(JSON.stringify(extra.attachments ?? [])),
      createdAt: new Date(NOW.getTime() + position * 1000),
    },
  });
}

beforeEach(() => {
  db = createTestDatabase();
  uow = createUnitOfWork(db.prisma);
  logs = [];
});
afterEach(async () => {
  await db.dispose();
});

describe("loadChatView", () => {
  it("sem conversa: READY com lista vazia e canSend; a página nunca cria conversa", async () => {
    const counted = counting(uow);
    expect(await loadChatView(counted.unitOfWork, "EMP-A", deps())).toMatchObject({ kind: "READY", messages: [], canSend: true });
    expect(await db.prisma.conversation.count()).toBe(0);
    expect(counted.counts.writes).toBe(0);
  });

  it("AI_ACTIVE: histórico na ordem por posição, com T_FALHA e mensagem abandonada; projeção com exatamente os cinco campos; nenhuma escrita", async () => {
    await conversation("c1", "AI_ACTIVE");
    await db.prisma.decisionRecord.create({ data: { id: "dr-1", conversationId: "c1", interpretation: {}, policy: {}, evidence: [], toolExecutions: [], createdAt: NOW } });
    // Inseridas fora de ordem: a leitura ordena por posição.
    await message("c1", 4, "EMPLOYEE", "Mensagem abandonada.");
    await message("c1", 1, "EMPLOYEE", "Meus chamados");
    await message("c1", 3, "AGENT", "Não consegui concluir sua solicitação agora. Pode tentar de novo em instantes?");
    await message("c1", 2, "AGENT", "Encontrei 1 chamado seu.", { decisionRecordId: "dr-1", attachments: [{ kind: "TICKET_SELECTOR", refId: "dr-1" }] });
    await message("c1", 5, "EMPLOYEE", "Mais uma.");
    const counted = counting(uow);
    const view = await loadChatView(counted.unitOfWork, "EMP-A", deps());
    if (view.kind !== "READY") throw new Error("UNAVAILABLE");
    expect(view.canSend).toBe(true);
    expect(view.messages.map((m) => m.content)).toStrictEqual(["Meus chamados", "Encontrei 1 chamado seu.", "Não consegui concluir sua solicitação agora. Pode tentar de novo em instantes?", "Mensagem abandonada.", "Mais uma."]);
    for (const projected of view.messages) expect(Object.keys(projected).sort()).toStrictEqual(["attachments", "author", "content", "createdAt", "id"]);
    expect(view.messages[1]).toStrictEqual({ id: "c1-m2", author: "AGENT", content: "Encontrei 1 chamado seu.", createdAt: "2026-12-05T12:00:02.000Z", attachments: [{ kind: "TICKET_SELECTOR", refId: "dr-1" }] });
    const serialized = JSON.stringify(view);
    expect(serialized).not.toMatch(/decisionRecordId|employeeId|EMP-A|conversationId|interpretation|policy|evidence|toolExecutions/);
    expect(counted.counts.writes).toBe(0);
  });

  it("WAITING_ANALYST: histórico só para leitura (canSend falso)", async () => {
    await conversation("c1", "WAITING_ANALYST");
    await message("c1", 1, "EMPLOYEE", "Oi");
    expect(await loadChatView(uow, "EMP-A", deps())).toMatchObject({ kind: "READY", canSend: false, messages: [{ content: "Oi" }] });
  });

  it("só conversa CLOSED: chat vazio e canSend (a próxima mensagem cria outra conversa)", async () => {
    await conversation("c-old", "CLOSED");
    await message("c-old", 1, "EMPLOYEE", "Antiga");
    expect(await loadChatView(uow, "EMP-A", deps())).toMatchObject({ kind: "READY", canSend: true, messages: [] });
  });

  it("a conversa de outro funcionário nunca aparece", async () => {
    await conversation("c-b", "AI_ACTIVE", "EMP-B");
    await message("c-b", 1, "EMPLOYEE", "De B");
    expect(await loadChatView(uow, "EMP-A", deps())).toMatchObject({ kind: "READY", messages: [] });
  });

  it("snapshotId diferente a cada leitura, mesmo sem mudança", async () => {
    const d = deps();
    const first = await loadChatView(uow, "EMP-A", d);
    const second = await loadChatView(uow, "EMP-A", d);
    expect(first.snapshotId).not.toBe(second.snapshotId);
    expect(first.kind === "READY" && second.kind === "READY" ? first.messages : undefined).toStrictEqual([]);
  });

  it("DatabaseUnavailableError: UNAVAILABLE, sem lançar, com registro no contexto messages (PAGE_READ)", async () => {
    const unavailable: UnitOfWork = { execute: () => Promise.reject(new DatabaseUnavailableError()) };
    const view = await loadChatView(unavailable, "EMP-A", deps());
    expect(view.kind).toBe("UNAVAILABLE");
    expect(logs).toStrictEqual([{ context: "messages", errorType: "DatabaseUnavailableError", step: "PAGE_READ" }]);
  });

  it("outro erro na leitura: UNAVAILABLE; o registro que lança não muda o estado", async () => {
    const broken: UnitOfWork = { execute: () => Promise.reject(new Error("falha")) };
    const view = await loadChatView(broken, "EMP-A", {
      logError: () => {
        throw new Error("registro");
      },
      ids: { generate: () => "s" },
    });
    expect(view).toStrictEqual({ kind: "UNAVAILABLE", snapshotId: "s" });
  });
});

describe("readPageSession", () => {
  const session = { id: "s1", tokenHash: "h", employeeId: "EMP-A", role: "EMPLOYEE", name: "Ana Souza", createdAt: "x", expiresAt: "y" };

  it("sessão válida → SESSION; ausente ou inválida → NO_SESSION (a página redireciona)", async () => {
    expect(await readPageSession(async () => session, deps())).toStrictEqual({ kind: "SESSION", session });
    expect(await readPageSession(async () => undefined, deps())).toStrictEqual({ kind: "NO_SESSION" });
  });

  it("falha do banco na leitura da sessão → UNAVAILABLE, com registro no contexto messages (PAGE_SESSION)", async () => {
    const page = await readPageSession(() => Promise.reject(new DatabaseUnavailableError()), deps());
    expect(page).toMatchObject({ kind: "UNAVAILABLE", view: { kind: "UNAVAILABLE" } });
    expect(logs).toStrictEqual([{ context: "messages", errorType: "DatabaseUnavailableError", step: "PAGE_SESSION" }]);
  });
});
