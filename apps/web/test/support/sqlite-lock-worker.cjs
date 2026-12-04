// Outra conexão com o banco de teste, numa worker_thread (como outro processo): segura locks do SQLite e
// grava mensagens sob comando (F7c). better-sqlite3 cru, sem Prisma: modela uma ferramenta ou outra
// instância abrindo o mesmo arquivo. Duas conexões Prisma na mesma thread não servem para isso: o
// better-sqlite3 é síncrono, e a espera pelo lock bloquearia a outra conexão (ADR-011, nota de
// 2026-11-30).
const { parentPort, workerData } = require("node:worker_threads");
const Database = require("better-sqlite3");

const db = new Database(workerData.path, { timeout: workerData.timeout ?? 5000 });
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

parentPort.on("message", (command) => {
  try {
    if (command.kind === "holdShared") {
      // Leitura numa transação adiada: segura SHARED no modo delete; impede o COMMIT da outra conexão.
      db.exec("BEGIN");
      db.prepare("SELECT count(*) FROM Message").get();
      parentPort.postMessage({ ack: "holding" });
      sleep(command.ms);
      db.exec("ROLLBACK");
      parentPort.postMessage({ done: true });
    } else if (command.kind === "appendLoop") {
      // Grava mensagens na conversa, cada uma num INSERT … SELECT MAX(position) + 1.
      const counts = { ok: 0, busy: 0, other: 0 };
      parentPort.postMessage({ ack: "started" });
      const insert = db.prepare(
        "INSERT INTO Message (id, conversationId, position, authorType, authorEmployeeId, content, attachments, createdAt) SELECT ?, ?, COALESCE(MAX(position), 0) + 1, 'EMPLOYEE', 'EMP-W', 'w', '[]', 0 FROM Message WHERE conversationId = ?",
      );
      for (let i = 0; i < command.rounds; i++) {
        try {
          insert.run(`w-${i}`, command.conversationId, command.conversationId);
          counts.ok++;
        } catch (error) {
          if (String(error.code).startsWith("SQLITE_BUSY")) counts.busy++;
          else counts.other++;
        }
      }
      parentPort.postMessage({ done: true, counts });
    } else if (command.kind === "close") {
      db.close();
      parentPort.postMessage({ closed: true });
    }
  } catch (error) {
    parentPort.postMessage({ error: String(error.code ?? error.message) });
  }
});
