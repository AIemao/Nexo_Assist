import type { MissingField } from "@nexo/contracts";
import { detectOperatingSystem, type ConversationText } from "../knowledge/operating-system";
import type { Interpretation } from "./phases";

// Condição 2 do ADR-009 (checagem de coerência e integridade da interpretação), como regras
// determinísticas (decisões do autor, 2026-11-29). JSON válido não significa interpretação válida. Os
// IDs são os do DM v2.19 §3.15. O missingFields do modelo só entra na SD-INTERP-001: nunca é autoridade.

export type Condition2RuleId = "SD-INTERP-001" | "SD-INTERP-002" | "SD-INTERP-003";

// ---------------------------------------------------------------------------
// SD-INTERP-001: contradição entre entities e missingFields. A entidade presente (com qualquer valor,
// inclusive UNKNOWN e NOT_ASKED) e o campo correspondente no missingFields.
export const ENTITY_MISSING_FIELD_PAIRS = [
  ["category", "CATEGORY"],
  ["impact.affectedScope", "AFFECTED_SCOPE"],
  ["impact.workImpact", "WORK_IMPACT"],
  ["impact.commitmentRisk", "COMMITMENT_RISK"],
] as const satisfies readonly (readonly [string, MissingField])[];

// Valores do MISSING_FIELDS sem campo em entities: título, descrição e tipo não têm lugar em entities
// (AF D26, P-H, Bloco 5); o chamado-alvo fica no InteractionContext (DM §3.5); a informação adicional e
// o motivo da reabertura são coletados nos fluxos de atualização e de reabertura.
export const MISSING_FIELDS_WITHOUT_ENTITY = ["TITLE", "DESCRIPTION", "TYPE", "TARGET_TICKET", "ADDITIONAL_INFORMATION", "REOPEN_REASON"] as const;
// Campos de entities sem valor no MISSING_FIELDS: nenhum dos dois é campo do rascunho.
export const ENTITIES_WITHOUT_MISSING_FIELD = ["problem", "operatingSystem"] as const;

function entityPresent(interpretation: Interpretation, path: (typeof ENTITY_MISSING_FIELD_PAIRS)[number][0]): boolean {
  const { entities } = interpretation;
  switch (path) {
    case "category":
      return entities.category !== undefined;
    case "impact.affectedScope":
      return entities.impact?.affectedScope !== undefined;
    case "impact.workImpact":
      return entities.impact?.workImpact !== undefined;
    case "impact.commitmentRisk":
      return entities.impact?.commitmentRisk !== undefined;
  }
}

export function hasEntityContradiction(interpretation: Interpretation): boolean {
  return ENTITY_MISSING_FIELD_PAIRS.some(([path, field]) => entityPresent(interpretation, path) && interpretation.missingFields.includes(field));
}

// ---------------------------------------------------------------------------
// SD-INTERP-002, cobertura parcial: só operatingSystem, o único valor com mecanismo de sustentação
// definido (o reconhecedor da F5 sobre as mensagens do funcionário). Valor ausente nunca viola.
// Sustentado: o reconhecedor aplicado ao valor dá o mesmo sistema detectado nas mensagens; ou os dois
// lados citam Windows sem versão. Viola: versão que o funcionário não disse, valor fora do reconhecedor
// (Android, iOS: sem mecanismo de sustentação), valor ambíguo, ou nenhum sistema (ou sistemas
// diferentes) nas mensagens.
export function isOperatingSystemSustained(value: string, messages: readonly ConversationText[]): boolean {
  const claimed = detectOperatingSystem([{ authorType: "EMPLOYEE", content: value }]);
  const detected = detectOperatingSystem(messages);
  if (claimed.kind === "known") return detected.kind === "known" && detected.value === claimed.value;
  if (claimed.reason === "unversioned") return detected.kind === "unknown" && detected.reason === "unversioned";
  return false;
}

// Valores presentes sem mecanismo de sustentação: não verificados, e nenhuma decisão posterior pode
// tratá-los como confiáveis (decisão do autor, 2026-11-29).
export type UnverifiedEntity =
  | "entities.category"
  | "entities.problem"
  | "entities.impact.affectedScope"
  | "entities.impact.workImpact"
  | "entities.impact.commitmentRisk";

export function unverifiedEntitiesOf(interpretation: Interpretation): UnverifiedEntity[] {
  const { entities } = interpretation;
  const out: UnverifiedEntity[] = [];
  if (entities.category !== undefined) out.push("entities.category");
  if (entities.problem !== undefined) out.push("entities.problem");
  if (entities.impact?.affectedScope !== undefined) out.push("entities.impact.affectedScope");
  if (entities.impact?.workImpact !== undefined) out.push("entities.impact.workImpact");
  if (entities.impact?.commitmentRisk !== undefined) out.push("entities.impact.commitmentRisk");
  return out;
}

// ---------------------------------------------------------------------------
// SD-INTERP-003: conteúdo corrompido nos campos de texto (problem e operatingSystem). Detecta fragmento
// estruturado, marcador de raciocínio, caractere inválido e texto vazio, sem pegar chaves soltas em
// texto legítimo ("erro {0x80070005} no login", "pasta {projetos} sumiu").

// Chave JSON seguida de um valor JSON: "chave": "…", "chave": {…}, "chave": 5, "chave": true…
const JSON_KEY_VALUE = /"[^"\n]{1,64}"\s*:\s*(?:"|\{|\[|-?\d|true\b|false\b|null\b)/;
const REASONING_MARKER = /<\/?think>|<\|[a-z_]+\|>/i;
// Controle C0 fora de \t, \n e \r; DEL; controle C1; caractere de substituição.
const INVALID_CHARACTER = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F�]/;

const isPlainObject = (value: unknown): boolean => typeof value === "object" && value !== null && !Array.isArray(value);

// Fim do trecho balanceado que começa em start ({ ou [), respeitando strings e escapes; -1 se não
// fecha ou se os delimitadores não casam.
function balancedEnd(text: string, start: number): number {
  const stack: string[] = [];
  let inString = false;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (inString) {
      if (char === "\\") index++;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") stack.push("}");
    else if (char === "[") stack.push("]");
    else if (char === "}" || char === "]") {
      if (stack.pop() !== char) return -1;
      if (stack.length === 0) return index;
    }
  }
  return -1;
}

// Um trecho que começa com { ou [ e que o JSON.parse aceita como objeto (mesmo vazio) ou como array com
// string, objeto ou array dentro. Arrays só de números ("linhas [3, 4]") não contam.
export function containsJsonFragment(text: string): boolean {
  for (let start = 0; start < text.length; start++) {
    if (text[start] !== "{" && text[start] !== "[") continue;
    const end = balancedEnd(text, start);
    if (end < 0) continue;
    let value: unknown;
    try {
      value = JSON.parse(text.slice(start, end + 1));
    } catch {
      continue;
    }
    if (isPlainObject(value)) return true;
    if (Array.isArray(value) && value.some((item) => typeof item === "string" || (typeof item === "object" && item !== null))) return true;
  }
  return false;
}

export function isCorruptedText(text: string): boolean {
  return (
    text.trim() === "" ||
    !text.isWellFormed() ||
    INVALID_CHARACTER.test(text) ||
    REASONING_MARKER.test(text) ||
    JSON_KEY_VALUE.test(text) ||
    containsJsonFragment(text)
  );
}

// ---------------------------------------------------------------------------

export interface Condition2Result {
  violations: Condition2RuleId[];
  unverifiedEntities: UnverifiedEntity[];
}

export function checkCondition2(interpretation: Interpretation, messages: readonly ConversationText[]): Condition2Result {
  const violations: Condition2RuleId[] = [];
  const { problem, operatingSystem } = interpretation.entities;
  if (hasEntityContradiction(interpretation)) violations.push("SD-INTERP-001");
  if (operatingSystem !== undefined && !isOperatingSystemSustained(operatingSystem, messages)) violations.push("SD-INTERP-002");
  if ([problem, operatingSystem].some((field) => field !== undefined && isCorruptedText(field))) violations.push("SD-INTERP-003");
  return { violations, unverifiedEntities: unverifiedEntitiesOf(interpretation) };
}
