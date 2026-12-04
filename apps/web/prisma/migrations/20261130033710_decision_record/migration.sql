-- CreateTable
CREATE TABLE "DecisionRecord" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "conversationId" TEXT NOT NULL,
    "interpretation" JSONB NOT NULL,
    "policy" JSONB NOT NULL,
    "evidence" JSONB NOT NULL,
    "toolExecutions" JSONB NOT NULL,
    "createdAt" DATETIME NOT NULL,
    CONSTRAINT "DecisionRecord_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Message" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "conversationId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "authorType" TEXT NOT NULL,
    "authorEmployeeId" TEXT,
    "content" TEXT NOT NULL,
    "decisionRecordId" TEXT,
    "attachments" JSONB NOT NULL,
    "createdAt" DATETIME NOT NULL,
    CONSTRAINT "Message_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "Message_decisionRecordId_fkey" FOREIGN KEY ("decisionRecordId") REFERENCES "DecisionRecord" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_Message" ("attachments", "authorEmployeeId", "authorType", "content", "conversationId", "createdAt", "decisionRecordId", "id", "position") SELECT "attachments", "authorEmployeeId", "authorType", "content", "conversationId", "createdAt", "decisionRecordId", "id", "position" FROM "Message";
DROP TABLE "Message";
ALTER TABLE "new_Message" RENAME TO "Message";
CREATE UNIQUE INDEX "Message_decisionRecordId_key" ON "Message"("decisionRecordId");
CREATE UNIQUE INDEX "Message_conversationId_position_key" ON "Message"("conversationId", "position");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE INDEX "DecisionRecord_conversationId_idx" ON "DecisionRecord"("conversationId");
