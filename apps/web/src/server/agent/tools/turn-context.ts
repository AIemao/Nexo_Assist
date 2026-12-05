import { RequestContext } from "@mastra/core/request-context";
import type { ConversationText } from "../../knowledge/operating-system";
import { errorTypeOf, type ErrorLogContext, type ErrorLogger } from "../../observability/error-log";
import type { EmployeeActor } from "../../ticket-service/client";
import type { TechnicalReason, ToolExecutionRecorder, ToolExecutionStatus } from "../tool-executions";

// Contexto do turno para as tools, montado pelo código e entregue pelo RequestContext do Mastra (o
// mecanismo de contexto de execução das tools). Nunca vem dos argumentos do modelo: o ator é o da
// sessão e as mensagens são as persistidas da conversa.
export interface TurnToolContext {
  actor: EmployeeActor;
  messages: readonly ConversationText[];
  // Texto persistido da mensagem atual do funcionário: única fonte da confirmação do chamado pedido
  // na viewMyTicket (F8a-1).
  currentEmployeeText: string;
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

// Captura do T6 (decisão do autor, 2026-11-29), só para as três tools de leitura: uma exceção inesperada
// vira { available: false }, com o registro só de evento, context e errorType.
export interface ReadToolCapture {
  logContext: Extract<ErrorLogContext, "knowledge" | "tickets">;
  logError: ErrorLogger;
}

export const READ_UNAVAILABLE = Object.freeze({ available: false } as const);

// Envoltório do execute das tools do produto: marca a entrada e guarda o outcome por toolCallId (o
// registro de toolExecutions usa os dois). Ao modelo vai só o result.
export async function runTool<
  O extends { status: ToolExecutionStatus; result: unknown; reason?: TechnicalReason; unverified?: true; rejectedByApplicability?: readonly string[] },
>(
  context: unknown,
  run: (turn: TurnToolContext) => Promise<O> | O,
  capture?: ReadToolCapture,
): Promise<O["result"] | typeof READ_UNAVAILABLE> {
  // Fora da captura: contexto do turno e toolCallId ausentes são erro de programação.
  const shape = (context ?? {}) as ExecuteContextShape;
  const turn = shape.requestContext?.get(TURN_CONTEXT_KEY) as TurnToolContext | undefined;
  const toolCallId = shape.agent?.toolCallId;
  if (turn === undefined || toolCallId === undefined) throw new TurnContextMissingError();
  turn.recorder.executeEntered(toolCallId);
  let outcome: O;
  if (capture === undefined) {
    outcome = await run(turn);
  } else {
    try {
      outcome = await run(turn);
    } catch (error) {
      // Nunca a mensagem, o stack, os argumentos, a consulta, o employeeId nem o ticketId. Se o próprio
      // registro lançar, nada escapa para o Mastra.
      try {
        capture.logError({ context: capture.logContext, errorType: errorTypeOf(error) });
      } catch {
        // O resultado continua { available: false }.
      }
      turn.recorder.executeOutcome(toolCallId, { status: "FAILED", detail: "EXECUTE_EXCEPTION" });
      return READ_UNAVAILABLE;
    }
  }
  turn.recorder.executeOutcome(
    toolCallId,
    outcome.status === "FAILED"
      ? { status: "FAILED", detail: "OUTCOME_FAILED", ...(outcome.reason === undefined ? {} : { technicalReason: outcome.reason }) }
      : {
          status: outcome.status,
          ...(outcome.unverified === true ? { unverified: true as const } : {}),
          ...(outcome.rejectedByApplicability === undefined ? {} : { rejectedByApplicability: outcome.rejectedByApplicability }),
        },
  );
  return outcome.result;
}
