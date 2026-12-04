import type { z } from "zod";
import type { DecisionRecord as DecisionRecordRow, PrismaClient } from "../../generated/prisma/client";
import { evidenceDocumentSchema, interpretationDocumentSchema, policyDocumentSchema, toolExecutionsDocumentSchema } from "./json-schemas";

// DM §3.12, DecisionRecord (um por turno concluído do agent). Colunas id, conversationId e createdAt;
// interpretation, policy, evidence e toolExecutions são documentos Json validados por Zod na gravação e
// na leitura (plano T4). createdAt é extensão de persistência fora do DM (ordem e auditoria);
// pendingActionId e pendingActionVersion ficam para o Bloco 5. Um turno com falha (TurnOutcome FAILED)
// não tem DecisionRecord (DM §3.12, limitação do Bloco 4).
export interface DecisionRecord {
  id: string;
  conversationId: string;
  interpretation: z.infer<typeof interpretationDocumentSchema>;
  policy: z.infer<typeof policyDocumentSchema>;
  evidence: z.infer<typeof evidenceDocumentSchema>;
  toolExecutions: z.infer<typeof toolExecutionsDocumentSchema>;
  createdAt: string;
}

export class InvalidDecisionRecordError extends Error {
  constructor(reason: string) {
    super(`DecisionRecord inválido: ${reason}`);
    this.name = "InvalidDecisionRecordError";
  }
}

export interface DecisionRecordRepository {
  create(record: DecisionRecord): Promise<DecisionRecord>;
  findByIds(ids: readonly string[]): Promise<DecisionRecord[]>;
}

// Os quatro documentos, validados; o nome do documento vai na mensagem, nunca o conteúdo.
function documents(record: Pick<DecisionRecord, "interpretation" | "policy" | "evidence" | "toolExecutions">, moment: string) {
  const interpretation = interpretationDocumentSchema.safeParse(record.interpretation);
  if (!interpretation.success) throw new InvalidDecisionRecordError(`interpretation ${moment}`);
  const policy = policyDocumentSchema.safeParse(record.policy);
  if (!policy.success) throw new InvalidDecisionRecordError(`policy ${moment}`);
  const evidence = evidenceDocumentSchema.safeParse(record.evidence);
  if (!evidence.success) throw new InvalidDecisionRecordError(`evidence ${moment}`);
  const toolExecutions = toolExecutionsDocumentSchema.safeParse(record.toolExecutions);
  if (!toolExecutions.success) throw new InvalidDecisionRecordError(`toolExecutions ${moment}`);
  return { interpretation: interpretation.data, policy: policy.data, evidence: evidence.data, toolExecutions: toolExecutions.data };
}

// Json do Prisma: cópia sem undefined (um result ausente some do documento, como no registro).
const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as object;

export function createDecisionRecordRepository(db: Pick<PrismaClient, "decisionRecord">): DecisionRecordRepository {
  return {
    async create(record) {
      const docs = documents(record, "fora do contrato na gravação");
      const row = await db.decisionRecord.create({
        data: {
          id: record.id,
          conversationId: record.conversationId,
          interpretation: json(docs.interpretation),
          policy: json(docs.policy),
          evidence: json(docs.evidence),
          toolExecutions: json(docs.toolExecutions),
          createdAt: new Date(record.createdAt),
        },
      });
      return toDomain(row);
    },

    async findByIds(ids) {
      if (ids.length === 0) return [];
      const rows = await db.decisionRecord.findMany({ where: { id: { in: [...ids] } } });
      return rows.map(toDomain);
    },
  };
}

function toDomain(row: DecisionRecordRow): DecisionRecord {
  return {
    id: row.id,
    conversationId: row.conversationId,
    ...documents(
      { interpretation: row.interpretation, policy: row.policy, evidence: row.evidence, toolExecutions: row.toolExecutions } as Parameters<typeof documents>[0],
      "gravado fora do contrato",
    ),
    createdAt: row.createdAt.toISOString(),
  };
}
