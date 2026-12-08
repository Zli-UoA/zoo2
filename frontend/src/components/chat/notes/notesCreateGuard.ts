import { subscribeAuthSessionEnded } from "../../../lib/auth";

export interface NotesScopeKey {
  apiBaseUrl: string;
  authSessionGeneration: number;
  userId: string;
  channelId: string;
}

export const MAX_CACHED_NOTES_GUARDS = 50;

export interface NotesCreateGuardSnapshot {
  readonly pendingCount: number;
  readonly needsFullPageConfirm: boolean;
  readonly confirmGeneration: number;
  readonly confirming: boolean;
}

export interface CreateAttemptToken {
  readonly id: number;
}

export interface ConfirmScanToken {
  readonly confirmGeneration: number;
  readonly scanId: number;
  readonly unknownTitles: readonly string[];
}

export interface NotesCreateGuard {
  getSnapshot(): NotesCreateGuardSnapshot;
  isBlocked(): boolean;
  beginCreate(normalizedTitle?: string): CreateAttemptToken;
  finishKnown(token: CreateAttemptToken): void;
  finishUnknown(token: CreateAttemptToken): void;
  beginConfirmScan(): ConfirmScanToken | null;
  completeConfirmScan(token: ConfirmScanToken, succeeded: boolean): boolean;
  subscribe(listener: () => void): () => void;
}

/** scope のタプルを、区切り文字の衝突なしで 1 つのキーにする。 */
export function serializeNotesScopeKey(scope: NotesScopeKey): string {
  return JSON.stringify([
    scope.apiBaseUrl,
    scope.authSessionGeneration,
    scope.userId,
    scope.channelId,
  ]);
}

const guards = new Map<string, MutableNotesCreateGuard>();
let nextCreateTokenId = 1;
let nextConfirmScanId = 1;

/**
 * 同じ scope の作成を直列に扱うためのガード。
 * snapshot は状態が変わったときだけ差し替え、`useSyncExternalStore` の参照比較を保つ。
 */
class MutableNotesCreateGuard implements NotesCreateGuard {
  private readonly key: string;
  private pendingCount = 0;
  private needsFullPageConfirm = false;
  private confirmGeneration = 0;
  private confirming = false;
  private activeScanId: number | null = null;
  private active = true;
  private snapshot: NotesCreateGuardSnapshot = {
    pendingCount: 0,
    needsFullPageConfirm: false,
    confirmGeneration: 0,
    confirming: false,
  };
  private readonly activeTokens = new Map<number, string | null>();
  private readonly unknownTitles = new Set<string>();
  private readonly listeners = new Set<() => void>();

  constructor(key: string) {
    this.key = key;
  }

  getSnapshot = (): NotesCreateGuardSnapshot => this.snapshot;

  isBlocked = (): boolean => this.pendingCount > 0 || this.needsFullPageConfirm;

  isIdleClean = (): boolean =>
    this.listeners.size === 0 &&
    this.pendingCount === 0 &&
    !this.needsFullPageConfirm &&
    !this.confirming;

  beginCreate = (normalizedTitle?: string): CreateAttemptToken => {
    if (!this.active) return { id: 0 };
    const id = nextCreateTokenId;
    nextCreateTokenId += 1;
    this.activeTokens.set(
      id,
      normalizedTitle && normalizedTitle.length > 0 ? normalizedTitle : null,
    );
    this.pendingCount += 1;
    this.publish();
    return { id };
  };

  finishKnown = (token: CreateAttemptToken): void => {
    if (!this.activeTokens.delete(token.id)) return;
    this.pendingCount -= 1;
    this.publish();
  };

  finishUnknown = (token: CreateAttemptToken): void => {
    if (!this.activeTokens.has(token.id)) return;
    const title = this.activeTokens.get(token.id) ?? null;
    this.activeTokens.delete(token.id);
    this.pendingCount -= 1;
    if (title !== null) this.unknownTitles.add(title);
    this.needsFullPageConfirm = true;
    this.confirmGeneration += 1;
    this.publish();
  };

  beginConfirmScan = (): ConfirmScanToken | null => {
    if (!this.active || this.pendingCount > 0 || this.confirming) return null;
    const scanId = nextConfirmScanId;
    nextConfirmScanId += 1;
    this.confirming = true;
    this.activeScanId = scanId;
    this.publish();
    return {
      confirmGeneration: this.confirmGeneration,
      scanId,
      unknownTitles: [...this.unknownTitles],
    };
  };

  completeConfirmScan = (token: ConfirmScanToken, succeeded: boolean): boolean => {
    if (!this.active || this.activeScanId !== token.scanId) return false;
    this.activeScanId = null;
    this.confirming = false;
    // スキャン中に unknown が増えていたら、古い結果では解除しない（TOCTOU 対策）。
    const valid =
      succeeded && this.pendingCount === 0 && token.confirmGeneration === this.confirmGeneration;
    if (valid && this.needsFullPageConfirm) {
      this.needsFullPageConfirm = false;
      this.unknownTitles.clear();
    }
    this.publish();
    return valid;
  };

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      evictIdleNotesCreateGuards(null);
    };
  };

  reset(): void {
    this.active = false;
    this.activeTokens.clear();
    this.unknownTitles.clear();
    this.pendingCount = 0;
    this.needsFullPageConfirm = false;
    this.confirming = false;
    this.activeScanId = null;
    this.confirmGeneration += 1;
    if (guards.get(this.key) === this) guards.delete(this.key);
    this.publish();
  }

  private publish(): void {
    this.snapshot = {
      pendingCount: this.pendingCount,
      needsFullPageConfirm: this.needsFullPageConfirm,
      confirmGeneration: this.confirmGeneration,
      confirming: this.confirming,
    };
    for (const listener of this.listeners) listener();
  }
}

function evictIdleNotesCreateGuards(keepGuard: MutableNotesCreateGuard | null): void {
  if (guards.size <= MAX_CACHED_NOTES_GUARDS) return;
  for (const candidate of Array.from(guards.values())) {
    if (guards.size <= MAX_CACHED_NOTES_GUARDS) break;
    if (candidate === keepGuard) continue;
    if (candidate.isIdleClean()) {
      candidate.reset();
    }
  }
}

export function acquireNotesCreateGuard(scope: NotesScopeKey): NotesCreateGuard {
  const key = serializeNotesScopeKey(scope);
  const existing = guards.get(key);
  if (existing) {
    guards.delete(key);
    guards.set(key, existing);
    return existing;
  }
  const guard = new MutableNotesCreateGuard(key);
  guards.set(key, guard);
  evictIdleNotesCreateGuards(guard);
  return guard;
}

export function resetAllNotesCreateGuards(): void {
  const current = [...guards.values()];
  guards.clear();
  for (const guard of current) guard.reset();
}

subscribeAuthSessionEnded((event) => {
  if (event === "logout" || event === "reset" || event === "expired") {
    resetAllNotesCreateGuards();
  }
});
