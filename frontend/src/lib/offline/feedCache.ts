import { noteEncryptedChannel } from "../e2ee/encryptionGuard";
import { offlineDatabaseName } from "./identity";

/**
 * チャンネルの最新ページの控え (オフライン表示用)。
 *
 * メッセージのコレクションは on-demand で同期するため、永続化層は、保存済みの行を
 * 「未認定」として隔離し、新しい subset snapshot でしか使わない。オフラインで再読み込みすると
 * 本文が出ないので、画面に出した最新ページを、別に IndexedDB へ控えておく。
 *
 * ユーザーごとの名前空間で DB を分け、ログアウト時に `deleteFeedCache` で消す (OPFS の DB と同じ扱い)。
 */
const STORE = "feeds";
const VERSION = 1;

/**
 * ログアウトで消した名前空間。画面が残っていて、予約済みの保存が後から走っても、
 * 消した DB を作り直さないようにする (本文が端末に残るため)。名前空間が有効になったら外す。
 */
const blocked = new Set<string>();

/** ログアウトの削除に入る前に呼ぶ。以後、その名前空間への保存を拒否する。 */
export function blockFeedCache(namespace: string): void {
  blocked.add(namespace);
}

/** 名前空間が (ログイン済みで) 使われ始めたら呼ぶ。保存を再開する。 */
export function enableFeedCache(namespace: string): void {
  blocked.delete(namespace);
}

export interface FeedCacheEntry<Row> {
  channelId: string;
  savedAt: number;
  rows: Row[];
  /**
   * このチャンネルの保存済みページで一度でも暗号文を確認したか（本文を含まない格下げ検知履歴）。
   * `localStorage` が容量上限等で書けない環境でも、上書き・消去後に再読み込みして格下げ検知を維持する。
   */
  seenCiphertext?: boolean;
}

export type FeedCacheCiphertextCheckResult =
  | { status: "ok"; hasCiphertext: boolean }
  | { status: "unavailable" }
  | { status: "error" };

export function feedCacheDatabaseName(namespace: string): string {
  return `${offlineDatabaseName(namespace)}.feed`;
}

function entryHasCiphertext(entry: unknown): boolean {
  const candidate = entry as FeedCacheEntry<{ ciphertext?: unknown }> | undefined;
  if (candidate?.seenCiphertext === true) return true;
  const rows = candidate?.rows;
  return Array.isArray(rows) && rows.some((row) => row?.ciphertext != null);
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function preserveCiphertextAndMutate(
  db: IDBDatabase,
  channelId: string,
  mutate: (store: IDBObjectStore, hadCiphertext: boolean) => IDBRequest,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    const store = tx.objectStore(STORE);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("feed cache transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("feed cache transaction aborted"));
    const getReq = store.get(channelId);
    getReq.onerror = () => reject(getReq.error);
    getReq.onsuccess = () => {
      const hadCiphertext = entryHasCiphertext(getReq.result);
      if (hadCiphertext) noteEncryptedChannel(channelId);
      const mutReq = mutate(store, hadCiphertext);
      mutReq.onerror = () => reject(mutReq.error);
    };
  });
}

function open(namespace: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(feedCacheDatabaseName(namespace), VERSION);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(STORE, { keyPath: "channelId" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("feed cache is blocked"));
  });
}

/** 画面に出している行のうち、新しい方から `limit` 件を控える。失敗は無視する (控えは、なくても動く)。 */
export async function saveFeedCache<Row>(
  namespace: string,
  channelId: string,
  rows: readonly Row[],
  limit: number,
): Promise<void> {
  if (typeof indexedDB === "undefined" || rows.length === 0 || blocked.has(namespace)) return;
  try {
    const db = await open(namespace);
    try {
      // 開いている間にログアウトの削除が始まった場合は、書かない。
      if (blocked.has(namespace)) return;
      // 構造化複製に載らない値 (関数など) が混ざらないよう、JSON を経由する。
      const entry: FeedCacheEntry<Row> = {
        channelId,
        savedAt: Date.now(),
        rows: JSON.parse(JSON.stringify(rows.slice(-limit))) as Row[],
      };
      const nextHasCiphertext = entryHasCiphertext(entry);
      if (nextHasCiphertext) noteEncryptedChannel(channelId);
      // 上書き前に暗号文の控えがあった場合は、同じ IndexedDB トランザクション内で
      // 本文を含まない格下げ検知フラグ（seenCiphertext）も永続化する。
      await preserveCiphertextAndMutate(db, channelId, (store, hadCiphertext) =>
        store.put(hadCiphertext || nextHasCiphertext ? { ...entry, seenCiphertext: true } : entry),
      );
    } finally {
      db.close();
    }
  } catch {
    // 容量不足・ブロックなど。次の機会に控え直す。
  }
}

export async function loadFeedCache<Row>(
  namespace: string,
  channelId: string,
): Promise<FeedCacheEntry<Row> | null> {
  if (typeof indexedDB === "undefined") return null;
  try {
    const db = await open(namespace);
    try {
      const entry = (await request(
        db.transaction(STORE, "readonly").objectStore(STORE).get(channelId),
      )) as FeedCacheEntry<Row> | undefined;
      if (!entry || !Array.isArray(entry.rows) || entry.rows.length === 0) return null;
      return entry;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

/**
 * 保存済みページ（IndexedDB）に暗号文の行または暗号化履歴（`seenCiphertext`）が残っているかを調べる。
 * 暗号化格下げの検知用。表示用フォールバック（`loadFeedCache`）と異なり、
 * 読み取り失敗を「該当ページなし」として握りつぶさず `{ status: "error" }` を返す。
 */
export async function checkFeedCacheHasCiphertext(
  namespace: string,
  channelId: string,
): Promise<FeedCacheCiphertextCheckResult> {
  if (typeof indexedDB === "undefined") return { status: "unavailable" };
  if (blocked.has(namespace)) return { status: "error" };
  try {
    const db = await open(namespace);
    try {
      const entry = await request(
        db.transaction(STORE, "readonly").objectStore(STORE).get(channelId),
      );
      const hasCiphertext = entryHasCiphertext(entry);
      if (hasCiphertext) noteEncryptedChannel(channelId);
      return { status: "ok", hasCiphertext };
    } finally {
      db.close();
    }
  } catch {
    return { status: "error" };
  }
}

/** ログアウト時に、そのユーザーの控えを消す。 */
export function deleteFeedCache(namespace: string): Promise<void> {
  if (typeof indexedDB === "undefined") return Promise.resolve();
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(feedCacheDatabaseName(namespace));
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => resolve();
  });
}

/** そのチャンネルの控えを消す (全件が削除されて、空になったときなど)。 */
export async function clearFeedCache(namespace: string, channelId: string): Promise<void> {
  if (typeof indexedDB === "undefined" || blocked.has(namespace)) return;
  try {
    const db = await open(namespace);
    try {
      if (blocked.has(namespace)) return;
      // 消去前に暗号文の控えがあった場合は、本文行は空にしつつ同じ IndexedDB トランザクション内で
      // 格下げ検知フラグ（seenCiphertext）だけを永続化する。
      await preserveCiphertextAndMutate(db, channelId, (store, hadCiphertext) =>
        hadCiphertext
          ? store.put({
              channelId,
              savedAt: Date.now(),
              rows: [],
              seenCiphertext: true,
            } satisfies FeedCacheEntry<never>)
          : store.delete(channelId),
      );
    } finally {
      db.close();
    }
  } catch {
    // 次の機会に消す。
  }
}
