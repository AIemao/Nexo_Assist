// Módulo compartilhado da referência da V4 (ADR-009, nota de 2026-11-22, W8.1; plano do web, F7a):
// canonicalização, projeção da requisição e descrição de estrutura dos resultados. Usado pelo gerador
// (generate.ts), que escreve a referência, e pelos testes de equivalência do produto, que a comparam.
// Sem código do spike (W8.2) e sem E/S.

export type Loose = Record<string, unknown>;

export function isLoose(value: unknown): value is Loose {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(message: string): never {
  throw new Error(message);
}

// ---------------------------------------------------------------------------
// Canonicalização.

// JSON canônico: chaves de objeto ordenadas; ordem dos arrays preservada (W8.1).
export function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (isLoose(value)) {
    const sorted: Loose = {};
    for (const key of Object.keys(value).sort()) sorted[key] = canonical(value[key]);
    return sorted;
  }
  return value;
}

export function canonicalText(value: unknown): string {
  return `${JSON.stringify(canonical(value), null, 2)}\n`;
}

// ---------------------------------------------------------------------------
// Projeção da requisição (PW-2).

export interface SeenRequest {
  url: string;
  method: string;
  body: Loose;
}

export const PLACEHOLDER = "<EXCLUIDO>";

export const EXCLUSIONS = [
  { path: '$.messages[1:][?role=="user"].content', reason: "texto do turno" },
  { path: '$.messages[1:][?role=="assistant"].content', reason: "texto do turno, gerado pelo modelo" },
  { path: "$.messages[*].tool_calls[*].id", reason: "id gerado a cada execução" },
  { path: "$.messages[*].tool_call_id", reason: "id gerado a cada execução" },
  {
    path: "$.messages[*].tool_calls[*].function.arguments",
    reason: "conteúdo do turno; a estrutura é coberta pelo schema da tool",
  },
  {
    path: '$.messages[?role=="tool"].content',
    reason: "resultado da tool; a estrutura é coberta por results-descriptor.json",
  },
];

export function project(body: Loose): { body: Loose; excluded: string[] } {
  const copy: unknown = structuredClone(body);
  if (!isLoose(copy)) fail("corpo da requisição não é um objeto");
  const excluded: string[] = [];
  const messages = copy["messages"];
  if (!Array.isArray(messages)) fail("corpo sem messages");
  messages.forEach((message: unknown, index) => {
    if (!isLoose(message)) fail(`mensagem ${index} não é um objeto`);
    const role = message["role"];
    const exclude = (key: string) => {
      if (key in message) {
        message[key] = PLACEHOLDER;
        excluded.push(`$.messages[${index}].${key}`);
      }
    };
    if (index >= 1 && (role === "user" || role === "assistant" || role === "tool")) exclude("content");
    exclude("tool_call_id");
    const toolCalls = message["tool_calls"];
    if (Array.isArray(toolCalls)) {
      toolCalls.forEach((call: unknown, callIndex) => {
        if (!isLoose(call)) fail(`tool_calls[${callIndex}] não é um objeto`);
        if ("id" in call) {
          call["id"] = PLACEHOLDER;
          excluded.push(`$.messages[${index}].tool_calls[${callIndex}].id`);
        }
        const fn = call["function"];
        if (isLoose(fn) && "arguments" in fn) {
          fn["arguments"] = PLACEHOLDER;
          excluded.push(`$.messages[${index}].tool_calls[${callIndex}].function.arguments`);
        }
      });
    }
  });
  return { body: copy, excluded };
}

export const REQUEST_LABELS = ["fase1-antes-da-tool", "fase1-depois-da-tool", "fase2"];

export function projectRequests(requests: SeenRequest[]) {
  return requests.map((request, index) => {
    const { body, excluded } = project(request.body);
    return {
      label: REQUEST_LABELS[index],
      method: request.method,
      path: new URL(request.url).pathname,
      excludedPaths: excluded,
      body,
    };
  });
}

// ---------------------------------------------------------------------------
// Estrutura dos resultados que chegaram ao modelo (W8.1; plano T6).

type Presence = "required" | "optional";
export interface FieldEntry {
  path: string;
  types: string[];
  presence: Presence;
}

export function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

// Estrutura de um valor: para cada caminho, os tipos vistos e se a chave está em todos os objetos
// que têm o pai (required) ou falta em algum (optional). Itens de array: "[]". Nunca os valores.
export function describe(value: unknown): FieldEntry[] {
  const seen = new Map<string, { types: Set<string>; present: number; parents: number }>();
  const note = (path: string, types: string[], present: boolean) => {
    const entry = seen.get(path) ?? { types: new Set<string>(), present: 0, parents: 0 };
    for (const type of types) entry.types.add(type);
    entry.parents += 1;
    if (present) entry.present += 1;
    seen.set(path, entry);
  };
  const walk = (node: unknown, path: string) => {
    if (Array.isArray(node)) {
      for (const item of node) {
        note(`${path}[]`, [typeOf(item)], true);
        walk(item, `${path}[]`);
      }
    } else if (isLoose(node)) {
      for (const [key, child] of Object.entries(node)) {
        note(`${path}.${key}`, [typeOf(child)], true);
        walk(child, `${path}.${key}`);
      }
    }
  };
  // Chaves ausentes em parte dos objetos de um mesmo array: optional.
  const keysByParent = new Map<string, { keys: Set<string>; objects: Loose[] }>();
  const collect = (node: unknown, path: string) => {
    if (Array.isArray(node)) {
      for (const item of node) collect(item, `${path}[]`);
    } else if (isLoose(node)) {
      const group = keysByParent.get(path) ?? { keys: new Set<string>(), objects: [] };
      for (const key of Object.keys(node)) group.keys.add(key);
      group.objects.push(node);
      keysByParent.set(path, group);
      for (const [key, child] of Object.entries(node)) collect(child, `${path}.${key}`);
    }
  };
  note("$", [typeOf(value)], true);
  walk(value, "$");
  collect(value, "$");
  for (const [parent, group] of keysByParent) {
    for (const key of group.keys) {
      const missing = group.objects.filter((object) => !(key in object)).length;
      const entry = seen.get(`${parent}.${key}`);
      if (entry !== undefined) entry.parents += missing;
    }
  }
  return [...seen.entries()]
    .map(([path, entry]) => ({
      path,
      types: [...entry.types].sort(),
      presence: entry.present === entry.parents ? ("required" as const) : ("optional" as const),
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

// Agregado de uma tool sobre os valores de várias variantes: um campo ausente em alguma variante é
// optional. Os caminhos começam na raiz de cada valor.
export function describeAll(values: unknown[]): FieldEntry[] {
  return describe(values)
    .filter((field) => field.path !== "$")
    .map((field) => ({ ...field, path: field.path.replace(/^\$\[\]/, "$") }));
}

// Variantes de resultado da referência: a tool call roteirizada que produz cada uma.

export type ToolCallSpec = [id: string, name: string, args: unknown];

export interface Variant {
  tool: string;
  variant: string;
  call: ToolCallSpec;
  produces: string;
}

export const PROPOSE_ARGS = {
  title: "t",
  description: "d",
  type: "REQ",
  category: "HARDWARE",
  impactAssessment: { affectedScope: "SELF", workImpact: "NONE", commitmentRisk: "NO" },
};

export const VARIANTS: Variant[] = [
  {
    tool: "searchArticles",
    variant: "lista-vazia",
    call: ["R1", "searchArticles", { query: "x" }],
    produces: "consulta sem palavra-chave de nenhum artigo",
  },
  {
    tool: "searchArticles",
    variant: "artigo-sem-applicability",
    call: ["R2", "searchArticles", { query: "horario" }],
    produces: "consulta com palavra-chave do artigo de horário (sem applicability na fixture)",
  },
  {
    tool: "searchArticles",
    variant: "artigo-com-applicability",
    call: ["R3", "searchArticles", { query: "vpn 809" }],
    produces: "consulta com palavra-chave do artigo de VPN (com applicability na fixture)",
  },
  {
    tool: "listMyTickets",
    variant: "fixtures",
    call: ["R4", "listMyTickets", {}],
    produces: "chamados da sessão nas fixtures da tag",
  },
  {
    tool: "proposeTicketDraft",
    variant: "constante",
    call: ["R5", "proposeTicketDraft", PROPOSE_ARGS],
    produces: "rascunho válido; o execute devolve resultado constante",
  },
  {
    tool: "requestHandoff",
    variant: "constante",
    call: ["R6", "requestHandoff", {}],
    produces: "pedido sem motivo; o execute devolve resultado constante",
  },
  {
    tool: "searchArticles",
    variant: "recusa-de-validacao-do-mastra",
    call: ["R7", "searchArticles", { query: "" }],
    produces: "argumento inválido (query vazia, min(1)): o Mastra recusa antes do execute",
  },
  {
    tool: "inventada",
    variant: "tool-inexistente",
    call: ["R8", "inventada", {}],
    produces: "nome de tool que não existe no Agent",
  },
];

// Variantes que são o resultado do execute da tool; as demais vêm do Mastra (recusa e inexistente).
export const ERROR_VARIANTS = new Set(["recusa-de-validacao-do-mastra", "tool-inexistente"]);

// O resultado como chegou ao modelo: o conteúdo da mensagem tool com esse id, no corpo de uma
// requisição. JSON quando o conteúdo é JSON; texto quando não é (tool inexistente).
export function toolResultInBody(body: Loose | undefined, callId: string): { encoding: "json" | "text"; value: unknown } {
  const messages = body?.["messages"];
  if (!Array.isArray(messages)) fail("requisição sem messages");
  const message = messages.find((m: unknown) => isLoose(m) && m["role"] === "tool" && m["tool_call_id"] === callId);
  if (!isLoose(message)) fail(`mensagem tool de ${callId} não encontrada no corpo da requisição`);
  const content = message["content"];
  if (typeof content !== "string") fail(`conteúdo da mensagem tool de ${callId} não é texto`);
  try {
    return { encoding: "json", value: JSON.parse(content) };
  } catch {
    return { encoding: "text", value: content };
  }
}
