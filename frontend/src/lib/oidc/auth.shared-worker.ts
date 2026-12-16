import type { AuthWorkerRequest, AuthWorkerResponse } from "./auth-worker-protocol";
import { AuthWorkerError } from "./auth-worker-state";
import { browserAuthState } from "./browser-auth-state";

// ページの型定義と共存するため、SharedWorkerのグローバルは使用分だけ宣言する。
const scope = self as unknown as { onconnect: ((event: MessageEvent) => void) | null };
scope.onconnect = ({ ports: [port] }) => {
  port.onmessage = async (event: MessageEvent<AuthWorkerRequest>) => {
    const reply = event.ports[0];
    if (!reply) return;
    let response: AuthWorkerResponse;
    try {
      response = { ok: true, body: await browserAuthState.run(event.data) };
    } catch (error) {
      response = {
        ok: false,
        code: error instanceof AuthWorkerError ? error.code : "auth_worker_failed",
        ...(error instanceof AuthWorkerError ? { status: error.status } : {}),
      };
    }
    reply.postMessage(response);
    reply.close();
  };
  port.start();
};
