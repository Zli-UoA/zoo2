import type { Transaction } from "@tanstack/react-db";
import { useCallback, useState, useSyncExternalStore } from "react";

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// 未確定書き込みの数と購読をスコープ（通常は channelId）ごとに持つ。楽観削除の行は
// live query から消えるため、控えの保存・消去を止める判定には「同じスコープの
// 書き込みが確定したか」が必要。runner は画面ごとに作られるので、コレクションを
// またいで参照できる購読可能な状態にする。スコープ未指定の呼び出しは undefined の
// バケットに入り、channelId スコープのメッセージ控えには影響しない。
type Scope = string | undefined;
const pendingCounts = new Map<Scope, number>();
const pendingListeners = new Map<Scope, Set<() => void>>();

function emitPending(scope: Scope): void {
  const listeners = pendingListeners.get(scope);
  if (!listeners) return;
  for (const listener of listeners) listener();
}

function subscribePending(scope: Scope, listener: () => void): () => void {
  let listeners = pendingListeners.get(scope);
  if (!listeners) {
    listeners = new Set<() => void>();
    pendingListeners.set(scope, listeners);
  }
  const target = listeners;
  target.add(listener);
  return () => {
    target.delete(listener);
    if (target.size === 0) pendingListeners.delete(scope);
  };
}

function getPendingSnapshot(scope: Scope): number {
  return pendingCounts.get(scope) ?? 0;
}

/** 指定スコープ (通常は channelId) に未確定の書き込みがあるか。React の外から判定する。 */
export function hasPendingWrites(scope?: string): boolean {
  return getPendingSnapshot(scope) > 0;
}

/** 指定スコープに未確定の書き込みがあるか。控えの保存・消去の保留に使う。 */
export function useAnyWritePending(scope?: string): boolean {
  const subscribe = useCallback(
    (listener: () => void) => subscribePending(scope, listener),
    [scope],
  );
  const getSnapshot = useCallback(() => getPendingSnapshot(scope), [scope]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot) > 0;
}

export interface WriteRunner {
  /** 表示用のメッセージ。`setError` で差し替えた文字列も含む。 */
  error: string | null;
  /** `run` の失敗原因の生オブジェクト。表示前に `localizeApiError` へ渡す。 */
  errorCause: unknown;
  /** 並行する書き込みがすべて確定するまで true。 */
  isPending: boolean;
  setError: (message: string | null) => void;
  /** 楽観更新トランザクションを確定まで待ち、失敗はエラーメッセージにまとめる。 */
  run: (action: () => Transaction | Promise<Transaction | void> | void) => Promise<void>;
}

/**
 * 画面からの書き込みをまとめて実行する。
 *
 * `collection.insert()` / `update()` / `delete()` は楽観更新の
 * `Transaction` を返す。`when("settled")` で確定まで待ち、REST 失敗や
 * `awaitTxId` のタイムアウトはロールバックとしてここで受け止める。
 * 何も返さない非同期関数 (リアクションのように REST 後に同期を待つ書き込み) は、
 * その完了までを待ち、失敗を同じ経路で扱う。
 *
 * `error` は従来どおり文字列だが、文言をロケールに合わせる必要があるため
 * `errorCause` に失敗原因をそのまま残す。`setError` で任意の文言を入れた
 * 場合は `errorCause` を消し、呼び出し側が生の原因を誤って使わないようにする。
 *
 * `scope` を渡すと、そのスコープの `useAnyWritePending` だけが未確定を検知する。
 * メッセージ控えは channelId を渡し、別チャンネルの書き込みに影響されないようにする。
 */
export function useWriteRunner(scope?: string): WriteRunner {
  const [pendingCount, setPendingCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [errorCause, setErrorCause] = useState<unknown>(null);

  const setMessage = useCallback((message: string | null) => {
    setError(message);
    setErrorCause(null);
  }, []);

  const run = useCallback(
    async (action: () => Transaction | Promise<Transaction | void> | void) => {
      setPendingCount((count) => count + 1);
      pendingCounts.set(scope, getPendingSnapshot(scope) + 1);
      emitPending(scope);
      setMessage(null);
      try {
        const transaction = await action();
        // `Transaction` でなく REST と同期待ちを直接行う書き込みは、完了まで await 済み。
        if (transaction) await transaction.when("settled");
      } catch (cause) {
        setError(describeError(cause));
        setErrorCause(cause);
      } finally {
        const next = getPendingSnapshot(scope) - 1;
        if (next > 0) pendingCounts.set(scope, next);
        else pendingCounts.delete(scope);
        emitPending(scope);
        setPendingCount((count) => count - 1);
      }
    },
    [scope, setMessage],
  );

  return { error, errorCause, setError: setMessage, run, isPending: pendingCount > 0 };
}
