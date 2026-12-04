// Montagem da entrada do turno a partir das mensagens persistidas (F7c): pares por posição, autor e
// decisionRecordId; turnos com falha e mensagens abandonadas fora do modelo; a mensagem atual só como
// input.
import { describe, expect, it } from "vitest";
import type { Message } from "../src/domain/conversation";
import { buildTurnInput, TurnHistoryError } from "../src/server/conversation/turn-history";
import type { DecisionRecord } from "../src/server/persistence/decision-record-repository";

const NOW = "2026-11-30T12:00:00.000Z";
let n = 0;
const employee = (content: string): Message => ({ id: `e${++n}`, conversationId: "c", author: { type: "EMPLOYEE", employeeId: "EMP-A" }, content, attachments: [], createdAt: NOW });
const agent = (content: string, decisionRecordId?: string): Message => ({
  id: `a${++n}`,
  conversationId: "c",
  author: { type: "AGENT" },
  content,
  ...(decisionRecordId === undefined ? {} : { decisionRecordId }),
  attachments: [],
  createdAt: NOW,
});
const record = (id: string, toolExecutions: DecisionRecord["toolExecutions"] = []): DecisionRecord => ({
  id,
  conversationId: "c",
  interpretation: { intent: "CLARIFY", confidence: "LOW", entities: {}, missingFields: [] },
  policy: { outcome: "ASK", reasonCode: "INSUFFICIENT_INFORMATION", appliedRules: [] },
  evidence: [],
  toolExecutions,
  createdAt: NOW,
});

describe("buildTurnInput", () => {
  it("turnos válidos vão ao modelo; turno com falha e mensagem abandonada ficam fora; a atual só como input", () => {
    const search = { sequence: 0, stepIndex: 0, name: "searchArticles", status: "SUCCESS" as const, durationMs: 1, origin: "MODEL" as const, args: { query: "vpn" }, result: { articles: [] } };
    const messages = [
      employee("Minha VPN caiu."),
      agent("Resposta 1.", "dr-1"),
      employee("Uso Windows 10."),
      agent("Não consegui concluir sua solicitação agora."),
      employee("Mensagem abandonada."),
      employee("Qual o horário?"),
      agent("Resposta 3.", "dr-3"),
      employee("E agora?"),
    ];
    const records = new Map([
      ["dr-1", record("dr-1", [search])],
      ["dr-3", record("dr-3")],
    ]);
    const input = buildTurnInput(messages, records);
    expect(input.history).toStrictEqual([
      { role: "user", content: "Minha VPN caiu." },
      { role: "assistant", content: "Resposta 1.", toolExecutions: [search] },
      { role: "user", content: "Qual o horário?" },
      { role: "assistant", content: "Resposta 3.", toolExecutions: [] },
    ]);
    expect(input.input).toBe("E agora?");
    // Todas as mensagens, inclusive a atual, a do turno com falha e a abandonada.
    expect(input.persistedMessages.map((m) => m.content)).toStrictEqual(messages.map((m) => m.content));
    expect(input.persistedMessages.map((m) => m.authorType)).toStrictEqual(["EMPLOYEE", "AGENT", "EMPLOYEE", "AGENT", "EMPLOYEE", "EMPLOYEE", "AGENT", "EMPLOYEE"]);
  });

  it("a identificação do par não depende do texto: o texto fixo de falha com decisionRecordId conta como turno válido", () => {
    const input = buildTurnInput([employee("oi"), agent("Não consegui concluir sua solicitação agora.", "dr-x"), employee("de novo")], new Map([["dr-x", record("dr-x")]]));
    expect(input.history).toHaveLength(2);
  });

  it("a última mensagem precisa ser do funcionário", () => {
    expect(() => buildTurnInput([employee("oi"), agent("r", "dr")], new Map([["dr", record("dr")]]))).toThrow(TurnHistoryError);
    expect(() => buildTurnInput([], new Map())).toThrow(TurnHistoryError);
  });

  it("decisionRecordId sem DecisionRecord é erro, não omissão", () => {
    expect(() => buildTurnInput([employee("oi"), agent("r", "dr-sumido"), employee("e")], new Map())).toThrow(TurnHistoryError);
  });
});
