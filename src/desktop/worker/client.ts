import { utilityProcess, type UtilityProcess } from "electron";
import type { McpCredential } from "../../shared/desktop.js";
import type { WorkerCredentialReply, WorkerCredentialRequest, WorkerEvent, WorkerMethods, WorkerReply } from "./messages.js";

type Pending = {
  complete: (reply: WorkerReply) => void;
  fail: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export function createWorkerClient(
  entry: string,
  dataDir: string,
  publish: (message: WorkerEvent) => void,
  openCredential: (request: WorkerCredentialRequest) => Promise<McpCredential>,
  restoreOwner?: () => Promise<string | null>,
) {
  let child: UtilityProcess | undefined;
  let nextId = 0;
  let closed = false;
  let closing = false;
  let recovering = false;
  const observed = new Map<string, Extract<WorkerEvent, { type: "run.event" }>>();
  const pending = new Map<number, Pending>();

  function stop(message: string) {
    const current = child;
    child = undefined;
    current?.kill();
    for (const job of pending.values()) {
      clearTimeout(job.timer);
      job.fail(new Error(message));
    }
    pending.clear();
  }

  function forward(message: Extract<WorkerEvent, { type: "run.event" }>) {
    if (message.record.event.type === "run.finished") observed.delete(message.record.runId);
    else observed.set(message.record.runId, message);
    publish(message);
  }

  function disconnected() {
    const interrupted = [...observed.values()];
    observed.clear();
    stop("Процесс агента остановился. Попробуйте ещё раз.");
    if (closing || closed) return;
    if (restoreOwner && !recovering) {
      recovering = true;
      void restoreOwner().then(ownerId => {
        if (ownerId && !closing && !closed) return request("activateOwner", { ownerId });
      }).catch(() => undefined);
    }
    for (const { ownerId, record } of interrupted) {
      // The replacement worker finalizes interrupted runs from the committed SQLite journal.
      void request("runEvents", { ownerId, runId: record.runId, after: record.seq }).then((records) => {
        for (const recovered of records) forward({ type: "run.event", ownerId, record: recovered });
      }).catch(() => undefined);
    }
  }

  function start() {
    const env = { ...process.env };
    for (const variable of ["LANGCHAIN_TRACING", "LANGCHAIN_TRACING_V2", "LANGCHAIN_VERBOSE", "LANGSMITH_TRACING", "LANGSMITH_TRACING_V2"]) {
      delete env[variable];
    }
    const next = utilityProcess.fork(entry, [dataDir], { env, serviceName: "Orbit Agent", stdio: "ignore" });
    child = next;
    next.on("message", (reply: WorkerReply | WorkerEvent | WorkerCredentialRequest) => {
      if (child !== next) return;
      if ("type" in reply) {
        if (reply.type === "run.event") forward(reply);
        else if (reply.type === "portfolio.refresh") publish(reply);
        else {
          void openCredential(reply).catch(() => null).then((value) => {
            if (child !== next) return;
            try {
              next.postMessage({ type: "mcp.credential.opened", id: reply.id, value } satisfies WorkerCredentialReply);
            } catch {
              disconnected();
            }
          });
        }
        return;
      }
      const job = pending.get(reply.id);
      if (!job) return;
      recovering = false;
      pending.delete(reply.id);
      clearTimeout(job.timer);
      job.complete(reply);
    });
    next.on("exit", () => {
      if (child === next) disconnected();
    });
    return next;
  }

  function request<K extends keyof WorkerMethods>(
    method: K, input: WorkerMethods[K]["input"],
  ): Promise<WorkerMethods[K]["output"]> {
    if (closed) return Promise.reject(new Error("Приложение завершает работу."));
    return new Promise((resolve, reject) => {
      const current = child ?? start();
      const id = ++nextId;
      const timer = setTimeout(() => {
        if (pending.delete(id)) reject(new Error("Процесс агента не ответил вовремя. Попробуйте ещё раз."));
      }, method === "probeAgent" ? 125_000 : method === "shutdown" ? 2500 : 35_000);
      pending.set(id, {
        timer,
        complete: (reply) => {
          if (reply.ok) resolve(reply.value as WorkerMethods[K]["output"]);
          else reject(new Error(reply.error));
        },
        fail: reject,
      });
      try {
        current.postMessage({ id, method, input });
      } catch {
        disconnected();
      }
    });
  }

  return {
    request,
    async close() {
      closing = true;
      if (child && !closed) await request("shutdown", null).catch(() => undefined);
      closed = true;
      stop("Приложение завершает работу.");
    },
  };
}
