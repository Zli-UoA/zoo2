import { signal } from "nsh";
import { normalizeThemeTopics } from "../admin";
import type { ThemeTopic } from "../admin";
import { trimBaseUrl } from "../auth";
import type { StoredAuth } from "../auth";
import type { CallInvite } from "../call";
import { NativePushController } from "../nativePush";
import { normalizeReadState, parseJsonObject } from "../types";
import type { Channel, Message, NotificationItem, PendingSend, ReadState, User } from "../types";
import { messageOrder } from "./contract";
import type { Signal } from "nsh";
import type { SessionMutableState } from "./state";
import type { ShapeRuntime } from "./shapeRuntime";

export interface ChannelsRuntimeDeps {
  linkedLoadingSince: Map<string, number>;
  activeChannelId: Signal<string | null>;
  apiFetch: (path: string, init?: RequestInit, retry?: boolean) => Promise<Response>;
  auth: Signal<StoredAuth | null>;
  callInvites: Signal<CallInvite[]>;
  captureActiveMessages: () => void;
  channelUsersUpToDate: Signal<boolean>;
  channels: Signal<Channel[]>;
  channelsUpToDate: Signal<boolean>;
  clearLinkedLoading: (key: string) => void;
  confirmPendingSends: () => Promise<void>;
  forgetLinkedChannel: (channelId: string) => void;
  getSpawnShape: () => ShapeRuntime["spawnShape"];
  isCurrent: () => boolean;
  loadEmojiCatalogs: (baseUrl: string) => Promise<void>;
  loadMessagesFromCache: (channelId: string) => void;
  me: Signal<User | null>;
  memberships: Signal<Record<string, true>>;
  messageRows: Map<string, Message>;
  messages: Signal<Message[]>;
  messagesUpToDate: Signal<boolean>;
  messagesHasOlder: Signal<boolean>;
  messagesLoadingOlder: Signal<boolean>;
  nativePushController: NativePushController;
  notifications: Signal<NotificationItem[]>;
  optimisticIds: Set<string>;
  pendingSends: Signal<Record<string, PendingSend>>;
  readStates: Signal<Record<string, ReadState>>;
  schedulePersist: () => void;
  sessionState: SessionMutableState;
  startEmojiAccountsRefresh: (baseUrl: string) => void;
  startNotificationWatch: () => void;
  syncPendingRows: () => void;
  themeTopics: Signal<ThemeTopic[]>;
  threadReplies: Signal<Message[]>;
  threadRoot: Signal<Message | null>;
  threadRootId: Signal<string | null>;
  users: Signal<Record<string, User>>;
}

export interface ChannelsRuntime {
  startGlobalShapes: (baseUrl: string) => void;
  refreshReadStates: () => Promise<void>;
  refreshThemeTopics: () => Promise<void>;
  maybeMarkRead: (channelId: string, generation: number) => void;
  clearLinkedLoadingForChannel: (channelId: string) => void;
  selectChannelInternal: (channelId: string | null) => void;
}

export function createChannelsRuntime(deps: ChannelsRuntimeDeps): ChannelsRuntime {
  const {
    linkedLoadingSince,
    activeChannelId,
    apiFetch,
    auth,
    callInvites,
    captureActiveMessages,
    channelUsersUpToDate,
    channels,
    channelsUpToDate,
    clearLinkedLoading,
    confirmPendingSends,
    forgetLinkedChannel,
    getSpawnShape,
    isCurrent,
    loadEmojiCatalogs,
    loadMessagesFromCache,
    me,
    memberships,
    messageRows,
    messages,
    messagesUpToDate,
    messagesHasOlder,
    messagesLoadingOlder,
    nativePushController,
    notifications,
    optimisticIds,
    pendingSends,
    readStates,
    schedulePersist,
    sessionState,
    startEmojiAccountsRefresh,
    startNotificationWatch,
    syncPendingRows,
    themeTopics,
    threadReplies,
    threadRoot,
    threadRootId,
    users,
  } = deps;



  function startGlobalShapes(baseUrl: string) {
    const abort = new AbortController();
    sessionState.shapesAbort = abort;
    channelsUpToDate.set(false);
    channelUsersUpToDate.set(false);
    sessionState.channelUsersVersion += 1;
    startNotificationWatch();
    void loadEmojiCatalogs(baseUrl);
    startEmojiAccountsRefresh(baseUrl);
    getSpawnShape()("channels", `${baseUrl}/api/shapes/channels`, {}, abort.signal);
    getSpawnShape()("users", `${baseUrl}/api/shapes/users`, {}, abort.signal);
    getSpawnShape()("channelUsers", `${baseUrl}/api/shapes/channel_users`, {}, abort.signal);
    getSpawnShape()(
      "notifications",
      `${baseUrl}/api/shapes/notifications`,
      { include_in_app_only: "true" },
      abort.signal,
    );
    getSpawnShape()(
      "userPinnedChannels",
      `${baseUrl}/api/shapes/user_pinned_channels`,
      {},
      abort.signal,
    );
    getSpawnShape()(
      "channelNotificationSettings",
      `${baseUrl}/api/shapes/channel_notification_settings`,
      {},
      abort.signal,
    );
    getSpawnShape()(
      "callInvites",
      `${baseUrl}/api/shapes/call_invites`,
      {},
      abort.signal,
    );
  }

  async function refreshReadStates() {
    if (!isCurrent() || !auth() || !me()) return;
    try {
      const response = await apiFetch("/api/channel-read-states?details=1");
      const raw: unknown = await response.json();
      if (!Array.isArray(raw) || !isCurrent()) return;
      const next: Record<string, ReadState> = {};
      for (const entry of raw) {
        const state = normalizeReadState(entry);
        if (state) next[state.channel_id] = state;
      }
      sessionState.readStateRows = next;
      readStates.set({ ...sessionState.readStateRows });
      schedulePersist();
    } catch {
      // Offline: keep the cached unread state.
    }
  }

  async function refreshThemeTopics(): Promise<void> {
    if (!isCurrent() || !auth() || !me()) return;
    try {
      const response = await apiFetch("/api/workspace/theme-topics");
      const topics = normalizeThemeTopics(await response.json());
      if (!topics || !isCurrent()) return;
      themeTopics.set(topics);
      schedulePersist();
    } catch {
      // Offline: keep the cached theme topics.
    }
  }

  function applyReadState(channelId: string, state: ReadState | null) {
    if (!state || state.channel_id !== channelId) return;
    sessionState.readStateRows = {
      ...sessionState.readStateRows,
      [channelId]: state,
    };
    readStates.set({ ...sessionState.readStateRows });
    schedulePersist();
  }

  function maybeMarkRead(channelId: string, _generation: number) {
    if (!isCurrent() || activeChannelId() !== channelId) return;
    const current = auth();
    const currentMe = me();
    if (!current || !currentMe) return;
    const latest = [...messageRows.values()]
      .filter(
        (message) =>
          message.channel_id === channelId &&
          !message.deleted_at &&
          !message.parent_id &&
          !sessionState.supplementalMessageIds.has(message.id) &&
          message.pending === undefined,
      )
      .sort((a, b) => messageOrder(b) - messageOrder(a))[0];
    if (!latest) return;
    if (memberships()[`${channelId}:${currentMe.id}`] !== true) return;
    if (
      sessionState.markedReadChannelId === channelId &&
      sessionState.markedReadMessageId === latest.id
    ) {
      return;
    }
    sessionState.markedReadChannelId = channelId;
    sessionState.markedReadMessageId = latest.id;
    void (async () => {
      try {
        const response = await apiFetch(`/api/channels/${encodeURIComponent(channelId)}/read-state`, {
          method: "POST",
          body: JSON.stringify({ message_id: latest.id }),
        });
        const raw: unknown = await response.json().catch(() => null);
        const envelope = parseJsonObject(raw);
        const data = parseJsonObject(envelope?.data) ?? envelope;
        const state = normalizeReadState(data);
        if (isCurrent()) applyReadState(channelId, state);
      } catch {
        if (
          sessionState.markedReadChannelId === channelId &&
          sessionState.markedReadMessageId === latest.id
        ) {
          sessionState.markedReadMessageId = null;
        }
        // Read-state updates are best-effort; allow the next batch to retry.
      }
    })();
  }

  function clearLinkedLoadingForChannel(channelId: string) {
    const prefix = `${channelId}\u0000`;
    for (const key of [...linkedLoadingSince.keys()]) {
      if (key.startsWith(prefix)) clearLinkedLoading(key);
    }
  }

  function selectChannelInternal(channelId: string | null) {
    nativePushController.setOpenThread(channelId);
    if (activeChannelId() === channelId) return;
    const previous = activeChannelId();
    if (previous) clearLinkedLoadingForChannel(previous);
    // 開いたチャンネルは通常の messages Shape が行を持つ。リンク用の別購読と取得結果は閉じる。
    if (channelId) forgetLinkedChannel(channelId);
    captureActiveMessages();
    sessionState.messageGeneration += 1;
    sessionState.markReadGeneration = sessionState.messageGeneration;
    sessionState.markedReadChannelId = null;
    sessionState.markedReadMessageId = null;
    if (sessionState.messageAbort) {
      sessionState.messageAbort.abort();
      sessionState.messageAbort = null;
    }
    messageRows.clear();
    sessionState.supplementalMessageIds.clear();
    optimisticIds.clear();
    messages.set([]);
    threadRootId.set(null);
    threadRoot.set(null);
    threadReplies.set([]);
    messagesUpToDate.set(false);
    messagesHasOlder.set(false);
    messagesLoadingOlder.set(false);
    activeChannelId.set(channelId);
    if (channelId) {
      loadMessagesFromCache(channelId);
      syncPendingRows();
      if (
        !sessionState.confirmingPendingSends &&
        Object.values(pendingSends()).some((pending) => pending.channel_id === channelId)
      ) {
        void confirmPendingSends();
      }
    }
    if (!channelId) {
      schedulePersist();
      return;
    }
    const current = auth();
    if (!current) {
      schedulePersist();
      return;
    }
    const generation = sessionState.messageGeneration;
    const abort = new AbortController();
    sessionState.messageAbort = abort;
    getSpawnShape()(
      "messages",
      `${trimBaseUrl(current.apiBaseUrl)}/api/shapes/messages`,
      { channel_id: channelId },
      abort.signal,
      channelId,
      generation,
    );
    schedulePersist();
  }

  return {
    startGlobalShapes,
    refreshReadStates,
    refreshThemeTopics,
    maybeMarkRead,
    clearLinkedLoadingForChannel,
    selectChannelInternal,
  };
}
