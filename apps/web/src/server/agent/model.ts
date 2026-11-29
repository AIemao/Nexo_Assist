// Modelo do agent (ADR-009): qwen3:8b servido pelo Ollama, pelo model router do @mastra/core com url,
// que usa o provider compatível com OpenAI empacotado no @mastra/core (o mesmo caminho da V4; manifest
// da referência, "provider"). A base URL vem de quem chama: o readConfig (OLLAMA_BASE_URL) na produção,
// o Ollama falso nos testes. Sem fetch injetável: o provider não aceita um (ADR-009, nota de 2026-11-27).
export const MODEL_ID = "ollama/qwen3:8b";

export interface AgentModelConfig {
  id: typeof MODEL_ID;
  url: string;
}

export function createModel(baseUrl: string): AgentModelConfig {
  return { id: MODEL_ID, url: baseUrl };
}

// Parâmetros de inferência da V4 (tag spike-adr-009, src/run.ts:51): temperatura 0, seed 42, saída
// máxima 512. maxRetries 0 (PW-19): nenhuma nova tentativa dentro do Mastra. Conferidos pelo teste de
// equivalência contra os corpos da projection.json.
export const MODEL_SETTINGS = Object.freeze({ temperature: 0, seed: 42, maxOutputTokens: 512, maxRetries: 0 } as const);

// Controle de raciocínio da V4 para o Ollama (tag spike-adr-009, src/run.ts:72): reasoning_effort "none".
export function providerOptions() {
  return { ollama: { reasoningEffort: "none" } };
}
