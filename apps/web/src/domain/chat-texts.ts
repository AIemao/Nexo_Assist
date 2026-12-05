// Textos da interface do chat (F8b; decisões do autor, 2026-12-05). Não são textos do servidor: os
// { message } das rotas aparecem como vieram. Não ganham versão própria (não entram no que a F9 mede) e
// ficam reunidos aqui para o Bloco 6 aplicar o visual final. Módulo puro, usado também no cliente.
import type { MessageAuthorType } from "./conversation";

export const CHAT_TEXTS = Object.freeze({
  messagesLabel: "Mensagens da conversa",
  messageFieldLabel: "Mensagem",
  send: "Enviar",
  pending: "Enviando…",
  processing: "Processando sua mensagem…",
  // Falha de rede no envio: o único caso sem { message } do servidor.
  networkSend: "Não foi possível enviar agora. Verifique a conexão.",
  // Resposta que o cliente não consegue ler (corpo fora do contrato ou status inesperado).
  unconfirmedSend: "Não foi possível confirmar o envio agora.",
  // Segunda linha do aviso de um resultado incerto (409, 500, 503 ou falha de rede).
  reconcile: "Confira no histórico se a mensagem foi registrada antes de enviar de novo.",
  historyLoadFailed: "Não foi possível carregar o histórico agora.",
  historyUpdateFailed: "Não foi possível atualizar o histórico. Sua mensagem ainda não foi confirmada.",
  selectorLoading: "Carregando a lista de chamados…",
  selectorEmpty: "Nenhum chamado desta lista está disponível agora.",
  selectorNetwork: "Não foi possível carregar a lista agora. Verifique a conexão.",
  selectorUnreadable: "Não foi possível carregar a lista agora.",
  overdue: "prazo vencido",
});

export const AUTHOR_LABELS = {
  EMPLOYEE: "Você",
  AGENT: "Assistente",
  ANALYST: "Analista",
  SYSTEM: "Sistema",
} as const satisfies Record<MessageAuthorType, string>;

export const ticketReferenceText = (ticketId: string): string => `Chamado ${ticketId}`;
export const elapsedText = (seconds: number): string => `${seconds} s`;
