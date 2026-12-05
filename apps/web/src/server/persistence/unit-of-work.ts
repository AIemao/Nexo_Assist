import { AsyncLocalStorage } from "node:async_hooks";
import type { PrismaClient } from "../../generated/prisma/client";
import { createConversationRepository, type ConversationRepository } from "./conversation-repository";
import { createConversationTicketRepository, type ConversationTicketRepository } from "./conversation-ticket-repository";
import { createDecisionRecordRepository, type DecisionRecordRepository } from "./decision-record-repository";
import { createMessageRepository, type MessageRepository } from "./message-repository";
import { readPrismaCode } from "./prisma-errors";
import { createSessionRepository, type SessionRepository } from "./session-repository";

// Padrão do ticket-service (ADR-008, "Conexão única do adapter better-sqlite3"; ADR-011, lições):
// todo acesso ao banco pelo fluxo da aplicação, inclusive leituras, passa pela Unit of Work.
export interface UnitOfWorkRepositories {
  sessions: SessionRepository;
  conversations: ConversationRepository;
  messages: MessageRepository;
  decisionRecords: DecisionRecordRepository;
  conversationTickets: ConversationTicketRepository;
}

export interface UnitOfWork {
  execute<T>(work: (repos: UnitOfWorkRepositories) => Promise<T>): Promise<T>;
}

// Falha no COMMIT (SQLITE_BUSY): a transação foi desfeita pelo ROLLBACK explícito e a conexão está
// limpa; o que a Unit of Work gravou não foi confirmado.
export class TransactionCommitError extends Error {
  constructor() {
    super("a transação não foi confirmada (falha no COMMIT); a conexão foi limpa");
    this.name = "TransactionCommitError";
  }
}

// Conexão marcada como indisponível: o ROLLBACK depois de uma falha no COMMIT também falhou. Daí em
// diante toda Unit of Work falha na hora, sem tocar no banco. A recuperação é reiniciar o processo.
export class DatabaseUnavailableError extends Error {
  constructor() {
    super("conexão com o banco do web indisponível; reinicie o processo");
    this.name = "DatabaseUnavailableError";
  }
}

// Unit of Work dentro de outra: com o lock global, esperaria para sempre. É erro de programação.
export class NestedUnitOfWorkError extends Error {
  constructor() {
    super("Unit of Work aberta dentro de outra Unit of Work");
    this.name = "NestedUnitOfWorkError";
  }
}

// Defeitos do @prisma/adapter-better-sqlite3 7.10.1, confirmados no código instalado (ADR-011, nota de
// 2026-11-30): (1) um SQLITE_BUSY no COMMIT chega como DriverAdapterError { kind: "SocketTimeout" },
// e o Prisma só libera o mutex do adapter, sem rodar o SQL ROLLBACK (a conexão fica numa transação
// aberta); (2) o BEGIN seguinte falha e prende o mutex (P2039 e depois P2028 em toda transação).
// Mitigação: o lock global da aplicação envolve o $transaction e a limpeza; na falha no COMMIT, o
// ROLLBACK explícito roda sob o mesmo lock, antes de qualquer outra Unit of Work começar.
function isCommitTimeout(error: unknown): boolean {
  if (!(error instanceof Error) || error.name !== "DriverAdapterError") return false;
  const cause: unknown = (error as { cause?: unknown }).cause;
  return typeof cause === "object" && cause !== null && (cause as { kind?: unknown }).kind === "SocketTimeout";
}

// ROLLBACK sem transação aberta: P2010 com a mensagem do SQLite. O estado já estava limpo.
function isNoActiveTransaction(error: unknown): boolean {
  return readPrismaCode(error) === "P2010" && error instanceof Error && error.message.includes("no transaction is active");
}

// O que os repositórios recebem da transação.
type TransactionClient = Pick<PrismaClient, "session" | "conversation" | "message" | "decisionRecord" | "conversationTicket" | "conversationTicketInteraction">;

export interface UnitOfWorkOptions {
  // Preparação do banco esperada antes da primeira Unit of Work (o WAL, em database.ts).
  ready?: Promise<void>;
}

export function createUnitOfWork(prisma: Pick<PrismaClient, "$transaction" | "$executeRawUnsafe">, options: UnitOfWorkOptions = {}): UnitOfWork {
  // Lock global da Unit of Work: uma por vez, e a próxima só depois da limpeza de uma falha no COMMIT.
  let tail: Promise<unknown> = Promise.resolve();
  let unavailable = false;
  const active = new AsyncLocalStorage<true>();

  const run = async <T>(inTransaction: (tx: TransactionClient) => Promise<T>): Promise<T> => {
    if (unavailable) throw new DatabaseUnavailableError();
    await options.ready;
    try {
      return await prisma.$transaction(async (tx) => active.run(true, () => inTransaction(tx)));
    } catch (error) {
      if (!isCommitTimeout(error)) throw error;
      try {
        await prisma.$executeRawUnsafe("ROLLBACK");
      } catch (rollbackError) {
        if (!isNoActiveTransaction(rollbackError)) {
          unavailable = true;
          throw new DatabaseUnavailableError();
        }
      }
      throw new TransactionCommitError();
    }
  };

  return {
    execute(work) {
      if (active.getStore() === true) return Promise.reject(new NestedUnitOfWorkError());
      const inTransaction = (tx: TransactionClient) =>
        work({
          sessions: createSessionRepository(tx),
          conversations: createConversationRepository(tx),
          messages: createMessageRepository(tx),
          decisionRecords: createDecisionRecordRepository(tx),
          conversationTickets: createConversationTicketRepository(tx),
        });
      const result = tail.then(
        () => run(inTransaction),
        () => run(inTransaction),
      );
      tail = result.catch(() => undefined);
      return result;
    },
  };
}
