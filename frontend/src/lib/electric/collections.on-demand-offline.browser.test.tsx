import { renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { useMessageFeed } from "../../hooks/useRealtime";
import { resolveConfig } from "../config";
import { openOfflinePersistence, removeOfflineDatabase } from "../offline/persistence";
import { loadLegacyFeedCache } from "../offline/legacyFeedCacheInterim";
import { OfflineContext } from "../offline/offline-context";
import { forgetCollections, getCollections, type CollectionsBundle } from "./collections";
import { CollectionsProvider } from "./collections-context";
import { MESSAGE_PAGE_SIZE } from "./messageOrder";
import type { MessageRow } from "./types";

const channelId = "offline-coverage-channel";
const total = MESSAGE_PAGE_SIZE + 4;
const pad = (n: number) => String(n).padStart(4, "0");
const rows = Array.from({ length: total }, (_, index) => {
  const n = index + 1;
  return {
    id: `msg-${pad(n)}`,
    user_id: "u1",
    channel_id: channelId,
    content: `message ${n}`,
    parent_id: null as string | null,
    created_at: `2026-01-01 00:${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}.000`,
    updated_at: null,
    deleted_at: null,
    display_data: '{"emojis":{},"attachments":[],"reactions":[],"reply_count":0}',
    message_kind: "message",
    broadcast: "false",
    apub: "false",
  };
});

const state = { online: true };

/** subset snapshot は、要求された最新ページだけを返す。オフラインでは応答しない。 */
function shapeFetch(online: typeof state, maxLimit = Number.POSITIVE_INFINITY) {
  return vi.fn<typeof fetch>((input, init) => {
    const url = new URL(typeof input === "string" ? input : (input as Request).url);
    const hang = () =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    const live = url.searchParams.get("live") === "true" || url.searchParams.has("live_sse");
    if (live) return hang();
    if (!online.online) return hang();
    if (!url.pathname.endsWith("/messages")) {
      const users = url.pathname.endsWith("/users")
        ? Object.fromEntries(
            Object.entries({ id: "u1", user_name: "alice", display_name: "Alice" }).map(
              ([key, value]) => [key, String(value)],
            ),
          )
        : null;
      return Promise.resolve(
        new Response(
          JSON.stringify([
            { headers: { control: "up-to-date" } },
            ...(users ? [{ key: "u1", value: users, headers: { operation: "insert" } }] : []),
          ]),
          {
            headers: {
              "content-type": "application/json",
              "electric-handle": `h-${url.pathname}`,
              "electric-offset": "0_0",
              "electric-schema": JSON.stringify({ id: { type: "text" } }),
            },
          },
        ),
      );
    }
    if (!url.searchParams.has("subset__where") && !url.searchParams.has("subset__limit")) {
      return hang();
    }
    const params = JSON.parse(url.searchParams.get("subset__params") ?? "{}") as Record<
      string,
      string
    >;
    const where = url.searchParams.get("subset__where") ?? "true = true";
    const bound = /"created_at"\s*(=|<=|<)\s*\$(\d+)/.exec(where);
    let out = rows.filter((row) => row.deleted_at === null);
    if (bound) {
      const value = params[bound[2]!]!;
      out = out.filter((row) =>
        bound[1] === "<" ? row.created_at < value : row.created_at <= value,
      );
    }
    out = [...out].sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
    const limit = Number(url.searchParams.get("subset__limit") ?? out.length);
    // 別の要求 (例: キャッチアップの 150 件) の応答を止めて、要求ごとの同期を検証する。
    if (limit > maxLimit) return hang();
    const data = out.slice(0, limit).map((row) => ({
      key: row.id,
      value: Object.fromEntries(
        Object.entries(row).map(([key, value]) => [key, value === null ? null : String(value)]),
      ),
      headers: { operation: "insert", relation: ["public", "messages"] },
    }));
    return Promise.resolve(
      new Response(
        JSON.stringify({
          metadata: { xmin: "1", xmax: "1", xip_list: [], snapshot_mark: 1, database_lsn: "1" },
          data,
        }),
        {
          headers: {
            "content-type": "application/json",
            "electric-handle": "h-messages",
            "electric-offset": "0_0",
            "electric-schema": JSON.stringify({ id: { type: "text" } }),
          },
        },
      ),
    );
  });
}

function wrapper(bundle: CollectionsBundle) {
  return ({ children }: { children: ReactNode }) =>
    createElement(
      OfflineContext.Provider,
      {
        value: {
          isOnline: state.online,
          persistenceStatus: "ready",
          persistenceError: null,
          namespace,
          retryPersistence: () => {},
          clearUserData: async () => {},
        },
      },
      createElement(CollectionsProvider, { value: bundle, children }),
    );
}

async function cleanup(bundle: CollectionsBundle) {
  await Promise.all([
    bundle.messages(channelId).cleanup({ dependents: true }),
    bundle.users.cleanup({ dependents: true }),
  ]);
}

const namespace = `on-demand-offline-${crypto.randomUUID()}`;
const demandNamespace = `on-demand-demand-${crypto.randomUUID()}`;

afterEach(async () => {
  vi.unstubAllGlobals();
  forgetCollections(namespace);
  forgetCollections(demandNamespace);
  await removeOfflineDatabase(namespace);
  await removeOfflineDatabase(demandNamespace);
});

it("保存済みの最新ページはオフライン再読み込みでも settle し、未読の要求は loading のまま", async () => {
  const handle = await openOfflinePersistence(namespace);
  state.online = true;
  vi.stubGlobal("fetch", shapeFetch(state));
  const config = resolveConfig({
    DEV: true,
    VITE_SHAPE_MODE: "proxy",
    VITE_DEV_USER_ID: "u1",
  });
  const bundle = getCollections(config, { persistence: handle.persistence, namespace });

  // オンラインで最新ページを読むと、その要求 (filter/order/limit) が covered になる。
  const first = renderHook(() => useMessageFeed(channelId), { wrapper: wrapper(bundle) });
  await waitFor(() => expect(first.result.current.data?.length).toBe(MESSAGE_PAGE_SIZE), {
    timeout: 10_000,
  });
  expect(first.result.current.isLoading).toBe(false);
  // ネットワーク由来の更新が届いたので、キャッシュに無い行の不存在判定を出してよい。
  expect(first.result.current.isInitialSyncLoading).toBe(false);
  first.unmount();
  await cleanup(bundle);
  // 永続化の書き込みが SQLite に反映されるのを待つ。
  await new Promise((resolve) => setTimeout(resolve, 500));

  // リロードを模して、同じ DB からコレクションを作り直し、通信を止める。
  forgetCollections(namespace);
  const reloaded = getCollections(config, { persistence: handle.persistence, namespace });
  state.online = false;

  const offline = renderHook(() => useMessageFeed(channelId), { wrapper: wrapper(reloaded) });
  await waitFor(() => expect(offline.result.current.data?.length).toBe(MESSAGE_PAGE_SIZE), {
    timeout: 10_000,
  });
  expect(offline.result.current.isLoading).toBe(false);
  expect(offline.result.current.data?.at(-1)?.id).toBe(`msg-${pad(total)}`);
  // 保存済み行は出るが、初回ネットワーク同期が無いので既読境界はまだ確定しない。
  expect(offline.result.current.isInitialSyncLoading).toBe(true);
  // オフラインでは coverage の無い古いページを要求しない（hasOlder=false で loadOlder を止める）。
  expect(offline.result.current.hasOlder).toBe(false);
  offline.unmount();

  // 保存済みの要求と limit が違うものは、オフラインでは coverage が無く loading のまま。
  const uncovered = renderHook(() => useMessageFeed(channelId, { pageSize: 7 }), {
    wrapper: wrapper(reloaded),
  });
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  expect(uncovered.result.current.data?.length ?? 0).toBe(0);
  expect(uncovered.result.current.isLoading).toBe(true);
  uncovered.unmount();
  await cleanup(reloaded);
});

it("通常一覧 50 件の同期はキャッチアップ 150 件の要求を同期済みにしない", async () => {
  state.online = true;
  // 150 件の要求だけ応答せず、50 件の要求だけを同期させる。
  vi.stubGlobal("fetch", shapeFetch(state, MESSAGE_PAGE_SIZE + 1));
  const config = resolveConfig({
    DEV: true,
    VITE_SHAPE_MODE: "proxy",
    VITE_DEV_USER_ID: "u1",
  });
  const bundle = getCollections(config, { persistence: null, namespace: demandNamespace });
  const list = renderHook(() => useMessageFeed(channelId), { wrapper: wrapper(bundle) });
  try {
    await waitFor(() => expect(list.result.current.data?.length).toBe(MESSAGE_PAGE_SIZE), {
      timeout: 10_000,
    });
    expect(list.result.current.isInitialSyncLoading).toBe(false);

    const catchup = renderHook(() => useMessageFeed(channelId, { pageSize: 150 }), {
      wrapper: wrapper(bundle),
    });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(catchup.result.current.data?.length ?? 0).toBe(0);
    // コレクション単位ではなく要求単位なので、50 件が同期しても 150 件は未同期。
    expect(catchup.result.current.isInitialSyncLoading).toBe(true);
    catchup.unmount();
  } finally {
    list.unmount();
    await cleanup(bundle);
  }
});

it("load の後に live で新着が届いても、オフライン再読み込みで最新ページが出る", async () => {
  const handle = await openOfflinePersistence(namespace);
  state.online = true;
  vi.stubGlobal("fetch", shapeFetch(state));
  const config = resolveConfig({
    DEV: true,
    VITE_SHAPE_MODE: "proxy",
    VITE_DEV_USER_ID: "u1",
    VITE_TXID_MODE: "skip",
  });
  const bundle = getCollections(config, { persistence: handle.persistence, namespace });

  const first = renderHook(() => useMessageFeed(channelId), { wrapper: wrapper(bundle) });
  await waitFor(() => expect(first.result.current.data?.length).toBe(MESSAGE_PAGE_SIZE), {
    timeout: 10_000,
  });

  // 閲覧中に新着が 1 件届くと、窓のキー集合が変わって coverage が失われる。
  const liveRow = {
    ...rows[0]!,
    id: "msg-live",
    content: "live message",
    created_at: "2026-01-02 00:00:00.000",
  };
  // モックの行は Electric の wire 形式（値が文字列）なので、コレクション型へ合わせる。
  bundle.messages(channelId).insert(liveRow as unknown as MessageRow);
  await waitFor(() => expect(first.result.current.data?.at(-1)?.id).toBe(liveRow.id), {
    timeout: 10_000,
  });
  // 変更のたびに interim の控えへ最新ページが書き直される。
  await waitFor(async () => {
    const entry = await loadLegacyFeedCache<{ id: string }>(namespace, channelId);
    expect(entry?.source).toBe("interim");
    expect(entry?.rows.at(-1)?.id).toBe(liveRow.id);
  });
  first.unmount();
  await cleanup(bundle);
  // interim の控えが IndexedDB に書かれるのを待つ。
  await new Promise((resolve) => setTimeout(resolve, 500));

  // 同じ DB からコレクションを作り直して通信を止める。coverage は失われている。
  forgetCollections(namespace);
  const reloaded = getCollections(config, { persistence: handle.persistence, namespace });
  state.online = false;

  const offline = renderHook(() => useMessageFeed(channelId), { wrapper: wrapper(reloaded) });
  await waitFor(() => expect(offline.result.current.data?.length).toBe(MESSAGE_PAGE_SIZE), {
    timeout: 10_000,
  });
  expect(offline.result.current.data?.at(-1)?.id).toBe(liveRow.id);
  expect(offline.result.current.isLoading).toBe(false);
  offline.unmount();
  await cleanup(reloaded);
});
