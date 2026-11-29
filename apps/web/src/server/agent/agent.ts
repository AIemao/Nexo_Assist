import { Agent } from "@mastra/core/agent";
import { SYSTEM_PROMPT } from "./baseline/v4/prompt";
import { createModel } from "./model";
import type { AgentTools } from "./tools";

// Dois Agents, como na V4 (ADR-009, integração D1; tag spike-adr-009, v4/src/run.ts:191-192): o da
// fase 1, com as tools, e o da fase 2, sem tools. Os dois com o prompt de sistema da V4 (PROMPT_VERSION
// spike-adr009-prompt-v4) e o mesmo modelo. Construir não faz requisição ao Ollama.
export interface PhaseAgents {
  phase1: Agent;
  phase2: Agent;
}

export function createPhaseAgents(ollamaBaseUrl: string, tools: AgentTools): PhaseAgents {
  const model = createModel(ollamaBaseUrl);
  return {
    phase1: new Agent({ id: "nexo-assist-fase1", name: "nexo-assist-fase1", instructions: SYSTEM_PROMPT, model, tools }),
    phase2: new Agent({ id: "nexo-assist-fase2", name: "nexo-assist-fase2", instructions: SYSTEM_PROMPT, model }),
  };
}
