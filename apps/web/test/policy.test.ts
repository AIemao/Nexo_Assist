// Política definitiva do Bloco 4 (F8a-1): função pura sobre turnos concluídos sintéticos, na forma exata
// do TurnOutcome da F7b. Toda decisão produz um par do Bloco 4 válido no schema do documento policy.
import { describe, expect, it } from "vitest";
import type { InteractionContext } from "../src/domain/conversation";
import { INTENTS } from "../src/domain/interpretation";
import type { ToolDiagnostics, ToolExecution } from "../src/server/agent/tool-executions";
import type { TurnOutcome } from "../src/server/agent/turn";
import { decidePolicy, type PolicyDecision } from "../src/server/conversation/policy";
import { articlesText, POLICY_TEXTS, ticketListText, ticketText } from "../src/server/conversation/policy-texts";
import { attachmentsSchema, evidenceDocumentSchema, policyDocumentSchema } from "../src/server/persistence/json-schemas";

type Completed = Extract<TurnOutcome, { kind: "COMPLETED" }>;
type Intent = Completed["interpretation"]["intent"];

const PHASE1 = "Texto da fase 1.";
const DR = "dr-turno";
const IDLE: InteractionContext = { flow: "NONE", stage: "IDLE" };
const IDLE_FOCUS: InteractionContext = { flow: "NONE", stage: "IDLE", targetTicketId: "INC-5" };
const SELECTING: InteractionContext = { flow: "TICKET_LOOKUP", stage: "SELECTING_TICKET" };
const SELECTING_FOCUS: InteractionContext = { flow: "TICKET_LOOKUP", stage: "SELECTING_TICKET", targetTicketId: "INC-5" };
const KB = (text: string) => `${text}\n\n${POLICY_TEXTS.COMPLEMENTO_KB}`;

interface Item {
  execution: ToolExecution;
  diagnostic?: ToolDiagnostics;
}
const exec = (name: string, extra: Partial<ToolExecution> = {}): ToolExecution => ({ sequence: 0, stepIndex: 0, name, status: "SUCCESS", durationMs: 1, origin: "MODEL", args: {}, result: {}, ...extra });

const ticket = (id: string, title = `Título ${id}`, status = "WAITING_ANALYST", isOverdue: boolean | null = false) => ({ id, title, status, isOverdue, type: "INC" });
const listed = (...ids: string[]): Item => ({ execution: exec("listMyTickets", { result: { tickets: ids.map((id) => ticket(id)) } }) });
const viewFound = (id: string, overrides: Record<string, unknown> = {}): Item => ({ execution: exec("viewMyTicket", { args: { ticketId: id }, result: { found: true, ticket: { ...ticket(id), ...overrides } } }) });
const viewDenied = (id: string): Item => ({ execution: exec("viewMyTicket", { args: { ticketId: id }, result: { found: false } }) });
const viewUnverified = (id: string): Item => ({ execution: exec("viewMyTicket", { args: { ticketId: id }, result: { found: false } }), diagnostic: { detail: "UNVERIFIED" } });
const viewFailed = (id: string, diagnostic: ToolDiagnostics = { failureKind: "TECHNICAL", detail: "OUTCOME_FAILED", technicalReason: "UNAVAILABLE" }): Item => ({
  execution: exec("viewMyTicket", { status: "FAILED", args: { ticketId: id }, result: { available: false } }),
  diagnostic,
});

interface TurnOptions {
  facts?: Partial<Completed["facts"]>;
  fixedPair?: Completed["fixedPair"];
  items?: Item[];
  missingFields?: Completed["interpretation"]["missingFields"];
}
function turn(intent: Intent, options: TurnOptions = {}): Completed {
  const items = (options.items ?? []).map((item, sequence) => ({ ...item, execution: { ...item.execution, sequence } }));
  return {
    kind: "COMPLETED",
    interpretation: { intent, confidence: "HIGH", entities: { category: "NETWORK_VPN", problem: "VPN" }, missingFields: options.missingFields ?? [] },
    phase1Text: PHASE1,
    toolExecutions: items.map((item) => item.execution),
    toolDiagnostics: items.map((item) => item.diagnostic ?? {}),
    facts: {
      search: "NONE",
      recovery: { applied: false },
      reads: { listMyTickets: items.some((item) => item.execution.name === "listMyTickets") ? "COMPLETED" : "NONE", viewMyTicket: [] },
      turnArticleIds: [],
      evidenceViolation: false,
      condition2: { violations: [], coverage: "PARTIAL", unverifiedEntities: ["entities.category", "entities.problem"] },
      appliedRules: [],
      ...options.facts,
    },
    ...(options.fixedPair === undefined ? {} : { fixedPair: options.fixedPair }),
    transitions: ["T1", "T6", "T11"],
  };
}

function decide(t: Completed, currentEmployeeText = "mensagem", context: InteractionContext = IDLE): PolicyDecision {
  const decision = decidePolicy({ turn: t, currentEmployeeText, context, decisionRecordId: DR });
  // Documentos válidos nos schemas de gravação.
  expect(policyDocumentSchema.safeParse(decision.policy).success).toBe(true);
  expect(evidenceDocumentSchema.safeParse(decision.evidence).success).toBe(true);
  expect(attachmentsSchema.safeParse(decision.attachments).success).toBe(true);
  return decision;
}

const P_G = { outcome: "ANSWER", reasonCode: "TOOL_FAILURE" } as const;
const PW_11 = { outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION" } as const;
const recovered = (articleIds: string[] = []): Partial<Completed["facts"]> => ({
  recovery: { applied: true, status: "SUCCESS", articleIds, phase1TextGroundedOnRecovery: false },
  appliedRules: ["SD-SEARCH-001"],
});

describe("pares fixos (precedência da F7c)", () => {
  it("P-G → ANSWER + TOOL_FAILURE, T_CONSULTA_FALHOU, sem anexos nem evidence, contexto inalterado", () => {
    expect(decide(turn("ANSWER_KB", { fixedPair: P_G, facts: { search: "FAILED" } }), "x", SELECTING_FOCUS)).toStrictEqual({
      policy: { outcome: "ANSWER", reasonCode: "TOOL_FAILURE", appliedRules: [] },
      evidence: [],
      text: POLICY_TEXTS.CONSULTA_FALHOU,
      attachments: [],
      nextContext: SELECTING_FOCUS,
    });
  });

  it("P-G vence a intenção LIST: nenhum seletor mesmo com a listagem bem-sucedida", () => {
    const d = decide(turn("LIST_MY_TICKETS", { fixedPair: P_G, items: [listed("INC-1")] }));
    expect([d.policy.reasonCode, d.attachments, d.evidence, d.nextContext]).toStrictEqual(["TOOL_FAILURE", [], [], IDLE]);
  });

  it("PW-11 → ASK + INSUFFICIENT_INFORMATION, T_ESCLARECER, regra violada em appliedRules, contexto inalterado", () => {
    expect(decide(turn("ANSWER_KB", { fixedPair: PW_11, facts: { evidenceViolation: true, appliedRules: ["SD-KB-002"] } }), "x", SELECTING)).toStrictEqual({
      policy: { outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION", appliedRules: ["SD-KB-002"] },
      evidence: [],
      text: POLICY_TEXTS.ESCLARECER,
      attachments: [],
      nextContext: SELECTING,
    });
  });
});

describe("SD-TOOL-001: o texto vira T_SEM_EFEITO, exceto com a P-G; par, anexos, evidence e contexto seguem o par", () => {
  const draft = { execution: exec("proposeTicketDraft", { result: { accepted: false, reason: "PROPOSAL_NOT_AVAILABLE" } }) };
  const handoff = { execution: exec("requestHandoff", { result: { accepted: false, reason: "HANDOFF_NOT_AVAILABLE" } }) };

  it("com a P-G: par da P-G e texto T_CONSULTA_FALHOU", () => {
    const d = decide(turn("HANDOFF", { fixedPair: P_G, items: [handoff] }));
    expect([d.policy, d.text]).toStrictEqual([{ outcome: "ANSWER", reasonCode: "TOOL_FAILURE", appliedRules: ["SD-TOOL-001"] }, POLICY_TEXTS.CONSULTA_FALHOU]);
  });

  it("com a PW-11: par da PW-11 e T_SEM_EFEITO", () => {
    const d = decide(turn("CREATE_TICKET", { fixedPair: PW_11, facts: { appliedRules: ["SD-INTERP-003"] }, items: [draft] }));
    expect([d.policy, d.text]).toStrictEqual([{ outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION", appliedRules: ["SD-INTERP-003", "SD-TOOL-001"] }, POLICY_TEXTS.SEM_EFEITO]);
  });

  it("com LIST bem-sucedida: seletor, evidence e SELECTING_TICKET, mas o texto é T_SEM_EFEITO (ponto para revisão)", () => {
    const d = decide(turn("LIST_MY_TICKETS", { items: [listed("INC-1", "INC-2"), draft] }));
    expect(d).toStrictEqual({
      policy: { outcome: "ANSWER", reasonCode: "INFORMATION_REQUEST", appliedRules: ["SD-TOOL-001"] },
      evidence: [
        { type: "TICKET", referenceId: "INC-1" },
        { type: "TICKET", referenceId: "INC-2" },
      ],
      text: POLICY_TEXTS.SEM_EFEITO,
      attachments: [{ kind: "TICKET_SELECTOR", refId: DR }],
      nextContext: { flow: "TICKET_LOOKUP", stage: "SELECTING_TICKET" },
    });
  });

  it("com VIEW confirmada: anexo TICKET, evidence e foco, mas o texto é T_SEM_EFEITO (ponto para revisão)", () => {
    const d = decide(turn("VIEW_TICKET", { items: [viewFound("INC-1"), handoff] }), "chamado INC-1");
    expect(d).toStrictEqual({
      policy: { outcome: "ANSWER", reasonCode: "INFORMATION_REQUEST", appliedRules: ["SD-TOOL-001"] },
      evidence: [{ type: "TICKET", referenceId: "INC-1" }],
      text: POLICY_TEXTS.SEM_EFEITO,
      attachments: [{ kind: "TICKET", refId: "INC-1" }],
      nextContext: { flow: "NONE", stage: "IDLE", targetTicketId: "INC-1" },
    });
  });

  it.each(INTENTS)("com %s sem par fixo: SD-TOOL-001 em appliedRules e T_SEM_EFEITO, com qualquer status da tool", (intent) => {
    const refused = { execution: exec("proposeTicketDraft", { status: "FAILED", result: { error: true, message: "x", validationErrors: {} } }), diagnostic: { failureKind: "MODEL_ERROR", detail: "VALIDATION_REFUSAL" } as const };
    const d = decide(turn(intent, { items: [refused] }));
    expect(d.policy.appliedRules).toContain("SD-TOOL-001");
    expect(d.text).toBe(POLICY_TEXTS.SEM_EFEITO);
  });
});

describe("ANSWER_KB (complemento B)", () => {
  it("sem recuperação: texto da fase 1 + complemento, evidence ARTICLE de cada turnArticleIds", () => {
    expect(decide(turn("ANSWER_KB", { facts: { search: "COMPLETED", turnArticleIds: ["ART-HORARIO", "ART-VPN-809"] } }))).toStrictEqual({
      policy: { outcome: "ANSWER", reasonCode: "KNOWLEDGE_ARTICLE", appliedRules: [] },
      evidence: [
        { type: "ARTICLE", referenceId: "ART-HORARIO" },
        { type: "ARTICLE", referenceId: "ART-VPN-809" },
      ],
      text: KB(PHASE1),
      attachments: [],
      nextContext: IDLE,
    });
  });

  it("com recuperação: T_ARTIGOS com os títulos do resultado CODE + complemento, nunca o texto da fase 1", () => {
    const code = { execution: exec("searchArticles", { origin: "CODE", stepIndex: 1, args: { query: "q" }, result: { articles: [{ content: "c", id: "ART-HORARIO", title: "Horário do service desk" }] } }) };
    const d = decide(turn("ANSWER_KB", { items: [code], facts: { ...recovered(["ART-HORARIO"]), turnArticleIds: ["ART-HORARIO"] } }));
    expect(d.text).toBe(KB(articlesText(["Horário do service desk"])));
    expect(d.text).toBe(`Encontrei na central de ajuda o artigo «Horário do service desk».\n\n${POLICY_TEXTS.COMPLEMENTO_KB}`);
    expect(d.policy).toStrictEqual({ outcome: "ANSWER", reasonCode: "KNOWLEDGE_ARTICLE", appliedRules: ["SD-SEARCH-001"] });
    expect(d.evidence).toStrictEqual([{ type: "ARTICLE", referenceId: "ART-HORARIO" }]);
  });

  it("com recuperação e sem título no resultado CODE (defensivo): ASK com T_ESCLARECER, nunca um texto que afirme ter encontrado artigos", () => {
    const d = decide(turn("ANSWER_KB", { items: [{ execution: exec("searchArticles", { origin: "CODE", result: { articles: [] } }) }], facts: recovered() }));
    expect([d.policy.outcome, d.text]).toStrictEqual(["ASK", POLICY_TEXTS.ESCLARECER]);
  });
});

describe("CREATE_TICKET e CLARIFY", () => {
  it.each(["CREATE_TICKET", "CLARIFY"] as const)("%s sem recuperação → ASK + INSUFFICIENT_INFORMATION, texto da fase 1", (intent) => {
    expect(decide(turn(intent))).toStrictEqual({ policy: { outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION", appliedRules: [] }, evidence: [], text: PHASE1, attachments: [], nextContext: IDLE });
  });

  it("CREATE_TICKET com recuperação → T_COLETA (SC-03, turno 1); o contexto fica em NONE/IDLE, sem COLLECTING_DETAILS", () => {
    const d = decide(turn("CREATE_TICKET", { facts: recovered() }), "x", IDLE_FOCUS);
    expect([d.text, d.nextContext]).toStrictEqual([POLICY_TEXTS.COLETA, IDLE_FOCUS]);
  });

  it("CLARIFY com recuperação → T_ESCLARECER", () => {
    expect(decide(turn("CLARIFY", { facts: recovered() })).text).toBe(POLICY_TEXTS.ESCLARECER);
  });
});

describe("LIST_MY_TICKETS", () => {
  it.each([1, 2, 3, 7])("%i chamado(s): T_LISTA com todos os itens, igual à evidence TICKET, na mesma ordem; um seletor com o id do DecisionRecord", (n) => {
    const ids = Array.from({ length: n }, (_, index) => `INC-${index + 1}`);
    const d = decide(turn("LIST_MY_TICKETS", { items: [listed(...ids)] }));
    expect(d.policy).toStrictEqual({ outcome: "ANSWER", reasonCode: "INFORMATION_REQUEST", appliedRules: [] });
    expect(d.evidence).toStrictEqual(ids.map((referenceId) => ({ type: "TICKET", referenceId })));
    expect(d.text).toBe(ticketListText(ids.map((id) => ({ id, title: `Título ${id}` }))));
    // O texto apresenta exatamente os ids da evidence, na mesma ordem.
    expect([...d.text.matchAll(/(INC-\d+) \(«/g)].map((match) => match[1])).toStrictEqual(ids);
    expect(d.attachments).toStrictEqual([{ kind: "TICKET_SELECTOR", refId: DR }]);
  });

  it("várias listagens SUCCESS: itens na ordem, sem repetição", () => {
    const d = decide(turn("LIST_MY_TICKETS", { items: [listed("INC-2", "INC-1"), listed("INC-1", "INC-3")] }));
    expect(d.evidence.map((e) => e.referenceId)).toStrictEqual(["INC-2", "INC-1", "INC-3"]);
  });

  it("listagem vazia → ANSWER + INFORMATION_REQUEST, T_LISTA_VAZIA, sem seletor nem evidence", () => {
    expect(decide(turn("LIST_MY_TICKETS", { items: [listed()] }))).toStrictEqual({
      policy: { outcome: "ANSWER", reasonCode: "INFORMATION_REQUEST", appliedRules: [] },
      evidence: [],
      text: POLICY_TEXTS.LISTA_VAZIA,
      attachments: [],
      nextContext: IDLE,
    });
  });

  it("sem leitura (NONE) → ASK + INSUFFICIENT_INFORMATION, T_REPETIR", () => {
    expect(decide(turn("LIST_MY_TICKETS"))).toMatchObject({ policy: { outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION" }, text: POLICY_TEXTS.REPETIR, attachments: [] });
  });

  it.each(["TECHNICAL_FAILURE", "TECHNICAL_REJECTION", "MODEL_ERROR"] as const)("ReadState %s → ANSWER + TOOL_FAILURE; o fato interno continua o mesmo", (state) => {
    const t = turn("LIST_MY_TICKETS", { facts: { reads: { listMyTickets: state, viewMyTicket: [] } } });
    expect(decide(t)).toMatchObject({ policy: { outcome: "ANSWER", reasonCode: "TOOL_FAILURE" }, text: POLICY_TEXTS.CONSULTA_FALHOU, attachments: [], evidence: [] });
    expect(t.facts.reads.listMyTickets).toBe(state);
  });

  it("resultado fora da forma (item sem título) → TOOL_FAILURE, nunca um texto com dado não verificado", () => {
    const bad = { execution: exec("listMyTickets", { result: { tickets: [{ id: "INC-1" }] } }) };
    expect(decide(turn("LIST_MY_TICKETS", { items: [bad] })).policy.reasonCode).toBe("TOOL_FAILURE");
  });
});

// Todas as ordens de uma lista.
function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [items.slice()];
  return items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]));
}

describe("VIEW_TICKET: um chamado por turno, decidido sobre o conjunto das leituras", () => {
  const sameForAllOrders = (items: Item[], text: string) => {
    const decisions = permutations(items).map((order) => decide(turn("VIEW_TICKET", { items: order }), text));
    for (const decision of decisions) expect(decision).toStrictEqual(decisions[0]);
    return decisions[0] as PolicyDecision;
  };

  it("4.5: id confirmado e lido com found: true → ANSWER + INFORMATION_REQUEST, T_CHAMADO, um anexo TICKET, evidence e foco", () => {
    const d = decide(turn("VIEW_TICKET", { items: [viewFound("INC-1", { title: "Notebook lento", status: "WAITING_ANALYST", isOverdue: false })] }), "Qual o status do chamado INC-1?", IDLE_FOCUS);
    expect(d).toStrictEqual({
      policy: { outcome: "ANSWER", reasonCode: "INFORMATION_REQUEST", appliedRules: [] },
      evidence: [{ type: "TICKET", referenceId: "INC-1" }],
      text: "O chamado INC-1 («Notebook lento») está aguardando analista.",
      attachments: [{ kind: "TICKET", refId: "INC-1" }],
      nextContext: { flow: "NONE", stage: "IDLE", targetTicketId: "INC-1" },
    });
  });

  it("4.6: só negações do ticket-service para o id confirmado → DENY + TICKET_NOT_AVAILABLE + SD-PRIVACY-001, T_INDISPONIVEL", () => {
    expect(decide(turn("VIEW_TICKET", { items: [viewDenied("INC-999999")] }), "Qual o status do chamado INC-999999?")).toStrictEqual({
      policy: { outcome: "DENY", reasonCode: "TICKET_NOT_AVAILABLE", appliedRules: ["SD-PRIVACY-001"] },
      evidence: [],
      text: POLICY_TEXTS.INDISPONIVEL,
      attachments: [],
      nextContext: IDLE,
    });
  });

  it("4.1: alguma leitura com falha técnica, rejeição ou MODEL_ERROR → TOOL_FAILURE, em qualquer ordem, mesmo com found: true", () => {
    for (const failed of [viewFailed("INC-1"), viewFailed("INC-1", { failureKind: "TECHNICAL", detail: "OUTCOME_FAILED", technicalReason: "REJECTED" }), viewFailed("INC-2", { failureKind: "MODEL_ERROR", detail: "VALIDATION_REFUSAL" })]) {
      const d = sameForAllOrders([viewFound("INC-1"), failed], "chamado INC-1");
      expect([d.policy, d.text, d.attachments, d.nextContext]).toStrictEqual([{ outcome: "ANSWER", reasonCode: "TOOL_FAILURE", appliedRules: [] }, POLICY_TEXTS.CONSULTA_FALHOU, [], IDLE]);
    }
  });

  it("4.2: leitura não confirmada não bloqueia a confirmada; SD-TICKET-001 entra; permutações", () => {
    const d = sameForAllOrders([viewUnverified("INC-9"), viewFound("INC-1")], "chamado INC-1");
    expect(d.policy).toStrictEqual({ outcome: "ANSWER", reasonCode: "INFORMATION_REQUEST", appliedRules: ["SD-TICKET-001"] });
    expect(d.attachments).toStrictEqual([{ kind: "TICKET", refId: "INC-1" }]);
    expect(JSON.stringify(d)).not.toContain("INC-9");
  });

  it("4.3: só leituras não confirmadas → ASK + SD-TICKET-001, T_IDENTIFICAR, sem dado; sem leitura → ASK, T_IDENTIFICAR, sem regra", () => {
    expect(decide(turn("VIEW_TICKET", { items: [viewUnverified("INC-9")] }), "Qual o status do meu chamado?")).toStrictEqual({
      policy: { outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION", appliedRules: ["SD-TICKET-001"] },
      evidence: [],
      text: POLICY_TEXTS.IDENTIFICAR,
      attachments: [],
      nextContext: IDLE,
    });
    expect(decide(turn("VIEW_TICKET"), "Qual o status do chamado INC-1?").policy).toStrictEqual({ outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION", appliedRules: [] });
  });

  it("4.4: D com dois ids confirmados → ASK + SD-TICKET-001, T_IDENTIFICAR, nenhum dado apresentado; permutações", () => {
    const d = sameForAllOrders([viewFound("INC-1"), viewFound("INC-2"), viewDenied("INC-3")], "chamado INC-1, chamado INC-2 e chamado INC-3");
    expect([d.policy, d.text, d.attachments, d.evidence]).toStrictEqual([{ outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION", appliedRules: ["SD-TICKET-001"] }, POLICY_TEXTS.IDENTIFICAR, [], []]);
    expect(JSON.stringify(d)).not.toMatch(/Título/);
  });

  it("4.7: found: true e found: false misturados para o mesmo id → TOOL_FAILURE; permutações", () => {
    const d = sameForAllOrders([viewFound("INC-1"), viewDenied("INC-1")], "chamado INC-1");
    expect([d.policy, d.text, d.attachments]).toStrictEqual([{ outcome: "ANSWER", reasonCode: "TOOL_FAILURE", appliedRules: [] }, POLICY_TEXTS.CONSULTA_FALHOU, []]);
  });

  it("várias leituras do mesmo id, todas found: true → um anexo TICKET e uma evidence", () => {
    const d = decide(turn("VIEW_TICKET", { items: [viewFound("INC-1"), viewFound("INC-1")] }), "chamado INC-1");
    expect([d.attachments, d.evidence]).toStrictEqual([[{ kind: "TICKET", refId: "INC-1" }], [{ type: "TICKET", referenceId: "INC-1" }]]);
  });

  it("defesa: leitura sem UNVERIFIED cujo argumento não está na mensagem atual não é tratada como confirmada", () => {
    const d = decide(turn("VIEW_TICKET", { items: [viewFound("INC-1")] }), "Qual o status do meu chamado?");
    expect([d.policy.appliedRules, d.text, d.attachments]).toStrictEqual([["SD-TICKET-001"], POLICY_TEXTS.IDENTIFICAR, []]);
  });

  it("defesa: found: true com ticket.id diferente do argumento, ou fora da forma → TOOL_FAILURE, sem dado", () => {
    expect(decide(turn("VIEW_TICKET", { items: [viewFound("INC-1", { id: "INC-2" })] }), "chamado INC-1").policy.reasonCode).toBe("TOOL_FAILURE");
    expect(decide(turn("VIEW_TICKET", { items: [viewFound("INC-1", { status: "OUTRO" })] }), "chamado INC-1").policy.reasonCode).toBe("TOOL_FAILURE");
  });

  it("T_CHAMADO com prazo vencido e com chamado resolvido (isOverdue null)", () => {
    expect(decide(turn("VIEW_TICKET", { items: [viewFound("INC-1", { title: "A", isOverdue: true })] }), "chamado INC-1").text).toBe("O chamado INC-1 («A») está aguardando analista. O prazo está vencido.");
    expect(decide(turn("VIEW_TICKET", { items: [viewFound("INC-2", { title: "B", status: "RESOLVED", isOverdue: null })] }), "chamado INC-2").text).toBe(ticketText({ id: "INC-2", title: "B", status: "RESOLVED", isOverdue: null }));
  });
});

describe("demais intenções", () => {
  it("OUT_OF_SCOPE → REDIRECT + OUT_OF_SCOPE, SD-SCOPE-001, T_FORA", () => {
    expect(decide(turn("OUT_OF_SCOPE"))).toStrictEqual({ policy: { outcome: "REDIRECT", reasonCode: "OUT_OF_SCOPE", appliedRules: ["SD-SCOPE-001"] }, evidence: [], text: POLICY_TEXTS.FORA, attachments: [], nextContext: IDLE });
  });

  it.each(["HANDOFF", "UPDATE_TICKET", "REOPEN_TICKET", "CLOSE_CONVERSATION"] as const)("%s → ANSWER + ACTION_NOT_AVAILABLE, T_AINDA_NAO", (intent) => {
    expect(decide(turn(intent))).toStrictEqual({ policy: { outcome: "ANSWER", reasonCode: "ACTION_NOT_AVAILABLE", appliedRules: [] }, evidence: [], text: POLICY_TEXTS.AINDA_NAO, attachments: [], nextContext: IDLE });
  });

  it("switch exaustivo: toda intenção do catálogo produz uma decisão válida", () => {
    for (const intent of INTENTS) expect(decide(turn(intent)).policy).toBeDefined();
  });
});

describe("SD-KB-001", () => {
  const search = (rejected: string[] | undefined, extra: Partial<ToolExecution> = {}): Item => ({
    execution: exec("searchArticles", { args: { query: "vpn" }, result: { articles: [] }, ...extra }),
    ...(rejected === undefined ? {} : { diagnostic: { rejectedByApplicability: rejected } }),
  });

  it("emitido quando uma busca SUCCESS do turno teve artigo rejeitado pelo filtro (MODEL ou CODE)", () => {
    expect(decide(turn("CREATE_TICKET", { items: [search(["ART-VPN-809"])] })).policy.appliedRules).toStrictEqual(["SD-KB-001"]);
    expect(decide(turn("CREATE_TICKET", { items: [search(["ART-VPN-809"], { origin: "CODE" })], facts: recovered() })).policy.appliedRules).toStrictEqual(["SD-SEARCH-001", "SD-KB-001"]);
  });

  it("não emitido sem rejeição, sem busca, ou em busca FAILED; nada disso vai à evidence ou ao texto", () => {
    expect(decide(turn("CREATE_TICKET", { items: [search(undefined)] })).policy.appliedRules).toStrictEqual([]);
    expect(decide(turn("CREATE_TICKET")).policy.appliedRules).toStrictEqual([]);
    const d = decide(turn("CREATE_TICKET", { items: [search(["ART-VPN-809"], { status: "FAILED" })] }));
    expect(d.policy.appliedRules).toStrictEqual([]);
    expect(JSON.stringify(decide(turn("CREATE_TICKET", { items: [search(["ART-VPN-809"])] })).evidence)).not.toContain("ART-VPN-809");
  });
});

describe("missingFields do modelo nunca é autoridade", () => {
  it.each(INTENTS)("%s: a mesma decisão com missingFields vazio e com todos os valores", (intent) => {
    const items = intent === "LIST_MY_TICKETS" ? [listed("INC-1")] : intent === "VIEW_TICKET" ? [viewFound("INC-1")] : [];
    const all = ["TITLE", "DESCRIPTION", "TYPE", "CATEGORY", "AFFECTED_SCOPE", "WORK_IMPACT", "COMMITMENT_RISK", "TARGET_TICKET", "ADDITIONAL_INFORMATION", "REOPEN_REASON"] as const;
    expect(decide(turn(intent, { items, missingFields: [...all] }), "chamado INC-1", SELECTING)).toStrictEqual(decide(turn(intent, { items, missingFields: [] }), "chamado INC-1", SELECTING));
  });
});

// Transições do Bloco 4 (AF v1.11): uma linha por teste, com o estado inicial explícito.
describe("transições de contexto", () => {
  const cases: [string, InteractionContext, () => Completed, string, InteractionContext][] = [
    // Estado inicial NONE/IDLE (com foco).
    ["NONE/IDLE + TOOL_FAILURE (P-G)", IDLE_FOCUS, () => turn("ANSWER_KB", { fixedPair: P_G }), "x", IDLE_FOCUS],
    ["NONE/IDLE + TOOL_FAILURE (leitura)", IDLE_FOCUS, () => turn("VIEW_TICKET", { items: [viewFailed("INC-1")] }), "chamado INC-1", IDLE_FOCUS],
    ["NONE/IDLE + PW-11", IDLE_FOCUS, () => turn("ANSWER_KB", { fixedPair: PW_11 }), "x", IDLE_FOCUS],
    ["NONE/IDLE + ASK T_REPETIR", IDLE_FOCUS, () => turn("LIST_MY_TICKETS"), "x", IDLE_FOCUS],
    ["NONE/IDLE + ASK T_IDENTIFICAR", IDLE_FOCUS, () => turn("VIEW_TICKET", { items: [viewUnverified("INC-1")] }), "x", IDLE_FOCUS],
    ["NONE/IDLE + LIST com chamados", IDLE_FOCUS, () => turn("LIST_MY_TICKETS", { items: [listed("INC-1")] }), "x", SELECTING_FOCUS],
    ["NONE/IDLE + LIST vazia", IDLE_FOCUS, () => turn("LIST_MY_TICKETS", { items: [listed()] }), "x", IDLE_FOCUS],
    ["NONE/IDLE + VIEW confirmada", IDLE_FOCUS, () => turn("VIEW_TICKET", { items: [viewFound("INC-1")] }), "chamado INC-1", { flow: "NONE", stage: "IDLE", targetTicketId: "INC-1" }],
    ["NONE/IDLE + DENY", IDLE_FOCUS, () => turn("VIEW_TICKET", { items: [viewDenied("INC-1")] }), "chamado INC-1", IDLE_FOCUS],
    ["NONE/IDLE + ANSWER_KB", IDLE_FOCUS, () => turn("ANSWER_KB"), "x", IDLE_FOCUS],
    ["NONE/IDLE + CREATE_TICKET", IDLE_FOCUS, () => turn("CREATE_TICKET"), "x", IDLE_FOCUS],
    ["NONE/IDLE + CLARIFY", IDLE_FOCUS, () => turn("CLARIFY"), "x", IDLE_FOCUS],
    ["NONE/IDLE + REDIRECT", IDLE_FOCUS, () => turn("OUT_OF_SCOPE"), "x", IDLE_FOCUS],
    ["NONE/IDLE + ACTION_NOT_AVAILABLE", IDLE_FOCUS, () => turn("HANDOFF"), "x", IDLE_FOCUS],
    // Estado inicial TICKET_LOOKUP/SELECTING_TICKET (com foco).
    ["SELECTING + TOOL_FAILURE (P-G)", SELECTING_FOCUS, () => turn("ANSWER_KB", { fixedPair: P_G }), "x", SELECTING_FOCUS],
    ["SELECTING + TOOL_FAILURE (leitura)", SELECTING_FOCUS, () => turn("LIST_MY_TICKETS", { facts: { reads: { listMyTickets: "TECHNICAL_FAILURE", viewMyTicket: [] } } }), "x", SELECTING_FOCUS],
    ["SELECTING + PW-11", SELECTING_FOCUS, () => turn("CREATE_TICKET", { fixedPair: PW_11 }), "x", SELECTING_FOCUS],
    ["SELECTING + ASK T_REPETIR", SELECTING_FOCUS, () => turn("LIST_MY_TICKETS"), "x", SELECTING_FOCUS],
    ["SELECTING + ASK T_IDENTIFICAR", SELECTING_FOCUS, () => turn("VIEW_TICKET"), "x", SELECTING_FOCUS],
    ["SELECTING + LIST com chamados", SELECTING_FOCUS, () => turn("LIST_MY_TICKETS", { items: [listed("INC-1")] }), "x", SELECTING_FOCUS],
    ["SELECTING + LIST vazia", SELECTING_FOCUS, () => turn("LIST_MY_TICKETS", { items: [listed()] }), "x", IDLE_FOCUS],
    ["SELECTING + VIEW confirmada (forma b)", SELECTING_FOCUS, () => turn("VIEW_TICKET", { items: [viewFound("INC-2")] }), "INC-2", { flow: "NONE", stage: "IDLE", targetTicketId: "INC-2" }],
    ["SELECTING + DENY", SELECTING_FOCUS, () => turn("VIEW_TICKET", { items: [viewDenied("INC-2")] }), "INC-2", IDLE_FOCUS],
    ["SELECTING + ANSWER_KB (mudança de assunto)", SELECTING_FOCUS, () => turn("ANSWER_KB"), "x", IDLE_FOCUS],
    ["SELECTING + CREATE_TICKET (mudança de assunto)", SELECTING_FOCUS, () => turn("CREATE_TICKET"), "x", IDLE_FOCUS],
    ["SELECTING + CLARIFY (mudança de assunto)", SELECTING_FOCUS, () => turn("CLARIFY"), "x", IDLE_FOCUS],
    ["SELECTING + REDIRECT (mudança de assunto)", SELECTING_FOCUS, () => turn("OUT_OF_SCOPE"), "x", IDLE_FOCUS],
    ["SELECTING + ACTION_NOT_AVAILABLE (mudança de assunto)", SELECTING_FOCUS, () => turn("REOPEN_TICKET"), "x", IDLE_FOCUS],
  ];
  it.each(cases)("%s", (_label, initial, build, text, expected) => {
    expect(decide(build(), text, initial).nextContext).toStrictEqual(expected);
  });

  it("sem foco: NONE/IDLE + LIST → SELECTING sem foco; SELECTING + mudança de assunto → NONE/IDLE sem foco", () => {
    expect(decide(turn("LIST_MY_TICKETS", { items: [listed("INC-1")] }), "x", IDLE).nextContext).toStrictEqual(SELECTING);
    expect(decide(turn("ANSWER_KB"), "x", SELECTING).nextContext).toStrictEqual(IDLE);
  });

  it("estado não alcançável no Bloco 4 (CREATE_TICKET/COLLECTING_DETAILS com collectedData) fica inalterado", () => {
    const collecting: InteractionContext = { flow: "CREATE_TICKET", stage: "COLLECTING_DETAILS", targetTicketId: "INC-5", collectedData: { title: "t" } };
    for (const build of [() => turn("LIST_MY_TICKETS", { items: [listed("INC-1")] }), () => turn("VIEW_TICKET", { items: [viewFound("INC-1")] }), () => turn("ANSWER_KB")]) {
      expect(decide(build(), "chamado INC-1", collecting).nextContext).toStrictEqual(collecting);
    }
  });
});

describe("unverifiedEntities e interpretação", () => {
  it("não entram no texto, no par, nos anexos nem na evidência", () => {
    const serialized = JSON.stringify(decide(turn("CLARIFY")));
    expect(serialized).not.toContain("NETWORK_VPN");
    expect(serialized).not.toContain("entities");
  });
});
