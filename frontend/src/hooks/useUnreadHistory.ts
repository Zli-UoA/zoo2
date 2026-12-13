import { IR, and, inArray, isNull } from "@tanstack/react-db";
import { useMemo, useRef, useState, useEffect } from "react";
import { toast } from "sonner";
import { useTranslation } from "react-i18next";

import type { FeedMessage } from "../components/chat/messages/messageFormat";
import { useCollections } from "../lib/electric/collections-context";
import { createConfiguredApiClient } from "../lib/api/client";
import { apiPath } from "../lib/api/path";
import { MESSAGE_PAGE_SIZE } from "../lib/electric/messageOrder";
import type { MessageRow, UserRow } from "../lib/electric/types";
import { parseUtcTimestamp } from "../lib/timestamps";
import { useOptimisticDisplay } from "./useOptimisticDisplay";

export type MessageCursor = Pick<MessageRow, "id" | "created_at">;

type PageEdge = { cursor: MessageCursor; hasMore: boolean };
export type HistoryPage = { ids: string[]; edge: MessageCursor | null; has_more: boolean };
export type UnreadWindow = { older: HistoryPage; newer: HistoryPage };
type History = {
  older: PageEdge | null;
  newer: PageEdge | null;
  failed: boolean;
  loading: boolean;
};

const EMPTY: FeedMessage[] = [];
const INITIAL_HISTORY: History = { older: null, newer: null, failed: false, loading: false };
const messageId = new IR.PropRef(["id"]);
const visibleRoot = and(
  isNull(new IR.PropRef(["parent_id"])),
  isNull(new IR.PropRef(["deleted_at"])),
);

function compareCursor(a: MessageCursor, b: MessageCursor): number {
  for (const key of ["created_at", "id"] as const) {
    if (a[key] < b[key]) return -1;
    if (a[key] > b[key]) return 1;
  }
  return 0;
}

function pageEdge(page: HistoryPage, fallback: MessageCursor): PageEdge {
  if (!page.edge) return { cursor: fallback, hasMore: false };
  // PostgreSQL JSON and Electric use different separators for the same timestamp.
  const cursor = {
    ...page.edge,
    created_at: page.edge.created_at.replace("T", " ").replace(/Z$/, ""),
  };
  return { cursor, hasMore: page.has_more };
}

function isVisibleRoot(row: MessageRow): boolean {
  return row.parent_id == null && row.deleted_at == null;
}

function displayRow(row: MessageRow, user?: UserRow): FeedMessage {
  const author = row.display_data?.author?.id === row.user_id ? row.display_data.author : user;
  return {
    ...row,
    user_name: author?.user_name,
    display_name: author?.display_name,
    avatar_url: author?.avatar_url,
    is_bot: author?.is_bot,
    app_id: author?.app_id,
  };
}

/** Take bounded snapshots on the channel's existing Shape and observe their live updates. */
export function useUnreadHistory(
  channelId: string,
  anchor: MessageCursor | null,
  initialWindow: UnreadWindow | null,
  latest: FeedMessage[],
  readerId: string | null,
  users: readonly UserRow[],
  isPaneActive = true,
) {
  const { messages, config } = useCollections();
  const source = messages(channelId);
  const { t } = useTranslation();
  const visit = useMemo(
    () => anchor && initialWindow && { anchor, window: initialWindow, source, readerId },
    [anchor, initialWindow, source, readerId],
  );
  const [snapshot, setSnapshot] = useState<{ visit: typeof visit; history: History }>();
  const activeSnapshot = snapshot?.visit === visit ? snapshot : undefined;
  const history = activeSnapshot?.history ?? INITIAL_HISTORY;
  const controls = useRef<{
    visit: typeof visit;
    load: (newer?: boolean) => Promise<void>;
    setPaneActive: (active: boolean) => void;
  } | null>(null);

  useEffect(() => {
    if (!visit) return;
    let current = INITIAL_HISTORY;
    let request: AbortController | undefined;
    let active = true;
    let paneActive = false;
    const publish = () => setSnapshot({ visit, history: current });
    const canLoad = () =>
      active && paneActive && navigator.onLine && document.visibilityState !== "hidden";
    const subscription = source.subscribeChanges(publish, {
      includeInitialState: false,
      whereExpression: visibleRoot,
    });
    const client = createConfiguredApiClient(config);
    const path = apiPath`/api/channels/${channelId}/read-state`;
    const applyIds = async (ids: string[], signal: AbortSignal) => {
      if (!ids.length) return;
      if (ids.length > MESSAGE_PAGE_SIZE) throw new Error("Invalid history page size");
      // The primary key keeps both the result and the index lookups bounded
      // by this ID set. No ordered-prefix repair is needed.
      let applied: true | Promise<void> | undefined;
      subscription.requestSnapshot({
        where: inArray(messageId, ids),
        signal,
        onLoadSubsetResult: (result) => {
          applied = result;
        },
      });
      if (applied === undefined) throw new Error("History snapshot did not start");
      await applied;
    };
    const load = async (newer?: boolean) => {
      if (request || !canLoad()) return;
      const side = newer ? "newer" : "older";
      const edge = current[side];
      if (newer !== undefined && !edge?.hasMore) return;
      const controller = new AbortController();
      request = controller;
      current = { ...current, loading: true };
      publish();
      try {
        if (newer === undefined) {
          const { older, newer } = visit.window;
          await applyIds([...new Set([...older.ids, ...newer.ids])], controller.signal);
          if (!controller.signal.aborted && active) {
            current = {
              ...current,
              older: pageEdge(older, visit.anchor),
              newer: pageEdge(newer, visit.anchor),
              failed: false,
            };
          }
        } else if (edge) {
          const params = new URLSearchParams({
            window: side,
            cursor_at: edge.cursor.created_at,
            cursor_id: edge.cursor.id,
          });
          const page = await client.get<HistoryPage>(`${path}?${params}`, {
            signal: controller.signal,
          });
          if (controller.signal.aborted || !active) return;
          await applyIds(page.ids, controller.signal);
          if (!controller.signal.aborted && active) {
            current = { ...current, [side]: pageEdge(page, edge.cursor) };
          }
        }
      } catch {
        if (!active || controller.signal.aborted) return;
        current = { ...current, failed: !current.newer };
        if (edge) toast.error(t("messages.fetchError"));
      } finally {
        request = undefined;
        if (active) {
          current = { ...current, loading: false };
          publish();
          if (controller.signal.aborted && canLoad()) resume();
        }
      }
    };
    const resume = () => {
      if (!current.newer) void load();
    };
    const onVisibility = () => {
      if (canLoad()) resume();
      else request?.abort();
    };
    controls.current = {
      visit,
      load,
      setPaneActive: (visible) => {
        paneActive = visible;
        onVisibility();
      },
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("offline", onVisibility);
    window.addEventListener("online", onVisibility);
    return () => {
      active = false;
      request?.abort();
      controls.current = null;
      subscription.unsubscribe();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("offline", onVisibility);
      window.removeEventListener("online", onVisibility);
    };
  }, [channelId, config, source, t, visit]);
  useEffect(() => {
    controls.current?.setPaneActive(isPaneActive);
  }, [channelId, config, source, t, visit, isPaneActive]);

  const newer = history.newer;
  const older = history.older;
  // The latest page can contain only part of its oldest timestamp group.
  // Continue through that group using the bounded ID pages before joining it.
  const overlaps = Boolean(
    newer &&
    latest[0] &&
    (!newer.hasMore ||
      parseUtcTimestamp(newer.cursor.created_at) > parseUtcTimestamp(latest[0].created_at)),
  );
  const [joinedVisit, setJoinedVisit] = useState<typeof visit>(null);
  if (overlaps && joinedVisit !== visit) setJoinedVisit(visit);
  const joinedLatest = overlaps || (visit !== null && joinedVisit === visit);
  const authors = useMemo(() => new Map(users.map((user) => [user.id, user])), [users]);
  const rows = useMemo(() => {
    if (!activeSnapshot || !visit || !newer) return EMPTY;
    const from = older?.hasMore === false ? null : (older?.cursor ?? visit.anchor);
    const entries = Array.from(source.values()).filter(
      (row) =>
        isVisibleRoot(row) &&
        (!from || compareCursor(row, from) >= 0) &&
        (joinedLatest || compareCursor(row, newer.cursor) <= 0),
    );
    const displayed = entries.map((row) => displayRow(row, authors.get(row.user_id)));
    if (joinedLatest) {
      // The shared Shape retains the rows already read when the latest page slides.
      const ids = new Set(entries.map((row) => row.id));
      displayed.push(
        ...latest.filter((row) => !ids.has(row.id) && (!from || compareCursor(row, from) >= 0)),
      );
    }
    return displayed.sort(compareCursor);
  }, [activeSnapshot, visit, newer, older, source, authors, joinedLatest, latest]);
  const data = useOptimisticDisplay(visit ? channelId : null, rows) ?? EMPTY;
  const load = async (newer?: boolean) => {
    if (controls.current?.visit === visit) await controls.current?.load(newer);
  };
  return {
    rows: data,
    ready: history.newer !== null,
    failed: history.failed,
    retry: () => load(),
    loadOlder: () => load(false),
    loadNewer: () => load(true),
    hasOlder: older?.hasMore ?? false,
    hasNewer: !joinedLatest && (newer?.hasMore ?? false),
    newerEdgeId: newer?.cursor.id,
    loading: history.loading,
    boundaryId: anchor
      ? (data.find((row) => row.user_id !== readerId && compareCursor(row, anchor) >= 0)?.id ??
        null)
      : null,
  };
}
