import { Agent } from "@mastra/core/agent";
import { noopLogger } from "@mastra/core/logger";
import { SYSTEM_PROMPT } from "./baseline/v4/prompt";
import { createModel } from "./model";
import type { AgentTools } from "./tools";

// Dois Agents, como na V4 (ADR-009, integração D1; tag spike-adr-009, v4/src/run.ts:191-192): o da
// fase 1, com as tools, e o da fase 2, sem tools. Os dois com o prompt de sistema da V4 (PROMPT_VERSION
// spike-adr009-prompt-v4) e o mesmo modelo. Construir não faz requisição ao Ollama.
//
// PW-19 (ADR-009, nota de 2026-11-29): errorProcessorDefaults false desliga os processadores de erro
// padrão do Mastra, entre eles o StreamErrorRetryProcessor, que repetia a requisição duas vezes, com
// 3 s entre elas, mesmo com maxRetries 0 (dist/agent-DtdQ6un6.js:2308-2372). Os outros três
// (ProviderHistoryCompat, PrefillErrorHandler e UnsupportedFileHandler) não afetam estas requisições:
// corpo do C1 idêntico com a opção (agent-turn.test.ts).
//
// Logger do Mastra silenciado por Agent (o logger padrão escreve a mensagem e o stack do provider no
// console). O console.error direto do Mastra para argumentos malformados, só com toolCallId, toolName e
// inputLength, continua (dist/stream-K0J1Br5S.js:821); o console global não é tocado.
export interface PhaseAgents {
  phase1: Agent;
  phase2: Agent;
}

export function createPhaseAgents(ollamaBaseUrl: string, tools: AgentTools): PhaseAgents {
  const model = createModel(ollamaBaseUrl);
  const phase1 = new Agent({ id: "nexo-assist-fase1", name: "nexo-assist-fase1", instructions: SYSTEM_PROMPT, model, tools, errorProcessorDefaults: false });
  const phase2 = new Agent({ id: "nexo-assist-fase2", name: "nexo-assist-fase2", instructions: SYSTEM_PROMPT, model, errorProcessorDefaults: false });
  phase1.__setLogger(noopLogger);
  phase2.__setLogger(noopLogger);
  return { phase1, phase2 };
}
