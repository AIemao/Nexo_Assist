import { Prisma } from "../../generated/prisma/client";

// Só por instanceof, nunca lendo uma propriedade `code` arbitrária (padrão do ticket-service).
export function readPrismaCode(error: unknown): string | undefined {
  return error instanceof Prisma.PrismaClientKnownRequestError ? error.code : undefined;
}

// Violação de unicidade (P2002).
export function isUniqueViolation(error: unknown): boolean {
  return readPrismaCode(error) === "P2002";
}

// Classificador do P2002 da UoW 2 (F8a-2). Metadados comprovados no adapter better-sqlite3 7.10.1
// (experimento da F8a, rodada 1): meta.modelName e meta.driverAdapterError.cause.constraint.fields.
// Só a combinação completa vale como conflito de posição da mensagem (corrida no MAX + 1): code P2002,
// modelName "Message" e os campos exatamente conversationId e position. Metadados ausentes, num
// formato desconhecido ou reconhecidos só em parte não contam.
const POSITION_FIELDS = ["conversationId", "position"] as const;

function constraintFieldsOf(meta: unknown): string[] | undefined {
  if (typeof meta !== "object" || meta === null) return undefined;
  const adapter: unknown = (meta as Record<string, unknown>)["driverAdapterError"];
  const cause: unknown = typeof adapter === "object" && adapter !== null ? (adapter as Record<string, unknown>)["cause"] : undefined;
  const constraint: unknown = typeof cause === "object" && cause !== null ? (cause as Record<string, unknown>)["constraint"] : undefined;
  const fields: unknown = typeof constraint === "object" && constraint !== null ? (constraint as Record<string, unknown>)["fields"] : undefined;
  return Array.isArray(fields) && fields.every((field) => typeof field === "string") ? fields : undefined;
}

export function isMessagePositionConflict(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") return false;
  const meta: unknown = error.meta;
  if (typeof meta !== "object" || meta === null || (meta as Record<string, unknown>)["modelName"] !== "Message") return false;
  const fields = constraintFieldsOf(meta);
  return fields !== undefined && fields.length === POSITION_FIELDS.length && POSITION_FIELDS.every((field) => fields.includes(field));
}

// SQLITE_BUSY depois do busy_timeout: o adapter better-sqlite3 o devolve como SocketTimeout, que o
// Prisma mapeia para P1008 ("Operation has timed out").
export function isBusyTimeout(error: unknown): boolean {
  return readPrismaCode(error) === "P1008";
}
