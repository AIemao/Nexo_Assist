"use client";

import { useEffect, useReducer, useRef } from "react";
import { CHAT_TEXTS } from "../../domain/chat-texts";
import { initialSelectorState, selectorReducer, type SelectorState } from "../../domain/ticket-selector";
import { TICKET_STATUS_LABELS_CLIENT } from "../../domain/ticket-status-labels";
import styles from "./chat.module.css";

// Margem antes da área visível: o seletor carrega um pouco antes de aparecer.
const ROOT_MARGIN = "200px";

// Anexo TICKET_SELECTOR (F8b): lê a rota GET /api/ticket-selectors/{refId} sob demanda, quando se
// aproxima da área visível, uma vez por montagem; sem IntersectionObserver, carrega na hora. A sessão,
// a autorização e a allowlist ficam no BFF (F8a-2). Só informativo: sem botão, link nem clique.
export function TicketSelector({ refId }: { refId: string }) {
  const [state, dispatch] = useReducer(selectorReducer, initialSelectorState);
  const container = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (state.kind !== "DEFERRED") return;
    if (typeof IntersectionObserver === "undefined" || container.current === null) {
      dispatch({ type: "VISIBLE" });
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer.disconnect();
          dispatch({ type: "VISIBLE" });
        }
      },
      { rootMargin: ROOT_MARGIN },
    );
    observer.observe(container.current);
    return () => observer.disconnect();
  }, [state.kind]);

  useEffect(() => {
    if (state.kind !== "LOADING") return;
    const controller = new AbortController();
    fetch(`/api/ticket-selectors/${encodeURIComponent(refId)}`, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        const body: unknown = await response.json().catch(() => undefined);
        if (!controller.signal.aborted) dispatch({ type: "RESPONSE", status: response.status, body });
      })
      .catch(() => {
        if (!controller.signal.aborted) dispatch({ type: "NETWORK_FAILURE" });
      });
    return () => controller.abort();
  }, [state.kind, refId]);

  useEffect(() => {
    if (state.kind === "REDIRECTING") window.location.assign("/login");
  }, [state.kind]);

  return (
    <div ref={container} className={styles.attachment}>
      <TicketSelectorView state={state} />
    </div>
  );
}

// Apresentação pura do estado do seletor (testada por renderToStaticMarkup).
export function TicketSelectorView({ state }: { state: SelectorState }) {
  switch (state.kind) {
    case "DEFERRED":
    case "LOADING":
    case "REDIRECTING":
      return <p data-selector-state={state.kind.toLowerCase()}>{CHAT_TEXTS.selectorLoading}</p>;
    case "ERROR":
      return (
        <p role="alert" data-selector-state="error">
          {state.message}
        </p>
      );
    case "LIST":
      if (state.tickets.length === 0) return <p data-selector-state="list">{CHAT_TEXTS.selectorEmpty}</p>;
      return (
        <ul data-selector-state="list">
          {state.tickets.map((ticket) => (
            <li key={ticket.id}>
              {ticket.id} — «{ticket.title}» — {TICKET_STATUS_LABELS_CLIENT[ticket.status]}
              {ticket.isOverdue === true ? ` — ${CHAT_TEXTS.overdue}` : null}
            </li>
          ))}
        </ul>
      );
  }
}
