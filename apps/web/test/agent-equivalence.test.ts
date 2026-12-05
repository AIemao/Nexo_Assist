// Equivalência do agent com a referência da V4 (W8.1; W8.3; plano do web, F7a). O que o modelo vê no
// produto, capturado no Ollama falso, comparado com test/baseline/v4/ pelo módulo compartilhado com o
// gerador. Toda diferença precisa de entrada na allowlist, e toda entrada precisa de uma diferença real.
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  ERROR_VARIANTS,
  VARIANTS,
  canonical,
  describe as describeStructure,
  describeAll,
  projectRequests,
  toolResultInBody,
  type FieldEntry,
  type Loose,
  type ToolCallSpec,
} from "../scripts/baseline-v4/shared";
import { CONFIDENCES, INTENTS } from "../src/domain/interpretation";
import { filterTranscript, toMessages, type HistoryTurn } from "../src/server/agent/phases";
import type { ConversationText } from "../src/server/knowledge/operating-system";
import descriptor from "./baseline/v4/results-descriptor.json";
import historyCases from "./baseline/v4/history-cases.json";
import projection from "./baseline/v4/projection.json";
import { SYSTEM_PROMPT } from "../src/server/agent/baseline/v4/prompt";
import { sortKeysDeep, type JsonValue } from "../src/server/agent/tool-executions";
import { bundledArticleRepository } from "../src/server/knowledge/articles";
import { executeSearchArticles } from "../src/server/knowledge/search-articles";
import { runAgentTurn, runTurn, VALID_INTERPRETATION, type AgentTurnOptions, type TurnOptions } from "./support/agent-turn";
import { startFakeOllama, text, toolCalls, type FakeOllama } from "./support/fake-ollama";
import { DETAIL_A1, DETAIL_A2, SUMMARY_A1, SUMMARY_A2, TICKET_NOT_FOUND, startFakeTicketService, type FakeReply, type FakeTicketService } from "./support/fake-ticket-service";

const allowlistSchema = z.strictObject({
  agentContractVersion: z.string(),
  description: z.string(),
  deviations: z.record(z.string(), z.string()),
  entries: z.array(
    z.strictObject({
      deviation: z.string(),
      surface: z.enum(["projection", "result"]),
      // Caso de captura da projeção (F7b): C1 ou C1-R (C1 sem busca do modelo, com a recuperação da D25).
      case: z.enum(["C1", "C1-R"]).optional(),
      path: z.string().optional(),
      tool: z.string().optional(),
      variant: z.string().optional(),
      justification: z.string().min(1),
    }),
  ),
});
const allowlist = allowlistSchema.parse(JSON.parse(readFileSync(new URL("../src/server/agent/extensions/allowlist.json", import.meta.url), "utf8")));

let ollama: FakeOllama;
let ticketService: FakeTicketService;
beforeAll(async () => {
  ollama = await startFakeOllama();
  ticketService = await startFakeTicketService();
});
afterAll(async () => {
  await ollama?.close();
  await ticketService?.close();
});

const turn = (options: Omit<TurnOptions, "ollama" | "ticketServiceUrl">) => runTurn({ ollama, ticketServiceUrl: ticketService.baseUrl, ...options });
const agentTurn = (options: Omit<AgentTurnOptions, "ollama" | "ticketServiceUrl">) => runAgentTurn({ ollama, ticketServiceUrl: ticketService.baseUrl, ...options });
const ANSWER_KB_INTERPRETATION = JSON.stringify({ intent: "ANSWER_KB", confidence: "HIGH", entities: {}, missingFields: [] });
const seenRequests = () => ollama.requests.map((request) => ({ url: `http://127.0.0.1${request.path}`, method: request.method, body: request.body }));

// ---------------------------------------------------------------------------
// Diferenças.

interface Difference {
  surface: "projection" | "result";
  case?: "C1" | "C1-R";
  path?: string;
  tool?: string;
  variant?: string;
}
const keyOf = (d: Difference) => [d.surface, d.case ?? "", d.tool ?? "", d.variant ?? "", d.path ?? ""].join(" | ");
type Entry = (typeof allowlist.entries)[number];
// Uma entrada cobre uma diferença: na projeção, o mesmo caso e o mesmo caminho; nos resultados, a tool,
// e a variante e o caminho quando a entrada os traz.
const covers = (e: Entry, d: Difference) =>
  e.surface === d.surface &&
  (e.surface === "projection"
    ? e.case === d.case && e.path === d.path
    : e.tool === d.tool && (e.variant === undefined || e.variant === d.variant) && (e.path === undefined || e.path === d.path));

// Diferença estrutural entre dois valores canônicos: caminho de cada chave ou elemento só de um lado e
// de cada folha com valor diferente (tipo, valor, null e ausência contam).
function valueDifferences(product: unknown, reference: unknown, path: string, out: string[]): void {
  if (Array.isArray(product) && Array.isArray(reference)) {
    for (let i = 0; i < Math.max(product.length, reference.length); i++) {
      if (i >= product.length || i >= reference.length) out.push(`${path}[${i}]`);
      else valueDifferences(product[i], reference[i], `${path}[${i}]`, out);
    }
    return;
  }
  const isObject = (v: unknown): v is Loose => typeof v === "object" && v !== null && !Array.isArray(v);
  if (isObject(product) && isObject(reference)) {
    for (const key of new Set([...Object.keys(product), ...Object.keys(reference)])) {
      if (!(key in product) || !(key in reference)) out.push(`${path}.${key}`);
      else valueDifferences(product[key], reference[key], `${path}.${key}`, out);
    }
    return;
  }
  if (!Object.is(product, reference) || typeof product !== typeof reference) out.push(path);
}

// Diferença entre listas de campos (caminho, tipos, presença).
function fieldDifferences(product: FieldEntry[], reference: FieldEntry[]): string[] {
  const p = new Map(product.map((f) => [f.path, f]));
  const r = new Map(reference.map((f) => [f.path, f]));
  const out: string[] = [];
  for (const path of new Set([...p.keys(), ...r.keys()])) {
    const a = p.get(path);
    const b = r.get(path);
    if (a === undefined || b === undefined || a.presence !== b.presence || a.types.join() !== b.types.join()) out.push(path);
  }
  return out.sort();
}

const parentOf = (path: string) => path.replace(/(\.[^.[\]]+|\[\])$/, "");

// Variante só do produto contra o agregado da tool na referência: campo novo, tipo fora dos da
// referência ou campo obrigatório ausente sob um pai presente (itens de array vazio não contam).
function aggregateDifferences(product: FieldEntry[], aggregate: FieldEntry[]): string[] {
  const p = new Map(product.map((f) => [f.path, f]));
  const out: string[] = [];
  for (const field of product) {
    const ref = aggregate.find((f) => f.path === field.path);
    if (ref === undefined || field.types.some((type) => !ref.types.includes(type))) out.push(field.path);
  }
  for (const ref of aggregate) {
    if (p.has(ref.path) || ref.presence !== "required" || ref.path.endsWith("[]")) continue;
    const parent = parentOf(ref.path);
    if (parent === "$" || p.has(parent)) out.push(ref.path);
  }
  return out.sort();
}

// ---------------------------------------------------------------------------
// Variantes de resultado do produto.

interface ProductVariant {
  tool: string;
  variant: string;
  // Variante da referência com o mesmo papel, ou null (variante só do produto).
  reference: string | null;
  call: ToolCallSpec;
  messages?: ConversationText[];
  ticketReplies?: FakeReply[];
  failingArticles?: boolean;
}

const referenceCall = (variant: string): ToolCallSpec => {
  const found = VARIANTS.find((v) => v.variant === variant);
  if (found === undefined) throw new Error(`variante ${variant} ausente na referência`);
  return found.call;
};
const WINDOWS_10: ConversationText[] = [{ authorType: "EMPLOYEE", content: "Uso Windows 10." }];
const PRODUCT_VARIANTS: ProductVariant[] = [
  // As variantes da referência, com a mesma tool call do gerador.
  { tool: "searchArticles", variant: "lista-vazia", reference: "lista-vazia", call: referenceCall("lista-vazia") },
  { tool: "searchArticles", variant: "artigo-sem-applicability", reference: "artigo-sem-applicability", call: referenceCall("artigo-sem-applicability") },
  { tool: "searchArticles", variant: "artigo-com-applicability", reference: "artigo-com-applicability", call: referenceCall("artigo-com-applicability") },
  {
    tool: "searchArticles",
    variant: "artigo-com-applicability-windows-10",
    reference: "artigo-com-applicability",
    call: referenceCall("artigo-com-applicability"),
    messages: WINDOWS_10,
  },
  { tool: "listMyTickets", variant: "fixtures", reference: "fixtures", call: referenceCall("fixtures"), ticketReplies: [{ status: 200, body: { tickets: [SUMMARY_A1, SUMMARY_A2] } }] },
  { tool: "proposeTicketDraft", variant: "constante", reference: "constante", call: referenceCall("constante") },
  { tool: "requestHandoff", variant: "constante", reference: "constante", call: VARIANTS.find((v) => v.tool === "requestHandoff")?.call ?? ["R6", "requestHandoff", {}] },
  { tool: "searchArticles", variant: "recusa-de-validacao-do-mastra", reference: "recusa-de-validacao-do-mastra", call: referenceCall("recusa-de-validacao-do-mastra") },
  { tool: "inventada", variant: "tool-inexistente", reference: "tool-inexistente", call: referenceCall("tool-inexistente") },
  // D-3: termo só do título. Na V4 (palavras-chave), a lista vazia; conferido no teste da sonda.
  { tool: "searchArticles", variant: "sonda-titulo", reference: "lista-vazia", call: ["P1", "searchArticles", { query: "service" }] },
  // Só do produto.
  { tool: "searchArticles", variant: "indisponivel", reference: null, call: ["P2", "searchArticles", { query: "horario" }], failingArticles: true },
  { tool: "listMyTickets", variant: "lista-vazia", reference: null, call: ["P3", "listMyTickets", {}], ticketReplies: [{ status: 200, body: { tickets: [] } }] },
  { tool: "listMyTickets", variant: "indisponivel", reference: null, call: ["P4", "listMyTickets", {}], ticketReplies: [{ status: 503 }] },
  { tool: "viewMyTicket", variant: "encontrado", reference: null, call: ["P5", "viewMyTicket", { ticketId: DETAIL_A1.id }], ticketReplies: [{ status: 200, body: DETAIL_A1 }] },
  {
    tool: "viewMyTicket",
    variant: "encontrado-resolvido",
    reference: null,
    call: ["P6", "viewMyTicket", { ticketId: DETAIL_A2.id }],
    ticketReplies: [{ status: 200, body: DETAIL_A2 }],
  },
  { tool: "viewMyTicket", variant: "nao-encontrado", reference: null, call: ["P7", "viewMyTicket", { ticketId: "INC-999999" }], ticketReplies: [{ status: 404, body: TICKET_NOT_FOUND }] },
  { tool: "viewMyTicket", variant: "indisponivel", reference: null, call: ["P8", "viewMyTicket", { ticketId: DETAIL_A1.id }], ticketReplies: [{ status: 503 }] },
];

interface ReferenceVariant {
  tool: string;
  variant: string;
  encoding: string;
  fields: FieldEntry[];
}
const referenceVariants = descriptor.variants as ReferenceVariant[];
const referenceByTool = descriptor.byTool as Record<string, FieldEntry[]>;

// O resultado que chegou ao modelo (mensagem tool da segunda requisição da fase 1).
async function productResult(variant: ProductVariant) {
  ticketService.script(variant.ticketReplies ?? [{ status: 500 }]);
  // F8a-1 (nexo-agent-contract-v3): a viewMyTicket só lê o chamado confirmado na mensagem atual; as
  // variantes citam o id pedido, como o ENT-1. A estrutura dos resultados não muda.
  const ticketId = variant.tool === "viewMyTicket" ? (variant.call[2] as { ticketId: string }).ticketId : undefined;
  await turn({
    script: [toolCalls(variant.call), text("x")],
    ...(ticketId === undefined ? {} : { input: `Qual o status do chamado ${ticketId}?` }),
    ...(variant.messages === undefined ? {} : { messages: variant.messages }),
    ...(variant.failingArticles === true
      ? {
          articles: {
            load: () => {
              throw new Error("falha");
            },
          },
        }
      : {}),
  });
  return toolResultInBody(ollama.requests[1]?.body, variant.call[0]);
}

const results = new Map<string, { encoding: string; value: unknown }>();
let projectedC1: ReturnType<typeof projectRequests> = [];
let projectedC1R: ReturnType<typeof projectRequests> = [];
const differences: Difference[] = [];

describe("equivalência com a referência da V4", () => {
  beforeAll(async () => {
    // Projeção: caso C1 (uma chamada de searchArticles), três corpos completos (PW-2).
    await turn({ script: [toolCalls(["S1", "searchArticles", { query: "x" }]), text("x"), text(VALID_INTERPRETATION)], phase2: true });
    projectedC1 = projectRequests(seenRequests());
    const paths: string[] = [];
    valueDifferences(canonical(projectedC1), canonical(projection.requests), "$.requests", paths);
    for (const path of paths) differences.push({ surface: "projection", case: "C1", path });

    // Caso C1-R (D-8): o C1 sem busca do modelo e com intenção preliminar ANSWER_KB; a recuperação roda
    // uma segunda fase 2. [0] com ref[0] e [2] com ref[2], exatos na projeção; [1] (fase 2 preliminar,
    // sem transcript) com ref[2] sem as mensagens de transcript. A V4 enviava esse corpo quando a fase 1
    // não chamava tool; só não foi capturado. A segunda fase 2 não tem equivalente: é a diferença.
    await agentTurn({ script: [text("x"), text(ANSWER_KB_INTERPRETATION), text(VALID_INTERPRETATION)] });
    projectedC1R = projectRequests(seenRequests());
    const ref = projection.requests;
    const request = (index: number) => projectedC1R[index];
    const compare = (index: number, product: unknown, reference: unknown) => {
      const found: string[] = [];
      valueDifferences(canonical(product), canonical(reference), `$.requests[${index}]`, found);
      for (const path of found) differences.push({ surface: "projection", case: "C1-R", path });
    };
    const shape = (r: { method: string; path: string; body: Loose } | undefined) => ({ method: r?.method, path: r?.path, body: r?.body });
    compare(0, shape(request(0)), shape(ref[0]));
    const refPhase2 = ref[2]?.body as Loose;
    compare(1, shape(request(1)), shape({ method: ref[2]?.method ?? "", path: ref[2]?.path ?? "", body: { ...refPhase2, messages: (refPhase2["messages"] as unknown[]).slice(0, 2) } }));
    compare(2, shape(request(2)), shape(ref[2]));
    const phase2Indexes = projectedC1R.map((r, index) => (r.body["tools"] === undefined ? index : -1)).filter((index) => index >= 0);
    const referencePhase2Count = ref.filter((r) => (r.body as Loose)["tools"] === undefined).length;
    for (const index of phase2Indexes.slice(referencePhase2Count)) differences.push({ surface: "projection", case: "C1-R", path: `$.requests[${index}]` });

    for (const variant of PRODUCT_VARIANTS) {
      const result = await productResult(variant);
      results.set(`${variant.tool}/${variant.variant}`, result);
      if (variant.reference !== null) {
        const ref = referenceVariants.find((r) => r.tool === variant.tool && r.variant === variant.reference);
        if (ref === undefined) throw new Error(`variante ${variant.reference} ausente no descritor`);
        if (result.encoding !== ref.encoding) differences.push({ surface: "result", tool: variant.tool, variant: variant.variant, path: "$" });
        for (const path of fieldDifferences(describeStructure(result.value), ref.fields)) {
          differences.push({ surface: "result", tool: variant.tool, variant: variant.variant, path });
        }
      } else if (referenceByTool[variant.tool] === undefined) {
        // Tool sem nenhuma variante na referência: a diferença é a tool inteira.
        if (!differences.some((d) => d.surface === "result" && d.tool === variant.tool && d.variant === undefined)) {
          differences.push({ surface: "result", tool: variant.tool });
        }
      } else {
        for (const path of aggregateDifferences(describeAll([result.value]), referenceByTool[variant.tool] ?? [])) {
          differences.push({ surface: "result", tool: variant.tool, variant: variant.variant, path });
        }
      }
    }
  }, 60_000);

  it("projeção do C1: três requisições, e só os caminhos da lista de exclusão saem da comparação", () => {
    const projected = projectedC1;
    expect(projected).toHaveLength(3);
    expect(projected.map((r) => r.excludedPaths)).toStrictEqual(projection.requests.map((r) => r.excludedPaths));
    // As diferenças restantes estão todas na allowlist (teste abaixo); aqui, a lista exata.
    expect(differences.filter((d) => d.surface === "projection" && d.case === "C1").map((d) => d.path)).toStrictEqual(["$.requests[0].body.tools[4]", "$.requests[1].body.tools[4]"]);
    // A tool acrescentada é a viewMyTicket; as quatro da V4 ficam iguais, nas mesmas posições.
    const tools = projected[0]?.body["tools"] as Loose[];
    expect(tools.map((t) => (t["function"] as Loose)["name"])).toStrictEqual(["searchArticles", "listMyTickets", "proposeTicketDraft", "requestHandoff", "viewMyTicket"]);
  });

  it("projeção da C1-R (D-8): fase 1 e segunda fase 2 iguais às da referência; a única diferença é a segunda fase 2", () => {
    expect(projectedC1R).toHaveLength(3);
    // Fase 1 sem tool: uma requisição; a fase 2 preliminar e a de recuperação sem tools.
    expect(projectedC1R.map((r) => r.body["tools"] === undefined)).toStrictEqual([false, true, true]);
    expect(differences.filter((d) => d.surface === "projection" && d.case === "C1-R").map((d) => d.path)).toStrictEqual(["$.requests[0].body.tools[4]", "$.requests[2]"]);
  });

  it("allowlist: toda diferença tem entrada", () => {
    expect(differences.filter((d) => !allowlist.entries.some((e) => covers(e, d))).map(keyOf)).toStrictEqual([]);
  });

  it("allowlist: toda entrada corresponde a uma diferença real (nenhuma entrada morta)", () => {
    const dead = allowlist.entries.filter((e) => !differences.some((d) => covers(e, d)));
    expect(dead.map((e) => `${e.deviation} ${e.surface} ${e.case ?? ""} ${e.tool ?? ""} ${e.variant ?? ""} ${e.path ?? ""}`)).toStrictEqual([]);
  });

  it("allowlist: desvios D-1 a D-8, cada um com entrada, e o texto do D-7 do autor", () => {
    expect(Object.keys(allowlist.deviations)).toStrictEqual(["D-1", "D-2", "D-3", "D-4", "D-5", "D-6", "D-7", "D-8"]);
    expect([...new Set(allowlist.entries.map((e) => e.deviation))].sort()).toStrictEqual(["D-1", "D-2", "D-3", "D-4", "D-5", "D-6", "D-7", "D-8"]);
    // Toda entrada da projeção traz o caso.
    expect(allowlist.entries.filter((e) => e.surface === "projection" && e.case === undefined)).toStrictEqual([]);
    expect(allowlist.deviations["D-7"]).toBe(
      "D-7 — Aprovado em 2026-11-27. Para as tools preexistentes `searchArticles` e `listMyTickets`, o produto introduz `{ available: false }` como resultado de falha técnica. Essa variante não possui equivalente na linha de base V4. A `viewMyTicket` não integra este desvio, pois sua superfície é inteiramente nova e está coberta pelo D-1.",
    );
    expect(allowlist.agentContractVersion).toBe("nexo-agent-contract-v3");
  });

  it("resultados: as variantes de mesmo papel que a referência têm a mesma estrutura, salvo as da allowlist", () => {
    // Estrutura igual à do descritor nas variantes sem desvio.
    for (const variant of ["lista-vazia", "artigo-sem-applicability", "artigo-com-applicability-windows-10", "recusa-de-validacao-do-mastra"]) {
      expect(differences.filter((d) => d.tool === "searchArticles" && d.variant === variant)).toStrictEqual([]);
    }
    expect(differences.filter((d) => d.tool === "inventada")).toStrictEqual([]);
    expect(results.get("inventada/tool-inexistente")?.encoding).toBe("text");
    // D-2: só os dois campos novos.
    expect(differences.filter((d) => d.tool === "listMyTickets" && d.variant === "fixtures").map((d) => d.path)).toStrictEqual([
      "$.tickets[].currentDueAt",
      "$.tickets[].isOverdue",
    ]);
    // A lista vazia da listMyTickets cabe no agregado da referência.
    expect(differences.filter((d) => d.tool === "listMyTickets" && d.variant === "lista-vazia")).toStrictEqual([]);
  });

  it("sonda do D-3: na V4 nenhuma palavra-chave casa com a consulta; no produto, o artigo do título volta", () => {
    // Regra da V4 (tag spike-adr-009, src/tools.ts:51-52 e src/fixtures.ts:59-65): o artigo casa se
    // alguma palavra-chave aparece na consulta normalizada. As palavras-chave do articles.json são as
    // da tag (F5).
    const articles = JSON.parse(readFileSync(new URL("../src/server/knowledge/articles.json", import.meta.url), "utf8")) as { keywords: string[] }[];
    const v4Normalize = (value: string) => value.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
    expect(articles.some((a) => a.keywords.some((k) => v4Normalize("service").includes(k)))).toBe(false);
    expect(results.get("searchArticles/sonda-titulo")?.value).toMatchObject({ articles: [{ id: "ART-HORARIO" }] });
  });

  it("nenhum resultado das cinco tools tem a chave value no topo (o Mastra a desembrulharia)", () => {
    const tools = new Set(["searchArticles", "listMyTickets", "viewMyTicket", "proposeTicketDraft", "requestHandoff"]);
    const checked = [...results.entries()].filter(([key]) => tools.has(key.split("/")[0] ?? "") && !ERROR_VARIANTS.has(key.split("/")[1] ?? ""));
    expect(checked.map(([key]) => key)).toEqual(
      expect.arrayContaining([
        "searchArticles/indisponivel",
        "listMyTickets/indisponivel",
        "viewMyTicket/nao-encontrado",
        "viewMyTicket/indisponivel",
        "proposeTicketDraft/constante",
        "requestHandoff/constante",
      ]),
    );
    // As variantes da viewMyTicket são as pretendidas (encontrado, negação e falha técnica).
    expect(results.get("viewMyTicket/encontrado")?.value).toMatchObject({ found: true, ticket: { id: DETAIL_A1.id } });
    expect(results.get("viewMyTicket/encontrado-resolvido")?.value).toMatchObject({ found: true, ticket: { status: "RESOLVED" } });
    expect(results.get("viewMyTicket/nao-encontrado")?.value).toStrictEqual({ found: false });
    expect(results.get("viewMyTicket/indisponivel")?.value).toStrictEqual({ available: false });
    for (const [key, result] of checked) {
      expect(result.encoding, key).toBe("json");
      expect(Object.keys(result.value as Loose), key).not.toContain("value");
    }
  });
});

// ---------------------------------------------------------------------------
// D-8, comparação integral (sem projeção): o corpo HTTP completo da segunda fase 2 e o da fase 1 do turno
// seguinte, na fixture do adendo. Os ids já são determinísticos (code-<sequence> e hist-<turno>-<i>).

describe("D-8: corpos completos da recuperação e do turno seguinte", () => {
  const previous = [
    { role: "user" as const, content: "Minha impressora não imprime." },
    { role: "assistant" as const, content: "Pode dizer o modelo da impressora?" },
  ];
  const current = "Uso Windows 10 e a VPN dá erro 809.";
  const persisted = [
    { authorType: "EMPLOYEE" as const, content: previous[0]?.content ?? "" },
    { authorType: "AGENT" as const, content: previous[1]?.content ?? "" },
    { authorType: "EMPLOYEE" as const, content: current },
  ];
  const searchResult = () => {
    const outcome = executeSearchArticles({ query: current }, { messages: persisted }, { articles: bundledArticleRepository, logError: () => {} });
    if (outcome.status !== "SUCCESS") throw new Error("busca da fixture falhou");
    return outcome.result;
  };

  it("segunda fase 2: user atual, assistant com a tool call CODE e tool com o retorno da executeSearchArticles", async () => {
    const outcome = await agentTurn({
      script: [text("Vou verificar."), text(ANSWER_KB_INTERPRETATION), text(VALID_INTERPRETATION)],
      history: previous,
      input: current,
      messages: persisted,
    });
    expect(outcome.kind).toBe("COMPLETED");
    const expectedContent = JSON.stringify(sortKeysDeep(searchResult() as unknown as JsonValue));
    expect(ollama.requests).toHaveLength(3);
    expect(ollama.requests[2]?.body["messages"]).toStrictEqual([
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: "Minha impressora não imprime." },
      { role: "assistant", content: "Pode dizer o modelo da impressora?" },
      { role: "user", content: current },
      { role: "assistant", content: null, tool_calls: [{ id: "code-0", type: "function", function: { name: "searchArticles", arguments: JSON.stringify({ query: current }) } }] },
      { role: "tool", tool_call_id: "code-0", content: expectedContent },
    ]);
    // O resultado tem o artigo de VPN do Windows 10 (o sistema vem das mensagens persistidas).
    expect(expectedContent).toContain('"id":"ART-VPN-809"');
    // Item CODE no registro: o result é o conteúdo enviado no corpo HTTP.
    if (outcome.kind !== "COMPLETED") return;
    const code = outcome.toolExecutions.find((e) => e.origin === "CODE");
    expect(code).toMatchObject({ sequence: 0, stepIndex: 1, name: "searchArticles", status: "SUCCESS", origin: "CODE", args: { query: current } });
    expect(JSON.stringify(code?.result)).toBe(expectedContent);
  });

  it("regressão da F7b: leitura do modelo com sucesso, sem busca, e depois a recuperação CODE (transcript da leitura e o par CODE)", async () => {
    ticketService.script([{ status: 200, body: { tickets: [SUMMARY_A1] } }]);
    const question = "Qual é o horário de atendimento do service desk?";
    const outcome = await agentTurn({
      script: [toolCalls(["L1", "listMyTickets", {}]), text("Vou verificar."), text(ANSWER_KB_INTERPRETATION), text(VALID_INTERPRETATION)],
      input: question,
      messages: [{ authorType: "EMPLOYEE", content: question }],
    });
    if (outcome.kind !== "COMPLETED") throw new Error("turno da regressão falhou");
    expect(outcome.transitions.slice(0, 4)).toStrictEqual(["T1", "T5", "T7", "T10"]);
    const [list, code] = outcome.toolExecutions;
    expect(list).toMatchObject({ sequence: 0, stepIndex: 0, name: "listMyTickets", origin: "MODEL", status: "SUCCESS" });
    expect(code).toMatchObject({ sequence: 1, stepIndex: 2, name: "searchArticles", origin: "CODE", status: "SUCCESS", args: { query: question } });
    expect(ollama.requests).toHaveLength(4);
    expect(ollama.requests[3]?.body["messages"]).toStrictEqual([
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: question },
      { role: "assistant", content: null, tool_calls: [{ id: "L1", type: "function", function: { name: "listMyTickets", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "L1", content: JSON.stringify(list?.result) },
      { role: "assistant", content: null, tool_calls: [{ id: "code-1", type: "function", function: { name: "searchArticles", arguments: JSON.stringify({ query: question }) } }] },
      { role: "tool", tool_call_id: "code-1", content: JSON.stringify(code?.result) },
    ]);
  });

  it("turno seguinte: a execução CODE reconstruída pelo toMessages como as do modelo", async () => {
    const first = await agentTurn({
      script: [text("Vou verificar."), text(ANSWER_KB_INTERPRETATION), text(VALID_INTERPRETATION)],
      history: previous,
      input: current,
      messages: persisted,
    });
    if (first.kind !== "COMPLETED") throw new Error("turno da fixture falhou");
    const expectedContent = JSON.stringify(sortKeysDeep(searchResult() as unknown as JsonValue));
    const clarify = JSON.stringify({ intent: "CLARIFY", confidence: "LOW", entities: {}, missingFields: [] });
    await agentTurn({
      script: [text("De nada."), text(clarify)],
      history: [...previous, { role: "user", content: current }, { role: "assistant", content: first.phase1Text, toolExecutions: first.toolExecutions }],
      input: "Obrigado, resolveu.",
      messages: [...persisted, { authorType: "AGENT", content: first.phase1Text }, { authorType: "EMPLOYEE", content: "Obrigado, resolveu." }],
    });
    expect(ollama.requests[0]?.body["messages"]).toStrictEqual([
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: "Minha impressora não imprime." },
      { role: "assistant", content: "Pode dizer o modelo da impressora?" },
      { role: "user", content: current },
      { role: "assistant", content: null, tool_calls: [{ id: "hist-3-0", type: "function", function: { name: "searchArticles", arguments: JSON.stringify({ query: current }) } }] },
      { role: "tool", tool_call_id: "hist-3-0", content: expectedContent },
      { role: "assistant", content: "Vou verificar." },
      { role: "user", content: "Obrigado, resolveu." },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Histórico e filtro da fase 2: H1–H4 e F1–F5 com o código do produto.

interface HistoryCaseInput {
  history: { role: "user" | "assistant"; content: string; toolCalls?: { tool: string; args: unknown; result: unknown }[] }[];
  input: string;
}

// Entrada da referência no formato do produto: as tool calls do turno como toolExecutions persistidas.
function asProductHistory(input: HistoryCaseInput): HistoryTurn[] {
  return input.history.map((turnEntry) =>
    turnEntry.role === "user"
      ? { role: "user", content: turnEntry.content }
      : {
          role: "assistant",
          content: turnEntry.content,
          toolExecutions: (turnEntry.toolCalls ?? []).map((call, sequence) => ({
            sequence,
            name: call.tool,
            status: "SUCCESS" as const,
            args: call.args as never,
            result: call.result as never,
          })),
        },
  );
}

describe("toMessages e filterTranscript do produto contra a referência", () => {
  const cases = historyCases.cases as { id: string; function: string; input: unknown; output: unknown }[];

  it.each(cases.filter((c) => c.function === "toMessages").map((c) => [c.id, c] as const))("%s", (_id, c) => {
    const input = c.input as HistoryCaseInput;
    expect(canonical(toMessages(asProductHistory(input), input.input))).toStrictEqual(canonical(c.output));
  });

  it.each(cases.filter((c) => c.function === "filterTranscript").map((c) => [c.id, c] as const))("%s", (_id, c) => {
    expect(canonical(filterTranscript(c.input as unknown[]))).toStrictEqual(canonical(c.output));
  });

  it("os casos de referência são H1–H4 e F1–F5", () => {
    expect(cases.map((c) => c.id)).toStrictEqual(["H1", "H2", "H3", "H4", "F1", "F2", "F3", "F4", "F5"]);
  });
});

// ---------------------------------------------------------------------------
// Catálogos da interpretação contra o response_format da fase 2 na referência.

describe("catálogos INTENTS e CONFIDENCES", () => {
  const schema = (projection.requests[2]?.body as Loose)["response_format"] as { json_schema: { schema: { properties: Record<string, { enum: string[] }> } } };
  it("valores e ordem iguais aos do response_format da referência", () => {
    expect([...INTENTS]).toStrictEqual(schema.json_schema.schema.properties["intent"]?.enum);
    expect([...CONFIDENCES]).toStrictEqual(schema.json_schema.schema.properties["confidence"]?.enum);
  });
});
