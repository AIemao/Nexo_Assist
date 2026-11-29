// Condição 2 do ADR-009 como regras determinísticas (F7b; decisões do autor, 2026-11-29) e a validação
// da saída da fase 2 (JSON.parse do texto cru e Zod).
import { MISSING_FIELDS } from "@nexo/contracts";
import { describe, expect, it } from "vitest";
import {
  checkCondition2,
  containsJsonFragment,
  ENTITIES_WITHOUT_MISSING_FIELD,
  ENTITY_MISSING_FIELD_PAIRS,
  isCorruptedText,
  isOperatingSystemSustained,
  MISSING_FIELDS_WITHOUT_ENTITY,
} from "../src/server/agent/condition2";
import { parsePhase2 } from "../src/server/agent/interpretation-parse";
import { interpretationSchema, type Interpretation } from "../src/server/agent/phases";
import type { ConversationText } from "../src/server/knowledge/operating-system";

const interpretation = (entities: Interpretation["entities"], missingFields: Interpretation["missingFields"] = []): Interpretation => ({
  intent: "CREATE_TICKET",
  confidence: "HIGH",
  entities,
  missingFields,
});
const employee = (...contents: string[]): ConversationText[] => contents.map((content) => ({ authorType: "EMPLOYEE", content }));

describe("SD-INTERP-001: contradição entre entities e missingFields", () => {
  it("o mapeamento cobre todos os valores do MISSING_FIELDS e todos os campos de entities", () => {
    const paired = ENTITY_MISSING_FIELD_PAIRS.map(([, field]) => field);
    expect([...paired, ...MISSING_FIELDS_WITHOUT_ENTITY].sort()).toStrictEqual([...MISSING_FIELDS].sort());
    const entityKeys = Object.keys(interpretationSchema.shape.entities.shape).sort();
    const pairedRoots = [...new Set(ENTITY_MISSING_FIELD_PAIRS.map(([path]) => path.split(".")[0]))];
    expect([...pairedRoots, ...ENTITIES_WITHOUT_MISSING_FIELD].sort()).toStrictEqual(entityKeys);
    const impactKeys = Object.keys(interpretationSchema.shape.entities.shape.impact.unwrap().shape).sort();
    expect(ENTITY_MISSING_FIELD_PAIRS.filter(([path]) => path.startsWith("impact.")).map(([path]) => path.slice(7)).sort()).toStrictEqual(impactKeys);
  });

  it.each([
    [{ category: "NETWORK_VPN" }, "CATEGORY"],
    [{ impact: { affectedScope: "SELF" } }, "AFFECTED_SCOPE"],
    [{ impact: { workImpact: "BLOCKED" } }, "WORK_IMPACT"],
    [{ impact: { commitmentRisk: "YES" } }, "COMMITMENT_RISK"],
    // UNKNOWN e NOT_ASKED contam como preenchidos.
    [{ impact: { affectedScope: "UNKNOWN" } }, "AFFECTED_SCOPE"],
    [{ impact: { commitmentRisk: "NOT_ASKED" } }, "COMMITMENT_RISK"],
  ] as const)("viola: %j com %s", (entities, field) => {
    expect(checkCondition2(interpretation(entities, [field]), []).violations).toStrictEqual(["SD-INTERP-001"]);
  });

  it.each([
    [{ category: "NETWORK_VPN" }, ["AFFECTED_SCOPE"]],
    [{}, ["CATEGORY", "AFFECTED_SCOPE"]],
    [{ problem: "VPN cai", operatingSystem: undefined }, ["TITLE", "DESCRIPTION", "TYPE", "TARGET_TICKET", "ADDITIONAL_INFORMATION", "REOPEN_REASON"]],
  ] as const)("passa: %j com %j", (entities, fields) => {
    expect(checkCondition2(interpretation({ ...entities }, [...fields]), []).violations).toStrictEqual([]);
  });
});

describe("SD-INTERP-002: operatingSystem (cobertura parcial)", () => {
  it.each([
    ["mesmo sistema reconhecido", "Windows 10", employee("Uso Windows 10."), true],
    ["outra grafia do mesmo sistema", "win10", employee("Uso Windows 10."), true],
    ["Windows sem versão dos dois lados", "Windows", employee("Uso Windows."), true],
    ["versão que o funcionário não disse", "Windows 10", employee("Uso Windows."), false],
    ["outra versão", "Windows 11", employee("Uso Windows 10."), false],
    ["nenhum sistema nas mensagens", "Windows 10", employee("A VPN cai."), false],
    ["fora do reconhecedor: Android", "Android", employee("Uso Android."), false],
    ["fora do reconhecedor: iOS", "iOS", employee("Uso iOS."), false],
    ["valor ambíguo", "Windows 10 e 11", employee("Uso Windows 10."), false],
    ["mensagens ambíguas", "Windows 10", employee("Windows 10 e Windows 11."), false],
  ] as const)("%s → sustentado %s", (_label, value, messages, sustained) => {
    expect(isOperatingSystemSustained(value, messages)).toBe(sustained);
  });

  it("vale a mensagem mais recente que cita sistema; o texto do assistant não conta", () => {
    expect(isOperatingSystemSustained("Windows 11", [...employee("Uso Windows 10.", "Mudei para Windows 11."), { authorType: "AGENT", content: "Windows 10?" }])).toBe(true);
    expect(isOperatingSystemSustained("Windows 10", [{ authorType: "AGENT", content: "Windows 10" }])).toBe(false);
  });

  it("operatingSystem ausente nunca é violação", () => {
    expect(checkCondition2(interpretation({}), []).violations).toStrictEqual([]);
  });

  it("category, problem e impact presentes ficam como não verificados", () => {
    const result = checkCondition2(interpretation({ category: "HARDWARE", problem: "monitor", impact: { workImpact: "NONE", affectedScope: "SELF" } }), []);
    expect(result.unverifiedEntities).toStrictEqual(["entities.category", "entities.problem", "entities.impact.affectedScope", "entities.impact.workImpact"]);
  });
});

describe("SD-INTERP-003: conteúdo corrompido em campo de texto", () => {
  it.each([
    "erro {0x80070005} no login",
    "pasta {projetos} sumiu",
    "linhas [3, 4] da planilha",
    'mensagem "Acesso negado": aparece no login',
    "Windows 10",
    "VPN: erro 809",
    'texto com "{" aspas e chave dentro',
    "chave aberta { sem fechar",
  ])("passa: %j", (text) => {
    expect(isCorruptedText(text)).toBe(false);
  });

  it.each([
    '{"problem":"vpn"}',
    'VPN cai "category":"NETWORK_VPN"',
    '["vpn","809"]',
    "objeto vazio {} no meio",
    'erro {"a":"}"} com chave dentro de string',
    'escape {"a":"x\\"}"} dentro de string',
    "erro 809 </think>",
    "<|channel|>analysis",
    "texto\u0000com nulo",
    "��",
    "quebrado \uD800 sozinho",
    "   ",
    "",
  ])("pega: %j", (text) => {
    expect(isCorruptedText(text)).toBe(true);
  });

  it("o scanner respeita strings e delimitadores balanceados (não procura o primeiro { e o primeiro } por índice)", () => {
    // O primeiro { não fecha; o trecho válido começa depois.
    expect(containsJsonFragment('a { b {"k":[1,"x"]} c')).toBe(true);
    // Delimitadores trocados não fecham o trecho.
    expect(containsJsonFragment('{"a":[1}]')).toBe(false);
    // Chave de fechamento dentro de string não encerra o objeto.
    expect(containsJsonFragment('{"a":"}","b":1}')).toBe(true);
  });

  it("vale para problem e para operatingSystem", () => {
    expect(checkCondition2(interpretation({ problem: '{"x":1}' }), []).violations).toStrictEqual(["SD-INTERP-003"]);
    expect(checkCondition2(interpretation({ operatingSystem: "</think>" }), []).violations).toStrictEqual(["SD-INTERP-002", "SD-INTERP-003"]);
  });
});

describe("validação da fase 2: JSON.parse do texto cru e Zod", () => {
  const valid = { intent: "ANSWER_KB", confidence: "HIGH", entities: {}, missingFields: [] };

  it.each([
    ["vazio", "", "stop", { class: "INTERPRETATION_NOT_JSON", detail: "EMPTY" }],
    ["só espaços", "  \n", "stop", { class: "INTERPRETATION_NOT_JSON", detail: "EMPTY" }],
    ["cercas de código (não são removidas)", "```json\n" + JSON.stringify(valid) + "\n```", "stop", { class: "INTERPRETATION_NOT_JSON", detail: "INVALID_JSON" }],
    ["prosa ao redor (não é extraída)", "Segue: " + JSON.stringify(valid), "stop", { class: "INTERPRETATION_NOT_JSON", detail: "INVALID_JSON" }],
    ["truncado (não é reparado)", JSON.stringify(valid).slice(0, -1), "stop", { class: "INTERPRETATION_NOT_JSON", detail: "INVALID_JSON" }],
    ["cortado pelo limite de tokens", JSON.stringify(valid), "length", { class: "INTERPRETATION_NOT_JSON", detail: "LENGTH" }],
    ["fora do schema", JSON.stringify({ ...valid, intent: "OUTRA" }), "stop", { class: "INTERPRETATION_SCHEMA" }],
    ["campo extra (schema estrito)", JSON.stringify({ ...valid, extra: 1 }), "stop", { class: "INTERPRETATION_SCHEMA" }],
  ] as const)("%s → falha estrutural", (_label, text, finishReason, failure) => {
    expect(parsePhase2(text, finishReason)).toStrictEqual({ ok: false, failure });
  });

  it("JSON válido no schema → interpretação", () => {
    expect(parsePhase2(JSON.stringify(valid), "stop")).toStrictEqual({ ok: true, interpretation: valid });
  });
});
