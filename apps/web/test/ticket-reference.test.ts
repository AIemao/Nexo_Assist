// Confirmação do chamado pedido (F8a-1): extração determinística sobre o texto da mensagem atual do
// funcionário, sem formato de id e sem normalizar o identificador.
import { describe, expect, it } from "vitest";
import { isTicketReferenceConfirmed, TICKET_REFERENCE_CONNECTORS, TICKET_REFERENCE_MARKERS, ticketReferenceCandidates } from "../src/server/tickets/ticket-reference";

describe("listas fechadas", () => {
  it("marcadores e conectores, na forma normalizada", () => {
    expect(TICKET_REFERENCE_MARKERS).toStrictEqual(["chamado", "ticket", "protocolo", "numero", "nº", "n°"]);
    expect(TICKET_REFERENCE_CONNECTORS).toStrictEqual(["de", "do", "da", "o", "a", "e"]);
  });
});

describe("forma (a): primeiro token depois de um marcador", () => {
  it.each([
    // Textos do ENT-1 (SC-05 e SC-19, casos A e B).
    ["Qual o status do chamado INC-3?", "INC-3"],
    ["Qual o status do chamado INC-999999?", "INC-999999"],
    // Fronteira e pontuação das pontas.
    ["chamado INC-1.", "INC-1"],
    ["(chamado INC-1)", "INC-1"],
    ["Veja o chamado «INC-1», por favor", "INC-1"],
    ["ticket: INC-1", "INC-1"],
    // Marcadores com acento e maiúsculas.
    ["CHAMADO INC-7", "INC-7"],
    ["Número INC-7", "INC-7"],
    ["numero INC-7", "INC-7"],
    ["Nº INC-7", "INC-7"],
    ["n° INC-7", "INC-7"],
    ["Protocolo 20311", "20311"],
    ["Meu Ticket REQ-4 sumiu", "REQ-4"],
    // Outros marcadores e conectores são pulados.
    ["o chamado de número INC-8", "INC-8"],
    ["o chamado é o INC-9", "INC-9"],
    ["chamado nº INC-10", "INC-10"],
    ["chamado da INC-11", "INC-11"],
  ])("%s → %s", (message, expected) => {
    expect(ticketReferenceCandidates(message)).toStrictEqual([expected]);
    expect(isTicketReferenceConfirmed(expected, message)).toBe(true);
  });

  it("sem transformação: pontuação interna fica e a fronteira separa INC-1 de INC-12 e de INC-1-2", () => {
    expect(isTicketReferenceConfirmed("INC-1", "chamado INC-12")).toBe(false);
    expect(isTicketReferenceConfirmed("INC-1", "chamado INC-1-2")).toBe(false);
    expect(isTicketReferenceConfirmed("INC-1-2", "chamado INC-1-2")).toBe(true);
    // Maiúsculas, espaços e zeros não são normalizados no identificador.
    expect(isTicketReferenceConfirmed("INC-1", "chamado inc-1")).toBe(false);
    expect(isTicketReferenceConfirmed(" INC-1", "chamado INC-1")).toBe(false);
    expect(isTicketReferenceConfirmed("INC-0001", "chamado INC-1")).toBe(false);
  });

  it("um marcador ou um conector nunca é candidato; marcador no fim não tem candidato", () => {
    expect(ticketReferenceCandidates("Qual o status do chamado?")).toStrictEqual([]);
    expect(ticketReferenceCandidates("chamado do")).toStrictEqual([]);
    expect(isTicketReferenceConfirmed("chamado", "Qual o status do meu chamado?")).toBe(false);
    expect(isTicketReferenceConfirmed("do", "chamado do")).toBe(false);
  });

  it("id fora de marcador não é candidato (sem formato definido, nenhum padrão de id é procurado)", () => {
    expect(ticketReferenceCandidates("Qual o status do INC-1?")).toStrictEqual([]);
    expect(isTicketReferenceConfirmed("INC-1", "Qual o status do INC-1?")).toBe(false);
  });

  it("vários marcadores: um candidato por marcador, na ordem, sem repetição", () => {
    expect(ticketReferenceCandidates("chamado INC-1 e chamado INC-2 e chamado INC-1")).toStrictEqual(["INC-1", "INC-2"]);
  });

  it("palavra comum depois de marcador vira candidato (risco aceito: vai ao ticket-service, que nega)", () => {
    expect(isTicketReferenceConfirmed("meu", "chamado meu")).toBe(true);
    expect(isTicketReferenceConfirmed("status", "ticket status")).toBe(true);
  });
});

describe("forma (b): a mensagem é um único token", () => {
  it.each([
    ["INC-2", "INC-2"],
    ["  INC-2.  ", "INC-2"],
    ["(INC-2)", "INC-2"],
  ])("%j → %s", (message, expected) => {
    expect(ticketReferenceCandidates(message)).toStrictEqual([expected]);
  });

  it("marcador ou conector isolado é recusado", () => {
    for (const word of ["chamado", "Chamado.", "ticket", "número", "de", "do", "da", "o", "a", "é"]) {
      expect(ticketReferenceCandidates(word)).toStrictEqual([]);
      expect(isTicketReferenceConfirmed(word.replace(/\.$/, ""), word)).toBe(false);
    }
  });

  it("palavra comum isolada passa (risco aceito: 'meu' e 'status' vão ao ticket-service, que nega)", () => {
    expect(isTicketReferenceConfirmed("meu", "meu")).toBe(true);
    expect(isTicketReferenceConfirmed("status", "status?")).toBe(true);
    // O identificador não é normalizado: "Status" na mensagem não confirma "status".
    expect(isTicketReferenceConfirmed("status", "Status?")).toBe(false);
  });

  it("mensagem com mais de um token não usa a forma (b); vazia não tem candidato", () => {
    expect(ticketReferenceCandidates("INC-2 por favor")).toStrictEqual([]);
    expect(ticketReferenceCandidates("   ")).toStrictEqual([]);
    expect(ticketReferenceCandidates("?!")).toStrictEqual([]);
  });
});
