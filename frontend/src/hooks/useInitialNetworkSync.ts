import { useEffect, useRef, useState } from "react";

/**
 * _interim_（RC 移行用）: 要求ごとの初回ネットワーク同期が終わったかを記録する。
 *
 * RC の `LiveQueryStatusFlags` は isLoading / isReady / isLoadingError / isCrashed /
 * isSyncError / health だけで、「初回ネットワーク同期が完了した」ことを示す旗がない。
 * `HealthNode` にもネットワーク由来かどうかの情報はない。network-first の期限切れで
 * 保存済み行から ready になると isLoading が落ちるため、その旗を代用すると
 * 「キャッシュに無い行は存在しない」という判定を早めてしまう（投稿先の消去・既読境界）。
 *
 * 記録はコレクション単位ではなく **要求単位** で行う。on-demand の messages では、
 * 通常一覧（parentId=null, pageSize=MESSAGE_PAGE_SIZE）の応答を受け取っても、
 * キャッチアップ（pageSize=150）の要求はまだ同期していないからだ。要求は呼び出し側が
 * `NetworkSyncDemand` で渡し、その要求のネットワーク応答を 1 度だけ待つ。
 *
 * `subscribeChanges` の変更には origin / metadata が載らないため、ここでは Electric
 * コレクションの公開ユーティリティ `utils.awaitMatch` を使う。保存済み行の復元や
 * ローカルの楽観更新はこのストリームを通らないので、同期完了と数えない。
 * on-demand の要求は `subset-end` の control message（公開 API の `SubsetParams` に
 * where / params / limit が載る）で identifier を照合し、通常の eager コレクションは
 * change / up-to-date を待つ。タイムアウトや停止で失敗したらアンマウントまで再待機し、
 * オンライン復帰後の届きを逃さない。
 *
 * RC に明示的な旗（要求ごとの同期完了）が追加されたら、このフックは削除する。新しい
 * 汎用レイヤは作らず、必要な 3 つのフックからだけ呼ぶ。
 */

type ElectricHeaders = {
  operation?: unknown;
  control?: unknown;
  where?: unknown;
  params?: unknown;
  limit?: unknown;
};

type CollectionWithElectricUtils = {
  utils?: {
    awaitMatch?: (match: (message: unknown) => boolean, timeout?: number) => Promise<boolean>;
  };
};

export interface NetworkSyncDemand {
  /** コレクションと要求範囲を含む一意なキー。 */
  key: string;
  /**
   * この要求のネットワーク応答を識別する。省略時は change / up-to-date を待つ。
   * on-demand では `subset-end` の where / params / limit を見て要求を照合する。
   */
  isResponse?: (message: unknown) => boolean;
}

/**
 * コレクションのインスタンスごとに、要求キー単位でネットワーク由来の応答を記録する。
 * コレクションに紐付けることで、再読み込みやログアウトで作り直したときに古い同期済みが
 * 残らない。旧来の「コレクション 1 つで同期済み」という WeakSet とは異なり、ここでは
 * 要求 (parentId + pageSize) ごとに分けて記録する。
 */
const syncedByCollection = new WeakMap<object, Map<string, number>>();

function markSynced(collection: object, key: string, startedAt: number): void {
  let demands = syncedByCollection.get(collection);
  if (!demands) {
    demands = new Map();
    syncedByCollection.set(collection, demands);
  }
  if (!demands.has(key)) demands.set(key, startedAt);
}

/** この要求を確定したネットワーク同期待ちの開始時刻。 */
export function networkSyncStartedAt(collection: object, key: string): number | undefined {
  return syncedByCollection.get(collection)?.get(key);
}

function headersOf(message: unknown): ElectricHeaders | null {
  if (!message || typeof message !== "object") return null;
  const headers = (message as { headers?: unknown }).headers;
  if (!headers || typeof headers !== "object") return null;
  return headers as ElectricHeaders;
}

function isElectricSyncMessage(message: unknown): boolean {
  const fields = headersOf(message);
  if (!fields) return false;
  // Electric の change message は operation、初期同期の完了は control: up-to-date で届く。
  return typeof fields.operation === "string" || fields.control === "up-to-date";
}

/**
 * on-demand の messages に対する要求キー。`subset-end` の where / params / limit を
 * 照合して、別の pageSize（例: 通常 50 とキャッチアップ 150）を混同しない。
 */
export function messageFeedDemand(
  namespace: string,
  channelId: string,
  parentId: string | null,
  pageSize: number,
): NetworkSyncDemand {
  const key = `messages:${namespace}:${channelId}:${parentId ?? "root"}:${pageSize}`;
  return {
    key,
    isResponse: (message) => {
      const fields = headersOf(message);
      if (!fields || fields.control !== "subset-end") return false;
      // useLiveInfiniteQuery は hasNextPage の判定のため pageSize+1 件を要求することがある。
      const limit = Number(fields.limit);
      if (limit !== pageSize && limit !== pageSize + 1) return false;
      const where = typeof fields.where === "string" ? fields.where : "";
      if (parentId === null) return /"?parent_id"?\s+IS\s+NULL/i.test(where);
      const bound = /"?parent_id"?\s*=\s*\$(\d+)/i.exec(where);
      if (!bound || !fields.params || typeof fields.params !== "object") return false;
      const params = fields.params as Record<string, unknown>;
      return String(params[bound[1]!]) === parentId;
    },
  };
}

/** eager コレクション用の要求キー（コレクションの種別と名前空間で分ける）。 */
export function collectionDemand(namespace: string, name: string): NetworkSyncDemand {
  return { key: `${name}:${namespace}` };
}

/**
 * 要求の初回ネットワーク同期が完了したか。demand が null のときは待機しない。
 */
export function useInitialNetworkSync(
  collection: object | null | undefined,
  demand: NetworkSyncDemand | null,
): boolean {
  const key = demand?.key ?? null;
  const [, notifySynced] = useState(0);
  // 要求の matcher はキーに含まれる値から作る。キーが変わったときだけ待ち直す。
  const isResponseRef = useRef(demand?.isResponse);
  isResponseRef.current = demand?.isResponse;

  useEffect(() => {
    if (!collection || !key) return;
    if (networkSyncStartedAt(collection, key) !== undefined) {
      notifySynced((count) => count + 1);
      return;
    }
    const awaitMatch = (collection as CollectionWithElectricUtils).utils?.awaitMatch;
    if (typeof awaitMatch !== "function") return;

    const startedAt = performance.timeOrigin + performance.now();
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const watch = () => {
      const isResponse = isResponseRef.current ?? isElectricSyncMessage;
      void awaitMatch
        .call((collection as CollectionWithElectricUtils).utils, isResponse, 10_000)
        .then(
          () => {
            if (cancelled) return;
            markSynced(collection, key, startedAt);
            notifySynced((count) => count + 1);
          },
          () => {
            // オフラインやスリープで待機が切れても、まだ同期していない。再び待つ。
            if (!cancelled) retry = setTimeout(watch, 2_000);
          },
        );
    };
    watch();
    return () => {
      cancelled = true;
      if (retry) clearTimeout(retry);
    };
  }, [collection, key]);

  return !!collection && !!key && networkSyncStartedAt(collection, key) !== undefined;
}
