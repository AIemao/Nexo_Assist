import type { Conversation, Message } from "../../domain/conversation";
import type { ConversationRepository } from "../persistence/conversation-repository";
import { isBusyTimeout, isUniqueViolation } from "../persistence/prisma-errors";
import type { UnitOfWork, UnitOfWorkRepositories } from "../persistence/unit-of-work";
import type { Clock, IdGenerator } from "../runtime";

// Tentativas de criação quando outra conexão segura o lock de escrita (SQLITE_BUSY).
const MAX_CREATE_ATTEMPTS = 3;

interface ConversationDeps {
  clock: Clock;
  ids: IdGenerator;
}

// Criação da conversa não encerrada do funcionário (DM §3.5): AI_ACTIVE, NONE/IDLE. Lança P2002 do
// Prisma se o funcionário já tiver uma conversa não encerrada (invariante 17, índice único).
export function createOpenConversation(conversations: ConversationRepository, ownerEmployeeId: string, deps: ConversationDeps): Promise<Conversation> {
  const now = deps.clock.now().toISOString();
  return conversations.create({
    id: deps.ids.generate(),
    ownerEmployeeId,
    status: "AI_ACTIVE",
    interactionContext: { flow: "NONE", stage: "IDLE" },
    createdAt: now,
    updatedAt: now,
  });
}

export type StartEmployeeTurnResult =
  | { kind: "STARTED"; conversation: Conversation; message: Message }
  // Invariante 14: o agent só roda em conversas AI_ACTIVE; a mensagem não é gravada.
  | { kind: "NOT_AI_ACTIVE"; conversation: Conversation };

// Operação transacional da UoW 1 do turno (F7c), sobre os repositórios de UMA transação: obter a
// conversa aberta, criar se não houver e anexar a mensagem do funcionário. Conversa e primeira mensagem
// confirmam ou desfazem juntas. Sem nova tentativa interna: cada chamador aplica a própria política (a
// rota POST /api/messages repete a Unit of Work inteira só em P2002).
export async function startEmployeeTurn(
  repos: Pick<UnitOfWorkRepositories, "conversations" | "messages">,
  input: { ownerEmployeeId: string; content: string },
  deps: ConversationDeps,
): Promise<StartEmployeeTurnResult> {
  const conversation =
    (await repos.conversations.findOpenByOwner(input.ownerEmployeeId)) ?? (await createOpenConversation(repos.conversations, input.ownerEmployeeId, deps));
  if (conversation.status !== "AI_ACTIVE") return { kind: "NOT_AI_ACTIVE", conversation };
  const message = await repos.messages.append({
    id: deps.ids.generate(),
    conversationId: conversation.id,
    author: { type: "EMPLOYEE", employeeId: input.ownerEmployeeId },
    content: input.content,
    attachments: [],
    createdAt: deps.clock.now().toISOString(),
  });
  return { kind: "STARTED", conversation, message };
}

// DM v2.19 §3.5 e invariante 17: no máximo uma conversa não encerrada por funcionário, garantida na
// persistência pelo índice único de openOwnerEmployeeId (plano T5). A conversa nasce na primeira
// mensagem, nunca no login.
//
// Obter ou criar:
// 1. leitura numa Unit of Work;
// 2. sem conversa não encerrada, criação numa Unit of Work só com o INSERT (createOpenConversation, a
//    etapa de criação extraída para a operação da F7c; uma instrução: nenhum lock é segurado entre
//    leituras e a escrita);
// 3. em P2002 (outra conexão criou antes), releitura numa NOVA Unit of Work, que devolve a conversa
//    criada pela outra conexão;
// 4. em SQLITE_BUSY (P1008: outra conexão segurou o lock além do busy_timeout), releitura numa NOVA
//    Unit of Work e, se ainda não houver conversa, nova tentativa de criação.
// O índice único é a garantia; os passos 3 e 4 só fazem as duas chamadas devolverem a mesma conversa.
// Não é preciso saber qual restrição única gerou o P2002: a releitura decide. Um P2002 de outra
// restrição (por exemplo, id repetido) cai na releitura vazia e é relançado. Todo P1008 é tratado do
// mesmo jeito, porque a resposta (reler e, sem conversa, tentar de novo até o limite) é segura para
// qualquer timeout: o P1008 vem de uma escrita, e a transação foi desfeita (ADR-011, nota de
// 2026-11-30). A criação fica numa Unit of Work própria, sem a leitura antes: leitura e escrita na
// mesma transação, com duas conexões no mesmo processo (o teste da invariante 17), poderiam levar ao
// SQLITE_BUSY no COMMIT.
// [Inferência] O caso 4 aparece com duas conexões no mesmo processo: o better-sqlite3 é síncrono, e a
// espera pelo lock bloqueia a thread que faria o COMMIT da outra conexão até o busy_timeout estourar.
export async function getOrCreateOpenConversation(unitOfWork: UnitOfWork, ownerEmployeeId: string, deps: ConversationDeps): Promise<Conversation> {
  const findOpen = () => unitOfWork.execute(({ conversations }) => conversations.findOpenByOwner(ownerEmployeeId));

  const existing = await findOpen();
  if (existing !== undefined) return existing;

  for (let attempt = 1; ; attempt++) {
    try {
      return await unitOfWork.execute(({ conversations }) => createOpenConversation(conversations, ownerEmployeeId, deps));
    } catch (error) {
      const unique = isUniqueViolation(error);
      if (!unique && !isBusyTimeout(error)) throw error;
      const created = await findOpen();
      if (created !== undefined) return created;
      if (unique || attempt >= MAX_CREATE_ATTEMPTS) throw error;
    }
  }
}
