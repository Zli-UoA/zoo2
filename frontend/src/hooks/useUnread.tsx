import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { createConfiguredApiClient } from "../lib/api/client";
import { useCollections } from "../lib/electric/collections-context";
import { getAuthSessionGeneration } from "../lib/auth";
import { getReadPositionsGeneration, readPositionsNamespace } from "../lib/offline/readPositions";
import { loadReadStates, resumeReadStates, saveReadStates } from "../lib/offline/readStatesCache";
import { parseUtcTimestamp } from "../lib/timestamps";
import { useCurrentUser } from "./useCurrentUser";

export const READ_STATE_CHANGED = "zoo-read-state-changed";

export interface ChannelReadState {
  channel_id: string;
  last_read_at: string | null;
  has_unread: boolean;
  /** Only present when the client asks `GET /api/channel-read-states?details=1`. */
  unread_count?: number;
  unread_count_truncated?: boolean;
  /** Oldest unread root message from somebody else, or null when fully read. */
  first_unread_at?: string | null;
}

/** Older first; channels without a known boundary go last. */
function compareByFirstUnread(a: ChannelReadState, b: ChannelReadState): number {
  const left = a.first_unread_at ?? null;
  const right = b.first_unread_at ?? null;
  if (left === right) return a.channel_id.localeCompare(b.channel_id);
  if (left === null) return 1;
  if (right === null) return -1;
  return left < right ? -1 : 1;
}

/** Sort the detailed response into the fixed catch-up queue. */
export function unreadConversations(states: readonly ChannelReadState[]): ChannelReadState[] {
  return states.filter((state) => state.has_unread).sort(compareByFirstUnread);
}

/**
 * キャッチアップで扱う未読の会話。ミュートしたチャンネルは、サイドバーの未読表示には残し、
 * キャッチアップのキューと左レールのバッジからは除く。
 */
export function catchUpConversations(
  states: readonly ChannelReadState[],
  mutedChannelIds: ReadonlySet<string>,
): ChannelReadState[] {
  const unread = unreadConversations(states);
  return mutedChannelIds.size
    ? unread.filter((state) => !mutedChannelIds.has(state.channel_id))
    : unread;
}

function useUnreadFeed() {
  const { config } = useCollections();
  const { currentUserId } = useCurrentUser();
  const client = useMemo(() => createConfiguredApiClient(config), [config]);
  const namespace = useMemo(
    () => (currentUserId ? readPositionsNamespace(config, currentUserId) : null),
    [config, currentUserId],
  );
  // 新しいセッションの Provider では、ログアウトで止めた保存を再開する。
  useMemo(() => {
    if (namespace) resumeReadStates(namespace);
  }, [namespace]);
  // 前回の一覧の控えで、起動直後からバッジを出す。ネットワークの応答で置き換わる。
  const [data, setData] = useState<{
    userId: string;
    states: ChannelReadState[];
    fromCache?: boolean;
    confirmedChange?: boolean;
  } | null>(() => {
    const cached = namespace && currentUserId ? loadReadStates(namespace) : null;
    return cached && currentUserId
      ? { userId: currentUserId, states: cached, fromCache: true }
      : null;
  });
  const [isLoading, setIsLoading] = useState(false);
  const [isError, setIsError] = useState(false);
  const [revision, setRevision] = useState(0);
  const refreshRef = useRef<() => void>(() => {});
  // `applyRead` で確定した既読。通信中だった古い応答が、これを未読へ巻き戻さないようにする。
  const appliedReadsRef = useRef(new Map<string, ChannelReadState>());

  useEffect(() => {
    if (!currentUserId) {
      setData(null);
      setIsError(false);
      return;
    }
    let active = true;
    let inFlight = false;
    let pending = false;
    let issued = 0;
    let applied = 0;
    const load = async () => {
      if (document.visibilityState === "hidden") {
        pending = true;
        return;
      }
      if (inFlight) {
        pending = true;
        return;
      }
      inFlight = true;
      pending = false;
      const request = ++issued;
      const generation = namespace ? getReadPositionsGeneration(namespace) : 0;
      const authGeneration = getAuthSessionGeneration();
      setIsLoading(true);
      try {
        const states = await client.get<ChannelReadState[]>("/api/channel-read-states");
        if (!active || request < applied) return;
        applied = request;
        // ログアウト・アカウント切替をまたいだ応答は、反映も保存もしない。
        if (
          namespace &&
          (generation !== getReadPositionsGeneration(namespace) ||
            authGeneration !== getAuthSessionGeneration())
        ) {
          return;
        }
        // 通信中に `applyRead` で確定した既読を、古い応答で未読へ巻き戻さない。
        const local = appliedReadsRef.current;
        const merged = states.map((state) => {
          const mine = local.get(state.channel_id);
          if (!mine) return state;
          const mineAt = mine.last_read_at ? parseUtcTimestamp(mine.last_read_at).getTime() : 0;
          const theirAt = state.last_read_at ? parseUtcTimestamp(state.last_read_at).getTime() : 0;
          if (theirAt >= mineAt) {
            local.delete(state.channel_id);
            return state;
          }
          return { ...state, ...mine };
        });
        setData({ userId: currentUserId, states: merged });
        setRevision(request);
        setIsError(false);
      } catch {
        if (active) setIsError(true);
      } finally {
        inFlight = false;
        if (active) setIsLoading(false);
        // 取得中に届いた更新は1回だけまとめて反映する。
        if (active && pending) void load();
      }
    };
    refreshRef.current = () => void load();
    void load();
    const interval = window.setInterval(() => void load(), 10000);
    const onFocus = () => void load();
    const onVisibility = () => {
      if (document.visibilityState !== "hidden") void load();
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener(READ_STATE_CHANGED, onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      active = false;
      refreshRef.current = () => {};
      window.clearInterval(interval);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener(READ_STATE_CHANGED, onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [client, currentUserId, namespace]);

  const refresh = useCallback(() => refreshRef.current(), []);
  // Use the server's response: a message that arrived after the read boundary
  // must remain unread instead of being cleared with a hard-coded value.
  const applyRead = useCallback((updated: ChannelReadState) => {
    appliedReadsRef.current.set(updated.channel_id, updated);
    setData((current) => {
      if (!current) return current;
      const states = current.states.map((state) =>
        state.channel_id === updated.channel_id ? { ...state, ...updated } : state,
      );
      // 控え由来の一覧でも、確定した既読の反映は保存する (再起動で未読に戻さない)。
      return { ...current, states, confirmedChange: true };
    });
  }, []);
  // 既読の反映も含めて、確定した一覧を控える (更新関数は純粋にする)。ログアウトで消した後は
  // `saveReadStates` が止めているので、画面が残っていても書き戻さない。
  useEffect(() => {
    if (!namespace || !data || data.userId !== currentUserId) return;
    if (data.fromCache && !data.confirmedChange) return;
    saveReadStates(namespace, data.states);
  }, [namespace, data, currentUserId]);

  const states = data?.userId === currentUserId ? data.states : [];
  const unreadStates = useMemo(() => unreadConversations(states), [states]);
  const unreadChannelIds = useMemo(
    () => new Set(unreadStates.map((state) => state.channel_id)),
    [unreadStates],
  );

  return {
    states,
    unreadStates,
    unreadChannelIds,
    unreadConversationCount: unreadStates.length,
    isReady: data?.userId === currentUserId,
    /** 前回の控えを表示している間は true。ネットワークの応答で false になる。 */
    isStale: data?.userId === currentUserId && !!data.fromCache,
    revision,
    isLoading,
    isError,
    refresh,
    applyRead,
  };
}

const UnreadContext = createContext<ReturnType<typeof useUnreadFeed> | null>(null);

function UnreadFeedProvider({ children }: { children: ReactNode }) {
  const value = useUnreadFeed();
  return createElement(UnreadContext.Provider, { value }, children);
}

/** One unread fetch and polling loop for the rail, sidebar and catch-up screen. */
export function UnreadProvider({ children }: { children: ReactNode }) {
  const { currentUserId } = useCurrentUser();
  const { config } = useCollections();
  return createElement(UnreadFeedProvider, {
    key: JSON.stringify([config.apiBaseUrl, config.devUserId, currentUserId]),
    children,
  });
}

/** `UnreadProvider` の外 (単体テストなど) では null。先読みなど、無くても動く用途で使う。 */
export function useOptionalUnread() {
  return useContext(UnreadContext);
}

export function useUnread() {
  const unread = useContext(UnreadContext);
  if (!unread) throw new Error("UnreadProvider is required");
  return unread;
}
