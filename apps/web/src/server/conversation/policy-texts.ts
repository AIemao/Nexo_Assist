import type { TicketStatus } from "@nexo/contracts";

// Textos ao funcionário da política do Bloco 4 (F8a-1; decisões do autor, 2026-12-04; PW-10 e AF v1.11).
// Constantes para os textos fixos e funções puras para os montados pelo código a partir de resultados
// verificados. O conjunto tem versão própria: as execuções da F9 dependem dele (W8.4, PW-20) e gravam
// POLICY_TEXTS_VERSION. Um teste congela o conteúdo (SHA-256) e a versão; qualquer mudança de texto
// exige versão nova.

export const POLICY_TEXTS_VERSION = "nexo-policy-texts-v1";

export const POLICY_TEXTS = Object.freeze({
  FALHA: "Não consegui concluir sua solicitação agora. Pode tentar de novo em instantes?",
  CONSULTA_FALHOU: "Não consegui fazer a consulta agora. Nada foi alterado. Pode tentar de novo em instantes?",
  ESCLARECER: "Não consegui entender o pedido com segurança. Pode descrever de novo o que precisa?",
  COLETA: "Não encontrei uma orientação aplicável para esse caso. Para entender melhor o impacto, o problema afeta só você, sua equipe ou toda a empresa? Ele impede você de trabalhar?",
  SEM_EFEITO: "Ainda não consigo registrar chamados nem transferir a conversa para um analista por aqui. Nada foi registrado.",
  AINDA_NAO: "Ainda não consigo fazer isso por aqui. Nada foi alterado.",
  FORA: "Posso ajudar só com assuntos de TI.",
  INDISPONIVEL: "Não encontrei esse chamado entre os seus.",
  REPETIR: "Não consultei seus chamados desta vez. Pode repetir o pedido?",
  IDENTIFICAR: "Não consegui confirmar qual chamado você quer consultar. Pode me dizer o identificador do chamado?",
  LISTA_VAZIA: "Não encontrei chamados seus.",
  COMPLEMENTO_KB: "Ainda não consigo abrir chamados por aqui.",
});

// "A", "A e B", "A, B e C".
function joinList(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} e ${items.at(-1)}`;
}

// T_ARTIGOS: títulos do resultado da busca CODE (nunca o texto do modelo).
export function articlesText(titles: readonly string[]): string {
  const quoted = titles.map((title) => `«${title}»`);
  return quoted.length === 1 ? `Encontrei na central de ajuda o artigo ${quoted[0]}.` : `Encontrei na central de ajuda os artigos ${joinList(quoted)}.`;
}

export interface ListedTicketRef {
  id: string;
  title: string;
}

// T_LISTA: todos os itens da evidence TICKET, na mesma ordem, sem limite (o que o texto apresenta é o
// que fica disponível para consulta). Sem promessa de escolha pela interface (Bloco 6).
export function ticketListText(tickets: readonly ListedTicketRef[]): string {
  const items = joinList(tickets.map((ticket) => `${ticket.id} («${ticket.title}»)`));
  return tickets.length === 1
    ? `Encontrei 1 chamado seu: ${items}. Para ver os detalhes, me diga o identificador do chamado.`
    : `Encontrei ${tickets.length} chamados seus: ${items}. Para ver os detalhes de um deles, me diga o identificador do chamado.`;
}

// Rótulos do PRD (DM §3.2, Anexo B: Aguardando analista, Aprovado e Resolvido), em minúsculas porque
// entram no meio da frase.
export const TICKET_STATUS_LABELS = {
  WAITING_ANALYST: "aguardando analista",
  APPROVED: "aprovado",
  RESOLVED: "resolvido",
} as const satisfies Record<TicketStatus, string>;

export interface ViewedTicketRef {
  id: string;
  title: string;
  status: TicketStatus;
  isOverdue: boolean | null;
}

// T_CHAMADO: só os campos do resultado verificado; com isOverdue false ou null, nada sobre prazo.
export function ticketText(ticket: ViewedTicketRef): string {
  const base = `O chamado ${ticket.id} («${ticket.title}») está ${TICKET_STATUS_LABELS[ticket.status]}.`;
  return ticket.isOverdue === true ? `${base} O prazo está vencido.` : base;
}

// Complemento B: todo ANSWER + KNOWLEDGE_ARTICLE, com ou sem recuperação, sem análise do texto base.
export const withKnowledgeComplement = (text: string): string => `${text}\n\n${POLICY_TEXTS.COMPLEMENTO_KB}`;
