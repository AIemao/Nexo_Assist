// Registro em memória dos turnos em andamento por funcionário (inFlightByEmployee; F7c). É diferente do
// lock global da Unit of Work: o lock serializa as transações; o registro impede dois turnos
// simultâneos do mesmo funcionário (a conversa é uma só, invariante 17).
//
// Contrato operacional (decisão de escopo do Bloco 4, 2026-11-30):
// - uma única instância Node do servidor e um único processo responsável pelos turnos;
// - o registro é liberado em finally, em qualquer resultado;
// - reiniciar o processo transforma toda mensagem sem resposta em mensagem abandonada (não é
//   reprocessada); não há recuperação automática do turno interrompido;
// - não há coordenação entre instâncias.
// Quando essa limitação deixar de ser aceitável, a alternativa é um lease persistido na Conversation
// (turnLeaseId e turnLeaseExpiresAt, assumido por update condicional na UoW 1 e liberado na UoW 2).
export interface InFlightTurns {
  // Devolve a função de liberação, ou undefined se o funcionário já tem um turno em andamento.
  tryAcquire(employeeId: string): (() => void) | undefined;
}

export function createInFlightTurns(): InFlightTurns {
  const active = new Set<string>();
  return {
    tryAcquire(employeeId) {
      if (active.has(employeeId)) return undefined;
      active.add(employeeId);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        active.delete(employeeId);
      };
    },
  };
}

export const inFlightByEmployee: InFlightTurns = createInFlightTurns();
