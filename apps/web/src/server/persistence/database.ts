import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaClient } from "../../generated/prisma/client";
import { requireConfig } from "../config";
import { createUnitOfWork, type UnitOfWork } from "./unit-of-work";

// busy_timeout do SQLite (opção timeout do better-sqlite3): espera por um lock de outra conexão
// antes de falhar com SQLITE_BUSY. 5000 ms é o padrão do better-sqlite3, escrito aqui de propósito.
export const DEFAULT_BUSY_TIMEOUT_MS = 5_000;

export function createPrismaClient(databaseUrl: string, busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS): PrismaClient {
  return new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: databaseUrl, timeout: busyTimeoutMs }) });
}

export class WriteAheadLogError extends Error {
  constructor() {
    super("o banco do web não entrou no modo WAL");
    this.name = "WriteAheadLogError";
  }
}

// Modo WAL (ADR-011, nota de 2026-11-30): o COMMIT não espera leitores de outra conexão, o que elimina
// o SQLITE_BUSY no COMMIT por leitura concorrente (o caminho que deixa a conexão do adapter presa). O
// PRAGMA roda fora de transação; o modo fica gravado no arquivo do banco.
export async function enableWriteAheadLog(prisma: Pick<PrismaClient, "$queryRawUnsafe">): Promise<void> {
  const rows = await prisma.$queryRawUnsafe<{ journal_mode: string }[]>("PRAGMA journal_mode=WAL");
  if (rows[0]?.journal_mode !== "wal") throw new WriteAheadLogError();
}

export interface Database {
  prisma: PrismaClient;
  unitOfWork: UnitOfWork;
}

// Cliente e Unit of Work do banco do web, com o WAL ligado ao criar o cliente. A primeira Unit of Work
// espera o PRAGMA terminar.
export function createDatabase(databaseUrl: string, busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS): Database {
  const prisma = createPrismaClient(databaseUrl, busyTimeoutMs);
  const ready = enableWriteAheadLog(prisma);
  // A falha aparece na primeira Unit of Work, não como rejeição solta.
  ready.catch(() => undefined);
  return { prisma, unitOfWork: createUnitOfWork(prisma, { ready }) };
}

// Um cliente (uma conexão pelo adapter) por processo do servidor.
let current: Database | undefined;

export function getUnitOfWork(): UnitOfWork {
  current ??= createDatabase(requireConfig().webDatabaseUrl);
  return current.unitOfWork;
}

// Fecha a conexão do processo (testes e encerramento).
export async function closeDatabase(): Promise<void> {
  const open = current;
  current = undefined;
  await open?.prisma.$disconnect();
}
