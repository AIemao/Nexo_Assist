// Versão do contrato do agent (W8.3): identifica a superfície própria do produto (extensões fora da
// linha de base, como a viewMyTicket). É independente do PROMPT_VERSION, que identifica os textos da
// V4 e só muda quando eles mudarem. As duas entram no registro de cada execução.
// v2 (F7b, desvio D-8): recuperação da busca da AF D25, com a segunda fase 2 e a execução CODE no
// histórico. PROMPT_VERSION não muda.
export const AGENT_CONTRACT_VERSION = "nexo-agent-contract-v2";
