import { clearEmojiCatalogs } from "../emoji/catalogStore";
import type { AppConfig } from "../config";
import { readStorageValue, writeStorageValue } from "../storage";

/** 最後に解決したユーザー。オフライン起動時の OPFS 名前空間に使う。 */
export const OFFLINE_LAST_USER_KEY = "zoo.offline.lastUser";
export const OFFLINE_PENDING_DELETE_KEY = "zoo.offline.pendingDelete";
export const OFFLINE_DATABASE_PREFIX = "zoo-offline-";

export function offlineViewerKey(config: AppConfig): string {
  return "zoo.offline.viewer:" + JSON.stringify([config.apiBaseUrl, config.oidc]);
}

export function readOfflineViewerRecord(config: AppConfig): string | null {
  return readStorageValue(offlineViewerKey(config));
}

export function offlineViewerId(record: string | null): string | null {
  if (!record) return null;
  try {
    const { userId } = JSON.parse(record);
    return typeof userId === "string" ? userId : null;
  } catch {
    return null;
  }
}

export function readOfflineViewer(config: AppConfig): string | null {
  return offlineViewerId(readOfflineViewerRecord(config));
}

async function updateOfflineViewer(
  config: AppConfig,
  update: (current: string | null) => string | undefined,
): Promise<string | undefined> {
  const key = offlineViewerKey(config);
  // Storage events are asynchronous. Serialize the check and write across tabs.
  return globalThis.navigator?.locks
    ?.request(key, () => {
      const next = update(readStorageValue(key));
      if (next !== undefined) writeStorageValue(key, next);
      return next;
    })
    .catch(() => undefined);
}

export function beginOfflineViewerLogin(
  config: AppConfig,
  expected?: string | null,
): Promise<string | undefined> {
  return updateOfflineViewer(config, (current) => {
    if (expected !== undefined && current !== expected) return;
    return JSON.stringify({ generation: crypto.randomUUID(), userId: null });
  });
}

export function rememberOfflineViewer(
  config: AppConfig,
  userId: string,
  expected: string | null,
  isCurrent: () => boolean,
): Promise<string | undefined> {
  return updateOfflineViewer(config, (current) => {
    if (current !== expected || !isCurrent()) return;
    return JSON.stringify({ generation: crypto.randomUUID(), userId });
  });
}

export function forgetOfflineViewer(
  config: AppConfig,
  userId: string | null,
): Promise<string | undefined> {
  return updateOfflineViewer(config, (current) => {
    if (!userId || (current !== null && offlineViewerId(current) !== userId)) return;
    // Leave a new generation so a previously empty record cannot be recreated by an old tab.
    return JSON.stringify({ generation: crypto.randomUUID(), userId: null });
  });
}

/** FNV-1a を 2 種類の seed で回し、短く衝突しにくい DB 名にする。 */
function hashNamespace(namespace: string, seed: number): string {
  let hash = seed >>> 0;
  for (let index = 0; index < namespace.length; index += 1) {
    hash ^= namespace.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/**
 * OPFS のデータベース名に使うユーザー名前空間。
 *
 * 1つの DB をユーザー間で共有せず、ユーザーごとに物理的に分ける。
 * ログアウト時は該当 DB を削除でき、別ユーザーが同じ端末を使っても
 * 前のユーザーのメッセージは読めない。
 *
 * wa-sqlite の OPFS VFS は長いファイル名で open に失敗するため、
 * ユーザー ID はそのまま使わず固定長のハッシュにする。
 */
export function offlineDatabaseName(namespace: string): string {
  return hashedDatabaseName(OFFLINE_DATABASE_PREFIX, namespace);
}

/**
 * `prefix` に名前空間のハッシュを付けた、OPFS の SQLite のファイル名。
 * 暗号ストア（`lib/e2ee/identity.ts`）も同じ作り方で名前を決める。
 */
export function hashedDatabaseName(prefix: string, namespace: string): string {
  const left = hashNamespace(namespace, 0x811c9dc5);
  const right = hashNamespace(namespace, 0x9e3779b9);
  return `${prefix}${left}${right}.sqlite`;
}

/**
 * 名前空間を決める。dev / preview は固定ユーザー、OIDC は解決済みの
 * 現在ユーザー、解決前・オフラインは最後に使ったユーザーへフォールバックする。
 */
export function resolveOfflineNamespace(input: {
  devUserId: string | null;
  currentUserId: string | null;
}): string {
  if (input.devUserId) {
    return `dev-${input.devUserId}`;
  }
  if (input.currentUserId) {
    return `user-${input.currentUserId}`;
  }
  const last = readLastOfflineUserId();
  return last ? `user-${last}` : "anonymous";
}

export function readLastOfflineUserId(): string | null {
  return readStorageValue(OFFLINE_LAST_USER_KEY) || null;
}

export function rememberOfflineUserId(userId: string): void {
  try {
    window.localStorage.setItem(OFFLINE_LAST_USER_KEY, userId);
  } catch {
    // Storage may be blocked; the current session still works in memory.
  }
}

export function forgetOfflineUserId(userId?: string | null): void {
  void clearEmojiCatalogs();
  try {
    if (!userId || window.localStorage.getItem(OFFLINE_LAST_USER_KEY) === userId) {
      window.localStorage.removeItem(OFFLINE_LAST_USER_KEY);
    }
  } catch {
    // Storage may be blocked; nothing to clear.
  }
}

/** ログアウト時の削除に失敗した DB を、次の起動で再試行するための印。 */
export function markOfflineDeletionPending(namespace: string): void {
  try {
    window.localStorage.setItem(OFFLINE_PENDING_DELETE_KEY, namespace);
  } catch {
    // The DB is still isolated by user even if the retry marker cannot be saved.
  }
}

export function readPendingOfflineDeletion(): string | null {
  return readStorageValue(OFFLINE_PENDING_DELETE_KEY) || null;
}

export function clearPendingOfflineDeletion(): void {
  try {
    window.localStorage.removeItem(OFFLINE_PENDING_DELETE_KEY);
  } catch {
    // Nothing to clear.
  }
}
