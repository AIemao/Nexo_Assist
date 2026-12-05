"use client";

import { useRouter } from "next/navigation";
import { useEffect, useReducer, useRef, type FormEvent, type RefObject } from "react";
import { chatReducer, formControls, initialChatState, interpretPostResponse, networkFailure, shouldStartSubmit, visibleMessages, type ChatState, type ChatView, type PostResult } from "../../domain/chat";
import { CHAT_TEXTS } from "../../domain/chat-texts";
import styles from "./chat.module.css";
import { MessageList } from "./message-list";
import { ProcessingIndicator } from "./processing-indicator";

// Chat (F8b; ADR-013, nota de 2026-12-05). Recebe do Server Component só a projeção (ChatView). A lógica
// é a máquina de estados pura de src/domain/chat.ts; aqui ficam os efeitos:
// - POST /api/messages sem tempo limite próprio (o turno leva até cerca de 180 s), sem nova tentativa
//   automática; aborta quando o componente desmonta (o AbortError dessa desmontagem é ignorado);
// - 200: os registros definitivos entram sem releitura;
// - resultado incerto com resposta HTTP (409, 500, 503, 200 ilegível): releitura do Server Component
//   (router.refresh);
// - falha de rede (sem resposta): sem releitura, porque o router.refresh() cairia numa navegação de
//   documento inteiro com o servidor inacessível; o texto fica no campo;
// - 401: volta ao login.
export function Chat({ view }: { view: ChatView }) {
  const router = useRouter();
  const [state, dispatch] = useReducer(chatReducer, view, initialChatState);
  const form = useRef<HTMLFormElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const inFlight = useRef<AbortController | null>(null);
  const busy = state.phase.kind !== "IDLE";
  const wasBusy = useRef(busy);

  // Cada leitura nova do Server Component (snapshotId diferente) entra na máquina de estados.
  useEffect(() => {
    dispatch({ type: "SNAPSHOT", view });
  }, [view]);

  useEffect(() => () => inFlight.current?.abort(), []);

  // Foco de volta ao campo quando o envio termina, só se o foco estiver no body ou no formulário.
  useEffect(() => {
    if (wasBusy.current && !busy) {
      const active = document.activeElement;
      if (active === null || active === document.body || (form.current?.contains(active) ?? false)) field.current?.focus();
    }
    wasBusy.current = busy;
  }, [busy]);

  useEffect(() => {
    if (state.phase.kind === "REDIRECTING") window.location.assign("/login");
  }, [state.phase.kind]);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // Guarda síncrona: uma requisição em andamento impede outra, mesmo antes da nova renderização.
    if (!shouldStartSubmit(inFlight.current !== null, state)) return;
    const content = state.draft;
    dispatch({ type: "SUBMIT", now: Date.now() });
    const controller = new AbortController();
    inFlight.current = controller;
    let result: PostResult;
    try {
      const response = await fetch("/api/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content }),
        cache: "no-store",
        signal: controller.signal,
      });
      const body: unknown = await response.json().catch(() => undefined);
      result = interpretPostResponse(response.status, body);
    } catch {
      // Desmontagem (navegação dentro do app): nada a mostrar.
      if (controller.signal.aborted) return;
      result = networkFailure();
    } finally {
      if (inFlight.current === controller) inFlight.current = null;
    }
    if (controller.signal.aborted) return;
    dispatch({ type: "POST_RESULT", result });
    if (result.kind === "UNCERTAIN") router.refresh();
  }

  return <ChatScreen state={state} formRef={form} fieldRef={field} onInput={(text) => dispatch({ type: "INPUT", text })} onSubmit={onSubmit} />;
}

interface ChatScreenProps {
  state: ChatState;
  formRef?: RefObject<HTMLFormElement | null>;
  fieldRef?: RefObject<HTMLTextAreaElement | null>;
  onInput: (text: string) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}

// Apresentação pura do chat a partir do estado (testada por renderToStaticMarkup, sem o roteador do Next).
export function ChatScreen({ state, formRef, fieldRef, onInput, onSubmit }: ChatScreenProps) {
  const controls = formControls(state);
  return (
    <section className={styles.chat}>
      {state.history === "LOAD_FAILED" ? <p role="alert">{CHAT_TEXTS.historyLoadFailed}</p> : <MessageList messages={visibleMessages(state)} />}
      {state.phase.kind === "SENDING" ? <ProcessingIndicator startedAt={state.phase.pending.startedAt} /> : null}
      {state.notice.length > 0 ? (
        <div role="alert" className={styles.notice}>
          {state.notice.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </div>
      ) : null}
      <ChatForm
        {...(formRef === undefined ? {} : { formRef })}
        {...(fieldRef === undefined ? {} : { fieldRef })}
        draft={state.draft}
        readOnly={controls.readOnly}
        submitDisabled={controls.submitDisabled}
        onInput={onInput}
        onSubmit={onSubmit}
      />
    </section>
  );
}

interface ChatFormProps {
  formRef?: RefObject<HTMLFormElement | null>;
  fieldRef?: RefObject<HTMLTextAreaElement | null>;
  draft: string;
  readOnly: boolean;
  submitDisabled: boolean;
  onInput: (text: string) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}

// Formulário de envio: o campo fica readOnly (não disabled, para manter o foco) enquanto não se pode
// enviar; o texto digitado nunca é apagado fora do envio bem-sucedido.
export function ChatForm({ formRef, fieldRef, draft, readOnly, submitDisabled, onInput, onSubmit }: ChatFormProps) {
  return (
    <form ref={formRef} className={styles.form} onSubmit={onSubmit}>
      <label htmlFor="chat-message">{CHAT_TEXTS.messageFieldLabel}</label>
      <textarea id="chat-message" ref={fieldRef} value={draft} readOnly={readOnly} aria-readonly={readOnly} onChange={(event) => onInput(event.target.value)} />
      <button type="submit" disabled={submitDisabled}>
        {CHAT_TEXTS.send}
      </button>
    </form>
  );
}
