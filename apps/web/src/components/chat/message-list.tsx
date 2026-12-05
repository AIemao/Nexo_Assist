import type { VisibleMessage } from "../../domain/chat";
import { AUTHOR_LABELS, CHAT_TEXTS } from "../../domain/chat-texts";
import styles from "./chat.module.css";
import { TicketReference } from "./ticket-reference";
import { TicketSelector } from "./ticket-selector";

// Lista de mensagens (F8b): role="log" (região aria-live polite), na ordem da conversa. A pendente fica
// marcada e separada das persistidas. Mensagens T_FALHA e abandonadas aparecem como as demais.
export function MessageList({ messages }: { messages: readonly VisibleMessage[] }) {
  return (
    <ol role="log" aria-live="polite" aria-label={CHAT_TEXTS.messagesLabel} className={styles.messages}>
      {messages.map((message) => (
        <li
          key={message.id}
          className={[styles.message, message.author === "EMPLOYEE" ? styles.employee : styles.agent, message.pending === true ? styles.pending : ""].join(" ")}
          {...(message.pending === true ? { "aria-busy": true } : {})}
        >
          <span className={styles.author}>
            {AUTHOR_LABELS[message.author]}
            {message.pending === true ? ` · ${CHAT_TEXTS.pending}` : null}
          </span>
          {message.content}
          {message.attachments.map((attachment) =>
            attachment.kind === "TICKET_SELECTOR" ? (
              <TicketSelector key={`${attachment.kind}-${attachment.refId}`} refId={attachment.refId} />
            ) : attachment.kind === "TICKET" ? (
              <TicketReference key={`${attachment.kind}-${attachment.refId}`} ticketId={attachment.refId} />
            ) : null,
          )}
        </li>
      ))}
    </ol>
  );
}
