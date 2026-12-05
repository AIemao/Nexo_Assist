import { redirect } from "next/navigation";
import { Chat } from "../components/chat/chat";
import styles from "../components/chat/chat.module.css";
import { LogoutButton } from "../components/logout-button";
import { loadChatView, readPageSession } from "../server/conversation/chat-view";
import { logError } from "../server/observability/error-log";
import { getUnitOfWork } from "../server/persistence/database";
import { uuidGenerator } from "../server/runtime";
import { getCurrentSession } from "../server/session/current-session";

// A verificação da sessão fica no server component (sem middleware do Next, que roda em edge).
export const dynamic = "force-dynamic";

// Página do chat (F8b; ADR-013, nota de 2026-12-05): a conversa é achada pela sessão (DM §3.5); a página
// nunca cria conversa. Falhas do banco viram o estado UNAVAILABLE, sem quebrar a página.
export default async function HomePage() {
  const deps = { logError, ids: uuidGenerator };
  const page = await readPageSession(getCurrentSession, deps);
  if (page.kind === "NO_SESSION") redirect("/login");
  const view = page.kind === "SESSION" ? await loadChatView(getUnitOfWork(), page.session.employeeId, deps) : page.view;

  return (
    <main className={styles.page}>
      <h1>Nexo Assist</h1>
      {page.kind === "SESSION" ? <p>Olá, {page.session.name}</p> : null}
      <LogoutButton />
      <Chat view={view} />
    </main>
  );
}
