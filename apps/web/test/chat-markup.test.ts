// Marcação inicial da interface do chat (F8b) por renderToStaticMarkup, sem DOM e sem dependência nova
// (react-dom/server já instalado). Os efeitos não rodam: só a marcação inicial é verificada; a interação
// real fica no roteiro manual (docs/evaluation/roteiro-manual-f8b.md).
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChatScreen } from "../src/components/chat/chat";
import { MessageList } from "../src/components/chat/message-list";
import { ProcessingIndicator } from "../src/components/chat/processing-indicator";
import { TicketReference } from "../src/components/chat/ticket-reference";
import { TicketSelectorView } from "../src/components/chat/ticket-selector";
import { chatReducer, initialChatState, networkFailure, type ChatState, type ChatView, type MessageView } from "../src/domain/chat";
import { CHAT_TEXTS } from "../src/domain/chat-texts";
import type { SelectorState } from "../src/domain/ticket-selector";

const noop = () => {};
const HISTORY: MessageView[] = [
  { id: "e1", author: "EMPLOYEE", content: "Meus chamados", createdAt: "2026-12-05T12:00:00.000Z", attachments: [] },
  { id: "a1", author: "AGENT", content: "Encontrei 1 chamado seu.", createdAt: "2026-12-05T12:00:01.000Z", attachments: [{ kind: "TICKET_SELECTOR", refId: "dr-1" }] },
  { id: "a2", author: "AGENT", content: "O chamado INC-1 está aguardando analista.", createdAt: "2026-12-05T12:00:02.000Z", attachments: [{ kind: "TICKET", refId: "INC-1" }] },
];
const ready = (canSend = true): ChatView => ({ kind: "READY", messages: HISTORY, canSend, snapshotId: "s0" });
const screen = (state: ChatState) => renderToStaticMarkup(createElement(ChatScreen, { state, onInput: noop, onSubmit: noop }));
const withDraft = (state: ChatState, text: string) => chatReducer(state, { type: "INPUT", text });

// Elementos host e props de uma árvore React já resolvida (componentes que só devolvem host elements).
function hostElements(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(hostElements);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...hostElements(node.props["children"] as ReactNode)];
}

describe("tela do chat", () => {
  it("canSend e IDLE: lista role=log com rótulo, autores, campo com label e editável, botão desabilitado sem texto", () => {
    const html = screen(initialChatState(ready()));
    expect(html).toContain(`<ol role="log" aria-live="polite" aria-label="${CHAT_TEXTS.messagesLabel}"`);
    expect(html).toContain("Meus chamados");
    expect(html).toContain('<label for="chat-message">Mensagem</label>');
    expect(html).toMatch(/<textarea id="chat-message"(?![^>]*readOnly)[^>]*>/);
    expect(html).toMatch(/<button type="submit" disabled="">Enviar<\/button>/);
    expect(html).not.toContain('role="status"');
    expect(html).not.toContain('role="alert"');
  });

  it("com texto: botão habilitado", () => {
    expect(screen(withDraft(initialChatState(ready()), "oi"))).toMatch(/<button type="submit">Enviar<\/button>/);
  });

  it("canSend falso: formulário visível, campo readOnly e botão indisponível, sem texto extra", () => {
    const html = screen(initialChatState(ready(false)));
    expect(html).toMatch(/<textarea id="chat-message"[^>]*readOnly=""[^>]*aria-readonly="true"/);
    expect(html).toMatch(/<button type="submit" disabled="">Enviar<\/button>/);
    expect(html).not.toContain('role="alert"');
  });

  it("UNAVAILABLE na primeira carga: aviso de histórico, sem lista, campo readOnly e envio indisponível", () => {
    const html = screen(initialChatState({ kind: "UNAVAILABLE", snapshotId: "s0" }));
    expect(html).toContain(`<p role="alert">${CHAT_TEXTS.historyLoadFailed}</p>`);
    expect(html).not.toContain('role="log"');
    expect(html).toMatch(/readOnly=""/);
    expect(html).toMatch(/<button type="submit" disabled="">/);
  });

  it("SENDING: pendente marcada (aria-busy), indicador role=status com o tempo aria-hidden, campo readOnly; nenhum texto do agent novo", () => {
    const state = chatReducer(withDraft(initialChatState(ready()), "Minha VPN caiu."), { type: "SUBMIT", now: Date.now() });
    const html = screen(state);
    expect(html).toContain(`<span role="status">${CHAT_TEXTS.processing}</span>`);
    expect(html).toMatch(/<span aria-hidden="true">\d+ s<\/span>/);
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain(CHAT_TEXTS.pending);
    expect(html).toMatch(/readOnly=""/);
    expect(html.match(/Assistente/g)).toHaveLength(2);
  });

  it("falha de rede: aviso role=alert de duas linhas, campo editável com o texto", () => {
    const sending = chatReducer(withDraft(initialChatState(ready()), "x"), { type: "SUBMIT", now: 1 });
    const html = screen(chatReducer(sending, { type: "POST_RESULT", result: networkFailure() }));
    expect(html).toContain(`<div role="alert"`);
    expect(html).toContain(`<p>${CHAT_TEXTS.networkSend}</p><p>${CHAT_TEXTS.reconcile}</p>`);
    expect(html).not.toMatch(/readOnly=""/);
    expect(html).not.toContain("aria-busy");
  });
});

describe("anexos, indicador e lista", () => {
  it("TICKET: só a referência, sem link nem botão", () => {
    const html = renderToStaticMarkup(createElement(TicketReference, { ticketId: "INC-1" }));
    expect(html).toContain("Chamado INC-1");
    expect(html).not.toMatch(/<a |<button/);
  });

  it("a lista renderiza o seletor adiado (sem nenhuma requisição) e a referência do TICKET", () => {
    const html = renderToStaticMarkup(createElement(MessageList, { messages: HISTORY }));
    expect(html).toContain(`data-selector-state="deferred">${CHAT_TEXTS.selectorLoading}`);
    expect(html).toContain("Chamado INC-1");
  });

  it("indicador: texto neutro com role=status e o tempo decorrido fora da região viva", () => {
    expect(renderToStaticMarkup(createElement(ProcessingIndicator, { startedAt: Date.now() }))).toMatch(new RegExp(`<span role="status">${CHAT_TEXTS.processing}</span> <span aria-hidden="true">0 s</span>`));
  });
});

describe("seletor (apresentação)", () => {
  const states: [string, SelectorState][] = [
    ["adiado", { kind: "DEFERRED" }],
    ["carregando", { kind: "LOADING" }],
    ["lista", { kind: "LIST", tickets: [{ id: "INC-1", title: "Notebook lento", status: "WAITING_ANALYST", isOverdue: true }, { id: "INC-2", title: "Senha do SAP", status: "RESOLVED", isOverdue: null }] }],
    ["lista vazia", { kind: "LIST", tickets: [] }],
    ["erro", { kind: "ERROR", message: "Lista de chamados não encontrada." }],
  ];

  it.each(states)("%s: nenhum button, a nem handler de clique", (_label, state) => {
    const tree = TicketSelectorView({ state });
    const elements = hostElements(tree);
    expect(elements.length).toBeGreaterThan(0);
    for (const element of elements) {
      expect(["button", "a"]).not.toContain(element.type);
      expect(Object.keys(element.props).filter((key) => key.startsWith("on"))).toStrictEqual([]);
    }
    expect(renderToStaticMarkup(tree)).not.toMatch(/<a |<button|onclick/i);
  });

  it("lista informativa: id, título, status pelos rótulos e prazo vencido quando isOverdue é true", () => {
    const html = renderToStaticMarkup(TicketSelectorView({ state: states[2]?.[1] as SelectorState }));
    expect(html).toContain("<li>INC-1 — «Notebook lento» — aguardando analista — prazo vencido</li>");
    expect(html).toContain("<li>INC-2 — «Senha do SAP» — resolvido</li>");
  });

  it("erro: o { message } recebido, com role=alert; lista vazia: aviso da interface", () => {
    expect(renderToStaticMarkup(TicketSelectorView({ state: { kind: "ERROR", message: "Lista de chamados não encontrada." } }))).toContain('<p role="alert" data-selector-state="error">Lista de chamados não encontrada.</p>');
    expect(renderToStaticMarkup(TicketSelectorView({ state: { kind: "LIST", tickets: [] } }))).toContain(CHAT_TEXTS.selectorEmpty);
  });
});
