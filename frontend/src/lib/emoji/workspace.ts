import { useCallback, useEffect, useMemo, useState } from "react";
import { createConfiguredApiClient, type ApiClient } from "../api/client";
import { joinUrl, resolvePublicConfig, type AppConfig } from "../config";
import { useOptionalCollections } from "../electric/collections-context";
import { resolveOfflineNamespace } from "../offline/identity";
import { readEmojiCatalog, writeEmojiCatalog } from "./catalogStore";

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
}

const states = new WeakMap<AppConfig, CatalogState>();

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
  };
  created.hydrated = readEmojiCatalog<WorkspaceEmoji>(key).then((stored) => {
    if (stored && created.checkedAt === 0) {
      created.emojis = stored.emojis;
      created.etag = stored.etag;
      created.checkedAt = stored.checkedAt;
      created.listeners.forEach((notify) => notify());
    }
  });
  if (typeof BroadcastChannel !== "undefined") {
    created.channel = new BroadcastChannel(CHANNEL);
    created.channel.onmessage = (event) => {
      // 他タブの更新・同期に追従する。自分は通知せず、ETagが同じなら304で終わる。
      if (event.data === key) {
        void refreshCatalog(config, createConfiguredApiClient(config), { force: true });
      }
    };
  }
  states.set(config, created);
  return created;
}

const isFresh = (state: CatalogState) =>
  state.checkedAt > 0 && Date.now() - state.checkedAt < EMOJI_CATALOG_FRESH_MS;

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
  client: Pick<ApiClient, "get" | "post">,
  options: RefreshOptions = {},
): Promise<void> {
  const state = catalogState(config);
  await state.hydrated;
  if (!options.force && !options.sync && isFresh(state)) return;
  if (state.request) return state.request;
  const request = (async () => {
    if (options.sync) await client.post("/api/emojis/sync");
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
    if (status !== 304 && Array.isArray(body)) {
      const changed = etag === null || etag !== state.etag;
      state.emojis = body;
      state.etag = etag;
      if (changed && options.broadcast) state.channel?.postMessage(state.key);
    }
    void writeEmojiCatalog(state.key, {
      emojis: state.emojis,
      etag: state.etag,
      checkedAt: state.checkedAt,
    });
    state.listeners.forEach((notify) => notify());
  })().finally(() => {
    state.request = undefined;
  });
  state.request = request;
  return request;
}

/**
 * 表示データにはあるが一覧にない名前を見つけたときだけ再検証する。
 * 一覧が未取得なら何もしない。同じETagのまま同じ名前では再試行せず、全体で最短5分間隔にする。
 */
export function noteUnknownEmoji(config: AppConfig, name: string): void {
  const state = states.get(config);
  if (!state || state.checkedAt === 0) return;
  if (state.emojis.some((emoji) => emoji.name === name || emoji.aliases?.includes(name))) return;
  if (state.request || (state.misses.has(name) && state.misses.get(name) === state.etag)) return;
  if (Date.now() - state.lastMissAt < EMOJI_MISS_INTERVAL_MS) return;
  state.lastMissAt = Date.now();
  state.misses.set(name, state.etag);
  void refreshCatalog(config, createConfiguredApiClient(config), {
    force: true,
    broadcast: true,
  }).catch(() => {});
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
    const onChanged = () => retry();
    window.addEventListener("workspace-emojis-changed", onChanged);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      active = false;
      state.listeners.delete(notify);
      window.removeEventListener("workspace-emojis-changed", onChanged);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [enabled, state, run, retry]);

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
