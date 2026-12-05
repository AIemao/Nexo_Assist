import { z } from "zod";
import type { Conversation, Message, MessageAttachment } from "../../domain/conversation";
import type { TurnInput, TurnOutcome } from "../agent/turn";
import { readBodyText } from "../http/body";
import { errorTypeOf, type ErrorLogger } from "../observability/error-log";
import type { DecisionRecord } from "../persistence/decision-record-repository";
import { isMessagePositionConflict, isUniqueViolation } from "../persistence/prisma-errors";
import { DatabaseUnavailableError, type UnitOfWork } from "../persistence/unit-of-work";
import type { Clock, IdGenerator } from "../runtime";
import { readSessionCookie } from "../session/cookie";
import { findValidSession } from "../session/session-service";
import { startEmployeeTurn } from "./conversation-service";
import type { InFlightTurns } from "./in-flight";
import { decidePolicy } from "./policy";
import { POLICY_TEXTS } from "./policy-texts";
import { buildTurnInput } from "./turn-history";

// POST /api/messages (F7c; ADR-013, nota de 2026-11-30): o turno do funcionário de ponta a ponta até a
// decisão. Passos:
// 1. sessão pelo cookie (401);
// 2. corpo com teto em bytes (413), UTF-8, JSON, { content } estrito, sem anexos, não vazio e até 4000
//    code points (400);
// 3. turno em andamento para o funcionário (409), antes de gravar;
// 4. UoW 1: obter ou criar a conversa e anexar a mensagem do funcionário, na mesma transação, com nova
//    tentativa da UoW inteira só em P2002; conversa que não está AI_ACTIVE → 409 (invariante 14);
// 5. leitura do histórico numa UoW própria (só leitura);
// 6. turno da F7b, sem nenhuma escrita, com o sinal da requisição (TURN_CANCELLED);
// 7. UoW 2, numa tentativa: id do DecisionRecord, política (F8a-1, função pura), DecisionRecord, mensagem
//    do agent com os anexos, associação e VIEWED do anexo TICKET (F8a-2) e o contexto da conversa (updateMany só em AI_ACTIVE; sem a conversa
//    esperada, nada é gravado e a resposta é 409). No turno com falha, só a mensagem do agent com texto
//    fixo, sem tocar a Conversation. A UoW 2 roda sem o sinal da requisição. Numa nova tentativa (P2002),
//    id, política, anexos e mensagem são recalculados do zero.
// Nenhuma nova tentativa em P1008 ou SQLITE_BUSY: falha limpa (500). Conexão marcada como indisponível:
// 503. As respostas de erro levam só { message }.

export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_CONTENT_CODE_POINTS = 4000;
const MAX_UNIQUE_ATTEMPTS = 3;

export const MESSAGE_ROUTE_MESSAGES = Object.freeze({
  unauthenticated: "Sessão inválida. Entre de novo.",
  tooLarge: "Mensagem grande demais.",
  invalidBody: "Envie a mensagem no campo content.",
  empty: "A mensagem está vazia.",
  tooLong: `A mensagem passa de ${MAX_CONTENT_CODE_POINTS} caracteres.`,
  attachments: "anexos ainda não são suportados",
  turnInProgress: "Ainda estou respondendo a mensagem anterior.",
  notActive: "Esta conversa não está com o assistente.",
  // UoW 2 (F8a-1): a conversa deixou de estar AI_ACTIVE durante o turno.
  conversationChanged: "Esta conversa não está mais com o assistente.",
  cancelled: "A requisição foi cancelada.",
  internal: "Erro interno. Tente de novo mais tarde.",
  unavailable: "Serviço indisponível no momento. Tente de novo mais tarde.",
});

export interface PostMessageDeps {
  unitOfWork: UnitOfWork;
  clock: Clock;
  ids: IdGenerator;
  logError: ErrorLogger;
  inFlight: InFlightTurns;
  runTurn(input: TurnInput): Promise<TurnOutcome>;
}

export interface PostMessageResponse {
  conversationId: string;
  employeeMessage: { id: string; createdAt: string };
  // F8a-1: sempre presente ([] quando não há); só referências, nenhum dado do chamado.
  agentMessage: { id: string; content: string; createdAt: string; attachments: MessageAttachment[] };
}

// A conversa não estava em AI_ACTIVE na atualização condicional da UoW 2: a transação é desfeita.
export class ConversationChangedError extends Error {
  constructor() {
    super("a conversa não está mais em AI_ACTIVE");
    this.name = "ConversationChangedError";
  }
}

const json = (status: number, body: unknown): Response => Response.json(body, { status });
const error = (status: number, message: string): Response => json(status, { message });

const bodySchema = z.strictObject({ content: z.string() });

type BodyResult = { ok: true; content: string } | { ok: false; response: Response };

async function readMessageBody(request: Request): Promise<BodyResult> {
  let read;
  try {
    read = await readBodyText(request, MAX_BODY_BYTES);
  } catch {
    // Corpo interrompido (por exemplo, o cliente desconectou no meio do envio).
    return { ok: false, response: error(400, MESSAGE_ROUTE_MESSAGES.invalidBody) };
  }
  if (read.kind === "too_large") return { ok: false, response: error(413, MESSAGE_ROUTE_MESSAGES.tooLarge) };
  if (read.kind === "invalid_utf8") return { ok: false, response: error(400, MESSAGE_ROUTE_MESSAGES.invalidBody) };
  let raw: unknown;
  try {
    raw = JSON.parse(read.text);
  } catch {
    return { ok: false, response: error(400, MESSAGE_ROUTE_MESSAGES.invalidBody) };
  }
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw) && "attachments" in raw) {
    return { ok: false, response: error(400, MESSAGE_ROUTE_MESSAGES.attachments) };
  }
  const body = bodySchema.safeParse(raw);
  if (!body.success) return { ok: false, response: error(400, MESSAGE_ROUTE_MESSAGES.invalidBody) };
  // O vazio é testado com trim(); o texto gravado é o original, sem normalização.
  if (body.data.content.trim() === "") return { ok: false, response: error(400, MESSAGE_ROUTE_MESSAGES.empty) };
  if (Array.from(body.data.content).length > MAX_CONTENT_CODE_POINTS) return { ok: false, response: error(400, MESSAGE_ROUTE_MESSAGES.tooLong) };
  return { ok: true, content: body.data.content };
}

// Nova tentativa da Unit of Work inteira, até MAX_UNIQUE_ATTEMPTS, só quando o classificador aceita o
// erro (a nova tentativa relê o estado e só começa depois do rollback completo da anterior). UoW 1: todo
// P2002 (F7c). UoW 2: só o P2002 de posição da mensagem (F8a-2); P2002 em ConversationTicket,
// ConversationTicketInteraction, DecisionRecord ou Message.decisionRecordId é defeito, e metadados
// ausentes ou desconhecidos não justificam nova tentativa: 500 e registro.
async function withRetry<T>(run: () => Promise<T>, retryable: (failure: unknown) => boolean): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (failure) {
      if (!retryable(failure) || attempt >= MAX_UNIQUE_ATTEMPTS) throw failure;
    }
  }
}

type Step = "SESSION" | "UOW1" | "READ" | "TURN" | "UOW2";

function persistenceFailure(deps: PostMessageDeps, step: Step, failure: unknown): Response {
  const status = failure instanceof DatabaseUnavailableError ? 503 : failure instanceof ConversationChangedError ? 409 : 500;
  try {
    deps.logError({ context: "messages", errorType: errorTypeOf(failure), step, status });
  } catch {
    // O registro não muda a resposta.
  }
  return error(status, status === 503 ? MESSAGE_ROUTE_MESSAGES.unavailable : status === 409 ? MESSAGE_ROUTE_MESSAGES.conversationChanged : MESSAGE_ROUTE_MESSAGES.internal);
}

export async function handlePostMessage(request: Request, deps: PostMessageDeps): Promise<Response> {
  const token = readSessionCookie(request.headers.get("cookie"));
  let employeeId: string | undefined;
  if (token !== undefined) {
    try {
      employeeId = (await findValidSession(deps.unitOfWork, token, deps.clock))?.employeeId;
    } catch (failure) {
      return persistenceFailure(deps, "SESSION", failure);
    }
  }
  if (employeeId === undefined) return error(401, MESSAGE_ROUTE_MESSAGES.unauthenticated);

  const body = await readMessageBody(request);
  if (!body.ok) return body.response;

  const release = deps.inFlight.tryAcquire(employeeId);
  if (release === undefined) return error(409, MESSAGE_ROUTE_MESSAGES.turnInProgress);
  try {
    return await runMessageTurn(request, deps, employeeId, body.content);
  } finally {
    release();
  }
}

async function runMessageTurn(request: Request, deps: PostMessageDeps, employeeId: string, content: string): Promise<Response> {
  // UoW 1.
  let conversation: Conversation;
  let employeeMessage: Message;
  try {
    const started = await withRetry(
      () => deps.unitOfWork.execute((repos) => startEmployeeTurn(repos, { ownerEmployeeId: employeeId, content }, { clock: deps.clock, ids: deps.ids })),
      isUniqueViolation,
    );
    if (started.kind === "NOT_AI_ACTIVE") return error(409, MESSAGE_ROUTE_MESSAGES.notActive);
    conversation = started.conversation;
    employeeMessage = started.message;
  } catch (failure) {
    return persistenceFailure(deps, "UOW1", failure);
  }

  // Leitura do histórico (só leitura).
  let turnInput: ReturnType<typeof buildTurnInput>;
  try {
    turnInput = await deps.unitOfWork.execute(async ({ messages, decisionRecords }) => {
      const all = await messages.listByConversation(conversation.id);
      const ids = all.flatMap((message) => (message.decisionRecordId === undefined ? [] : [message.decisionRecordId]));
      const records = await decisionRecords.findByIds(ids);
      return buildTurnInput(all, new Map(records.map((record) => [record.id, record])));
    });
  } catch (failure) {
    return persistenceFailure(deps, "READ", failure);
  }

  // Turno da F7b: nenhuma escrita; o sinal da requisição cancela só enquanto ele roda.
  let outcome: TurnOutcome;
  try {
    outcome = await deps.runTurn({
      ...turnInput,
      actor: { employeeId },
      interactionContext: conversation.interactionContext,
      signal: request.signal,
    });
  } catch (failure) {
    return persistenceFailure(deps, "TURN", failure);
  }
  if (outcome.kind === "FAILED" && outcome.failure.class === "TURN_CANCELLED") {
    // Nada na UoW 2: a mensagem do funcionário fica abandonada. O cliente já desconectou; o status 499
    // não chega a ele.
    return error(499, MESSAGE_ROUTE_MESSAGES.cancelled);
  }

  // UoW 2, sem o sinal da requisição. Instante único do turno (F8a-2): calculado uma vez, antes das
  // tentativas, e reaproveitado no createdAt do DecisionRecord e da mensagem, no linkedAt e no
  // occurredAt do VIEWED. Ids, política, anexos e registros são recalculados em cada tentativa.
  const createdAt = deps.clock.now().toISOString();
  let agentMessage: Message;
  try {
    agentMessage = await withRetry(
      () =>
      deps.unitOfWork.execute(async ({ conversations, messages, decisionRecords, conversationTickets }) => {
        if (outcome.kind === "FAILED") {
          return messages.append({ id: deps.ids.generate(), conversationId: conversation.id, author: { type: "AGENT" }, content: POLICY_TEXTS.FALHA, attachments: [], createdAt });
        }
        const decisionRecordId = deps.ids.generate();
        const decision = decidePolicy({ turn: outcome, currentEmployeeText: content, context: conversation.interactionContext, decisionRecordId });
        const record: DecisionRecord = {
          id: decisionRecordId,
          conversationId: conversation.id,
          interpretation: outcome.interpretation,
          policy: decision.policy,
          evidence: decision.evidence,
          toolExecutions: outcome.toolExecutions,
          createdAt,
        };
        await decisionRecords.create(record);
        const message = await messages.append({
          id: deps.ids.generate(),
          conversationId: conversation.id,
          author: { type: "AGENT" },
          content: decision.text,
          decisionRecordId: record.id,
          attachments: decision.attachments,
          createdAt,
        });
        // VIEWED (PW-13; F8a-2): só para os anexos TICKET da mensagem gravada, nunca pelo texto; no
        // Bloco 4, no máximo um. O repositório confere a cadeia até o dono da conversa.
        for (const attachment of message.attachments) {
          if (attachment.kind !== "TICKET") continue;
          await conversationTickets.recordInteraction({
            id: deps.ids.generate(),
            conversationId: conversation.id,
            ticketId: attachment.refId,
            type: "VIEWED",
            decisionRecordId: record.id,
            occurredAt: createdAt,
            ownerEmployeeId: employeeId,
          });
        }
        // D12: o contexto só muda com a conversa em AI_ACTIVE; senão, a UoW inteira é desfeita.
        if ((await conversations.updateInteractionContextIfActive(conversation.id, decision.nextContext, createdAt)) !== 1) throw new ConversationChangedError();
        return message;
      }),
      isMessagePositionConflict,
    );
  } catch (failure) {
    return persistenceFailure(deps, "UOW2", failure);
  }

  const response: PostMessageResponse = {
    conversationId: conversation.id,
    employeeMessage: { id: employeeMessage.id, createdAt: employeeMessage.createdAt },
    agentMessage: { id: agentMessage.id, content: agentMessage.content, createdAt: agentMessage.createdAt, attachments: agentMessage.attachments },
  };
  return json(200, response);
}
