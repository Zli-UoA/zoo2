import { browserAuthState } from "./browser-auth-state";
import { authWorkerStore } from "./auth-worker-store";
import type {
  AuthWorkerRequest,
  AuthWorkerResponse,
  AuthWorkerResult,
} from "./auth-worker-protocol";

interface WorkerConnection {
  instance: SharedWorker;
  failed: AbortController;
}
let worker: WorkerConnection | null = null;

class WorkerResponseError extends Error {}

export function supportsBrowserRefresh(): boolean {
  return (
    typeof indexedDB !== "undefined" &&
    typeof indexedDB.open === "function" &&
    typeof navigator !== "undefined" &&
    typeof navigator.locks?.request === "function"
  );
}

function disconnect(connection: WorkerConnection, error: Error): void {
  connection.failed.abort(error);
  connection.instance.port.close();
  if (worker === connection) worker = null;
}

export async function requestAuthWorker(
  request: AuthWorkerRequest,
): Promise<AuthWorkerResult | null> {
  if (typeof SharedWorker !== "function") return runInPage(request);
  let connection: WorkerConnection | null = null;
  try {
    if (!worker) {
      const instance = new SharedWorker(new URL("./auth.shared-worker.ts", import.meta.url), {
        type: "module",
        name: `zoo-oidc:${import.meta.url}`,
      });
      const created = { instance, failed: new AbortController() };
      instance.addEventListener("error", (event) => {
        event.preventDefault();
        disconnect(created, new Error("auth_worker_load_failed"));
      });
      worker = created;
    }
    connection = worker;
    return await callAuthWorker(connection.instance.port, request, connection.failed.signal);
  } catch (error) {
    if (
      connection &&
      error instanceof Error &&
      ["auth_worker_timeout", "auth_worker_message_failed"].includes(error.message)
    ) {
      disconnect(connection, error);
    }
    // Workerが処理結果を返した場合は、ページから同じ操作を繰り返さない。
    if (error instanceof WorkerResponseError && request.kind === "refresh") throw error;
    return runInPage(request);
  }
}

async function runInPage(request: AuthWorkerRequest): Promise<AuthWorkerResult | null> {
  if (supportsBrowserRefresh()) {
    // 配備後に古いWorkerのURLを読めない場合も、同じロックと保存状態を使う。
    // 先に送信したWorkerがいれば、その更新結果かpendingをロック内で確認する。
    return browserAuthState.run(request);
  }
  if (request.kind === "refresh") throw new Error("auth_storage_unavailable");
  await authWorkerStore.put(request.sessionId, { binding: "", state: "ended" });
  return null;
}

export function callAuthWorker(
  port: MessagePort,
  request: AuthWorkerRequest,
  failed?: AbortSignal,
): Promise<AuthWorkerResult | null> {
  return new Promise((resolve, reject) => {
    if (failed?.aborted) {
      reject(failed.reason);
      return;
    }
    const channel = new MessageChannel();
    const finish = () => {
      clearTimeout(timeout);
      failed?.removeEventListener("abort", abort);
      channel.port1.close();
      channel.port2.close();
    };
    const abort = () => {
      finish();
      reject(failed?.reason);
    };
    const timeout = setTimeout(() => {
      finish();
      reject(new Error("auth_worker_timeout"));
    }, 30_000);
    failed?.addEventListener("abort", abort, { once: true });
    channel.port1.onmessage = ({ data }: MessageEvent<AuthWorkerResponse>) => {
      finish();
      if (data.ok) resolve(data.body);
      else reject(new WorkerResponseError(data.code));
    };
    channel.port1.onmessageerror = () => {
      finish();
      reject(new Error("auth_worker_message_failed"));
    };
    try {
      port.postMessage(request, [channel.port2]);
    } catch (error) {
      finish();
      reject(error);
    }
  });
}
