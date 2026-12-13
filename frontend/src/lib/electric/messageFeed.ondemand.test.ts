// @vitest-environment happy-dom
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { resolveConfig } from "../config";
import { useUnreadHistory } from "../../hooks/useUnreadHistory";
import { useMessageFeed } from "../../hooks/useRealtime";
import { getCollections } from "./collections";
import { CollectionsProvider } from "./collections-context";
import { MESSAGE_PAGE_SIZE } from "./messageOrder";

afterEach(() => vi.unstubAllGlobals());

const TOTAL = MESSAGE_PAGE_SIZE * 3 + 7;
const channelId = "ondemand-channel";
const pad = (n: number) => String(n).padStart(4, "0");
/** 古い順に msg-0001 ... (created_at も同じ順)。 */
const rows = Array.from({ length: TOTAL }, (_, index) => {
  const n = index + 1;
  return {
    id: `msg-${pad(n)}`,
    user_id: "u1",
    channel_id: channelId,
    content: `message ${n}`,
    created_at: `2026-01-01 00:${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}.000`,
    updated_at: null,
    deleted_at: null,
    parent_id: null as string | null,
    display_data: '{"emojis":{},"attachments":[],"reactions":[],"reply_count":0}',
    message_kind: "message",
    broadcast: "false",
    apub: "false",
  };
});
rows[64]!.created_at = rows[63]!.created_at;

/** Electric の subset snapshot を、必要な範囲だけで再現する (`parent_id IS NULL` と `created_at < $1`)。 */
function subsetPage(params: URLSearchParams) {
  const values = JSON.parse(params.get("subset__params") ?? "{}") as Record<string, string>;
  const where = params.get("subset__where") ?? "true = true";
  let out = rows.filter((row) => row.deleted_at === null);
  if (/"parent_id"\s+IS\s+NULL/i.test(where)) out = out.filter((row) => row.parent_id === null);
  const bound = /"created_at"\s*(<=|>=|=|<)\s*\$(\d+)/.exec(where);
  const any = /"id"\s*=\s*ANY\(\$(\d+)\)/.exec(where);
  if (any) {
    const ids = JSON.parse(`[${values[any[1]!]!.slice(1, -1)}]`) as string[];
    out = out.filter((row) => ids.includes(row.id));
  } else if (bound) {
    const value = values[bound[2]!]!;
    out = out.filter((row) =>
      bound[1] === "<"
        ? row.created_at < value
        : bound[1] === "<="
          ? row.created_at <= value
          : row.created_at === value,
    );
  }
  const sign = params.get("subset__order_by")?.includes("DESC") ? -1 : 1;
  out = [...out].sort((a, b) => a.created_at.localeCompare(b.created_at) * sign);
  return out.slice(0, Number(params.get("subset__limit") ?? out.length));
}

function idPage(start: number, end: number, hasMore = true) {
  return {
    ids: rows.slice(start, end).map((row) => row.id),
    edge: rows[end - 1]!,
    has_more: hasMore,
  };
}

function installShapeMock(
  requests: URLSearchParams[],
  continuations: URL[] = [],
  continuationResponse = (_signal?: AbortSignal | null) =>
    Promise.resolve(Response.json(idPage(64, 114))),
  rejectFirstHistorySnapshot = false,
) {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((input, init) => {
      const url = new URL(
        typeof input === "string" ? input : (input as Request).url,
        location.href,
      );
      if (url.pathname.endsWith("/read-state")) {
        continuations.push(url);
        return continuationResponse(init?.signal);
      }
      const hang = () =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        });
      const live = url.searchParams.get("live") === "true" || url.searchParams.has("live_sse");
      if (!url.pathname.endsWith("/messages")) {
        // users など、ほかの Shape は、空の同期済みの応答を返す (live の購読は取得中のまま)。
        if (live) return hang();
        return Promise.resolve(
          new Response(JSON.stringify([{ headers: { control: "up-to-date" } }]), {
            headers: {
              "content-type": "application/json",
              "electric-handle": `h-${url.pathname}`,
              "electric-offset": "0_0",
              "electric-schema": JSON.stringify({ id: { type: "text" } }),
            },
          }),
        );
      }
      requests.push(url.searchParams);
      if (!url.searchParams.has("subset__where") && !url.searchParams.has("subset__limit")) {
        // ストリーム (変更の購読)。応答せず、取得中のままにする。
        return hang();
      }
      if (rejectFirstHistorySnapshot && url.searchParams.get("subset__where")?.includes("ANY")) {
        rejectFirstHistorySnapshot = false;
        return Promise.resolve(Response.json({ error: "fixture unavailable" }, { status: 403 }));
      }
      const data = subsetPage(url.searchParams).map((row) => ({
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
    }),
  );
}

function bundleFor(namespace: string) {
  return getCollections(
    resolveConfig({ DEV: true, VITE_SHAPE_MODE: "proxy", VITE_DEV_USER_ID: "u1" }),
    { namespace, persistence: null },
  );
}

it("loads only one page per request and widens the range page by page", async () => {
  const requests: URLSearchParams[] = [];
  installShapeMock(requests);
  const bundle = bundleFor("ondemand-feed-test");
  const { result, unmount } = renderHook(() => useMessageFeed(channelId), {
    wrapper: ({ children }: { children: ReactNode }) =>
      createElement(CollectionsProvider, { value: bundle, children }),
  });
  try {
    await waitFor(() => expect(result.current.data?.length).toBe(MESSAGE_PAGE_SIZE), {
      timeout: 3_000,
    });
    // 古い順に並べる。最新の 1 ページだけで、先頭は「新しい方から 50 件目」。
    expect(result.current.data?.at(-1)?.id).toBe(`msg-${pad(TOTAL)}`);
    expect(result.current.data?.[0]?.id).toBe(`msg-${pad(TOTAL - MESSAGE_PAGE_SIZE + 1)}`);
    expect(result.current.hasOlder).toBe(true);

    await act(async () => {
      await result.current.loadOlder();
    });
    await waitFor(() => expect(result.current.data?.length).toBe(MESSAGE_PAGE_SIZE * 2), {
      timeout: 3_000,
    });
    expect(result.current.data?.[0]?.id).toBe(`msg-${pad(TOTAL - MESSAGE_PAGE_SIZE * 2 + 1)}`);

    // 全件を取るフォールバック (ページの要求ではない取得) になっていない。
    // `stringSort: "lexical"` と、同じ設定のインデックスが外れると、ここで失敗する。
    // 取得したのは、ページの要求 (limit と order_by つき) と、境界の確認 (同じ時刻の行を数える。数行だけ) だけ。
    const snapshots = requests.filter((params) => params.has("subset__where"));
    expect(snapshots.length).toBeGreaterThan(0);
    const pages = snapshots.filter((params) => params.has("subset__limit"));
    expect(pages.length).toBeGreaterThanOrEqual(2);
    for (const params of pages) {
      expect(params.get("subset__order_by")).toMatch(/created_at.*DESC/i);
      expect(Number(params.get("subset__limit"))).toBeLessThanOrEqual(MESSAGE_PAGE_SIZE + 1);
    }
    for (const params of snapshots.filter((value) => !value.has("subset__limit"))) {
      expect(params.get("subset__where")).toMatch(/"created_at"\s*(=|<=)\s*\$1/);
    }
    expect(bundle.messages(channelId).size).toBeLessThanOrEqual(MESSAGE_PAGE_SIZE * 2 + 1);
  } finally {
    unmount();
    await Promise.all([
      bundle.messages(channelId).cleanup(),
      bundle.users.cleanup(),
      bundle.reactions(channelId).cleanup(),
    ]);
  }
});

it("fetches one bounded ID set per unread page on the existing Shape", async () => {
  const requests: URLSearchParams[] = [];
  const continuations: URL[] = [];
  installShapeMock(requests, continuations);
  const bundle = bundleFor("ondemand-unread-test");
  const anchor = rows[39]!;
  const initial = { older: { ...idPage(14, 39), edge: rows[14]! }, newer: idPage(39, 64) };
  const { result, rerender, unmount } = renderHook(
    ({ latestCutoff }) => {
      const latest = useMessageFeed(channelId);
      const visible = latest.data?.filter((row) => row.id >= latestCutoff);
      const history = useUnreadHistory(
        channelId,
        latest.isInitialSyncLoading ? null : anchor,
        initial,
        visible ?? [],
        "reader",
        [],
      );
      return { history, latest };
    },
    {
      initialProps: { latestCutoff: "" },
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(CollectionsProvider, { value: bundle, children }),
    },
  );
  try {
    await waitFor(() => expect(result.current.history.rows).toHaveLength(50), { timeout: 4000 });
    expect(result.current.history.boundaryId).toBe(anchor.id);
    expect(result.current.history.rows[0]?.id).toBe("msg-0015");
    expect(result.current.history.rows.at(-1)?.id).toBe("msg-0064");
    expect(result.current.latest.data?.[0]?.id).toBe("msg-0108");
    await act(() => result.current.history.loadNewer());
    await waitFor(() => expect(result.current.history.rows.at(-1)?.id).toBe("msg-0157"));
    expect(result.current.history.hasNewer).toBe(false);
    // The shared Shape already holds the rows that fall out of the sliding latest query.
    rerender({ latestCutoff: "msg-0115" });
    expect(result.current.history.rows.find((row) => row.id === "msg-0130")).toBeDefined();
    expect(result.current.history.rows.at(-1)?.id).toBe("msg-0157");
    expect(result.current.history.hasNewer).toBe(false);
    expect(continuations).toHaveLength(1);
    expect(continuations[0]?.searchParams.get("window")).toBe("newer");
    expect(continuations[0]?.searchParams.get("cursor_id")).toBe("msg-0064");
    const pages = requests.filter((params) => params.get("subset__where")?.includes("ANY"));
    const uniquePages = new Set(pages.map((params) => params.get("subset__params")));
    expect(uniquePages.size).toBe(2);
    expect(pages.every((params) => !params.has("subset__order_by"))).toBe(true);
    for (const params of uniquePages) {
      const values = JSON.parse(params!) as Record<string, string>;
      const ids = JSON.parse(`[${values["1"]!.slice(1, -1)}]`) as string[];
      expect(ids).toHaveLength(50);
    }
    expect(result.current.latest.data?.[0]?.id).toBe("msg-0108");
  } finally {
    unmount();
    await Promise.all([bundle.messages(channelId).cleanup(), bundle.users.cleanup()]);
  }
});

it("pages through the latest page's oldest timestamp and retains history while hidden", async () => {
  const requests: URLSearchParams[] = [];
  const continuations: URL[] = [];
  let interrupted: AbortSignal | null | undefined;
  installShapeMock(requests, continuations, (signal) => {
    if (continuations.length > 1) return Promise.resolve(Response.json(idPage(64, 114)));
    interrupted = signal;
    return new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  const bundle = bundleFor("ondemand-tie-test");
  const anchor = rows[39]!;
  const initial = { older: { ...idPage(14, 39), edge: rows[14]! }, newer: idPage(39, 64) };
  // The timestamp-only latest query need not contain the other row at its oldest timestamp.
  const latest = [rows[63]!, ...rows.slice(114)] as unknown as NonNullable<
    ReturnType<typeof useMessageFeed>["data"]
  >;
  const { result, rerender, unmount } = renderHook(
    ({ active }) => useUnreadHistory(channelId, anchor, initial, latest, "reader", [], active),
    {
      initialProps: { active: true },
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(CollectionsProvider, { value: bundle, children }),
    },
  );
  try {
    await waitFor(() => expect(result.current.rows.at(-1)?.id).toBe("msg-0064"));
    expect(result.current.hasNewer).toBe(true);
    act(() => {
      void result.current.loadNewer();
    });
    await waitFor(() => expect(interrupted).toBeDefined());
    rerender({ active: false });
    expect(interrupted?.aborted).toBe(true);
    await act(() => result.current.loadNewer());
    expect(continuations).toHaveLength(1);
    expect(result.current.rows.at(-1)?.id).toBe("msg-0064");
    rerender({ active: true });
    await act(() => result.current.loadNewer());
    await waitFor(() => expect(result.current.rows.at(-1)?.id).toBe("msg-0157"));
    expect(
      result.current.rows
        .filter((row) => row.created_at === rows[63]!.created_at)
        .map((row) => row.id),
    ).toEqual(["msg-0064", "msg-0065"]);
    expect(result.current.hasNewer).toBe(false);
    const subsetCount = requests.filter((params) =>
      params.get("subset__where")?.includes("ANY"),
    ).length;
    rerender({ active: false });
    rerender({ active: true });
    expect(result.current.rows.at(-1)?.id).toBe("msg-0157");
    expect(requests.filter((params) => params.get("subset__where")?.includes("ANY"))).toHaveLength(
      subsetCount,
    );
  } finally {
    unmount();
    await Promise.all([bundle.messages(channelId).cleanup(), bundle.users.cleanup()]);
  }
});

it("retries a failed initial history snapshot with the same IDs and no new boundary lookup", async () => {
  const requests: URLSearchParams[] = [];
  const continuations: URL[] = [];
  installShapeMock(requests, continuations, undefined, true);
  const bundle = bundleFor("ondemand-history-retry");
  const anchor = rows[39]!;
  const initial = { older: { ...idPage(14, 39), edge: rows[14]! }, newer: idPage(39, 64) };
  const { result, unmount } = renderHook(
    () => {
      const latest = useMessageFeed(channelId);
      return useUnreadHistory(
        channelId,
        latest.isInitialSyncLoading ? null : anchor,
        initial,
        latest.data ?? [],
        "reader",
        [],
      );
    },
    {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(CollectionsProvider, { value: bundle, children }),
    },
  );
  try {
    const historyRequests = () =>
      requests.filter((params) => params.get("subset__where")?.includes("ANY"));
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.ready).toBe(false);
    expect(historyRequests()).toHaveLength(1);
    const ids = historyRequests()[0]?.get("subset__params");
    await act(() => result.current.retry());
    await waitFor(() => expect(result.current.rows).toHaveLength(50));
    expect(result.current.failed).toBe(false);
    // Electric can replay the snapshot when it re-establishes its stream handle.
    expect(historyRequests().length).toBeGreaterThan(1);
    expect(new Set(historyRequests().map((params) => params.get("subset__params")))).toEqual(
      new Set([ids]),
    );
    expect(continuations).toHaveLength(0);
  } finally {
    unmount();
    await Promise.all([bundle.messages(channelId).cleanup(), bundle.users.cleanup()]);
  }
});
