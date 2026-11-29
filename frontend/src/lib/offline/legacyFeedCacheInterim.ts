import { offlineDatabaseName } from "./identity";

/**
 * _interim_（移行専用・当面のあとに削除）: チャンネル最新ページの IndexedDB 控え。
 *
 * 旧版は、表示中の最新ページを変更のたびにこの DB へ控え直していた。RC 移行では本文を
 * OPFS の SQLite に載せ、新規保存を一度やめたが、coverage を load が settle した時点の
 * 行のキー集合として記録するため、live で新着・削除が届いて窓が変わると coverage が
 * 失われる。その状態でオフライン再読み込みするとライブラリ行が出ず、本文が消える。
 * 閲覧中に新着が届くのは通常なので、ここで **表示中の最新ページを控え直す**
 * （`saveFeedCache`）ことにした。新規保存はこの interim 経路だけが行う。
 *
 * `useMessageFeed` はライブラリの coverage が有効なときはその行を優先し、coverage が無い
 * とき（オフライン・取得失敗・応答遅延）に限ってこの控えを表示する。更新前に保存された
 * 旧形式の控えも同じ DB・ストアにあるため、`loadLegacyFeedCache` で読み取り専用に扱う。
 * `clearLegacyFeedCache` は、通常一覧 (`parentId=null`, `pageSize=MESSAGE_PAGE_SIZE`) の
 * 最新ページが OPFS に永続化され、オンラインで復元できるようになったときだけ呼ぶ。
 * キャッチアップ（別 pageSize）の同期やメモリのみの動作では消さない。
 *
 * **削除条件**: RC が demand（filter / order / limit）単位で coverage を維持し、
 * live の変更で窓が変わってもオフラインから復元できるようになったら削除する。
 * #2456 の settle-local が来たときも、この経路は不要になる。その時点でこのファイルと
 * 呼び出し（保存 effect・`enableFeedCache` / `blockFeedCache`）をまとめて消す。
 * 恒久ハックとして残さない。
 */
const STORE = "feeds";
const VERSION = 1;

export interface LegacyFeedCacheEntry<Row> {
  channelId: string;
  savedAt: number;
  rows: Row[];
  /** この interim が新規保存した控え。旧版の控えには付いていない。 */
  source?: "interim";
}

export function legacyFeedCacheDatabaseName(namespace: string): string {
  return `${offlineDatabaseName(namespace)}.feed`;
}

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
      if (!req.result.objectStoreNames.contains(STORE)) {
        req.result.createObjectStore(STORE, { keyPath: "channelId" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("legacy feed cache is blocked"));
  });
}

/**
 * 画面に出している行のうち、新しい方から `limit` 件を控える。失敗は無視する (控えは、なくても動く)。
 * 書き込みが続いても最新ページだけが残るよう、呼び出し側で間引いてから渡す。
 */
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
      const entry: LegacyFeedCacheEntry<Row> = {
        channelId,
        savedAt: Date.now(),
        rows: JSON.parse(JSON.stringify(rows.slice(-limit))) as Row[],
        source: "interim",
      };
      await request(db.transaction(STORE, "readwrite").objectStore(STORE).put(entry));
    } finally {
      db.close();
    }
  } catch {
    // 容量不足・ブロックなど。次の機会に控え直す。
  }
}

/** 旧版が保存した最新ページ、またはこの interim が控え直した最新ページを読む。 */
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
