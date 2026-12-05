// Confirmação do chamado pedido (F8a-1; decisão do autor, 2026-12-04; AF v1.11). Regra determinística
// sobre o texto persistido da mensagem atual do funcionário, nunca sobre mensagens anteriores, a
// interpretação, o texto do assistant ou resultado de tool. Não define formato de id e não normaliza o
// identificador: o argumento da viewMyTicket, como o modelo o enviou, precisa ser igual a um candidato.
//
// Formas aceitas:
// (a) o primeiro token depois de um marcador, pulando outros marcadores e conectores;
// (b) a mensagem inteira, quando ela tem um único token que não é marcador nem conector.
// Token = trecho sem espaço, sem a pontuação das pontas (\p{P}); a pontuação interna fica ("INC-1-2").
// Marcadores e conectores são comparados sem diferenciar maiúsculas nem acentos. Um marcador ou um
// conector nunca é candidato.

// Listas fechadas, na forma normalizada (minúsculas, sem acento).
export const TICKET_REFERENCE_MARKERS = ["chamado", "ticket", "protocolo", "numero", "nº", "n°"] as const;
// "de", "do" e "da" (mínimo do autor), mais os artigos "o" e "a" e o verbo "é" (normalizado "e"), que
// aparecem entre o marcador e o identificador ("o chamado é o INC-1").
export const TICKET_REFERENCE_CONNECTORS = ["de", "do", "da", "o", "a", "e"] as const;

const normalize = (token: string): string => token.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const stripEdges = (token: string): string => token.replace(/^\p{P}+|\p{P}+$/gu, "");

const isMarker = (token: string): boolean => (TICKET_REFERENCE_MARKERS as readonly string[]).includes(normalize(token));
const isConnector = (token: string): boolean => (TICKET_REFERENCE_CONNECTORS as readonly string[]).includes(normalize(token));

function tokensOf(text: string): string[] {
  return text
    .trim()
    .split(/\s+/u)
    .map(stripEdges)
    .filter((token) => token !== "");
}

// Candidatos da mensagem, na ordem em que aparecem, sem repetição.
export function ticketReferenceCandidates(currentEmployeeText: string): string[] {
  const tokens = tokensOf(currentEmployeeText);
  const candidates: string[] = [];
  const add = (token: string) => {
    if (!candidates.includes(token)) candidates.push(token);
  };
  // (a) depois de um marcador.
  tokens.forEach((token, index) => {
    if (!isMarker(token)) return;
    let next = index + 1;
    while (next < tokens.length && (isMarker(tokens[next] as string) || isConnector(tokens[next] as string))) next++;
    const candidate = tokens[next];
    if (candidate !== undefined) add(candidate);
  });
  // (b) a mensagem é um único token.
  const only = tokens.length === 1 ? tokens[0] : undefined;
  if (only !== undefined && !isMarker(only) && !isConnector(only)) add(only);
  return candidates;
}

// O argumento é confirmado se for exatamente igual a um candidato.
export function isTicketReferenceConfirmed(argument: string, currentEmployeeText: string): boolean {
  return ticketReferenceCandidates(currentEmployeeText).includes(argument);
}
