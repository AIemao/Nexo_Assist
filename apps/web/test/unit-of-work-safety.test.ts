// Segurança das transações com o @prisma/adapter-better-sqlite3 7.10.1 (F7c; ADR-011, nota de
// 2026-11-30): WAL, lock global da Unit of Work, ROLLBACK explícito depois de uma falha no COMMIT,
// conexão marcada como indisponível, e a posição da mensagem com outra conexão gravando ao mesmo tempo.
import { existsSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Prisma, type PrismaClient } from "../src/generated/prisma/client";
import { createDatabase, createPrismaClient } from "../src/server/persistence/database";
import { readPrismaCode } from "../src/server/persistence/prisma-errors";
import {
  createUnitOfWork,
  DatabaseUnavailableError,
  NestedUnitOfWorkError,
  TransactionCommitError,
  type UnitOfWork,
} from "../src/server/persistence/unit-of-work";
import { startSqliteWorker } from "./support/sqlite-worker";
import { createTestDatabase, type TestDatabase } from "./support/test-database";

const NOW = "2026-11-30T12:00:00.000Z";
let seq = 0;
const message = (conversationId: string, id = `m-${++seq}`) => ({
  id,
  conversationId,
  author: { type: "EMPLOYEE" as const, employeeId: "EMP-A" },
  content: id,
  attachments: [],
  createdAt: NOW,
});
const seedConversation = (uow: UnitOfWork, id: string) =>
  uow.execute(({ conversations }) =>
    conversations.create({ id, ownerEmployeeId: `OWN-${id}`, status: "AI_ACTIVE", interactionContext: { flow: "NONE", stage: "IDLE" }, createdAt: NOW, updatedAt: NOW }),
  );

// Erro do adapter no COMMIT, na forma real (DriverAdapterError com cause.kind SocketTimeout).
function commitTimeout(): Error {
  const error = new Error("SocketTimeout");
  error.name = "DriverAdapterError";
  Object.assign(error, { cause: { kind: "SocketTimeout" } });
  return error;
}
const noActiveTransaction = () =>
  new Prisma.PrismaClientKnownRequestError("Raw query failed. Code: `SQLITE_ERROR`. Message: `cannot rollback - no transaction is active`", {
    code: "P2010",
    clientVersion: "7.10.1",
  });

describe("WAL", () => {
  let db: TestDatabase;
  beforeEach(() => {
    db = createTestDatabase();
  });
  afterEach(async () => {
    await db.dispose();
  });

  it("o banco entra no modo WAL ao criar o cliente (PRAGMA journal_mode lido de volta)", async () => {
    const database = createDatabase(db.url);
    await database.unitOfWork.execute(({ sessions }) => sessions.count());
    const rows = await database.prisma.$queryRawUnsafe<{ journal_mode: string }[]>("PRAGMA journal_mode");
    expect(rows[0]?.journal_mode).toBe("wal");
    await database.prisma.$disconnect();
  });

  it("o dispose dos testes remove os arquivos -wal e -shm", async () => {
    const database = createDatabase(db.url);
    await seedConversation(database.unitOfWork, "c-wal");
    expect(existsSync(`${db.path}-wal`)).toBe(true);
    await database.prisma.$disconnect();
    await db.dispose();
    for (const suffix of ["", "-wal", "-shm"]) expect(existsSync(`${db.path}${suffix}`)).toBe(false);
    db = createTestDatabase();
  });
});

describe("lock global, falha no COMMIT e conexão indisponível (Prisma falso)", () => {
  // $transaction e $executeRawUnsafe roteirizados; registra a ordem dos eventos.
  function fakePrisma(script: { transactions: (() => Promise<unknown>)[]; rollback: () => Promise<unknown> }) {
    const events: string[] = [];
    let call = 0;
    const prisma = {
      $transaction: async () => {
        const index = call++;
        events.push(`tx${index}:start`);
        const run = script.transactions[index];
        if (run === undefined) throw new Error("transação fora do roteiro");
        try {
          return await run();
        } finally {
          events.push(`tx${index}:end`);
        }
      },
      $executeRawUnsafe: async (sql: string) => {
        events.push(`raw:${sql}:start`);
        try {
          return await script.rollback();
        } finally {
          events.push(`raw:${sql}:end`);
        }
      },
    };
    return { prisma: prisma as unknown as Pick<PrismaClient, "$transaction" | "$executeRawUnsafe">, events, calls: () => call };
  }
  const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("uma segunda UoW só começa depois do ROLLBACK da recuperação da primeira", async () => {
    const { prisma, events } = fakePrisma({
      transactions: [() => Promise.reject(commitTimeout()), async () => "segunda"],
      rollback: async () => {
        await delay(50);
        return 0;
      },
    });
    const uow = createUnitOfWork(prisma);
    const first = uow.execute(async () => "x");
    const second = uow.execute(async () => "y");
    await expect(first).rejects.toBeInstanceOf(TransactionCommitError);
    await expect(second).resolves.toBe("segunda");
    expect(events).toStrictEqual(["tx0:start", "tx0:end", "raw:ROLLBACK:start", "raw:ROLLBACK:end", "tx1:start", "tx1:end"]);
  });

  it("ROLLBACK com P2010 (nenhuma transação ativa): estado limpo, a próxima UoW roda", async () => {
    const { prisma } = fakePrisma({
      transactions: [() => Promise.reject(commitTimeout()), async () => "ok"],
      rollback: () => Promise.reject(noActiveTransaction()),
    });
    const uow = createUnitOfWork(prisma);
    await expect(uow.execute(async () => "x")).rejects.toBeInstanceOf(TransactionCommitError);
    await expect(uow.execute(async () => "y")).resolves.toBe("ok");
  });

  it("ROLLBACK que falha de outro jeito: conexão indisponível, e as UoWs seguintes falham sem tocar no banco", async () => {
    const { prisma, calls } = fakePrisma({
      transactions: [() => Promise.reject(commitTimeout())],
      rollback: () => Promise.reject(new Error("disk I/O error")),
    });
    const uow = createUnitOfWork(prisma);
    await expect(uow.execute(async () => "x")).rejects.toBeInstanceOf(DatabaseUnavailableError);
    await expect(uow.execute(async () => "y")).rejects.toBeInstanceOf(DatabaseUnavailableError);
    expect(calls()).toBe(1);
  });

  it("erros que não são do COMMIT passam como vieram, sem ROLLBACK explícito", async () => {
    const busy = new Prisma.PrismaClientKnownRequestError("timeout", { code: "P1008", clientVersion: "7.10.1" });
    const { prisma, events } = fakePrisma({ transactions: [() => Promise.reject(busy)], rollback: async () => 0 });
    const uow = createUnitOfWork(prisma);
    await expect(uow.execute(async () => "x")).rejects.toBe(busy);
    expect(events.some((event) => event.startsWith("raw:"))).toBe(false);
  });
});

describe("falha no COMMIT com o adapter real (banco de teste em modo delete)", () => {
  let db: TestDatabase;
  beforeEach(() => {
    db = createTestDatabase();
  });
  afterEach(async () => {
    await db.dispose();
  });

  it("SQLITE_BUSY no COMMIT: ROLLBACK explícito deixa a conexão íntegra, e os dados sobrevivem a reabrir", async () => {
    let prisma = createPrismaClient(db.url, 300);
    const uow = createUnitOfWork(prisma);
    expect((await prisma.$queryRawUnsafe<{ journal_mode: string }[]>("PRAGMA journal_mode"))[0]?.journal_mode).toBe("delete");
    await seedConversation(uow, "c1");
    const worker = startSqliteWorker(db.path);
    try {
      worker.send({ kind: "holdShared", ms: 1500 });
      await worker.next();
      await expect(uow.execute(({ messages }) => messages.append(message("c1", "perdida")))).rejects.toBeInstanceOf(TransactionCommitError);
      await worker.next();
      // A UoW seguinte grava e confirma (sem P2039 nem P2028).
      await uow.execute(({ messages }) => messages.append(message("c1", "confirmada")));
    } finally {
      await worker.stop();
    }
    await prisma.$disconnect();
    prisma = createPrismaClient(db.url);
    const ids = (await prisma.message.findMany({ orderBy: { position: "asc" } })).map((row) => row.id);
    expect(ids).toStrictEqual(["confirmada"]);
    await prisma.$disconnect();
  });
});

describe("Unit of Work aninhada", () => {
  it("é recusada na hora (com o lock global, esperaria para sempre)", async () => {
    const db = createTestDatabase();
    const uow = createUnitOfWork(db.prisma);
    await expect(uow.execute(() => uow.execute(({ sessions }) => sessions.count()))).rejects.toBeInstanceOf(NestedUnitOfWorkError);
    await db.dispose();
  });
});

describe("posição da mensagem com outra conexão gravando ao mesmo tempo (worker_thread)", () => {
  it("as posições ficam únicas e contínuas; as falhas são P1008 ou P2002, nunca posição repetida", { timeout: 60_000 }, async () => {
    const db = createTestDatabase();
    const database = createDatabase(db.url);
    await seedConversation(database.unitOfWork, "c-pos");
    const worker = startSqliteWorker(db.path);
    const failures: Record<string, number> = {};
    let ok = 0;
    try {
      worker.send({ kind: "appendLoop", rounds: 150, conversationId: "c-pos" });
      await worker.next();
      for (let i = 0; i < 150; i++) {
        try {
          // Como a UoW 1: lê a conversa e anexa (lê o MAX e grava).
          await database.unitOfWork.execute(async ({ conversations, messages }) => {
            await conversations.findById("c-pos");
            return messages.append(message("c-pos", `main-${i}`));
          });
          ok++;
        } catch (error) {
          const code = readPrismaCode(error) ?? (error as Error).name;
          failures[code] = (failures[code] ?? 0) + 1;
        }
      }
      const done = await worker.next();
      expect(done["counts"]).toMatchObject({ other: 0 });
    } finally {
      await worker.stop();
    }
    const positions = (await database.prisma.message.findMany({ where: { conversationId: "c-pos" }, orderBy: { position: "asc" } })).map((row) => row.position);
    expect(positions.every((position, index) => position === index + 1)).toBe(true);
    expect(ok).toBeGreaterThan(0);
    for (const code of Object.keys(failures)) expect(["P1008", "P2002"]).toContain(code);
    await database.prisma.$disconnect();
    await db.dispose();
  });
});
