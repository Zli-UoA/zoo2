import type { MessageReactionRow } from "./types";

/**
 * リアクション追加・解除の確定待ちの間だけ持つ、ローカルの楽観変更。
 *
 * 表示用のリアクションは `messages.display_data.reactions` に同梱されるため、
 * `message_reactions` の全履歴 Shape を購読せず、書き込みの REST 応答が
 * `messages` の変更として届くまでの差分だけをここに置く。
 */
export interface OptimisticReactionChange {
  /** 追加する行、または解除する元の行。 */
  row: MessageReactionRow;
  removed: boolean;
}

export interface OptimisticReactions {
  /** 追加を楽観的に反映する。戻り値で取り消す (確定後・失敗後)。 */
  add(row: MessageReactionRow): () => void;
  /** 解除を楽観的に反映する。戻り値で取り消す。 */
  remove(row: MessageReactionRow): () => void;
  /** 確定待ちの変更。 */
  changes(): readonly OptimisticReactionChange[];
  /** 確定待ちの変更が 1 件でもあるか。 */
  hasPending(): boolean;
  subscribe(listener: () => void): () => void;
  getVersion(): number;
}

function createStore(): OptimisticReactions {
  const entries = new Map<symbol, OptimisticReactionChange>();
  const listeners = new Set<() => void>();
  let version = 0;
  let snapshot: readonly OptimisticReactionChange[] = [];

  const emit = () => {
    version += 1;
    snapshot = [...entries.values()];
    for (const listener of listeners) listener();
  };
  const put = (change: OptimisticReactionChange) => {
    const key = Symbol(change.row.id);
    entries.set(key, change);
    emit();
    return () => {
      if (entries.delete(key)) emit();
    };
  };

  return {
    add: (row) => put({ row, removed: false }),
    remove: (row) => put({ row, removed: true }),
    changes: () => snapshot,
    hasPending: () => entries.size > 0,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getVersion: () => version,
  };
}

// アカウント切替・再構築で `messages` コレクションが作り直されたら、ストアも別になる。
const stores = new WeakMap<object, OptimisticReactions>();

/** `messages(channelId)` のコレクションごとに 1 つ持つ楽観リアクションのストア。 */
export function optimisticReactionsFor(owner: object): OptimisticReactions {
  let store = stores.get(owner);
  if (!store) {
    store = createStore();
    stores.set(owner, store);
  }
  return store;
}
