// PRE_POLICY (F7c): uma célula por teste, sobre turnos concluídos sintéticos na forma exata do
// TurnOutcome da F7b. Toda decisão produz um par do Bloco 4 válido no schema do documento policy.
import { describe, expect, it } from "vitest";
import type { ToolExecution } from "../src/server/agent/tool-executions";
import type { TurnOutcome } from "../src/server/agent/turn";
import type { ReadState } from "../src/server/agent/turn-facts";
import { articlesText, decidePrePolicy, PRE_POLICY_TEXTS } from "../src/server/conversation/pre-policy";
import { policyDocumentSchema } from "../src/server/persistence/json-schemas";

type Completed = Extract<TurnOutcome, { kind: "COMPLETED" }>;
type Intent = Completed["interpretation"]["intent"];

const PHASE1 = "Texto da fase 1.";
const exec = (name: string, extra: Partial<ToolExecution> = {}): ToolExecution => ({
  sequence: 0,
  stepIndex: 0,
  name,
  status: "SUCCESS",
  durationMs: 1,
  origin: "MODEL",
  args: {},
  result: {},
  ...extra,
});

function turn(intent: Intent, overrides: { facts?: Partial<Completed["facts"]>; fixedPair?: Completed["fixedPair"]; toolExecutions?: ToolExecution[] } = {}): Completed {
  return {
    kind: "COMPLETED",
    interpretation: { intent, confidence: "HIGH", entities: { category: "NETWORK_VPN", problem: "VPN" }, missingFields: [] },
    phase1Text: PHASE1,
    toolExecutions: overrides.toolExecutions ?? [],
    toolDiagnostics: (overrides.toolExecutions ?? []).map(() => ({})),
    facts: {
      search: "NONE",
      recovery: { applied: false },
      reads: { listMyTickets: "NONE", viewMyTicket: [] },
      turnArticleIds: [],
      evidenceViolation: false,
      condition2: { violations: [], coverage: "PARTIAL", unverifiedEntities: ["entities.category", "entities.problem"] },
      appliedRules: [],
      ...overrides.facts,
    },
    ...(overrides.fixedPair === undefined ? {} : { fixedPair: overrides.fixedPair }),
    transitions: ["T1", "T6", "T11"],
  };
}

function decide(t: Completed) {
  const decision = decidePrePolicy(t);
  expect(policyDocumentSchema.safeParse(decision.policy).success).toBe(true);
  return decision;
}

const P_G = { outcome: "ANSWER", reasonCode: "TOOL_FAILURE" } as const;
const PW_11 = { outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION" } as const;

describe("pares fixos e SD-TOOL-001", () => {
  it("P-G → ANSWER + TOOL_FAILURE, T_CONSULTA_FALHOU", () => {
    const d = decide(turn("ANSWER_KB", { fixedPair: P_G, facts: { search: "FAILED" } }));
    expect(d).toStrictEqual({ policy: { outcome: "ANSWER", reasonCode: "TOOL_FAILURE", appliedRules: [] }, text: PRE_POLICY_TEXTS.CONSULTA_FALHOU, evidence: [] });
  });

  it("P-G com violação da PW-11: o par é o da P-G; as violações ficam em appliedRules", () => {
    const d = decide(turn("CREATE_TICKET", { fixedPair: P_G, facts: { search: "FAILED", condition2: { violations: ["SD-INTERP-001"], coverage: "PARTIAL", unverifiedEntities: [] }, appliedRules: ["SD-INTERP-001"] } }));
    expect(d.policy).toStrictEqual({ outcome: "ANSWER", reasonCode: "TOOL_FAILURE", appliedRules: ["SD-INTERP-001"] });
    expect(d.text).toBe(PRE_POLICY_TEXTS.CONSULTA_FALHOU);
  });

  it("PW-11 → ASK + INSUFFICIENT_INFORMATION, T_ESCLARECER (nunca o texto da fase 1)", () => {
    const d = decide(turn("ANSWER_KB", { fixedPair: PW_11, facts: { evidenceViolation: true, appliedRules: ["SD-KB-002"] } }));
    expect(d).toStrictEqual({ policy: { outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION", appliedRules: ["SD-KB-002"] }, text: PRE_POLICY_TEXTS.ESCLARECER, evidence: [] });
  });

  it("SD-TOOL-001 com PW-11: par da PW-11, texto T_SEM_EFEITO", () => {
    const d = decide(turn("CREATE_TICKET", { fixedPair: PW_11, facts: { appliedRules: ["SD-INTERP-003"] }, toolExecutions: [exec("proposeTicketDraft")] }));
    expect(d.policy).toStrictEqual({ outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION", appliedRules: ["SD-INTERP-003", "SD-TOOL-001"] });
    expect(d.text).toBe(PRE_POLICY_TEXTS.SEM_EFEITO);
  });

  it("SD-TOOL-001 com P-G: par da P-G e o texto continua T_CONSULTA_FALHOU", () => {
    const d = decide(turn("HANDOFF", { fixedPair: P_G, toolExecutions: [exec("requestHandoff")] }));
    expect(d.policy).toStrictEqual({ outcome: "ANSWER", reasonCode: "TOOL_FAILURE", appliedRules: ["SD-TOOL-001"] });
    expect(d.text).toBe(PRE_POLICY_TEXTS.CONSULTA_FALHOU);
  });

  it("SD-TOOL-001 sem par fixo, com qualquer status (inclusive recusada): par da intenção, T_SEM_EFEITO", () => {
    const d = decide(turn("CREATE_TICKET", { toolExecutions: [exec("proposeTicketDraft", { status: "FAILED", result: { error: true, message: "x", validationErrors: {} } })] }));
    expect(d.policy).toStrictEqual({ outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION", appliedRules: ["SD-TOOL-001"] });
    expect(d.text).toBe(PRE_POLICY_TEXTS.SEM_EFEITO);
  });
});

describe("ANSWER_KB", () => {
  it("sem recuperação: ANSWER + KNOWLEDGE_ARTICLE, texto da fase 1, evidence ARTICLE de cada turnArticleIds", () => {
    const d = decide(turn("ANSWER_KB", { facts: { search: "COMPLETED", turnArticleIds: ["ART-HORARIO", "ART-VPN-809"] } }));
    expect(d).toStrictEqual({
      policy: { outcome: "ANSWER", reasonCode: "KNOWLEDGE_ARTICLE", appliedRules: [] },
      text: PHASE1,
      evidence: [
        { type: "ARTICLE", referenceId: "ART-HORARIO" },
        { type: "ARTICLE", referenceId: "ART-VPN-809" },
      ],
    });
  });

  it("com recuperação SUCCESS e artigo: T_ARTIGOS com os títulos do resultado CODE, nunca o texto da fase 1", () => {
    const code = exec("searchArticles", { origin: "CODE", stepIndex: 1, args: { query: "q" }, result: { articles: [{ content: "c", id: "ART-HORARIO", title: "Horário do service desk" }] } });
    const d = decide(
      turn("ANSWER_KB", {
        toolExecutions: [code],
        facts: { recovery: { applied: true, status: "SUCCESS", articleIds: ["ART-HORARIO"], phase1TextGroundedOnRecovery: false }, turnArticleIds: ["ART-HORARIO"], appliedRules: ["SD-SEARCH-001"] },
      }),
    );
    expect(d.text).toBe(articlesText(["Horário do service desk"]));
    expect(d.text).toBe("Encontrei na central de ajuda: «Horário do service desk».");
    expect(d.policy).toStrictEqual({ outcome: "ANSWER", reasonCode: "KNOWLEDGE_ARTICLE", appliedRules: ["SD-SEARCH-001"] });
    expect(d.evidence).toStrictEqual([{ type: "ARTICLE", referenceId: "ART-HORARIO" }]);
  });

  it("com recuperação sem artigo: o caminho é o T12 e a PW-11, nunca um texto que afirme ter encontrado artigos", () => {
    const code = exec("searchArticles", { origin: "CODE", result: { articles: [] } });
    const d = decide(
      turn("ANSWER_KB", {
        toolExecutions: [code],
        fixedPair: PW_11,
        facts: { recovery: { applied: true, status: "SUCCESS", articleIds: [], phase1TextGroundedOnRecovery: false }, evidenceViolation: true, appliedRules: ["SD-SEARCH-001", "SD-KB-002"] },
      }),
    );
    expect(d.text).toBe(PRE_POLICY_TEXTS.ESCLARECER);
    expect(d.text).not.toContain("Encontrei");
  });
});

describe("intenções sem par fixo", () => {
  it.each(["CREATE_TICKET", "CLARIFY"] as const)("%s → ASK + INSUFFICIENT_INFORMATION, texto da fase 1", (intent) => {
    expect(decide(turn(intent))).toStrictEqual({ policy: { outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION", appliedRules: [] }, text: PHASE1, evidence: [] });
  });

  it("CREATE_TICKET com recuperação: o texto da fase 1 nunca é usado", () => {
    const d = decide(turn("CREATE_TICKET", { facts: { recovery: { applied: true, status: "SUCCESS", articleIds: [], phase1TextGroundedOnRecovery: false }, appliedRules: ["SD-SEARCH-001"] } }));
    expect(d.text).toBe(PRE_POLICY_TEXTS.ESCLARECER);
  });

  it("LIST_MY_TICKETS com leitura COMPLETED → ANSWER + INFORMATION_REQUEST, texto da fase 1", () => {
    const d = decide(turn("LIST_MY_TICKETS", { facts: { reads: { listMyTickets: "COMPLETED", viewMyTicket: [] } } }));
    expect(d).toStrictEqual({ policy: { outcome: "ANSWER", reasonCode: "INFORMATION_REQUEST", appliedRules: [] }, text: PHASE1, evidence: [] });
  });

  it.each(["TECHNICAL_FAILURE", "TECHNICAL_REJECTION", "MODEL_ERROR"] as const)(
    "LIST_MY_TICKETS com ReadState %s → ANSWER + TOOL_FAILURE, T_CONSULTA_FALHOU; o fato interno continua o mesmo",
    (state) => {
      const t = turn("LIST_MY_TICKETS", { facts: { reads: { listMyTickets: state, viewMyTicket: [] } } });
      const d = decide(t);
      expect(d).toStrictEqual({ policy: { outcome: "ANSWER", reasonCode: "TOOL_FAILURE", appliedRules: [] }, text: PRE_POLICY_TEXTS.CONSULTA_FALHOU, evidence: [] });
      expect(t.facts.reads.listMyTickets).toBe(state);
    },
  );

  it("LIST_MY_TICKETS sem leitura (NONE) → ASK + INSUFFICIENT_INFORMATION, T_REPETIR (nunca o texto da fase 1)", () => {
    const d = decide(turn("LIST_MY_TICKETS"));
    expect(d).toStrictEqual({ policy: { outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION", appliedRules: [] }, text: PRE_POLICY_TEXTS.REPETIR, evidence: [] });
  });

  const view = (ticketId: string, state: ReadState) => ({ ticketId, state });

  it("VIEW_TICKET com leitura found: true → ANSWER + INFORMATION_REQUEST, texto da fase 1", () => {
    const d = decide(turn("VIEW_TICKET", { toolExecutions: [exec("viewMyTicket", { result: { found: true, ticket: {} } })], facts: { reads: { listMyTickets: "NONE", viewMyTicket: [view("INC-1", "COMPLETED")] } } }));
    expect(d).toStrictEqual({ policy: { outcome: "ANSWER", reasonCode: "INFORMATION_REQUEST", appliedRules: [] }, text: PHASE1, evidence: [] });
  });

  it("VIEW_TICKET só com leituras found: false → DENY + TICKET_NOT_AVAILABLE, SD-PRIVACY-001, T_INDISPONIVEL", () => {
    const d = decide(turn("VIEW_TICKET", { toolExecutions: [exec("viewMyTicket", { result: { found: false } })], facts: { reads: { listMyTickets: "NONE", viewMyTicket: [view("INC-9", "COMPLETED")] } } }));
    expect(d).toStrictEqual({ policy: { outcome: "DENY", reasonCode: "TICKET_NOT_AVAILABLE", appliedRules: ["SD-PRIVACY-001"] }, text: PRE_POLICY_TEXTS.INDISPONIVEL, evidence: [] });
  });

  it.each(["TECHNICAL_FAILURE", "TECHNICAL_REJECTION", "MODEL_ERROR"] as const)("VIEW_TICKET com ReadState %s → ANSWER + TOOL_FAILURE", (state) => {
    const d = decide(turn("VIEW_TICKET", { facts: { reads: { listMyTickets: "NONE", viewMyTicket: [view("INC-1", state)] } } }));
    expect(d.policy).toStrictEqual({ outcome: "ANSWER", reasonCode: "TOOL_FAILURE", appliedRules: [] });
    expect(d.text).toBe(PRE_POLICY_TEXTS.CONSULTA_FALHOU);
  });

  it("VIEW_TICKET found: false num chamado e falha noutro → ANSWER + TOOL_FAILURE (nem todas as leituras concluíram)", () => {
    const d = decide(
      turn("VIEW_TICKET", {
        toolExecutions: [exec("viewMyTicket", { result: { found: false } })],
        facts: { reads: { listMyTickets: "NONE", viewMyTicket: [view("INC-9", "COMPLETED"), view("INC-1", "TECHNICAL_FAILURE")] } },
      }),
    );
    expect(d.policy.reasonCode).toBe("TOOL_FAILURE");
  });

  it.each(["Quero ver o chamado INC-1.", "Quero ver meu chamado."])(
    "VIEW_TICKET sem leitura (NONE), com ou sem número na mensagem (%s) → T_REPETIR_CHAMADO: o formato do id não é definido",
    () => {
      const d = decide(turn("VIEW_TICKET"));
      expect(d).toStrictEqual({ policy: { outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION", appliedRules: [] }, text: PRE_POLICY_TEXTS.REPETIR_CHAMADO, evidence: [] });
    },
  );

  it("OUT_OF_SCOPE → REDIRECT + OUT_OF_SCOPE, SD-SCOPE-001, T_FORA", () => {
    expect(decide(turn("OUT_OF_SCOPE"))).toStrictEqual({ policy: { outcome: "REDIRECT", reasonCode: "OUT_OF_SCOPE", appliedRules: ["SD-SCOPE-001"] }, text: PRE_POLICY_TEXTS.FORA, evidence: [] });
  });

  it.each(["HANDOFF", "UPDATE_TICKET", "REOPEN_TICKET", "CLOSE_CONVERSATION"] as const)("%s → ANSWER + ACTION_NOT_AVAILABLE, T_AINDA_NAO", (intent) => {
    expect(decide(turn(intent))).toStrictEqual({ policy: { outcome: "ANSWER", reasonCode: "ACTION_NOT_AVAILABLE", appliedRules: [] }, text: PRE_POLICY_TEXTS.AINDA_NAO, evidence: [] });
  });
});

describe("unverifiedEntities", () => {
  it("não entram no texto, no par nem na evidência", () => {
    const d = decide(turn("CLARIFY"));
    const serialized = JSON.stringify(d);
    expect(serialized).not.toContain("NETWORK_VPN");
    expect(serialized).not.toContain("entities");
  });
});
