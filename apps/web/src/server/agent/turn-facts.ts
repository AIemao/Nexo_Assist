import type { JsonValue, ToolDiagnostics, ToolExecution } from "./tool-executions";

// Fatos do turno calculados a partir do registro de toolExecutions (F7b): estado da busca (AF D25 e
// P-G), estados das leituras (R1–R4) e artigos que podem ser evidência (SD-KB-002).

export type SearchState = "NONE" | "COMPLETED" | "FAILED";

// Busca do modelo na fase 1 (decisão do autor, 2026-11-29): uma SUCCESS basta (COMPLETED), inclusive
// com zero artigos; sem nenhuma SUCCESS, FAILED, com os erros do modelo incluídos (a recusa de
// validação conta como busca que falhou, AF :381). Sem chamada, NONE.
export function searchStateOf(executions: readonly ToolExecution[]): SearchState {
  const searches = executions.filter((execution) => execution.origin === "MODEL" && execution.name === "searchArticles");
  if (searches.length === 0) return "NONE";
  return searches.some((execution) => execution.status === "SUCCESS") ? "COMPLETED" : "FAILED";
}

// Leituras (contrato HTTP v1.5 §7.3; DM v2.19 §3.15): só a falha técnica pode virar TOOL_FAILURE na
// política (F8). R1 NONE; R2 COMPLETED (uma SUCCESS basta); R3 TECHNICAL_FAILURE (falha que persiste
// depois do retry, inclusive a exceção capturada pelo T6); R3b TECHNICAL_REJECTION (4xx ou resposta fora
// do contrato, sem retry); R4 MODEL_ERROR (só recusa de validação ou argumentos malformados). Precedência
// quando há mais de uma: COMPLETED, TECHNICAL_FAILURE, TECHNICAL_REJECTION, MODEL_ERROR.
export type ReadState = "NONE" | "COMPLETED" | "TECHNICAL_FAILURE" | "TECHNICAL_REJECTION" | "MODEL_ERROR";

interface Item {
  execution: ToolExecution;
  diagnostic: ToolDiagnostics;
}

export function readStateOf(items: readonly Item[]): ReadState {
  if (items.length === 0) return "NONE";
  if (items.some(({ execution }) => execution.status === "SUCCESS")) return "COMPLETED";
  const technical = items.filter(({ diagnostic }) => diagnostic.failureKind === "TECHNICAL");
  if (technical.some(({ diagnostic }) => diagnostic.technicalReason !== "REJECTED")) return "TECHNICAL_FAILURE";
  if (technical.length > 0) return "TECHNICAL_REJECTION";
  return "MODEL_ERROR";
}

export interface TurnReads {
  listMyTickets: ReadState;
  // Uma entrada por ticketId, como o modelo enviou, na ordem da primeira chamada; "" quando os
  // argumentos não tinham ticketId (malformados).
  viewMyTicket: { ticketId: string; state: ReadState }[];
}

const ticketIdOf = (args: JsonValue): string =>
  typeof args === "object" && args !== null && !Array.isArray(args) && typeof args["ticketId"] === "string" ? args["ticketId"] : "";

export function readsOf(executions: readonly ToolExecution[], diagnostics: readonly ToolDiagnostics[]): TurnReads {
  const items = executions.map((execution, index) => ({ execution, diagnostic: diagnostics[index] ?? {} }));
  const views = new Map<string, Item[]>();
  for (const item of items.filter(({ execution }) => execution.name === "viewMyTicket")) {
    const key = ticketIdOf(item.execution.args);
    views.set(key, [...(views.get(key) ?? []), item]);
  }
  return {
    listMyTickets: readStateOf(items.filter(({ execution }) => execution.name === "listMyTickets")),
    viewMyTicket: [...views.entries()].map(([ticketId, group]) => ({ ticketId, state: readStateOf(group) })),
  };
}

// Ids dos artigos das buscas SUCCESS do turno (MODEL e CODE), depois do filtro de aplicabilidade, na
// ordem em que chegaram, sem repetição: os únicos que podem ser evidência (SD-KB-002).
export function turnArticleIdsOf(executions: readonly ToolExecution[]): string[] {
  const ids: string[] = [];
  for (const execution of executions) {
    if (execution.name !== "searchArticles" || execution.status !== "SUCCESS") continue;
    const result = execution.result;
    const articles = typeof result === "object" && result !== null && !Array.isArray(result) ? result["articles"] : undefined;
    if (!Array.isArray(articles)) continue;
    for (const article of articles) {
      const id = typeof article === "object" && article !== null && !Array.isArray(article) ? article["id"] : undefined;
      if (typeof id === "string" && !ids.includes(id)) ids.push(id);
    }
  }
  return ids;
}
