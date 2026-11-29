import { interpretationSchema, type Interpretation } from "./phases";

// Validação da saída da fase 2 (ADR-009, decisão 2): o texto bruto, com JSON.parse e o Zod estrito. Sem
// limpar cercas de código, sem extrair de prosa e sem reparar, como a V4 (tag spike-adr-009,
// v3/src/phase2.ts:11-21). O object que o Mastra devolve corrigido nunca é usado.
export type Phase2ParseFailure =
  | { class: "INTERPRETATION_NOT_JSON"; detail: "EMPTY" | "INVALID_JSON" | "LENGTH" }
  | { class: "INTERPRETATION_SCHEMA" };

export type Phase2Parse = { ok: true; interpretation: Interpretation } | { ok: false; failure: Phase2ParseFailure };

export function parsePhase2(text: string, finishReason: string | undefined): Phase2Parse {
  // Saída cortada pelo limite de tokens: falha, mesmo com um JSON aparentemente completo.
  if (finishReason === "length") return { ok: false, failure: { class: "INTERPRETATION_NOT_JSON", detail: "LENGTH" } };
  if (text.trim() === "") return { ok: false, failure: { class: "INTERPRETATION_NOT_JSON", detail: "EMPTY" } };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, failure: { class: "INTERPRETATION_NOT_JSON", detail: "INVALID_JSON" } };
  }
  const parsed = interpretationSchema.safeParse(value);
  return parsed.success ? { ok: true, interpretation: parsed.data } : { ok: false, failure: { class: "INTERPRETATION_SCHEMA" } };
}
