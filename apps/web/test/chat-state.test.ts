// Máquina de estados do envio e interpretação das respostas do POST /api/messages (F8b): funções puras
// de src/domain/chat.ts.
import { describe, expect, it } from "vitest";
import {
  chatReducer,
  formControls,
  initialChatState,
  interpretPostResponse,
  networkFailure,
  shouldStartSubmit,
  visibleMessages,
  type ChatEvent,
  type ChatState,
  type ChatView,
  type MessageView,
  type PostResult,
} from "../src/domain/chat";
import { CHAT_TEXTS } from "../src/domain/chat-texts";

const msg = (id: string, author: MessageView["author"], content: string, attachments: MessageView["attachments"] = []): MessageView => ({ id, author, content, createdAt: `2026-12-05T12:00:0${id.length % 10}.000Z`, attachments });
const HISTORY = [msg("e1", "EMPLOYEE", "Oi"), msg("a1", "AGENT", "Olá!")];
const ready = (snapshotId: string, messages = HISTORY, canSend = true): ChatView => ({ kind: "READY", messages, canSend, snapshotId });
const run = (state: ChatState, ...events: ChatEvent[]) => events.reduce(chatReducer, state);
const start = (view: ChatView = ready("s0")) => initialChatState(view);
const typed = (text: string, state = start()) => run(state, { type: "INPUT", text });
const sending = (text = "Minha VPN caiu.", state = start()) => run(typed(text, state), { type: "SUBMIT", now: 1_000 });
const okResult: PostResult = {
  kind: "OK",
  employeeMessage: { id: "e2", createdAt: "2026-12-05T12:01:00.000Z" },
  agentMessage: msg("a2", "AGENT", "Resposta.", [{ kind: "TICKET", refId: "INC-1" }]),
};
const agentTexts = (state: ChatState) => visibleMessages(state).filter((m) => m.author === "AGENT").map((m) => m.content);

describe("estado inicial e controles do formulário (tabela do item 3.2)", () => {
  it("canSend e IDLE: campo editável, botão habilitado com texto e desabilitado sem texto", () => {
    expect(formControls(start())).toStrictEqual({ readOnly: false, submitDisabled: true });
    expect(formControls(typed("oi"))).toStrictEqual({ readOnly: false, submitDisabled: false });
    expect(formControls(typed("   \n"))).toStrictEqual({ readOnly: false, submitDisabled: true });
  });

  it("SENDING: campo readOnly e botão desabilitado", () => {
    expect(formControls(sending())).toStrictEqual({ readOnly: true, submitDisabled: true });
  });

  it("canSend falso na carga: campo readOnly com o texto que houver, envio indisponível", () => {
    const state = start(ready("s0", HISTORY, false));
    expect(formControls(state)).toStrictEqual({ readOnly: true, submitDisabled: true });
    expect(run(state, { type: "INPUT", text: "x" }).draft).toBe("");
  });

  it("UNAVAILABLE na primeira carga: sem lista (LOAD_FAILED), campo readOnly, envio indisponível", () => {
    const state = start({ kind: "UNAVAILABLE", snapshotId: "s0" });
    expect([state.history, state.unavailable, state.messages]).toStrictEqual(["LOAD_FAILED", true, []]);
    expect(formControls(state)).toStrictEqual({ readOnly: true, submitDisabled: true });
  });
});

describe("envio", () => {
  it("SUBMIT: a mensagem aparece na hora como pendente, separada das persistidas; nenhum texto do agent", () => {
    const state = sending("Minha VPN caiu.");
    expect(state.phase).toStrictEqual({ kind: "SENDING", pending: { content: "Minha VPN caiu.", startedAt: 1_000 } });
    expect(state.messages).toStrictEqual(HISTORY);
    expect(visibleMessages(state).at(-1)).toMatchObject({ author: "EMPLOYEE", content: "Minha VPN caiu.", pending: true });
    expect(agentTexts(state)).toStrictEqual(["Olá!"]);
  });

  it("SUBMIT bloqueado: em SENDING, com canSend falso, UNAVAILABLE e com só espaços", () => {
    const busy = sending();
    expect(run(busy, { type: "SUBMIT", now: 2_000 })).toBe(busy);
    for (const state of [typed("x", start(ready("s0", HISTORY, false))), typed("x", start({ kind: "UNAVAILABLE", snapshotId: "s0" })), typed("  ")]) {
      expect(run(state, { type: "SUBMIT", now: 1 }).phase).toStrictEqual({ kind: "IDLE" });
    }
  });

  it("INPUT durante o envio é ignorado (campo readOnly)", () => {
    expect(run(sending("a"), { type: "INPUT", text: "b" }).draft).toBe("a");
  });

  it("200: a pendente é substituída pelos registros definitivos (ids e createdAt do servidor), sem duplicar; campo limpo; IDLE", () => {
    const state = run(sending("Minha VPN caiu."), { type: "POST_RESULT", result: okResult });
    expect(state.phase).toStrictEqual({ kind: "IDLE" });
    expect(state.draft).toBe("");
    expect(state.notice).toStrictEqual([]);
    expect(visibleMessages(state)).toStrictEqual([
      ...HISTORY,
      { id: "e2", author: "EMPLOYEE", content: "Minha VPN caiu.", createdAt: "2026-12-05T12:01:00.000Z", attachments: [] },
      okResult.kind === "OK" ? okResult.agentMessage : msg("x", "AGENT", ""),
    ]);
  });

  it("200 com ids já presentes (releitura que chegou durante o envio) não duplica", () => {
    const state = run(sending(), { type: "SNAPSHOT", view: ready("s1", [...HISTORY, msg("e2", "EMPLOYEE", "Minha VPN caiu.")]) }, { type: "POST_RESULT", result: okResult });
    expect(state.messages.map((m) => m.id)).toStrictEqual(["e1", "a1", "e2", "a2"]);
  });

  it.each([400, 413])("%i: a pendente é descartada; aviso com o { message } do servidor; texto preservado; campo editável", (status) => {
    const result = interpretPostResponse(status, { message: "Mensagem grande demais." });
    const state = run(sending("texto"), { type: "POST_RESULT", result });
    expect(state.phase).toStrictEqual({ kind: "IDLE" });
    expect(state.notice).toStrictEqual(["Mensagem grande demais."]);
    expect(state.draft).toBe("texto");
    expect(visibleMessages(state)).toStrictEqual(HISTORY);
    expect(formControls(state)).toStrictEqual({ readOnly: false, submitDisabled: false });
  });

  it("401: REDIRECTING, campo travado", () => {
    const state = run(sending(), { type: "POST_RESULT", result: interpretPostResponse(401, { message: "Sessão inválida. Entre de novo." }) });
    expect(state.phase).toStrictEqual({ kind: "REDIRECTING" });
    expect(formControls(state).readOnly).toBe(true);
  });

  it("POST_RESULT fora do envio é ignorado", () => {
    const state = start();
    expect(run(state, { type: "POST_RESULT", result: okResult })).toBe(state);
  });
});

describe("resultado incerto e reconciliação por releitura, sem heurística de conteúdo", () => {
  const uncertain = (status: number, message: string) => run(sending("Minha VPN caiu."), { type: "POST_RESULT", result: interpretPostResponse(status, { message }) });

  it.each([
    [409, "Ainda estou respondendo a mensagem anterior."],
    [409, "Esta conversa não está com o assistente."],
    [409, "Esta conversa não está mais com o assistente."],
    [500, "Erro interno. Tente de novo mais tarde."],
    [503, "Serviço indisponível no momento. Tente de novo mais tarde."],
  ])("%i (%s): aguarda a releitura; aviso de duas linhas; pendente visível; texto preservado", (status, message) => {
    const state = uncertain(status, message);
    expect(state.phase.kind).toBe("AWAITING_SNAPSHOT");
    expect(state.notice).toStrictEqual([message, CHAT_TEXTS.reconcile]);
    expect(visibleMessages(state).at(-1)).toMatchObject({ pending: true, content: "Minha VPN caiu." });
    expect(state.draft).toBe("Minha VPN caiu.");
    expect(formControls(state).readOnly).toBe(true);
  });

  it("falha de rede (NETWORK_FAILURE): sem espera de releitura, pendente fora, texto preservado, aviso de duas linhas, envio liberado", () => {
    const state = run(sending("Minha VPN caiu."), { type: "POST_RESULT", result: networkFailure() });
    expect(state.phase).toStrictEqual({ kind: "IDLE" });
    expect(visibleMessages(state)).toStrictEqual(HISTORY);
    expect(state.draft).toBe("Minha VPN caiu.");
    expect(state.notice).toStrictEqual([CHAT_TEXTS.networkSend, CHAT_TEXTS.reconcile]);
    expect(formControls(state)).toStrictEqual({ readOnly: false, submitDisabled: false });
  });

  it("falha de rede com canSend falso (releitura que chegou durante o envio): campo readOnly com o texto, envio indisponível", () => {
    const withoutSend = run(sending("Minha VPN caiu."), { type: "SNAPSHOT", view: ready("s1", HISTORY, false) });
    const state = run(withoutSend, { type: "POST_RESULT", result: networkFailure() });
    expect([state.phase.kind, state.draft]).toStrictEqual(["IDLE", "Minha VPN caiu."]);
    expect(formControls(state)).toStrictEqual({ readOnly: true, submitDisabled: true });
  });

  const reconciled = (snapshot: MessageView[], canSend = true) => run(uncertain(500, "Erro interno. Tente de novo mais tarde."), { type: "SNAPSHOT", view: ready("s1", snapshot, canSend) });

  it.each([
    ["a releitura traz uma mensagem igual à pendente (gravada)", [...HISTORY, msg("e2", "EMPLOYEE", "Minha VPN caiu.")]],
    ["a releitura não traz a mensagem (não gravada)", HISTORY],
    ["a releitura traz uma mensagem igual gravada por outra requisição (outra aba)", [...HISTORY, msg("outra-aba", "EMPLOYEE", "Minha VPN caiu."), msg("a9", "AGENT", "Resposta da outra aba.")]],
  ])("%s: a pendente sai sempre, a lista relida é a verdade, o texto e o aviso ficam, nada confirma o envio", (_label, snapshot) => {
    const state = reconciled(snapshot);
    expect(state.phase).toStrictEqual({ kind: "IDLE" });
    expect(visibleMessages(state)).toStrictEqual(snapshot);
    expect(visibleMessages(state).some((m) => "pending" in m)).toBe(false);
    expect(state.draft).toBe("Minha VPN caiu.");
    expect(state.notice).toStrictEqual(["Erro interno. Tente de novo mais tarde.", CHAT_TEXTS.reconcile]);
    expect(formControls(state)).toStrictEqual({ readOnly: false, submitDisabled: false });
  });

  it("depois da releitura com canSend falso (409 da UoW 2): campo readOnly com o texto, envio indisponível", () => {
    const state = reconciled([...HISTORY, msg("e2", "EMPLOYEE", "Minha VPN caiu.")], false);
    expect([state.canSend, state.draft]).toStrictEqual([false, "Minha VPN caiu."]);
    expect(formControls(state)).toStrictEqual({ readOnly: true, submitDisabled: true });
  });

  it("releitura UNAVAILABLE: mantém a última lista, aviso de histórico não atualizado, texto no campo, envio indisponível", () => {
    const state = run(uncertain(503, "Serviço indisponível no momento. Tente de novo mais tarde."), { type: "SNAPSHOT", view: { kind: "UNAVAILABLE", snapshotId: "s1" } });
    expect(state.messages).toStrictEqual(HISTORY);
    expect(visibleMessages(state)).toStrictEqual(HISTORY);
    expect(state.notice).toStrictEqual(["Serviço indisponível no momento. Tente de novo mais tarde.", CHAT_TEXTS.historyUpdateFailed]);
    expect([state.history, state.unavailable, state.draft]).toStrictEqual(["LOADED", true, "Minha VPN caiu."]);
    expect(formControls(state)).toStrictEqual({ readOnly: true, submitDisabled: true });
  });

  it("uma leitura boa depois do UNAVAILABLE libera o envio e tira do aviso só a linha de histórico não atualizado", () => {
    const unavailable = run(uncertain(503, "x"), { type: "SNAPSHOT", view: { kind: "UNAVAILABLE", snapshotId: "s1" } });
    expect(unavailable.notice).toStrictEqual(["x", CHAT_TEXTS.historyUpdateFailed]);
    const state = run(unavailable, { type: "SNAPSHOT", view: ready("s2") });
    expect([state.unavailable, formControls(state).readOnly]).toStrictEqual([false, false]);
    expect(state.notice).toStrictEqual(["x"]);
  });

  it("leitura boa depois de uma releitura UNAVAILABLE sem resultado incerto: o aviso fica vazio", () => {
    const unavailable = run(start(), { type: "SNAPSHOT", view: { kind: "UNAVAILABLE", snapshotId: "s1" } });
    expect(unavailable.notice).toStrictEqual([CHAT_TEXTS.historyUpdateFailed]);
    expect(run(unavailable, { type: "SNAPSHOT", view: ready("s2") }).notice).toStrictEqual([]);
  });

  it("leitura boa sem UNAVAILABLE antes mantém o aviso de duas linhas (o { message } e a linha de conferência)", () => {
    const state = run(uncertain(500, "m"), { type: "SNAPSHOT", view: ready("s1") }, { type: "SNAPSHOT", view: ready("s2") });
    expect(state.notice).toStrictEqual(["m", CHAT_TEXTS.reconcile]);
  });
});

describe("snapshotId", () => {
  it("o mesmo snapshotId é ignorado; um snapshotId novo com as mesmas mensagens é aplicado (encerra a espera)", () => {
    const awaiting = run(sending(), { type: "POST_RESULT", result: interpretPostResponse(500, { message: "m" }) });
    expect(run(awaiting, { type: "SNAPSHOT", view: ready("s0") })).toBe(awaiting);
    const state = run(awaiting, { type: "SNAPSHOT", view: ready("s1") });
    expect([state.snapshotId, state.phase.kind, state.messages]).toStrictEqual(["s1", "IDLE", HISTORY]);
  });

  it("releitura durante o envio atualiza a lista e mantém a pendente", () => {
    const state = run(sending("x"), { type: "SNAPSHOT", view: ready("s1", [...HISTORY, msg("z", "AGENT", "outra")]) });
    expect(state.phase.kind).toBe("SENDING");
    expect(visibleMessages(state).at(-1)).toMatchObject({ pending: true, content: "x" });
  });
});

describe("nenhum texto do agent antes do 200", () => {
  it("em toda sequência sem 200, os textos do agent são só os já persistidos ou relidos", () => {
    const sequences: ChatEvent[][] = [
      [{ type: "INPUT", text: "a" }, { type: "SUBMIT", now: 1 }],
      [{ type: "INPUT", text: "a" }, { type: "SUBMIT", now: 1 }, { type: "POST_RESULT", result: networkFailure() }],
      [{ type: "INPUT", text: "a" }, { type: "SUBMIT", now: 1 }, { type: "POST_RESULT", result: interpretPostResponse(500, { message: "m" }) }, { type: "SNAPSHOT", view: { kind: "UNAVAILABLE", snapshotId: "s9" } }],
      [{ type: "INPUT", text: "a" }, { type: "SUBMIT", now: 1 }, { type: "POST_RESULT", result: interpretPostResponse(413, { message: "m" }) }],
    ];
    for (const events of sequences) {
      let state = start();
      for (const event of events) {
        state = chatReducer(state, event);
        expect(agentTexts(state)).toStrictEqual(["Olá!"]);
      }
    }
  });
});

describe("interpretPostResponse", () => {
  const body200 = {
    conversationId: "c1",
    employeeMessage: { id: "e2", createdAt: "2026-12-05T12:01:00.000Z" },
    agentMessage: { id: "a2", content: "Resposta.", createdAt: "2026-12-05T12:01:01.000Z", attachments: [{ kind: "TICKET_SELECTOR", refId: "dr-1" }] },
  };

  it("200 válido → OK, com os anexos", () => {
    expect(interpretPostResponse(200, body200)).toStrictEqual({
      kind: "OK",
      employeeMessage: { id: "e2", createdAt: "2026-12-05T12:01:00.000Z" },
      agentMessage: { id: "a2", author: "AGENT", content: "Resposta.", createdAt: "2026-12-05T12:01:01.000Z", attachments: [{ kind: "TICKET_SELECTOR", refId: "dr-1" }] },
    });
  });

  it.each([
    ["sem corpo", undefined],
    ["sem agentMessage", { ...body200, agentMessage: undefined }],
    ["anexo com kind desconhecido", { ...body200, agentMessage: { ...body200.agentMessage, attachments: [{ kind: "CARD", refId: "x" }] } }],
    ["sem employeeMessage.id", { ...body200, employeeMessage: { createdAt: "x" } }],
  ])("200 ilegível (%s) → UNCERTAIN com o aviso da interface", (_label, body) => {
    expect(interpretPostResponse(200, body)).toStrictEqual({ kind: "UNCERTAIN", message: CHAT_TEXTS.unconfirmedSend });
  });

  it.each([
    [400, "A mensagem está vazia.", "REJECTED"],
    [413, "Mensagem grande demais.", "REJECTED"],
    [409, "Ainda estou respondendo a mensagem anterior.", "UNCERTAIN"],
    [409, "Esta conversa não está com o assistente.", "UNCERTAIN"],
    [409, "Esta conversa não está mais com o assistente.", "UNCERTAIN"],
    [500, "Erro interno. Tente de novo mais tarde.", "UNCERTAIN"],
    [503, "Serviço indisponível no momento. Tente de novo mais tarde.", "UNCERTAIN"],
  ] as const)("%i → %s com o { message } do servidor como veio", (status, message, kind) => {
    expect(interpretPostResponse(status, { message })).toStrictEqual({ kind, message });
  });

  it("401 → UNAUTHORIZED; status inesperado ou erro sem { message } → aviso da interface", () => {
    expect(interpretPostResponse(401, { message: "x" })).toStrictEqual({ kind: "UNAUTHORIZED" });
    expect(interpretPostResponse(502, "<html>")).toStrictEqual({ kind: "UNCERTAIN", message: CHAT_TEXTS.unconfirmedSend });
    expect(interpretPostResponse(413, undefined)).toStrictEqual({ kind: "REJECTED", message: CHAT_TEXTS.unconfirmedSend });
    expect(interpretPostResponse(500, { message: "" })).toStrictEqual({ kind: "UNCERTAIN", message: CHAT_TEXTS.unconfirmedSend });
  });
});

describe("falha de rede separada dos resultados incertos com resposta HTTP", () => {
  it("networkFailure é NETWORK_FAILURE; toda resposta HTTP de erro incerto é UNCERTAIN (com releitura)", () => {
    expect(networkFailure()).toStrictEqual({ kind: "NETWORK_FAILURE" });
    for (const status of [409, 500, 503]) expect(interpretPostResponse(status, { message: "m" }).kind).toBe("UNCERTAIN");
    expect(interpretPostResponse(200, undefined).kind).toBe("UNCERTAIN");
    expect(interpretPostResponse(502, undefined).kind).toBe("UNCERTAIN");
  });

  it("UNCERTAIN espera a releitura; NETWORK_FAILURE não", () => {
    expect(run(sending(), { type: "POST_RESULT", result: interpretPostResponse(503, { message: "m" }) }).phase.kind).toBe("AWAITING_SNAPSHOT");
    expect(run(sending(), { type: "POST_RESULT", result: networkFailure() }).phase.kind).toBe("IDLE");
  });
});

describe("guarda síncrona do envio (shouldStartSubmit, usada no onSubmit)", () => {
  it("com requisição em andamento, não começa outra, mesmo com o estado ainda liberado (antes da nova renderização)", () => {
    const state = typed("oi");
    expect(shouldStartSubmit(false, state)).toBe(true);
    expect(shouldStartSubmit(true, state)).toBe(false);
  });

  it("sem requisição em andamento, segue os controles do formulário", () => {
    expect(shouldStartSubmit(false, sending())).toBe(false);
    expect(shouldStartSubmit(false, typed("   "))).toBe(false);
    expect(shouldStartSubmit(false, start(ready("s0", HISTORY, false)))).toBe(false);
  });
});
