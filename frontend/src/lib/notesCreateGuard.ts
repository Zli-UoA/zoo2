import { getAuthSessionGeneration, subscribeAuthSessionEnded } from "./auth";

/**
 * ノート作成 POST の所在と、その結果を確認する義務を、ノート画面の寿命から
 * 独立して保持する。下書きや本文は保存しない。
 *
 * - `pending` は応答待ちの POST。画面が外れても、完了するまで同じスコープの
 *   新しい作成を止める。
 * - `blocked` は応答が不明、または画面外で成功した作成結果を一覧へ反映できて
 *   いない義務。完了後に始めた全ページ確認が成功するまで残す。
 * - `verificationRevision` は確認義務が発生した回数。POST 完了前に始まった
 *   確認の結果で、完了後の義務を解除しないための照合に使う。
 */
export interface NotesCreateGuardState {
  blocked: boolean;
  pending: boolean;
  verificationRevision: number;
}

/** `beginNotesCreateAttempt` が返す所有権。古い finally が新しい POST を消さない。 */
export interface NotesCreateAttemptToken {
  readonly scope: string;
  readonly id: number;
  readonly authGeneration: number;
}

/**
 * POST の結末。`needsVerification` だけが確認義務を作る。
 * `failed` は 400/403/404/409 など、保存されていないと確定した失敗。
 */
export type NotesCreateSettleOutcome = "applied" | "failed" | "needsVerification";

interface ScopeState {
  blocked: boolean;
  pending: Set<number>;
  verificationRevision: number;
  snapshot: NotesCreateGuardState;
}

const emptyGuardState: NotesCreateGuardState = Object.freeze({
  blocked: false,
  pending: false,
  verificationRevision: 0,
});
const scopes = new Map<string, ScopeState>();
const listeners = new Set<() => void>();
let authSessionUnsubscribe: (() => void) | null = null;
let nextAttemptId = 0;

function scopeKey(accountId: string, channelId: string, authGeneration: number): string {
  // アカウント ID やチャンネル ID に現れない NUL で区切り、別の組と同じキーにしない。
  return `${authGeneration}\u0000${accountId}\u0000${channelId}`;
}

function notifyListeners(): void {
  for (const listener of Array.from(listeners)) listener();
}

function ensureAuthSessionListener(): void {
  if (authSessionUnsubscribe) return;
  authSessionUnsubscribe = subscribeAuthSessionEnded((reason) => {
    // 再認可とログアウト失敗では認証セッションが続くため、POST と確認義務を消さない。
    if (reason !== "logout" && reason !== "reset") return;
    if (scopes.size === 0) return;
    scopes.clear();
    notifyListeners();
  });
}

function getScopeState(key: string): ScopeState | undefined {
  return scopes.get(key);
}

function getOrCreateScope(key: string): ScopeState {
  const existing = scopes.get(key);
  if (existing) return existing;
  const created: ScopeState = {
    blocked: false,
    pending: new Set(),
    verificationRevision: 0,
    snapshot: emptyGuardState,
  };
  scopes.set(key, created);
  return created;
}

/** 公開スナップショットを更新し、実際に変化したときだけ購読者へ知らせる。 */
function refreshSnapshot(state: ScopeState): boolean {
  const next: NotesCreateGuardState = {
    blocked: state.blocked,
    pending: state.pending.size > 0,
    verificationRevision: state.verificationRevision,
  };
  if (
    next.blocked === state.snapshot.blocked &&
    next.pending === state.snapshot.pending &&
    next.verificationRevision === state.snapshot.verificationRevision
  ) {
    return false;
  }
  state.snapshot = next;
  notifyListeners();
  return true;
}

/** 現在のスコープの作成ガード状態。同じ状態では同じオブジェクトを返す。 */
export function getNotesCreateGuardState(
  accountId: string,
  channelId: string,
): NotesCreateGuardState {
  ensureAuthSessionListener();
  const state = getScopeState(scopeKey(accountId, channelId, getAuthSessionGeneration()));
  return state?.snapshot ?? emptyGuardState;
}

/** 現在の認証セッションで、そのアカウント・チャンネルに結果待ちの POST があるか。 */
export function isNotesCreatePending(accountId: string, channelId: string): boolean {
  return getNotesCreateGuardState(accountId, channelId).pending;
}

/** 現在の認証セッションで、そのアカウント・チャンネルに確認義務があるか。 */
export function isNotesCreateBlocked(accountId: string, channelId: string): boolean {
  const state = getNotesCreateGuardState(accountId, channelId);
  return state.blocked || state.pending;
}

/**
 * POST の開始を画面外の所有者へ登録する。認証セッションが変わっていた場合は
 * 所有権を作らず null を返す。呼び出し側は POST を送らずに終了する。
 */
export function beginNotesCreateAttempt(
  accountId: string,
  channelId: string,
  expectedAuthGeneration: number,
): NotesCreateAttemptToken | null {
  ensureAuthSessionListener();
  if (expectedAuthGeneration !== getAuthSessionGeneration()) return null;
  const key = scopeKey(accountId, channelId, expectedAuthGeneration);
  const state = getOrCreateScope(key);
  const token: NotesCreateAttemptToken = {
    scope: key,
    id: ++nextAttemptId,
    authGeneration: expectedAuthGeneration,
  };
  state.pending.add(token.id);
  refreshSnapshot(state);
  return token;
}

/**
 * 自分の POST だけを完了させる。終了済みの認証セッションや、すでに片付いた
 * token は無視する。`needsVerification` は解除条件を進め、確認再開の revision を
 * 増やす。`pending` が残っている間はほかの finally が義務を解除できない。
 */
export function settleNotesCreateAttempt(
  token: NotesCreateAttemptToken,
  outcome: NotesCreateSettleOutcome,
): boolean {
  if (token.authGeneration !== getAuthSessionGeneration()) return false;
  const state = getScopeState(token.scope);
  if (!state || !state.pending.delete(token.id)) return false;
  if (outcome === "needsVerification") {
    state.blocked = true;
    state.verificationRevision += 1;
  }
  refreshSnapshot(state);
  return true;
}

/**
 * 確認義務を開始・解除する。`expectedAuthGeneration` は操作を始めた画面が観測した
 * 認証世代で、ログアウト後に遅れて届いた子の完了通知が新しいセッションの義務を
 * 解除・復活させないために照合する。
 *
 * 解除では `expectedVerificationRevision` を渡すと、義務が発生した後に始まった
 * 全ページ確認だけが解除できる。POST 完了前の古い確認や、別の POST が残っている
 * 状態では解除しない。
 */
export function setNotesCreateBlocked(
  accountId: string,
  channelId: string,
  blocked: boolean,
  expectedAuthGeneration: number,
  expectedVerificationRevision?: number,
): boolean {
  ensureAuthSessionListener();
  if (expectedAuthGeneration !== getAuthSessionGeneration()) return false;
  const key = scopeKey(accountId, channelId, expectedAuthGeneration);
  const state = getOrCreateScope(key);
  if (blocked) {
    if (state.blocked) return false;
    state.blocked = true;
    refreshSnapshot(state);
    return true;
  }
  if (!state.blocked) return false;
  if (
    expectedVerificationRevision !== undefined &&
    (state.verificationRevision !== expectedVerificationRevision || state.pending.size > 0)
  ) {
    return false;
  }
  state.blocked = false;
  refreshSnapshot(state);
  return true;
}

/** 確認義務の開始・解除を画面へ通知する（`useSyncExternalStore` 用）。 */
export function subscribeNotesCreateBlocked(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** テスト間で作成ガードと認証イベント購読を初期化する。 */
export function resetNotesCreateBlockedForTests(): void {
  const hadState = scopes.size > 0;
  scopes.clear();
  authSessionUnsubscribe?.();
  authSessionUnsubscribe = null;
  if (hadState) notifyListeners();
}
