import type { PrismaClient } from "../../generated/prisma/client";
import type { ConversationTicketInteractionType } from "../../domain/conversation";
import { attachmentsSchema } from "./json-schemas";

// DM §3.7 (F8a-2): ConversationTicket e ConversationTicketInteraction no web. Regras no repositório,
// sem CHECK (lição do ADR-008):
// - no Bloco 4, só o tipo VIEWED, sempre com decisionRecordId e sem operationExecutionId;
// - a associação nasce na primeira interação efetiva, com linkedAt = instante dessa interação, e nunca é
//   atualizada; uma listagem nunca associa (não há outro caminho de escrita);
// - integridade da cadeia Conversation → DecisionRecord → mensagem do agent → anexo TICKET →
//   ConversationTicket → VIEWED (PW-13), conferida antes de gravar.
// Qualquer falha lança InvalidConversationTicketInteractionError e desfaz a Unit of Work inteira.

export class InvalidConversationTicketInteractionError extends Error {
  constructor(reason: string) {
    super(`interação com chamado inválida: ${reason}`);
    this.name = "InvalidConversationTicketInteractionError";
  }
}

export interface ConversationTicketInteractionInput {
  id: string;
  conversationId: string;
  ticketId: string;
  type: ConversationTicketInteractionType;
  decisionRecordId?: string;
  operationExecutionId?: string;
  occurredAt: string;
  // Funcionário autenticado que chegou à rota: precisa ser o dono da conversa.
  ownerEmployeeId: string;
}

export interface RecordedInteraction {
  link: { conversationId: string; ticketId: string; linkedAt: string };
  linkCreated: boolean;
  interaction: { id: string; conversationId: string; ticketId: string; type: ConversationTicketInteractionType; decisionRecordId: string; occurredAt: string };
}

export interface ConversationTicketRepository {
  recordInteraction(input: ConversationTicketInteractionInput): Promise<RecordedInteraction>;
}

type Db = Pick<PrismaClient, "conversation" | "decisionRecord" | "message" | "conversationTicket" | "conversationTicketInteraction">;

export function createConversationTicketRepository(db: Db): ConversationTicketRepository {
  return {
    async recordInteraction(input) {
      const fail = (reason: string): never => {
        throw new InvalidConversationTicketInteractionError(reason);
      };
      if (input.type !== "VIEWED") fail("no Bloco 4 só VIEWED é gravado");
      if (input.operationExecutionId !== undefined) fail("VIEWED não usa operationExecutionId");
      const decisionRecordId = input.decisionRecordId ?? fail("VIEWED sem decisionRecordId");
      if (input.ticketId === "") fail("ticketId vazio");

      // Dono da conversa = funcionário autenticado.
      const conversation = await db.conversation.findUnique({ where: { id: input.conversationId }, select: { ownerEmployeeId: true } });
      if (conversation === null || conversation.ownerEmployeeId !== input.ownerEmployeeId) fail("conversa de outro funcionário ou inexistente");
      // O DecisionRecord pertence à mesma conversa.
      const record = await db.decisionRecord.findUnique({ where: { id: decisionRecordId }, select: { conversationId: true } });
      if (record === null || record.conversationId !== input.conversationId) fail("DecisionRecord de outra conversa ou inexistente");
      // A mensagem é a do agent ligada a esse DecisionRecord, e só ela.
      const messages = await db.message.findMany({ where: { decisionRecordId }, select: { authorType: true, conversationId: true, attachments: true } });
      const message = messages.length === 1 ? messages[0] : undefined;
      if (message === undefined || message.authorType !== "AGENT" || message.conversationId !== input.conversationId) fail("sem a mensagem do agent desse DecisionRecord");
      // Essa mensagem traz o anexo TICKET do chamado (PW-13).
      const attachments = attachmentsSchema.safeParse(message?.attachments);
      if (!attachments.success || !attachments.data.some((attachment) => attachment.kind === "TICKET" && attachment.refId === input.ticketId)) {
        fail("a mensagem do agent não traz o anexo TICKET desse chamado");
      }

      const key = { conversationId: input.conversationId, ticketId: input.ticketId };
      const existing = await db.conversationTicket.findUnique({ where: { conversationId_ticketId: key } });
      const link = existing ?? (await db.conversationTicket.create({ data: { ...key, linkedAt: new Date(input.occurredAt) } }));
      const row = await db.conversationTicketInteraction.create({
        data: { id: input.id, ...key, type: "VIEWED", decisionRecordId, occurredAt: new Date(input.occurredAt) },
      });
      return {
        link: { ...key, linkedAt: link.linkedAt.toISOString() },
        linkCreated: existing === null,
        interaction: { id: row.id, ...key, type: row.type, decisionRecordId, occurredAt: row.occurredAt.toISOString() },
      };
    },
  };
}
