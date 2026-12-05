import type { ChatView, MessageView } from "../../domain/chat";
import type { Message } from "../../domain/conversation";
import { errorTypeOf, type ErrorLogger } from "../observability/error-log";
import type { UnitOfWork } from "../persistence/unit-of-work";
import type { Session } from "../persistence/session-repository";
import type { IdGenerator } from "../runtime";

// Leitura do chat pelo Server Component da página inicial (F8b; ADR-013, nota de 2026-12-05). Nunca
// lança erro para a página: devolve um estado controlado (ChatView). A conversa é a não encerrada do
// funcionário da sessão (DM §3.5, invariante 17); a página nunca cria conversa (ela nasce na primeira
// mensagem, na UoW 1). Ao cliente vão só a projeção MessageView e o canSend. Registro de erro no
// contexto "messages" (o do chat), com os passos PAGE_SESSION e PAGE_READ, só com campos permitidos.

export interface ChatViewDeps {
  logError: ErrorLogger;
  // snapshotId: um id novo por leitura.
  ids: IdGenerator;
}

// Projeção explícita: só os cinco campos, nesta forma.
export function toMessageView(message: Message): MessageView {
  return {
    id: message.id,
    author: message.author.type,
    content: message.content,
    createdAt: message.createdAt,
    attachments: message.attachments.map((attachment) => ({ kind: attachment.kind, refId: attachment.refId })),
  };
}

function logged(deps: ChatViewDeps, step: "PAGE_SESSION" | "PAGE_READ", error: unknown): void {
  try {
    deps.logError({ context: "messages", errorType: errorTypeOf(error), step });
  } catch {
    // O registro não muda o estado devolvido.
  }
}

export async function loadChatView(unitOfWork: UnitOfWork, employeeId: string, deps: ChatViewDeps): Promise<ChatView> {
  const snapshotId = deps.ids.generate();
  try {
    return await unitOfWork.execute(async ({ conversations, messages }): Promise<ChatView> => {
      const conversation = await conversations.findOpenByOwner(employeeId);
      // Sem conversa não encerrada: chat vazio, envio habilitado (a conversa nasce na primeira mensagem).
      if (conversation === undefined) return { kind: "READY", messages: [], canSend: true, snapshotId };
      const list = await messages.listByConversation(conversation.id);
      // Fora de AI_ACTIVE (inalcançável no Bloco 4): histórico só para leitura.
      return { kind: "READY", messages: list.map(toMessageView), canSend: conversation.status === "AI_ACTIVE", snapshotId };
    });
  } catch (error) {
    logged(deps, "PAGE_READ", error);
    return { kind: "UNAVAILABLE", snapshotId };
  }
}

export type PageSession = { kind: "SESSION"; session: Session } | { kind: "NO_SESSION" } | { kind: "UNAVAILABLE"; view: ChatView };

// Leitura da sessão pela página: sessão ausente ou inválida → NO_SESSION (a página redireciona ao login);
// falha do banco → UNAVAILABLE, em vez de quebrar a página.
export async function readPageSession(read: () => Promise<Session | undefined>, deps: ChatViewDeps): Promise<PageSession> {
  try {
    const session = await read();
    return session === undefined ? { kind: "NO_SESSION" } : { kind: "SESSION", session };
  } catch (error) {
    logged(deps, "PAGE_SESSION", error);
    return { kind: "UNAVAILABLE", view: { kind: "UNAVAILABLE", snapshotId: deps.ids.generate() } };
  }
}
