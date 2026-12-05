// ConversationTicket e ConversationTicketInteraction (F8a-2; DM v2.21 §3.7): repositório sobre o banco
// de teste migrado, regras do Bloco 4 e integridade da cadeia Conversation → DecisionRecord → mensagem
// do agent → anexo TICKET → ConversationTicket → VIEWED.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Prisma } from "../src/generated/prisma/client";
import type { MessageAttachment } from "../src/domain/conversation";
import { InvalidConversationTicketInteractionError, type ConversationTicketInteractionInput } from "../src/server/persistence/conversation-ticket-repository";
import { isMessagePositionConflict, readPrismaCode } from "../src/server/persistence/prisma-errors";
import { createUnitOfWork, type UnitOfWork } from "../src/server/persistence/unit-of-work";
import { createTestDatabase, type TestDatabase } from "./support/test-database";

const T0 = "2026-12-05T10:00:00.000Z";
const T1 = "2026-12-05T11:00:00.000Z";

let db: TestDatabase;
let uow: UnitOfWork;

async function conversation(id: string, owner = "EMP-A") {
  await db.prisma.conversation.create({ data: { id, ownerEmployeeId: owner, status: "AI_ACTIVE", flow: "NONE", stage: "IDLE", createdAt: new Date(T0), updatedAt: new Date(T0), openOwnerEmployeeId: owner } });
}
let position = 0;
async function decisionWithMessage(options: { id: string; conversationId?: string; attachments?: MessageAttachment[]; authorType?: "AGENT" | "SYSTEM"; messageConversationId?: string; withMessage?: boolean }) {
  const conversationId = options.conversationId ?? "c1";
  await db.prisma.decisionRecord.create({ data: { id: options.id, conversationId, interpretation: {}, policy: {}, evidence: [], toolExecutions: [], createdAt: new Date(T0) } });
  if (options.withMessage === false) return;
  await db.prisma.message.create({
    data: {
      id: `m-${options.id}`,
      conversationId: options.messageConversationId ?? conversationId,
      position: ++position,
      authorType: options.authorType ?? "AGENT",
      content: "x",
      decisionRecordId: options.id,
      attachments: JSON.parse(JSON.stringify(options.attachments ?? [{ kind: "TICKET", refId: "INC-1" }])),
      createdAt: new Date(T0),
    },
  });
}
const viewed = (overrides: Partial<ConversationTicketInteractionInput> = {}): ConversationTicketInteractionInput => ({
  id: `i-${Math.random().toString(36).slice(2)}`,
  conversationId: "c1",
  ticketId: "INC-1",
  type: "VIEWED",
  decisionRecordId: "dr-1",
  occurredAt: T0,
  ownerEmployeeId: "EMP-A",
  ...overrides,
});
const record = (input: ConversationTicketInteractionInput) => uow.execute(({ conversationTickets }) => conversationTickets.recordInteraction(input));
const counts = async () => ({ links: await db.prisma.conversationTicket.count(), interactions: await db.prisma.conversationTicketInteraction.count() });

beforeEach(async () => {
  db = createTestDatabase();
  uow = createUnitOfWork(db.prisma);
  position = 0;
  await conversation("c1");
});
afterEach(async () => {
  await db.dispose();
});

describe("repositório de ConversationTicket e VIEWED", () => {
  it("primeira interação efetiva cria a associação com linkedAt = occurredAt e o VIEWED com o DecisionRecord", async () => {
    await decisionWithMessage({ id: "dr-1" });
    const result = await record(viewed({ id: "i-1" }));
    expect(result).toStrictEqual({
      link: { conversationId: "c1", ticketId: "INC-1", linkedAt: T0 },
      linkCreated: true,
      interaction: { id: "i-1", conversationId: "c1", ticketId: "INC-1", type: "VIEWED", decisionRecordId: "dr-1", occurredAt: T0 },
    });
    expect(await db.prisma.conversationTicketInteraction.findUniqueOrThrow({ where: { id: "i-1" } })).toMatchObject({ operationExecutionId: null, decisionRecordId: "dr-1" });
  });

  it("chave composta: o mesmo chamado em outra conversa é outra associação; a mesma conversa e chamado não duplicam", async () => {
    await conversation("c2", "EMP-B");
    await db.prisma.conversationTicket.create({ data: { conversationId: "c1", ticketId: "INC-1", linkedAt: new Date(T0) } });
    await db.prisma.conversationTicket.create({ data: { conversationId: "c2", ticketId: "INC-1", linkedAt: new Date(T0) } });
    const duplicate = await db.prisma.conversationTicket.create({ data: { conversationId: "c1", ticketId: "INC-1", linkedAt: new Date(T1) } }).catch((e: unknown) => e);
    expect(readPrismaCode(duplicate)).toBe("P2002");
    expect(await db.prisma.conversationTicket.count()).toBe(2);
  });

  it("linkedAt imutável: um segundo VIEWED do mesmo chamado, em outro turno, cria uma interação nova e mantém o linkedAt", async () => {
    await decisionWithMessage({ id: "dr-1" });
    await decisionWithMessage({ id: "dr-2" });
    await record(viewed({ id: "i-1", decisionRecordId: "dr-1", occurredAt: T0 }));
    const second = await record(viewed({ id: "i-2", decisionRecordId: "dr-2", occurredAt: T1 }));
    expect([second.linkCreated, second.link.linkedAt, second.interaction.occurredAt]).toStrictEqual([false, T0, T1]);
    expect(await counts()).toStrictEqual({ links: 1, interactions: 2 });
  });

  it("unicidade (decisionRecordId, ticketId): um segundo VIEWED do mesmo chamado no mesmo DecisionRecord é P2002 de ConversationTicketInteraction", async () => {
    await decisionWithMessage({ id: "dr-1" });
    await record(viewed({ id: "i-1" }));
    const failure = await record(viewed({ id: "i-2" })).catch((e: unknown) => e);
    expect(readPrismaCode(failure)).toBe("P2002");
    expect((failure as Prisma.PrismaClientKnownRequestError).meta?.["modelName"]).toBe("ConversationTicketInteraction");
    expect(isMessagePositionConflict(failure)).toBe(false);
    expect(await counts()).toStrictEqual({ links: 1, interactions: 1 });
  });

  it("vários NULLs no índice único (tipos futuros sem decisionRecordId), direto no banco", async () => {
    await db.prisma.conversationTicket.create({ data: { conversationId: "c1", ticketId: "INC-1", linkedAt: new Date(T0) } });
    for (const id of ["f-1", "f-2", "f-3"]) {
      await db.prisma.conversationTicketInteraction.create({ data: { id, conversationId: "c1", ticketId: "INC-1", type: "UPDATED", operationExecutionId: `op-${id}`, occurredAt: new Date(T0) } });
    }
    expect(await db.prisma.conversationTicketInteraction.count({ where: { decisionRecordId: null } })).toBe(3);
  });

  it("interação sem associação é recusada pela FK composta (conversationId, ticketId)", async () => {
    const failure = await db.prisma.conversationTicketInteraction
      .create({ data: { id: "f-1", conversationId: "c1", ticketId: "INC-9", type: "UPDATED", occurredAt: new Date(T0) } })
      .catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(Error);
    expect(await db.prisma.conversationTicketInteraction.count()).toBe(0);
  });

  it.each([
    ["tipo diferente de VIEWED (Bloco 4)", viewed({ type: "UPDATED" })],
    ["VIEWED sem DecisionRecord", viewed({ decisionRecordId: undefined })],
    ["VIEWED com operationExecutionId", viewed({ operationExecutionId: "op-1" })],
  ])("recusa %s, sem gravar nada", async (_label, input) => {
    await decisionWithMessage({ id: "dr-1" });
    const { decisionRecordId, ...rest } = input;
    await expect(record(decisionRecordId === undefined ? rest : input)).rejects.toThrow(InvalidConversationTicketInteractionError);
    expect(await counts()).toStrictEqual({ links: 0, interactions: 0 });
  });
});

describe("integridade da cadeia (cada conferência recusada, nada gravado)", () => {
  it("DecisionRecord de outra conversa", async () => {
    await conversation("c2", "EMP-B");
    await decisionWithMessage({ id: "dr-1", conversationId: "c2" });
    await expect(record(viewed())).rejects.toThrow(InvalidConversationTicketInteractionError);
    expect(await counts()).toStrictEqual({ links: 0, interactions: 0 });
  });

  it("mensagem que não é a do agent desse DecisionRecord (autor SYSTEM, ou nenhuma mensagem ligada)", async () => {
    await decisionWithMessage({ id: "dr-1", authorType: "SYSTEM" });
    await expect(record(viewed())).rejects.toThrow(InvalidConversationTicketInteractionError);
    await decisionWithMessage({ id: "dr-2", withMessage: false });
    // Outra mensagem do agent na conversa traz o anexo, mas não é a do DecisionRecord dr-2.
    await decisionWithMessage({ id: "dr-3" });
    await expect(record(viewed({ decisionRecordId: "dr-2" }))).rejects.toThrow(InvalidConversationTicketInteractionError);
    expect(await counts()).toStrictEqual({ links: 0, interactions: 0 });
  });

  it("mensagem do agent sem o anexo TICKET daquele chamado", async () => {
    await decisionWithMessage({ id: "dr-1", attachments: [{ kind: "TICKET", refId: "INC-2" }] });
    await expect(record(viewed())).rejects.toThrow(InvalidConversationTicketInteractionError);
    await decisionWithMessage({ id: "dr-2", attachments: [{ kind: "TICKET_SELECTOR", refId: "dr-2" }] });
    await expect(record(viewed({ decisionRecordId: "dr-2" }))).rejects.toThrow(InvalidConversationTicketInteractionError);
    expect(await counts()).toStrictEqual({ links: 0, interactions: 0 });
  });

  it("dono da conversa diferente do funcionário autenticado", async () => {
    await decisionWithMessage({ id: "dr-1" });
    await expect(record(viewed({ ownerEmployeeId: "EMP-B" }))).rejects.toThrow(InvalidConversationTicketInteractionError);
    expect(await counts()).toStrictEqual({ links: 0, interactions: 0 });
  });

  it("a falha desfaz a Unit of Work inteira (inclusive o que foi gravado antes, na mesma transação)", async () => {
    await decisionWithMessage({ id: "dr-1", attachments: [{ kind: "TICKET", refId: "INC-2" }] });
    await expect(
      uow.execute(async ({ conversationTickets, decisionRecords }) => {
        await decisionRecords.create({
          id: "dr-novo",
          conversationId: "c1",
          interpretation: { intent: "VIEW_TICKET", confidence: "HIGH", entities: {}, missingFields: [] },
          policy: { outcome: "ANSWER", reasonCode: "INFORMATION_REQUEST", appliedRules: [] },
          evidence: [],
          toolExecutions: [],
          createdAt: T0,
        });
        return conversationTickets.recordInteraction(viewed());
      }),
    ).rejects.toThrow(InvalidConversationTicketInteractionError);
    expect(await db.prisma.decisionRecord.count({ where: { id: "dr-novo" } })).toBe(0);
  });
});

describe("classificador do P2002 da UoW 2", () => {
  const error = (meta: Record<string, unknown> | undefined) => new Prisma.PrismaClientKnownRequestError("erro P2002", { code: "P2002", clientVersion: "7.10.1", ...(meta === undefined ? {} : { meta }) });
  const adapter = (fields: unknown) => ({ driverAdapterError: { name: "DriverAdapterError", cause: { kind: "UniqueConstraintViolation", constraint: { fields } } } });

  it("só a combinação completa: P2002, modelName Message e os campos exatamente conversationId e position", () => {
    expect(isMessagePositionConflict(error({ modelName: "Message", ...adapter(["conversationId", "position"]) }))).toBe(true);
    expect(isMessagePositionConflict(error({ modelName: "Message", ...adapter(["position", "conversationId"]) }))).toBe(true);
  });

  it.each([
    ["sem metadados", undefined],
    ["modelName Message sem campos", { modelName: "Message" }],
    ["modelName Message com campos incompletos", { modelName: "Message", ...adapter(["position"]) }],
    ["modelName Message com campo a mais", { modelName: "Message", ...adapter(["conversationId", "position", "id"]) }],
    ["campos em formato desconhecido", { modelName: "Message", ...adapter("conversationId,position") }],
    ["Message.decisionRecordId", { modelName: "Message", ...adapter(["decisionRecordId"]) }],
    ["DecisionRecord", { modelName: "DecisionRecord", ...adapter(["id"]) }],
    ["ConversationTicket", { modelName: "ConversationTicket", ...adapter(["conversationId", "ticketId"]) }],
    ["ConversationTicketInteraction", { modelName: "ConversationTicketInteraction", ...adapter(["decisionRecordId", "ticketId"]) }],
    ["modelName ausente com os campos de posição", adapter(["conversationId", "position"])],
  ])("%s → não é conflito de posição", (_label, meta) => {
    expect(isMessagePositionConflict(error(meta))).toBe(false);
  });

  it("outro código ou erro que não é do Prisma → não é conflito de posição", () => {
    expect(isMessagePositionConflict(new Prisma.PrismaClientKnownRequestError("x", { code: "P1008", clientVersion: "7.10.1", meta: { modelName: "Message", ...adapter(["conversationId", "position"]) } }))).toBe(false);
    expect(isMessagePositionConflict(Object.assign(new Error("x"), { code: "P2002", meta: { modelName: "Message", ...adapter(["conversationId", "position"]) } }))).toBe(false);
  });

  it("o P2002 real de posição do adapter é reconhecido", async () => {
    await db.prisma.message.create({ data: { id: "m1", conversationId: "c1", position: 1, authorType: "AGENT", content: "x", attachments: [], createdAt: new Date(T0) } });
    const real = await db.prisma.message.create({ data: { id: "m2", conversationId: "c1", position: 1, authorType: "AGENT", content: "x", attachments: [], createdAt: new Date(T0) } }).catch((e: unknown) => e);
    expect(isMessagePositionConflict(real)).toBe(true);
  });
});
