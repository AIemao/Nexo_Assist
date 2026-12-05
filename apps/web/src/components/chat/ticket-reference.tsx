import { ticketReferenceText } from "../../domain/chat-texts";
import styles from "./chat.module.css";

// Anexo TICKET (F8b): só a referência, sem buscar dados, sem card e sem link. Os campos do card são
// PENDENTES (Bloco 6; contrato HTTP §9.1 e §14).
export function TicketReference({ ticketId }: { ticketId: string }) {
  return <p className={styles.attachment}>{ticketReferenceText(ticketId)}</p>;
}
