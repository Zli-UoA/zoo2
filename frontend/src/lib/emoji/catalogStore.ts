/**
 * 絵文字カタログの永続キャッシュ（IndexedDB）。
 * 一覧は数MiBになり得るため localStorage は使わない。保存・読み出しの失敗は無視し、
 * メモリだけで動作を続ける。キーは `apiBaseUrl` とユーザーの名前空間から作る。
 */
export interface StoredEmojiCatalog<T> {
  emojis: T[];
  etag: string | null;
  checkedAt: number;
}

const DB_NAME = "zoo-emoji-catalog";
const STORE = "catalogs";

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") return reject(new Error("IndexedDB unavailable"));
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function run<R>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<R>) {
  const db = await open();
  try {
    return await new Promise<R>((resolve, reject) => {
      const request = work(db.transaction(STORE, mode).objectStore(STORE));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

export async function readEmojiCatalog<T>(key: string): Promise<StoredEmojiCatalog<T> | null> {
  try {
    const value = await run("readonly", (store) => store.get(key));
    return value && Array.isArray(value.emojis) ? (value as StoredEmojiCatalog<T>) : null;
  } catch {
    return null;
  }
}

export async function writeEmojiCatalog<T>(
  key: string,
  value: StoredEmojiCatalog<T>,
): Promise<void> {
  try {
    await run("readwrite", (store) => store.put(value, key));
  } catch {
    // 永続化できなくてもメモリのキャッシュで動く。
  }
}

/** ログアウト・ユーザー切替で、前の利用者のカタログを残さない。 */
export async function clearEmojiCatalogs(): Promise<void> {
  try {
    await run("readwrite", (store) => store.clear());
  } catch {
    // 消せない環境では保存もされていない。
  }
}
