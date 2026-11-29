import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";

// Ollama falso para os testes do web (decisão do autor, 2026-11-27, opção A): servidor HTTP local em
// 127.0.0.1, porta 0. O provider compatível com OpenAI empacotado no @mastra/core não aceita fetch
// injetado (OpenAICompatibleConfig sem fetch; o roteador não repassa fetch; o postToApi cai no
// globalThis.fetch), então a interceptação é na rede local, pelo caminho real até
// /v1/chat/completions. O globalThis.fetch não é tocado.
//
// Registra método, caminho, cabeçalhos e corpo completo de cada requisição, em ordem. Responde por
// roteiro, no formato pedido: SSE se o corpo pedir stream, JSON se não.

export type ToolCallSpec = [id: string, name: string, args: unknown];

// Uma resposta do modelo roteirizada: tool calls (finish_reason tool_calls) ou texto (stop).
export type ModelReply = { kind: "tool_calls"; calls: ToolCallSpec[]; content?: string | null } | { kind: "text"; text: string };

// Roteiro de uma requisição: resposta do modelo, erro HTTP do provider (F7b) ou resposta atrasada
// (F7b: cancelamento pelo sinal antes da resposta).
export type ScriptedReply = ModelReply | { kind: "http_error"; status: number } | { kind: "delayed"; ms: number; reply: ModelReply };

export interface SeenModelRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  rawBody: string;
  body: Record<string, unknown>;
  // Corpo exato da resposta enviada pelo falso (F7b: arguments roteirizados como texto bruto).
  rawResponse: string;
}

export interface FakeOllama {
  // Base URL do endpoint compatível com OpenAI (termina em /v1), para a fábrica do modelo.
  baseUrl: string;
  requests: SeenModelRequest[];
  script(replies: ScriptedReply[]): void;
  close(): Promise<void>;
}

export const toolCalls = (...calls: ToolCallSpec[]): ModelReply => ({
  kind: "tool_calls",
  calls,
});
export const text = (value: string): ModelReply => ({
  kind: "text",
  text: value,
});

const USAGE = { prompt_tokens: 900, completion_tokens: 20, total_tokens: 920 };

function completionJson(reply: ModelReply) {
  const message =
    reply.kind === "text"
      ? { role: "assistant", content: reply.text }
      : {
          role: "assistant",
          content: reply.content ?? null,
          tool_calls: reply.calls.map(([id, name, args]) => ({
            id,
            type: "function",
            function: {
              name,
              arguments: typeof args === "string" ? args : JSON.stringify(args),
            },
          })),
        };
  return {
    id: "chatcmpl-falso",
    object: "chat.completion",
    created: 1_700_000_000,
    model: "falso",
    choices: [
      {
        index: 0,
        message,
        finish_reason: reply.kind === "text" ? "stop" : "tool_calls",
      },
    ],
    usage: USAGE,
  };
}

// SSE no formato chat.completion.chunk, encerrado com data: [DONE].
function completionSse(reply: ModelReply): string {
  const chunk = (delta: unknown, finish: string | null, usage?: unknown) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-falso",
      object: "chat.completion.chunk",
      created: 1_700_000_000,
      model: "falso",
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(usage === undefined ? {} : { usage }),
    })}\n\n`;
  const parts: string[] = [chunk({ role: "assistant" }, null)];
  if (reply.kind === "text") {
    parts.push(chunk({ content: reply.text }, null));
    parts.push(chunk({}, "stop", USAGE));
  } else {
    reply.calls.forEach(([id, name, args], index) => {
      parts.push(
        chunk(
          {
            tool_calls: [
              {
                index,
                id,
                type: "function",
                function: {
                  name,
                  arguments: typeof args === "string" ? args : JSON.stringify(args),
                },
              },
            ],
          },
          null,
        ),
      );
    });
    parts.push(chunk({}, "tool_calls", USAGE));
  }
  parts.push("data: [DONE]\n\n");
  return parts.join("");
}

export async function startFakeOllama(): Promise<FakeOllama> {
  let replies: ScriptedReply[] = [];
  const requests: SeenModelRequest[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(rawBody);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
      } catch {
        body = {};
      }
      const scripted = replies[requests.length] ?? text("FORA DO ROTEIRO");
      const stream = body["stream"] === true;
      if (scripted.kind === "http_error") {
        const rawResponse = JSON.stringify({ error: { message: "erro roteirizado do Ollama falso" } });
        requests.push({ method: req.method ?? "", path: req.url ?? "", headers: req.headers, rawBody, body, rawResponse });
        res.writeHead(scripted.status, { "content-type": "application/json" });
        res.end(rawResponse);
        return;
      }
      const reply = scripted.kind === "delayed" ? scripted.reply : scripted;
      const delayMs = scripted.kind === "delayed" ? scripted.ms : 0;
      const rawResponse = stream ? completionSse(reply) : JSON.stringify(completionJson(reply));
      requests.push({
        method: req.method ?? "",
        path: req.url ?? "",
        headers: req.headers,
        rawBody,
        body,
        rawResponse,
      });
      if (delayMs > 0) {
        // Resposta atrasada (só JSON): o sinal do teste cancela antes; a conexão é fechada no close.
        setTimeout(() => {
          if (res.destroyed) return;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(rawResponse);
        }, delayMs);
        return;
      }
      if (stream) {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
      } else {
        res.writeHead(200, { "content-type": "application/json" });
      }
      res.end(rawResponse);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    script(next) {
      replies = next;
      requests.length = 0;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
