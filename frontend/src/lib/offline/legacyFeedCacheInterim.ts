import { offlineDatabaseName } from "./identity";

/**
 * _interim_（移行専用・当面のあとに削除）: 旧版が最新ページの控えに使っていた IndexedDB を読む。
 *
 * RC への移行で本文は OPFS の SQLite に載り、この名前空間は新規には使わない。
 * しかし更新前に保存したページには RC が要求する coverage が無いため、更新直後に
 * オフラインで開くと新しいクエリからは復元できない。ここでは旧版の控えを
 * **読み取り専用**で取り出すことだけをする。新規の保存は一切行わない。
 *
 * `useMessageFeed` が「新しい形式の coverage が無く、オフライン・取得失敗・応答遅延の
 * とき」だけ表示し、通常一覧 (`parentId=null`, `pageSize=MESSAGE_PAGE_SIZE`) の最新ページが
 * OPFS に永続化されてオンラインで復元できるようになったら `clearLegacyFeedCache` で消す。
 * キャッチアップ（別 pageSize）の同期やメモリのみの動作では消さない。
 * 利用者の移行が済んだら、このファイルと呼び出しをまとめて削除してよい。
 */
const STORE = "feeds";
const VERSION = 1;

export interface LegacyFeedCacheEntry<Row> {
  channelId: string;
  savedAt: number;
  rows: Row[];
}

export function legacyFeedCacheDatabaseName(namespace: string): string {
  return `${offlineDatabaseName(namespace)}.feed`;
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function open(namespace: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(legacyFeedCacheDatabaseName(namespace), VERSION);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(STORE, { keyPath: "channelId" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("legacy feed cache is blocked"));
  });
}

/** 旧版が保存した最新ページを読む。失敗（未保存・破損・容量など）は null として扱う。 */
export async function loadLegacyFeedCache<Row>(
  namespace: string,
  channelId: string,
): Promise<LegacyFeedCacheEntry<Row> | null> {
  if (typeof indexedDB === "undefined") return null;
  try {
    const db = await open(namespace);
    try {
      const entry = await request(
        db.transaction(STORE, "readonly").objectStore(STORE).get(channelId),
      );
      return (entry as LegacyFeedCacheEntry<Row> | undefined) ?? null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

/** 通常一覧の最新ページが復元可能になったチャンネルの、旧版の控えだけを消す。 */
export async function clearLegacyFeedCache(namespace: string, channelId: string): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  try {
    const db = await open(namespace);
    try {
      await request(db.transaction(STORE, "readwrite").objectStore(STORE).delete(channelId));
    } finally {
      db.close();
    }
  } catch {
    // 移行用の控えが消せなくても表示には影響しない。次回も試す。
  }
}
