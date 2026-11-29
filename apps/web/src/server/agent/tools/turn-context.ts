import { RequestContext } from "@mastra/core/request-context";
import type { ConversationText } from "../../knowledge/operating-system";
import type { EmployeeActor } from "../../ticket-service/client";
import type { ToolExecutionRecorder, ToolExecutionStatus } from "../tool-executions";

// Contexto do turno para as tools, montado pelo código e entregue pelo RequestContext do Mastra (o
// mecanismo de contexto de execução das tools). Nunca vem dos argumentos do modelo: o ator é o da
// sessão e as mensagens são as persistidas da conversa.
export interface TurnToolContext {
  actor: EmployeeActor;
  messages: readonly ConversationText[];
  recorder: ToolExecutionRecorder;
}

const TURN_CONTEXT_KEY = "nexoTurn";

export function createTurnRequestContext(turn: TurnToolContext): RequestContext {
  const requestContext = new RequestContext();
  requestContext.set(TURN_CONTEXT_KEY, turn);
  return requestContext;
}

// Uso fora de um turno montado pelo código: erro de programação, não falha de leitura.
export class TurnContextMissingError extends Error {
  constructor() {
    super("tool chamada sem o contexto do turno");
    this.name = "TurnContextMissingError";
  }
}

interface ExecuteContextShape {
  requestContext?: { get(key: string): unknown };
  agent?: { toolCallId?: string };
}

// Envoltório do execute das tools do produto: marca a entrada e guarda o outcome por toolCallId (o
// registro de toolExecutions usa os dois). Ao modelo vai só o result.
export async function runTool<O extends { status: ToolExecutionStatus; result: unknown }>(
  context: unknown,
  run: (turn: TurnToolContext) => Promise<O> | O,
): Promise<O["result"]> {
  const shape = (context ?? {}) as ExecuteContextShape;
  const turn = shape.requestContext?.get(TURN_CONTEXT_KEY) as TurnToolContext | undefined;
  const toolCallId = shape.agent?.toolCallId;
  if (turn === undefined || toolCallId === undefined) throw new TurnContextMissingError();
  turn.recorder.executeEntered(toolCallId);
  const outcome = await run(turn);
  turn.recorder.executeOutcome(toolCallId, outcome.status);
  return outcome.result;
}
