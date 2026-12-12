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
const cacheGenerations = new Map<string, number>();

const sources = new WeakMap<object, string>();
let writeSequence = 0;
export function feedCacheSource(collection: object): string {
  let source = sources.get(collection);
  if (!source) {
    source = crypto.randomUUID();
    sources.set(collection, source);
  }
  return source;
}

interface FeedCacheObservation {
  source: string;
  startedAt: number;
  position?: bigint;
}

/** ログアウトの削除に入る前に呼ぶ。以後、その名前空間への保存を拒否する。 */
export function blockFeedCache(namespace: string): void {
  blocked.add(namespace);
  cacheGenerations.set(namespace, (cacheGenerations.get(namespace) ?? 0) + 1);
}

/** 名前空間が (ログイン済みで) 使われ始めたら呼ぶ。保存を再開する。 */
export function enableFeedCache(namespace: string): void {
  blocked.delete(namespace);
}

type FeedCacheWrite = FeedCacheObservation & { observedAt: number; sequence: number };

export interface FeedCacheEntry<Row> {
  channelId: string;
  savedAt: number;
  rows: Row[];
  /** 同じコレクションの表示・先読みは同じ保存元として扱う。 */
  observation?: FeedCacheWrite;
  /**
   * このチャンネルの保存済みページで一度でも暗号文を確認したか（本文を含まない格下げ検知履歴）。
   * `localStorage` が容量上限等で書けない環境でも、上書き・消去後に再読み込みして格下げ検知を維持する。
   */
  seenCiphertext?: boolean;
}

function isStaleWrite(incoming?: FeedCacheWrite, cached?: FeedCacheWrite): boolean {
  if (!incoming || !cached) return false;
  const sameSource = incoming.source === cached.source;
  if (incoming.position !== undefined && cached.position !== undefined) {
    if (incoming.position !== cached.position) return incoming.position < cached.position;
    if (!sameSource) return true;
  }
  // 位置がない応答では、別タブで控えが保存された時点より前の同期待ちを区別する。
  return sameSource ? incoming.sequence < cached.sequence : incoming.startedAt < cached.observedAt;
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
  observation?: FeedCacheObservation,
): Promise<void> {
  if (rows.length === 0 && !observation) return;
  if (typeof indexedDB === "undefined" || blocked.has(namespace)) return;
  const generation = cacheGenerations.get(namespace);
  const isActive = () => !blocked.has(namespace) && cacheGenerations.get(namespace) === generation;
  try {
    // 開く前に確定行と観測順を記録する。IndexedDB の接続待ちで保存順が逆転しても比較できる。
    const serialized = JSON.stringify(rows.slice(-limit));
    const entry: FeedCacheEntry<Row> = {
      channelId,
      savedAt: Date.now(),
      rows: JSON.parse(serialized) as Row[],
      ...(observation && {
        observation: {
          ...observation,
          observedAt: performance.timeOrigin + performance.now(),
          sequence: ++writeSequence,
        },
      }),
    };
    const nextHasCiphertext = entryHasCiphertext(entry);
    if (nextHasCiphertext) noteEncryptedChannel(channelId);
    const db = await open(namespace);
    try {
      if (!isActive()) return;
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE, "readwrite");
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
        const store = tx.objectStore(STORE);
        const request = store.get(channelId);
        request.onsuccess = () => {
          if (!isActive()) return;
          const previous = request.result as FeedCacheEntry<Row> | undefined;
          const seenCiphertext = nextHasCiphertext || entryHasCiphertext(previous);
          if (seenCiphertext) noteEncryptedChannel(channelId);
          if (isStaleWrite(entry.observation, previous?.observation)) {
            if (previous && seenCiphertext && !entryHasCiphertext(previous)) {
              store.put({ ...previous, seenCiphertext: true });
            }
            return;
          }
          store.put(seenCiphertext ? { ...entry, seenCiphertext: true } : entry);
        };
      });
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
  if (typeof indexedDB === "undefined" || blocked.has(namespace)) return null;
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
