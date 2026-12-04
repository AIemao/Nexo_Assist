import type { Message } from "../../domain/conversation";
import type { HistoryTurn } from "../agent/phases";
import type { ConversationText } from "../knowledge/operating-system";
import type { DecisionRecord } from "../persistence/decision-record-repository";

// Montagem da entrada do turno da F7b a partir das mensagens persistidas (F7c). É aqui que a interface e
// o modelo se separam: a interface lê todas as mensagens; o modelo recebe só os turnos válidos.
//
// O par de um turno é identificado pela posição, pelo autor e pelo decisionRecordId, sem depender de
// texto (as posições são contínuas por conversa: MAX + 1, sem exclusão):
// - funcionário em p e agent em p + 1 com decisionRecordId: turno concluído, vai ao modelo (formato
//   H1–H4: o texto gravado do agent e os toolExecutions do DecisionRecord);
// - funcionário em p e agent em p + 1 sem decisionRecordId: turno com falha (PW-21, limitação do Bloco
//   4), fora do modelo;
// - funcionário sem agent depois: mensagem abandonada (falha da UoW 2, cancelamento ou reinício do
//   processo), fora do modelo. Não há reprocessamento.
// A mensagem atual (a última, do funcionário) vai só como input: chega ao modelo uma única vez.
// persistedMessages leva todas as mensagens, inclusive a atual, as de turnos com falha e as abandonadas
// (sistema operacional da busca e da SD-INTERP-002, PW-5).

export class TurnHistoryError extends Error {
  constructor(reason: string) {
    super(`histórico do turno inválido: ${reason}`);
    this.name = "TurnHistoryError";
  }
}

export interface TurnHistoryInput {
  history: HistoryTurn[];
  input: string;
  persistedMessages: ConversationText[];
}

export function buildTurnInput(messages: readonly Message[], decisionRecords: ReadonlyMap<string, DecisionRecord>): TurnHistoryInput {
  const current = messages.at(-1);
  if (current === undefined || current.author.type !== "EMPLOYEE") throw new TurnHistoryError("a última mensagem não é do funcionário");
  const history: HistoryTurn[] = [];
  const previous = messages.slice(0, -1);
  for (let index = 0; index < previous.length; index++) {
    const employee = previous[index];
    const agent = previous[index + 1];
    if (employee?.author.type !== "EMPLOYEE" || agent?.author.type !== "AGENT") continue;
    index++;
    if (agent.decisionRecordId === undefined) continue;
    const record = decisionRecords.get(agent.decisionRecordId);
    if (record === undefined) throw new TurnHistoryError("DecisionRecord da mensagem do agent não encontrado");
    history.push({ role: "user", content: employee.content });
    history.push({ role: "assistant", content: agent.content, toolExecutions: record.toolExecutions });
  }
  return {
    history,
    input: current.content,
    persistedMessages: messages.map((message) => ({ authorType: message.author.type, content: message.content })),
  };
}
