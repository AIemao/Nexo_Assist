import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

// Controle da outra conexão (sqlite-lock-worker.cjs), numa worker_thread.
type WorkerMessage = Record<string, unknown>;

export interface SqliteWorker {
  send(command: WorkerMessage): void;
  next(): Promise<WorkerMessage>;
  stop(): Promise<void>;
}

export function startSqliteWorker(path: string, timeout = 5000): SqliteWorker {
  const worker = new Worker(fileURLToPath(new URL("./sqlite-lock-worker.cjs", import.meta.url)), { workerData: { path, timeout } });
  const queue: WorkerMessage[] = [];
  const waiters: ((message: WorkerMessage) => void)[] = [];
  worker.on("message", (message: WorkerMessage) => {
    const waiter = waiters.shift();
    if (waiter === undefined) queue.push(message);
    else waiter(message);
  });
  const next = () =>
    new Promise<WorkerMessage>((resolve) => {
      const queued = queue.shift();
      if (queued === undefined) waiters.push(resolve);
      else resolve(queued);
    });
  return {
    send: (command) => worker.postMessage(command),
    next,
    async stop() {
      worker.postMessage({ kind: "close" });
      await next();
      await worker.terminate();
    },
  };
}
