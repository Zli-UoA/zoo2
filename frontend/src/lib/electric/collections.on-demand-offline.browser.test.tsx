import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { useMessageFeed } from "../../hooks/useRealtime";
import { resolveConfig } from "../config";
import { openOfflinePersistence, removeOfflineDatabase } from "../offline/persistence";
import { loadFeedCache } from "../offline/feedCache";
import { OfflineContext } from "../offline/offline-context";
import { forgetCollections, getCollections, type CollectionsBundle } from "./collections";
import { CollectionsProvider } from "./collections-context";
import { MESSAGE_PAGE_SIZE } from "./messageOrder";
import type { MessageRow } from "./types";

// Electric の retry と OPFS の並列実行で遅れることがあるため、このファイルだけ長めに待つ。
vi.setConfig({ testTimeout: 60_000 });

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

interface SnapshotHandle {
  /** 次の subset snapshot で Electric が配信する追加行（同期で確定した行）。 */
  rows: Array<Record<string, unknown>>;
  position?: string;
  streams?: Array<ReadableStreamDefaultController<Uint8Array>>;
}

function electricRow(row: Record<string, unknown>, operation: "insert" | "update" = "insert") {
  return {
    key: row.id,
    value: Object.fromEntries(
      Object.entries(row).map(([key, value]) => [
        key,
        value === null ? null : String(value as string | number | boolean),
      ]),
    ),
    headers: { operation, relation: ["public", "messages"] },
  };
}

/**
 * subset snapshot は、要求された最新ページだけを返す。オフラインでは応答しない。
 * `snapshot.rows` を渡すと、Electric のストリームから届いた行として snapshot に載せる
 * （楽観更新ではなく同期で確定した行を届けるテスト用）。
 */
function shapeFetch(
  online: typeof state,
  maxLimit = Number.POSITIVE_INFINITY,
  snapshot?: SnapshotHandle,
) {
  return vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(typeof input === "string" ? input : (input as Request).url);
    const hang = () =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    if (!online.online) return hang();
    const live = url.searchParams.get("live") === "true" || url.searchParams.has("live_sse");
    const messageShape = url.pathname.endsWith("/messages");
    const messageHeaders = {
      "electric-handle": "h-messages",
      "electric-offset": "0_0",
      "electric-cursor": "test-cursor",
      "electric-schema": JSON.stringify({ id: { type: "text" } }),
    };
    const streams = messageShape ? snapshot?.streams : undefined;
    if (live) {
      if (!streams) return hang();
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            streams.push(controller);
          },
        }),
        { headers: { ...messageHeaders, "content-type": "text/event-stream" } },
      );
    }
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
      if (!streams) return hang();
      return new Response(JSON.stringify([{ headers: { control: "up-to-date" } }]), {
        headers: { ...messageHeaders, "content-type": "application/json" },
      });
    }
    const params = JSON.parse(url.searchParams.get("subset__params") ?? "{}") as Record<
      string,
      string
    >;
    const where = url.searchParams.get("subset__where") ?? "true = true";
    const bound = /"created_at"\s*(=|<=|<)\s*\$(\d+)/.exec(where);
    let out: Array<Record<string, unknown>> = [...rows, ...(snapshot?.rows ?? [])].filter(
      (row) => row.deleted_at === null,
    );
    if (bound) {
      const value = params[bound[2]!]!;
      out = out.filter((row) => {
        const created = String(row.created_at);
        return bound[1] === "<" ? created < value : created <= value;
      });
    }
    out = [...out].sort((a, b) => (String(a.created_at) < String(b.created_at) ? 1 : -1));
    const limit = Number(url.searchParams.get("subset__limit") ?? out.length);
    // 別の要求 (例: キャッチアップの 150 件) の応答を止めて、要求ごとの同期を検証する。
    if (limit > maxLimit) return hang();
    const data = out.slice(0, limit).map((row) => electricRow(row));
    return new Response(
      JSON.stringify({
        metadata: {
          xmin: "1",
          xmax: "1",
          xip_list: [],
          snapshot_mark: 1,
          database_lsn: snapshot?.position ?? "1",
        },
        data,
      }),
      { headers: { ...messageHeaders, "content-type": "application/json" } },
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
  // 最新ページの控えが IndexedDB に保存されるのを待つ。
  await waitFor(
    async () => {
      const entry = await loadFeedCache<{ id: string }>(namespace, channelId);
      expect(entry?.rows ?? []).toHaveLength(MESSAGE_PAGE_SIZE);
    },
    { timeout: 15_000, interval: 250 },
  );
  first.unmount();
  await cleanup(bundle);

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

  // _interim_: 控えは通常一覧の最新ページなので、limit が違う要求でも同じ本文を表示する。
  // 控えには古いページが無く、hasOlder は false で loadOlder を止める。
  const cached = renderHook(() => useMessageFeed(channelId, { pageSize: 7 }), {
    wrapper: wrapper(reloaded),
  });
  await waitFor(() => expect(cached.result.current.data?.length).toBe(MESSAGE_PAGE_SIZE), {
    timeout: 10_000,
  });
  expect(cached.result.current.hasOlder).toBe(false);
  cached.unmount();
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
    await waitFor(() => expect(catchup.result.current.data?.length).toBe(MESSAGE_PAGE_SIZE));
    // 通常一覧の控えは表示できるが、150 件の要求はネットワーク応答を待つ。
    expect(catchup.result.current.isInitialSyncLoading).toBe(true);
    expect(catchup.result.current.hasOlder).toBe(false);
    catchup.unmount();
  } finally {
    list.unmount();
    await cleanup(bundle);
  }
});

it("楽観更新中で未確定の投稿は控えに保存しない", async () => {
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

  const feed = renderHook(() => useMessageFeed(channelId), { wrapper: wrapper(bundle) });
  await waitFor(() => expect(feed.result.current.data?.length).toBe(MESSAGE_PAGE_SIZE), {
    timeout: 10_000,
  });
  await waitFor(
    async () => {
      const entry = await loadFeedCache<{ id: string }>(namespace, channelId);
      expect(entry?.rows ?? []).toHaveLength(MESSAGE_PAGE_SIZE);
    },
    { timeout: 15_000, interval: 250 },
  );

  // POST /api/messages の応答を待ち、Electric にも届いていない行は base に無い。
  const pendingRow = {
    ...rows[0]!,
    id: "msg-pending",
    content: "unconfirmed message",
    created_at: "2026-01-02 00:00:00.000",
  };
  void bundle.messages(channelId).insert(pendingRow as unknown as MessageRow);
  await waitFor(() => expect(feed.result.current.data?.at(-1)?.id).toBe(pendingRow.id), {
    timeout: 10_000,
  });
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  const entry = await loadFeedCache<{ id: string }>(namespace, channelId);
  // 新しい行で窓が 1 件ずれても、未送信の行は控えに混ざらない。
  expect(entry?.rows.length ?? 0).toBeLessThanOrEqual(MESSAGE_PAGE_SIZE);
  expect(entry?.rows.some((row) => row.id === pendingRow.id)).toBe(false);
  feed.unmount();
  await cleanup(bundle);
});

it.each([MESSAGE_PAGE_SIZE, 150])(
  "取得窓 %i 件の確定行は会話を離れてもオフラインで最新50件を復元できる",
  async (pageSize) => {
    const handle = await openOfflinePersistence(namespace);
    state.online = true;
    const confirmedRow = {
      ...rows[0]!,
      id: "msg-confirmed",
      content: "confirmed message",
      created_at: "2026-01-03 00:00:00.000",
    };
    const snapshot: SnapshotHandle = { rows: [confirmedRow] };
    vi.stubGlobal("fetch", shapeFetch(state, Number.POSITIVE_INFINITY, snapshot));
    const config = resolveConfig({
      DEV: true,
      VITE_SHAPE_MODE: "proxy",
      VITE_DEV_USER_ID: "u1",
    });
    const bundle = getCollections(config, { persistence: handle.persistence, namespace });

    const feed = renderHook(() => useMessageFeed(channelId, { pageSize }), {
      wrapper: wrapper(bundle),
    });
    await waitFor(
      () => {
        expect(feed.result.current.data?.at(-1)?.id).toBe(confirmedRow.id);
        expect(feed.result.current.isInitialSyncLoading).toBe(false);
      },
      { timeout: 10_000 },
    );
    feed.unmount();
    await waitFor(async () => {
      const entry = await loadFeedCache<{ id: string }>(namespace, channelId);
      expect(entry?.rows).toHaveLength(MESSAGE_PAGE_SIZE);
      expect(entry?.rows.at(-1)?.id).toBe(confirmedRow.id);
    });
    await cleanup(bundle);

    // 同じ DB からコレクションを作り直して通信を止める。
    forgetCollections(namespace);
    const reloaded = getCollections(config, { persistence: handle.persistence, namespace });
    state.online = false;

    const offline = renderHook(() => useMessageFeed(channelId), { wrapper: wrapper(reloaded) });
    await waitFor(() => expect(offline.result.current.data?.at(-1)?.id).toBe(confirmedRow.id), {
      timeout: 10_000,
    });
    expect(offline.result.current.isLoading).toBe(false);
    offline.unmount();
    await cleanup(reloaded);
  },
);

it("別タブの保存後も、同じコレクションで受け取った新着と削除を控えに反映する", async () => {
  state.online = true;
  const fromOther = { ...rows[0]!, id: "other-tab", created_at: "2026-01-02 00:00:00.000" };
  const newest = { ...rows[0]!, id: "incoming", created_at: "2026-01-03 00:00:00.000" };
  const snapshot: SnapshotHandle = { rows: [], position: "10", streams: [] };
  vi.stubGlobal("fetch", shapeFetch(state, Number.POSITIVE_INFINITY, snapshot));
  const config = resolveConfig({ DEV: true, VITE_SHAPE_MODE: "proxy", VITE_DEV_USER_ID: "u1" });
  const options = { persistence: null, namespace: demandNamespace };
  const first = getCollections(config, options);
  const open = (bundle: CollectionsBundle) =>
    renderHook(() => useMessageFeed(channelId), { wrapper: wrapper(bundle) });
  const expectSaved = (id: string, position: bigint) =>
    waitFor(
      async () => {
        const saved = await loadFeedCache<MessageRow>(demandNamespace, channelId);
        expect(saved?.rows.at(-1)?.id).toBe(id);
        expect(saved?.observation?.position).toBe(position);
      },
      { timeout: 10_000 },
    );
  const tabA = open(first);
  try {
    await expectSaved(rows.at(-1)!.id, 10n);
    await waitFor(() => expect(snapshot.streams).toHaveLength(1));
    const liveA = snapshot.streams![0]!;
    snapshot.rows = [fromOther];
    snapshot.position = "20";
    const second = getCollections({ ...config }, options);
    const tabB = open(second);
    try {
      await expectSaved(fromOther.id, 20n);
    } finally {
      tabB.unmount();
      await cleanup(second);
    }

    const send = async (position: string, changes: ReturnType<typeof electricRow>[]) => {
      await act(async () => {
        const events = [
          ...changes,
          { headers: { control: "up-to-date", global_last_seen_lsn: position } },
        ];
        liveA.enqueue(
          new TextEncoder().encode(
            events.map((item) => `data: ${JSON.stringify(item)}\n\n`).join(""),
          ),
        );
      });
    };
    await send("30", [electricRow(fromOther), electricRow(newest)]);
    await waitFor(() => expect(tabA.result.current.data?.at(-1)?.id).toBe(newest.id));
    await expectSaved(newest.id, 30n);

    await send("40", [electricRow({ ...newest, deleted_at: "2026-01-04 00:00:00.000" }, "update")]);
    await waitFor(() => expect(tabA.result.current.data?.at(-1)?.id).toBe(fromOther.id));
    tabA.unmount();
    await expectSaved(fromOther.id, 40n);
  } finally {
    tabA.unmount();
    await cleanup(first);
  }
});

it("別タブを閉じた後、同じコレクションの再同期が WAL 位置なしでも控えを更新する", async () => {
  state.online = true;
  const fromOther = { ...rows[0]!, id: "other-tab", created_at: "2026-01-02 00:00:00.000" };
  const newest = { ...rows[0]!, id: "after-reopen", created_at: "2026-01-03 00:00:00.000" };
  const snapshot: SnapshotHandle = { rows: [], position: "10", streams: [] };
  vi.stubGlobal("fetch", shapeFetch(state, Number.POSITIVE_INFINITY, snapshot));
  const config = resolveConfig({ DEV: true, VITE_SHAPE_MODE: "proxy", VITE_DEV_USER_ID: "u1" });
  const options = { persistence: null, namespace: demandNamespace };
  const first = getCollections(config, options);
  const source = first.messages(channelId);
  const open = (bundle: CollectionsBundle) =>
    renderHook(() => useMessageFeed(channelId), { wrapper: wrapper(bundle) });
  const expectSaved = async (id: string) => {
    let saved: Awaited<ReturnType<typeof loadFeedCache<MessageRow>>> = null;
    await waitFor(
      async () => {
        saved = await loadFeedCache<MessageRow>(demandNamespace, channelId);
        expect(saved?.rows.at(-1)?.id).toBe(id);
      },
      { timeout: 10_000 },
    );
    return saved!;
  };

  const firstOpen = open(first);
  try {
    const initial = await expectSaved(rows.at(-1)!.id);
    firstOpen.unmount();
    await cleanup(first);
    snapshot.rows = [fromOther];
    snapshot.position = "20";
    const second = getCollections({ ...config }, options);
    const tabB = open(second);
    let other;
    try {
      other = await expectSaved(fromOther.id);
    } finally {
      tabB.unmount();
      await cleanup(second);
    }

    snapshot.rows = [fromOther, newest];
    // SDK が空文字を受理する形式で、比較できる WAL 位置がない応答を再現する。
    snapshot.position = "";
    const reopened = open(first);
    try {
      expect(first.messages(channelId)).toBe(source);
      await waitFor(() => expect(reopened.result.current.data?.at(-1)?.id).toBe(newest.id));
      const saved = await expectSaved(newest.id);
      expect(saved.observation?.source).toBe(initial.observation?.source);
      expect(saved.observation?.position).toBeUndefined();
      expect(saved.observation?.startedAt).toBeGreaterThanOrEqual(other.observation!.observedAt);
    } finally {
      reopened.unmount();
    }
  } finally {
    firstOpen.unmount();
    await cleanup(first);
  }
});

it("WAL 位置のある過去ページを読み足しても、別タブの新しい控えを維持する", async () => {
  state.online = true;
  const newest = { ...rows[0]!, id: "other-tab", created_at: "2026-01-02 00:00:00.000" };
  const snapshot: SnapshotHandle = { rows: [], position: "10" };
  vi.stubGlobal("fetch", shapeFetch(state, Number.POSITIVE_INFINITY, snapshot));
  const config = resolveConfig({ DEV: true, VITE_SHAPE_MODE: "proxy", VITE_DEV_USER_ID: "u1" });
  const options = { persistence: null, namespace: demandNamespace };
  const first = getCollections(config, options);
  const open = (bundle: CollectionsBundle) =>
    renderHook(() => useMessageFeed(channelId), { wrapper: wrapper(bundle) });
  const getCache = () => loadFeedCache<MessageRow>(demandNamespace, channelId);
  const tabA = open(first);
  try {
    await waitFor(async () => expect((await getCache())?.observation?.position).toBe(10n));
    expect(tabA.result.current.hasOlder).toBe(true);

    snapshot.rows = [newest];
    snapshot.position = "";
    const second = getCollections({ ...config }, options);
    const tabB = open(second);
    try {
      await waitFor(async () => {
        const saved = await getCache();
        expect(saved?.rows.at(-1)?.id).toBe(newest.id);
        expect(saved?.observation?.position).toBeUndefined();
      });
    } finally {
      tabB.unmount();
      await cleanup(second);
    }

    snapshot.position = "30";
    await act(async () => {
      await tabA.result.current.loadOlder();
    });
    await waitFor(() => expect(tabA.result.current.data).toHaveLength(total));
    expect(tabA.result.current.data?.at(-1)?.id).toBe(rows.at(-1)?.id);
    expect((await getCache())?.rows.at(-1)?.id).toBe(newest.id);
  } finally {
    tabA.unmount();
    await cleanup(first);
  }
});
