-- CreateTable
CREATE TABLE "ConversationTicket" (
    "conversationId" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "linkedAt" DATETIME NOT NULL,

    PRIMARY KEY ("conversationId", "ticketId"),
    CONSTRAINT "ConversationTicket_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ConversationTicketInteraction" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "conversationId" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "operationExecutionId" TEXT,
    "decisionRecordId" TEXT,
    "occurredAt" DATETIME NOT NULL,
    CONSTRAINT "ConversationTicketInteraction_conversationId_ticketId_fkey" FOREIGN KEY ("conversationId", "ticketId") REFERENCES "ConversationTicket" ("conversationId", "ticketId") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "ConversationTicketInteraction_decisionRecordId_fkey" FOREIGN KEY ("decisionRecordId") REFERENCES "DecisionRecord" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "ConversationTicketInteraction_conversationId_ticketId_idx" ON "ConversationTicketInteraction"("conversationId", "ticketId");

-- CreateIndex
CREATE UNIQUE INDEX "ConversationTicketInteraction_decisionRecordId_ticketId_key" ON "ConversationTicketInteraction"("decisionRecordId", "ticketId");
