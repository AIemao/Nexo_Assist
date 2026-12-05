// Estado do anexo TICKET_SELECTOR na interface (F8b): função pura de src/domain/ticket-selector.ts. O
// componente dispara VISIBLE quando o IntersectionObserver vê o seletor, ou na hora quando o navegador
// não tem IntersectionObserver; o fetch acontece só na entrada em LOADING.
import { TICKET_STATUSES } from "@nexo/contracts";
import { describe, expect, it } from "vitest";
import { CHAT_TEXTS } from "../src/domain/chat-texts";
import { initialSelectorState, selectorReducer, type SelectorEvent, type SelectorState } from "../src/domain/ticket-selector";
import { TICKET_STATUS_LABELS_CLIENT } from "../src/domain/ticket-status-labels";
import { TICKET_STATUS_LABELS } from "../src/server/conversation/policy-texts";

const run = (state: SelectorState, ...events: SelectorEvent[]) => events.reduce(selectorReducer, state);
const ticket = { id: "INC-1", type: "INC", title: "Notebook lento", category: "HARDWARE", priority: "MEDIUM", status: "WAITING_ANALYST", createdAt: "x", updatedAt: "x", currentDueAt: "x", isOverdue: true };
// Conta as entradas em LOADING (cada uma dispara um fetch no componente).
function fetchesOf(events: SelectorEvent[]): number {
  let state = initialSelectorState;
  let fetches = 0;
  for (const event of events) {
    const next = selectorReducer(state, event);
    if (state.kind !== "LOADING" && next.kind === "LOADING") fetches++;
    state = next;
  }
  return fetches;
}

describe("estado do seletor", () => {
  it("começa adiado (DEFERRED): nenhuma requisição ao abrir a página", () => {
    expect(initialSelectorState).toStrictEqual({ kind: "DEFERRED" });
    expect(fetchesOf([])).toBe(0);
  });

  it("com IntersectionObserver: VISIBLE quando se aproxima da área visível → LOADING → LIST", () => {
    const state = run(initialSelectorState, { type: "VISIBLE" }, { type: "RESPONSE", status: 200, body: { tickets: [ticket] } });
    expect(state).toStrictEqual({ kind: "LIST", tickets: [{ id: "INC-1", title: "Notebook lento", status: "WAITING_ANALYST", isOverdue: true }] });
  });

  it("sem IntersectionObserver: o componente dispara VISIBLE na hora, com o mesmo resultado", () => {
    expect(run(initialSelectorState, { type: "VISIBLE" })).toStrictEqual({ kind: "LOADING" });
  });

  it("depois de carregado (ou durante o carregamento), não busca de novo na mesma montagem", () => {
    expect(fetchesOf([{ type: "VISIBLE" }, { type: "VISIBLE" }, { type: "RESPONSE", status: 200, body: { tickets: [] } }, { type: "VISIBLE" }])).toBe(1);
    expect(fetchesOf([{ type: "VISIBLE" }, { type: "RESPONSE", status: 503, body: { message: "m" } }, { type: "VISIBLE" }])).toBe(1);
    expect(fetchesOf([{ type: "VISIBLE" }, { type: "NETWORK_FAILURE" }, { type: "VISIBLE" }])).toBe(1);
  });

  it.each([404, 500, 503])("%i: ERROR com o { message } recebido, como veio", (status) => {
    expect(run(initialSelectorState, { type: "VISIBLE" }, { type: "RESPONSE", status, body: { message: "Lista de chamados não encontrada." } })).toStrictEqual({ kind: "ERROR", message: "Lista de chamados não encontrada." });
  });

  it("401: REDIRECTING (o componente volta ao login)", () => {
    expect(run(initialSelectorState, { type: "VISIBLE" }, { type: "RESPONSE", status: 401, body: { message: "x" } })).toStrictEqual({ kind: "REDIRECTING" });
  });

  it("falha de rede: o aviso de rede do seletor", () => {
    expect(run(initialSelectorState, { type: "VISIBLE" }, { type: "NETWORK_FAILURE" })).toStrictEqual({ kind: "ERROR", message: CHAT_TEXTS.selectorNetwork });
  });

  it.each([
    ["sem tickets", {}],
    ["status desconhecido", { tickets: [{ ...ticket, status: "OUTRO" }] }],
    ["isOverdue inválido", { tickets: [{ ...ticket, isOverdue: "sim" }] }],
  ])("200 ilegível (%s) ou erro sem { message }: aviso da interface", (_label, body) => {
    expect(run(initialSelectorState, { type: "VISIBLE" }, { type: "RESPONSE", status: 200, body })).toStrictEqual({ kind: "ERROR", message: CHAT_TEXTS.selectorUnreadable });
    expect(run(initialSelectorState, { type: "VISIBLE" }, { type: "RESPONSE", status: 500, body: undefined })).toStrictEqual({ kind: "ERROR", message: CHAT_TEXTS.selectorUnreadable });
  });

  it("resposta fora de LOADING é ignorada", () => {
    expect(run(initialSelectorState, { type: "RESPONSE", status: 200, body: { tickets: [ticket] } })).toStrictEqual({ kind: "DEFERRED" });
  });
});

describe("rótulos de status no cliente", () => {
  it("iguais aos TICKET_STATUS_LABELS do servidor (nexo-policy-texts-v1), para todo status", () => {
    expect(TICKET_STATUS_LABELS_CLIENT).toStrictEqual(TICKET_STATUS_LABELS);
    expect(Object.keys(TICKET_STATUS_LABELS_CLIENT)).toStrictEqual([...TICKET_STATUSES]);
  });
});
