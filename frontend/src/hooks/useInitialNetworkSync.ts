import { useEffect, useState } from "react";

/**
 * _interim_（RC 移行用）: コレクションの初回ネットワーク同期が終わったかを記録する。
 *
 * RC の `LiveQueryStatusFlags` は isLoading / isReady / isLoadingError / isCrashed /
 * isSyncError / health だけで、「初回ネットワーク同期が完了した」ことを示す旗がない。
 * `HealthNode` にもネットワーク由来かどうかの情報はない。network-first の期限切れで
 * 保存済み行から ready になると isLoading が落ちるため、その旗を代用すると
 * 「キャッシュに無い行は存在しない」という判定を早めてしまう（投稿先の消去・既読境界）。
 *
 * `subscribeChanges` の変更には origin / metadata が載らないため、ここでは Electric
 * コレクションの公開ユーティリティ `utils.awaitMatch` で、ネットワーク由来の change
 * または up-to-date を 1 度だけ待つ。保存済み行の復元やローカルの楽観更新は
 * このストリームを通らないので、同期完了と数えない。タイムアウトや停止で失敗したら
 * アンマウントまで再待機し、オンライン復帰後の届きを逃さない。
 *
 * RC に明示的な旗が追加されたら、このフックは削除する。新しい汎用レイヤは作らず、
 * 必要な 3 つのフックからだけ呼ぶ。
 */
type CollectionWithElectricUtils = {
  utils?: {
    awaitMatch?: (match: (message: unknown) => boolean, timeout?: number) => Promise<boolean>;
  };
};

/** コレクションのインスタンス単位で、ネットワーク由来の更新を受け取った事実を残す。 */
const networkSynced = new WeakSet<object>();

function isElectricSyncMessage(message: unknown): boolean {
  if (!message || typeof message !== "object") return false;
  const headers = (message as { headers?: unknown }).headers;
  if (!headers || typeof headers !== "object") return false;
  const fields = headers as { operation?: unknown; control?: unknown };
  // Electric の change message は operation、初期同期の完了は control: up-to-date で届く。
  return typeof fields.operation === "string" || fields.control === "up-to-date";
}

export function useInitialNetworkSync(collection: object | null | undefined): boolean {
  const [synced, setSynced] = useState(() => !!collection && networkSynced.has(collection));

  useEffect(() => {
    if (!collection) {
      setSynced(false);
      return;
    }
    if (networkSynced.has(collection)) {
      setSynced(true);
      return;
    }
    setSynced(false);
    const awaitMatch = (collection as CollectionWithElectricUtils).utils?.awaitMatch;
    if (typeof awaitMatch !== "function") return;

    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const watch = () => {
      void awaitMatch
        .call((collection as CollectionWithElectricUtils).utils, isElectricSyncMessage, 10_000)
        .then(
          () => {
            if (cancelled) return;
            networkSynced.add(collection);
            setSynced(true);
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
  }, [collection]);

  return synced;
}
