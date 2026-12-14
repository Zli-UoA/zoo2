/** 参照が 0 のチャンネル別コレクションを、残しておく最大数。 */
export const MAX_IDLE_CHANNELS = 8;
/** 最後に取得されてから、この時間は解放しない (保持の登録が描画より遅れる呼び出しの保護)。 */
export const IDLE_GRACE_MS = 30_000;
/** 先読みの解放を遅らせる時間。本表示の保持登録が先に済むようにする。 */
export const RELEASE_DEFER_MS = 1_000;

export interface ChannelRetentionOptions {
  /** チャンネルのコレクションを解放する。確定待ちの書き込みなどで解放できなければ false。 */
  cleanup: (channelId: string) => boolean;
  /** いまキャッシュにコレクションがあるチャンネル。 */
  cached: () => ReadonlySet<string>;
  maxIdle?: number;
  graceMs?: number;
  now?: () => number;
  /** 解放の判定を遅らせる。テストで差し替える。既定は `setTimeout`。 */
  schedule?: (run: () => void, delayMs: number) => void;
}

/**
 * チャンネル別コレクションの参照カウントと、アイドルの LRU による解放。
 *
 * 解放は release の直後に同期で行わない。画面遷移で A の保持解除が B の保持より先に走っても、
 * B のコレクションを消して二重に作り直さないよう、判定を遅らせて参照を再確認する。
 */
export function createChannelRetention({
  cleanup,
  cached,
  maxIdle = MAX_IDLE_CHANNELS,
  graceMs = IDLE_GRACE_MS,
  now = Date.now,
  schedule = (run, delayMs) => void setTimeout(run, delayMs),
}: ChannelRetentionOptions) {
  const refs = new Map<string, number>();
  const lastUsed = new Map<string, number>();
  let scheduled = false;

  const touch = (channelId: string) => {
    lastUsed.set(channelId, now());
  };

  const evict = () => {
    scheduled = false;
    const at = now();
    const idle = [...cached()]
      .filter((channelId) => (refs.get(channelId) ?? 0) === 0)
      .sort((a, b) => (lastUsed.get(a) ?? 0) - (lastUsed.get(b) ?? 0));
    let excess = idle.length - maxIdle;
    let retryAfter = 0;
    for (const channelId of idle) {
      if (excess <= 0) break;
      const remaining = graceMs - (at - (lastUsed.get(channelId) ?? 0));
      if (remaining > 0) {
        retryAfter = Math.max(retryAfter, remaining);
        continue;
      }
      if (!cleanup(channelId)) {
        retryAfter = Math.max(retryAfter, graceMs);
        continue;
      }
      lastUsed.delete(channelId);
      excess -= 1;
    }
    // 猶予中・書き込み待ちで残した分は、あとで判定し直す。
    if (excess > 0 && retryAfter > 0) requestEvict(retryAfter);
  };
  function requestEvict(delayMs = 0) {
    if (scheduled) return;
    scheduled = true;
    schedule(evict, delayMs);
  }

  const retain = (channelId: string) => {
    refs.set(channelId, (refs.get(channelId) ?? 0) + 1);
    touch(channelId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (refs.get(channelId) ?? 1) - 1;
      if (next > 0) refs.set(channelId, next);
      else refs.delete(channelId);
      touch(channelId);
      if (next === 0) requestEvict();
    };
  };

  /**
   * 参照が0のチャンネルを、猶予や上限を待たずに解放する (先読みだけが使った接続を閉じる)。
   * 先読みのアンマウントと本表示のマウントは同じコミットで起きうるので、本表示の保持登録
   * (effect) が済むまで判定を遅らせ、参照と書き込み待ちを再確認する。
   */
  const release = (channelId: string, delayMs = RELEASE_DEFER_MS) => {
    const requestedAt = now();
    schedule(() => {
      if ((refs.get(channelId) ?? 0) > 0 || !cached().has(channelId)) return;
      // 予約のあとに取得された (本表示の描画が済み、保持登録の effect を待っている) ものは、
      // 閉じずに LRU へ任せる。
      if ((lastUsed.get(channelId) ?? 0) > requestedAt) return;
      if (cleanup(channelId)) lastUsed.delete(channelId);
    }, delayMs);
  };

  /**
   * 同期に失敗したコレクションを、すぐ捨てる。次に取得する側 (本表示) が、停止したインスタンスでなく
   * 新しいもので初回同期をやり直せる。先読み自身の参照 (`ownRefs`) だけなら捨て、本表示も使っているとき
   * (それを超える参照) と書き込み待ちのときは捨てない。
   */
  const discard = (channelId: string, ownRefs = 1) => {
    if ((refs.get(channelId) ?? 0) > ownRefs || !cached().has(channelId)) return;
    if (cleanup(channelId)) lastUsed.delete(channelId);
  };

  return { retain, touch, evict, requestEvict, release, discard };
}
