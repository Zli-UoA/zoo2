import { useCallback, useEffect, useMemo, useState } from "react";
import { createConfiguredApiClient, type ApiClient } from "../api/client";
import { joinUrl, resolvePublicConfig, type AppConfig } from "../config";
import { useOptionalCollections } from "../electric/collections-context";
import { resolveOfflineNamespace } from "../offline/identity";
import { clearEmojiCatalogs, readEmojiCatalog, writeEmojiCatalog } from "./catalogStore";

export interface WorkspaceEmoji {
  width?: number | null;
  height?: number | null;
  name: string;
  url: string;
  category: string;
  aliases: string[];
}

/**
 * カタログはほとんど変わらないので、保存済みの一覧をこの期間は再取得せずに使う。
 * 期限後・起動時・タブ復帰時は `If-None-Match` で再検証し、変更がなければ304で済む。
 * 追加は、表示データにあるのに一覧にない名前を見つけたときだけ追従する。
 */
export const EMOJI_CATALOG_FRESH_MS = 24 * 60 * 60 * 1000;
/** 未知の名前を理由にした再検証の最短間隔（全体）。 */
export const EMOJI_MISS_INTERVAL_MS = 5 * 60 * 1000;
const CHANNEL = "zoo-workspace-emojis";

interface CatalogState {
  key: string;
  emojis: WorkspaceEmoji[];
  etag: string | null;
  checkedAt: number;
  hydrated: Promise<void>;
  request?: Promise<void>;
  /** 一覧にない名前を、そのときのETagとともに記憶し、ETagが変わるまで再試行しない。 */
  misses: Map<string, string | null>;
  lastMissAt: number;
  listeners: Set<() => void>;
  channel?: BroadcastChannel;
  /** 編集通知を受けたが、まだ再検証していない。表示中の部品がなくても失わない。 */
  stale: boolean;
  /** 編集通知の回数。取得の開始後に届いた編集を、その取得の成功で消さないために使う。 */
  editSeq: number;
  /** 進行中の取得が `POST /api/emojis/sync` を含むか。 */
  requestSynced: boolean;
}

let states = new WeakMap<AppConfig, CatalogState>();

/** テスト用: メモリと端末に保存した一覧を捨てる。 */
export async function resetWorkspaceEmojiCache(): Promise<void> {
  states = new WeakMap();
  await clearEmojiCatalogs();
}

// ブラウザーテスト・Storybook の後始末から呼ぶための入口（本番では登録しない）。
if (import.meta.env.MODE === "test" || import.meta.env.STORYBOOK) {
  (globalThis as { __zooResetEmojiCache?: () => Promise<void> }).__zooResetEmojiCache =
    resetWorkspaceEmojiCache;
}

function catalogState(config: AppConfig): CatalogState {
  let state = states.get(config);
  if (state) return state;
  const key = `${config.apiBaseUrl}|${resolveOfflineNamespace({ devUserId: config.devUserId, currentUserId: null })}`;
  const created: CatalogState = {
    key,
    emojis: [],
    etag: null,
    checkedAt: 0,
    hydrated: Promise.resolve(),
    misses: new Map(),
    lastMissAt: 0,
    listeners: new Set(),
    stale: false,
    editSeq: 0,
    requestSynced: false,
  };
  created.hydrated = readEmojiCatalog<WorkspaceEmoji>(key).then((stored) => {
    if (stored && created.checkedAt === 0) {
      created.emojis = stored.emojis;
      created.etag = stored.etag;
      created.checkedAt = stored.checkedAt;
      created.listeners.forEach((notify) => notify());
    }
  });
  // 編集を知らせる。一覧を使う部品がなくても期限を切り（保存済みの一覧も）、他タブにも伝える。
  const markStale = (announce: boolean) => {
    created.stale = true;
    created.editSeq += 1;
    // 保存の書き換えは編集した側だけが行う（通知を受けた側が古い一覧を書き戻さない）。
    if (announce) {
      void writeEmojiCatalog(created.key, {
        emojis: created.emojis,
        etag: created.etag,
        checkedAt: 0,
      });
    }
    if (announce) created.channel?.postMessage(created.key);
    if (created.listeners.size > 0 || created.request) {
      void refreshCatalog(config, createConfiguredApiClient(config), {
        force: true,
        broadcast: announce,
      }).catch(() => {});
    }
  };
  if (typeof BroadcastChannel !== "undefined") {
    created.channel = new BroadcastChannel(CHANNEL);
    // 他タブの編集・同期に追従する（自分は通知を返さない）。
    created.channel.onmessage = (event) => {
      if (event.data === key) markStale(false);
    };
  }
  // サーバー側の描画（window なし）では購読しない。
  if (typeof window !== "undefined") {
    window.addEventListener("workspace-emojis-changed", () => markStale(true));
  }
  states.set(config, created);
  return created;
}

const isFresh = (state: CatalogState) =>
  !state.stale && state.checkedAt > 0 && Date.now() - state.checkedAt < EMOJI_CATALOG_FRESH_MS;

interface RefreshOptions {
  /** 期限内でも再検証する（自分の編集・同期ボタン・他タブの通知・未知の名前）。 */
  force?: boolean;
  /** バックエンドの共有カタログも再検証させる（`POST /api/emojis/sync`）。 */
  sync?: boolean;
  /** 変更を他タブへ知らせる。通知を受けた側の再検証では付けない。 */
  broadcast?: boolean;
  signal?: AbortSignal;
}

/** 進行中の取得は共有し、複数の部品が同時に呼んでも接続・リクエストを増やさない。 */
export async function refreshCatalog(
  config: AppConfig,
  client: Pick<ApiClient, "get" | "request">,
  options: RefreshOptions = {},
): Promise<void> {
  const state = catalogState(config);
  await state.hydrated;
  const forced = options.force || options.sync;
  if (!forced && isFresh(state)) return;
  if (state.request && !forced) return state.request;
  // 進行中の取得は編集より前に始まった可能性がある。終わってから、あらためて再検証する。
  // 待つ間に別の取得が始まっていれば、それも終わるまで待つ（古い応答が後から上書きしない）。
  while (state.request) {
    const inflight = state.request;
    await inflight.catch(() => {});
    // 待つ間に始まった取得は、この呼び出しより後のものなので合流する。
    // ただし同期は、同期のPOSTを含む取得にだけ合流できる。
    if (state.request && state.request !== inflight && (!options.sync || state.requestSynced)) {
      return state.request;
    }
    if (state.request === inflight) break;
  }
  const startedAt = state.editSeq;
  const request = (async () => {
    // 応答は `{ etag }` で、書き込みの `data`・`txid` 形式ではないため `request` で読む。
    if (options.sync) await client.request("/api/emojis/sync", { method: "POST" });
    let status = 0;
    let etag: string | null = null;
    const body = await client.get<WorkspaceEmoji[] | undefined>("/api/emojis", {
      ifNoneMatch: state.etag ?? undefined,
      signal: options.signal,
      onResponse: (meta) => {
        status = meta.status;
        etag = meta.etag;
      },
    });
    state.checkedAt = Date.now();
    // 再検証に成功してはじめて期限切れの印を外す（失敗なら次の機会にもう一度確認する）。
    // 取得の開始後に届いた編集は、その後の再検証が成功するまで残す。
    state.stale = state.editSeq !== startedAt;
    if (status !== 304 && Array.isArray(body)) {
      const changed = etag === null || etag !== state.etag;
      state.emojis = body;
      state.etag = etag;
      if (changed && options.broadcast) state.channel?.postMessage(state.key);
    }
    void writeEmojiCatalog(state.key, {
      emojis: state.emojis,
      etag: state.etag,
      checkedAt: state.stale ? 0 : state.checkedAt,
    });
    state.listeners.forEach((notify) => notify());
  })().finally(() => {
    state.request = undefined;
    state.requestSynced = false;
  });
  state.request = request;
  state.requestSynced = Boolean(options.sync);
  return request;
}

/**
 * 表示データにはあるが一覧にない名前を見つけたときだけ再検証する。
 * 一覧が未取得なら何もしない。同じETagのまま同じ名前では再試行せず、全体で最短5分間隔にする。
 */
export function noteUnknownEmoji(config: AppConfig, name: string): void {
  // 連合リアクション（`apub:`）はワークスペースの一覧にない。
  if (name.startsWith("apub:")) return;
  const state = catalogState(config);
  // 保存済みの一覧の復元を待ってから照合する（起動直後の表示で見落とさない）。
  void state.hydrated.then(() => noteUnknownAfterHydration(config, state, name));
}

function noteUnknownAfterHydration(config: AppConfig, state: CatalogState, name: string): void {
  if (state.checkedAt === 0) return;
  if (state.emojis.some((emoji) => emoji.name === name || emoji.aliases?.includes(name))) return;
  if (state.request || (state.misses.has(name) && state.misses.get(name) === state.etag)) return;
  if (Date.now() - state.lastMissAt < EMOJI_MISS_INTERVAL_MS) return;
  state.lastMissAt = Date.now();
  const tried = state.etag;
  state.misses.set(name, tried);
  void refreshCatalog(config, createConfiguredApiClient(config), {
    force: true,
    broadcast: true,
  }).catch(() => {
    // 失敗した再検証は確認済みにしない（5分後に同じ名前でやり直せる）。
    if (state.misses.get(name) === tried) state.misses.delete(name);
  });
}

export function useWorkspaceEmojis(enabled = true) {
  const collections = useOptionalCollections();
  const config = useMemo(() => collections?.config ?? resolvePublicConfig(), [collections]);
  const client = useMemo(() => createConfiguredApiClient(config), [config]);
  const state = catalogState(config);
  const [, rerender] = useState(0);
  const [loading, setLoading] = useState(enabled && !isFresh(state));
  const [failed, setFailed] = useState(false);
  const [syncing, setSyncing] = useState(false);

  const run = useCallback(
    async (options: RefreshOptions) => {
      setFailed(false);
      try {
        await refreshCatalog(config, client, options);
      } catch {
        if (catalogState(config).checkedAt === 0) setFailed(true);
      }
    },
    [client, config],
  );
  const retry = useCallback(() => {
    setLoading(true);
    void run({ force: true, broadcast: true }).finally(() => setLoading(false));
  }, [run]);
  const sync = useCallback(async () => {
    setSyncing(true);
    try {
      // 失敗は呼び出し側（設定画面）が表示するため、ここでは握りつぶさない。
      await refreshCatalog(config, client, { force: true, sync: true, broadcast: true });
    } finally {
      setSyncing(false);
    }
  }, [client, config]);

  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      return;
    }
    const notify = () => rerender((n) => n + 1);
    state.listeners.add(notify);
    let active = true;
    void state.hydrated.then(() => {
      if (!active) return;
      notify();
      if (isFresh(state)) setLoading(false);
    });
    void run({}).finally(() => active && setLoading(false));
    // 固定周期のポーリングはしない。表示に戻ったとき、24時間を過ぎていれば再検証する。
    const onVisible = () => {
      if (document.visibilityState !== "hidden") void run({});
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      active = false;
      state.listeners.delete(notify);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [enabled, state, run]);

  return {
    emojis: state.emojis,
    loading,
    failed,
    syncing,
    retry,
    sync,
    imageUrl: (url: string) => (/^\/(?!\/)/.test(url) ? joinUrl(config.apiBaseUrl, url) : url),
  };
}

/** 表示データの絵文字名が一覧にないとき、追加された可能性として再検証を促す。 */
export function useUnknownEmojiReporter(): (name: string) => void {
  const collections = useOptionalCollections();
  const config = useMemo(() => collections?.config ?? resolvePublicConfig(), [collections]);
  return useCallback((name: string) => noteUnknownEmoji(config, name), [config]);
}
