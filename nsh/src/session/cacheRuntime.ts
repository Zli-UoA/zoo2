import { Storage } from "nsh";
import { normalizeThemeTopics } from "../admin";
import type { ThemeTopic } from "../admin";
import type { StoredAuth } from "../auth";
import { asString, displayNameOf, normalizeDisplayData, normalizeNotification, normalizeReadState, parseJsonObject } from "../types";
import type { Channel, Message, NotificationItem, PendingSend, PendingSendStatus, ReadState, RecoveredSend, Row, User } from "../types";
import { CACHE_VERSION, LEGACY_CACHE_KEY, MAX_CACHED_CHANNELS, MAX_CACHED_MESSAGES, cacheStorageKey, knownAuthUserId, selectCachedMessages } from "./contract";
import type { CacheData } from "./contract";
import type { SessionMutableState } from "./state";
import type { Signal } from "nsh";

export interface CacheRuntimeDeps {
  activeChannelId: Signal<string | null>;
  apiFetch: (path: string, init?: RequestInit, retry?: boolean) => Promise<Response>;
  auth: Signal<StoredAuth | null>;
  channelMessages: Map<string, Message[]>;
  channelRows: Map<string, Channel>;
  channelUsersUpToDate: Signal<boolean>;
  channels: Signal<Channel[]>;
  closeAllDeviceNotifications: () => void;
  composerAttachmentCounts: Map<string, number>;
  drafts: Signal<Record<string, string>>;
  isChannelEncrypted: (channel: Channel | undefined) => boolean;
  isChannelEncryptedById: (channelId: string) => boolean;
  isCurrent: () => boolean;
  me: Signal<User | null>;
  memberships: Signal<Record<string, true>>;
  messageRows: Map<string, Message>;
  messages: Signal<Message[]>;
  messagesUpToDate: Signal<boolean>;
  notificationRows: Map<string, NotificationItem>;
  notifications: Signal<NotificationItem[]>;
  optimisticIds: Set<string>;
  pendingSends: Signal<Record<string, PendingSend>>;
  pinnedChannels: Signal<Record<string, number>>;
  readStates: Signal<Record<string, ReadState>>;
  rebuildChannels: () => void;
  rebuildMemberships: () => void;
  rebuildMessages: () => void;
  rebuildNotifications: () => void;
  recoveredSends: Signal<Record<string, RecoveredSend>>;
  sessionState: SessionMutableState;
  setDeviceBadge: (count: number) => void;
  themeTopics: Signal<ThemeTopic[]>;
  userRows: Map<string, User>;
  users: Signal<Record<string, User>>;
}

export interface CacheRuntime {
  restoreUser: (value: unknown) => User | null;
  restoreChannel: (value: unknown) => Channel | null;
  restoreMessage: (value: unknown) => Message | null;
  restorePendingSend: (value: unknown) => PendingSend | null;
  restoreRecoveredSend: (value: unknown) => RecoveredSend | null;
  parseCache: (raw: string | null) => CacheData | null;
  restoreCache: (cache: CacheData) => void;
  clearCachedState: (removeStorage: boolean) => void;
  captureActiveMessages: () => void;
  loadMessagesFromCache: (channelId: string) => void;
  isPersistableDraftKey: (key: string) => boolean;
  pendingMessageRow: (pending: PendingSend, currentMe: User) => Message;
  syncPendingRows: () => void;
  removePendingRecord: (id: string, deleteRow?: boolean) => boolean;
  updatePendingStatus: (id: string, status: PendingSendStatus) => void;
  markPendingUnconfirmed: (id: string) => void;
  pendingMemberNow: (channelId: string) => boolean;
  confirmPendingSends: () => Promise<void>;
  persistCache: (trimmed?: boolean) => Promise<void>;
  schedulePersist: () => void;
  preserveReauthInputs: (cacheKey: string | null) => boolean;
  restoreReauthInputs: (cacheKey: string | null) => boolean;
  mergeReauthCache: (cacheKey: string | null) => Promise<void>;
}

export function createCacheRuntime(deps: CacheRuntimeDeps): CacheRuntime {
  const {
    auth,
    me,
    users,
    channels,
    memberships,
    messages,
    activeChannelId,
    notifications,
    readStates,
    pinnedChannels,
    themeTopics,
    channelUsersUpToDate,
    messagesUpToDate,
    drafts,
    pendingSends,
    recoveredSends,
    sessionState,
    composerAttachmentCounts,
    channelRows,
    userRows,
    messageRows,
    optimisticIds,
    channelMessages,
    notificationRows,
    isCurrent,
    rebuildChannels,
    rebuildMemberships,
    rebuildNotifications,
    setDeviceBadge,
    closeAllDeviceNotifications,
    isChannelEncrypted,
    isChannelEncryptedById,
    rebuildMessages,
    apiFetch,
  } = deps;



  function restoreUser(value: unknown): User | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const object = value as Record<string, unknown>;
    const id = asString(object.id);
    if (!id) return null;
    return {
      id,
      user_name: asString(object.user_name) ?? "",
      display_name: asString(object.display_name) ?? "",
      avatar_url: asString(object.avatar_url),
      is_bot: object.is_bot === true,
      is_guest: object.is_guest === true,
      is_deactivated: object.is_deactivated === true,
      is_admin: typeof object.is_admin === "boolean" ? object.is_admin : undefined,
    };
  }

  function restoreChannel(value: unknown): Channel | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const object = value as Record<string, unknown>;
    const id = asString(object.id);
    const name = asString(object.channel_name);
    if (!id || !name) return null;
    return {
      id,
      channel_name: name,
      description: asString(object.description),
      created_user_id: asString(object.created_user_id) ?? "",
      is_private: object.is_private === true,
      is_dm: object.is_dm === true,
      encrypted: object.encrypted === true,
      membership_epoch: Number(asString(object.membership_epoch) ?? "0") || 0,
      archive_at: asString(object.archive_at),
      deleted_at: asString(object.deleted_at),
      created_at: asString(object.created_at),
    };
  }

  function restoreMessage(value: unknown): Message | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const object = value as Record<string, unknown>;
    const id = asString(object.id);
    const channelId = asString(object.channel_id);
    const userId = asString(object.user_id);
    if (!id || !channelId || !userId) return null;
    return {
      id,
      channel_id: channelId,
      user_id: userId,
      content: asString(object.content) ?? "",
      card: asString(object.card),
      components: asString(object.components),
      app_blocks: asString(object.app_blocks),
      created_at: asString(object.created_at) ?? "",
      updated_at: asString(object.updated_at),
      deleted_at: asString(object.deleted_at),
      parent_id: asString(object.parent_id),
      message_kind: asString(object.message_kind),
      ciphertext: parseJsonObject(object.ciphertext),
      epoch:
        typeof object.epoch === "number"
          ? object.epoch
          : typeof object.epoch === "string" && object.epoch.trim() !== ""
            ? Number(object.epoch)
            : null,
      revision:
        typeof object.revision === "number"
          ? object.revision
          : typeof object.revision === "string" && object.revision.trim() !== ""
            ? Number(object.revision)
            : 0,
      forwarded_message_ids: Array.isArray(object.forwarded_message_ids)
        ? object.forwarded_message_ids.filter(
            (id): id is string => typeof id === "string" && id !== "",
          )
        : [],
      display_data:
        object.display_data && typeof object.display_data === "object"
          ? (object.display_data as Message["display_data"])
          : {},
    };
  }

  function restorePendingSend(value: unknown): PendingSend | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const object = value as Record<string, unknown>;
    const id = asString(object.id);
    const channelId = asString(object.channel_id);
    const key = asString(object.key);
    const text = asString(object.text);
    if (!id || !channelId || !key || text === null) return null;
    const status: PendingSendStatus =
      object.status === "failed"
        ? "failed"
        : object.status === "unconfirmed"
          ? "unconfirmed"
          : "sending";
    const attachments = normalizeDisplayData({ attachments: object.attachments }).attachments ?? [];
    if (text === "" && attachments.length === 0) return null;
    return {
      id,
      channel_id: channelId,
      thread_root_id: asString(object.thread_root_id),
      key,
      text,
      created_at: asString(object.created_at) ?? "",
      status,
      attachments,
    };
  }

  function restoreRecoveredSend(value: unknown): RecoveredSend | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const object = value as Record<string, unknown>;
    const id = asString(object.id);
    const text = asString(object.text);
    if (!id || text === null) return null;
    const attachmentIds = Array.isArray(object.attachment_ids)
      ? object.attachment_ids.filter(
          (id): id is string => typeof id === "string" && id !== "",
        )
      : [];
    const attachments = normalizeDisplayData({ attachments: object.attachments }).attachments ?? [];
    return {
      id,
      text,
      attachment_ids: attachmentIds,
      ...(attachments.length > 0 ? { attachments } : {}),
    };
  }

  function parseCache(raw: string | null): CacheData | null {
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const object = parsed as Record<string, unknown>;
      if (object.version !== CACHE_VERSION) return null;
      const userId = asString(object.userId);
      if (!userId) return null;
      const meValue = restoreUser(object.me);
      const channels: Channel[] = [];
      if (Array.isArray(object.channels)) {
        for (const entry of object.channels) {
          const channel = restoreChannel(entry);
          if (channel) channels.push(channel);
        }
      }
      const users: User[] = [];
      if (Array.isArray(object.users)) {
        for (const entry of object.users) {
          const user = restoreUser(entry);
          if (user) users.push(user);
        }
      }
      const memberships: Record<string, true> = {};
      if (object.memberships && typeof object.memberships === "object" && !Array.isArray(object.memberships)) {
        for (const [key, value] of Object.entries(object.memberships as Record<string, unknown>)) {
          if (value === true) memberships[key] = true;
        }
      }
      const messagesByChannel: Record<string, Message[]> = {};
      if (
        object.messagesByChannel &&
        typeof object.messagesByChannel === "object" &&
        !Array.isArray(object.messagesByChannel)
      ) {
        for (const [channelId, list] of Object.entries(
          object.messagesByChannel as Record<string, unknown>,
        )) {
          if (!Array.isArray(list)) continue;
          const messages: Message[] = [];
          for (const entry of list) {
            const message = restoreMessage(entry);
            if (message) messages.push(message);
          }
          messagesByChannel[channelId] = selectCachedMessages(messages);
        }
      }
      const pinnedRestored: Record<string, number> = {};
      if (object.pinned && typeof object.pinned === "object" && !Array.isArray(object.pinned)) {
        for (const [key, value] of Object.entries(object.pinned as Record<string, unknown>)) {
          if (typeof value === "number") pinnedRestored[key] = value;
        }
      }
      const draftsRestored: Record<string, string> = {};
      if (object.drafts && typeof object.drafts === "object" && !Array.isArray(object.drafts)) {
        for (const [key, value] of Object.entries(object.drafts as Record<string, unknown>)) {
          if (typeof value === "string" && value !== "") draftsRestored[key] = value;
        }
      }
      const pendingSendsRestored: PendingSend[] = [];
      if (Array.isArray(object.pendingSends)) {
        for (const entry of object.pendingSends) {
          const pending = restorePendingSend(entry);
          if (pending) pendingSendsRestored.push(pending);
        }
      }
      const recoveredSendsRestored: Record<string, RecoveredSend> = {};
      if (
        object.recoveredSends &&
        typeof object.recoveredSends === "object" &&
        !Array.isArray(object.recoveredSends)
      ) {
        for (const [key, value] of Object.entries(
          object.recoveredSends as Record<string, unknown>,
        )) {
          const recovered = restoreRecoveredSend(value);
          if (key && recovered) recoveredSendsRestored[key] = recovered;
        }
      }
      const notificationsRestored: NotificationItem[] = [];
      if (Array.isArray(object.notifications)) {
        for (const entry of object.notifications) {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
          const item = normalizeNotification(entry as Row);
          if (item) notificationsRestored.push(item);
        }
      }
      const readStatesRestored: ReadState[] = [];
      if (Array.isArray(object.readStates)) {
        for (const entry of object.readStates) {
          const state = normalizeReadState(entry);
          if (state) readStatesRestored.push(state);
        }
      }
      const themeTopicsRestored =
        Array.isArray(object.themeTopics)
          ? normalizeThemeTopics({ topics: object.themeTopics }) ?? []
          : [];
      return {
        version: CACHE_VERSION,
        userId,
        me: meValue,
        channels,
        users,
        memberships,
        messagesByChannel,
        activeChannelId: asString(object.activeChannelId),
        drafts: draftsRestored,
        pendingSends: pendingSendsRestored,
        recoveredSends: recoveredSendsRestored,
        notifications: notificationsRestored,
        readStates: readStatesRestored,
        pinned: pinnedRestored,
        themeTopics: themeTopicsRestored,
        savedAt: typeof object.savedAt === "number" ? object.savedAt : 0,
      };
    } catch {
      return null;
    }
  }

  function restoreCache(cache: CacheData) {
    sessionState.cacheUserId = cache.userId;
    if (cache.me) me.set(cache.me);
    channelRows.clear();
    for (const channel of cache.channels) channelRows.set(channel.id, channel);
    rebuildChannels();
    userRows.clear();
    for (const user of cache.users) userRows.set(user.id, user);
    const record: Record<string, User> = {};
    for (const [id, user] of userRows) record[id] = user;
    users.set(record);
    sessionState.membershipRows = { ...cache.memberships };
    rebuildMemberships();
    channelMessages.clear();
    for (const [channelId, messages] of Object.entries(cache.messagesByChannel)) {
      if (channelRows.has(channelId)) channelMessages.set(channelId, messages);
    }
    drafts.set({ ...cache.drafts });
    const restoredPending: Record<string, PendingSend> = {};
    for (const pending of cache.pendingSends ?? []) {
      if (isPersistableDraftKey(pending.key) && pending.channel_id === pending.key.split("#")[0]) {
        restoredPending[pending.id] = pending;
      }
    }
    pendingSends.set(restoredPending);
    const restoredRecovered: Record<string, RecoveredSend> = {};
    for (const [key, recovered] of Object.entries(cache.recoveredSends ?? {})) {
      if (isPersistableDraftKey(key)) restoredRecovered[key] = recovered;
    }
    recoveredSends.set(restoredRecovered);
    notificationRows.clear();
    for (const notification of cache.notifications ?? []) {
      notificationRows.set(notification.id, notification);
    }
    rebuildNotifications();
    sessionState.readStateRows = {};
    for (const state of cache.readStates ?? []) {
      sessionState.readStateRows[state.channel_id] = state;
    }
    readStates.set({ ...sessionState.readStateRows });
    sessionState.pinnedPositions = { ...(cache.pinned ?? {}) };
    pinnedChannels.set({ ...sessionState.pinnedPositions });
    themeTopics.set([...(cache.themeTopics ?? [])]);
  }

  function clearCachedState(removeStorage: boolean) {
    const currentAuth = auth();
    const cachedUserId = sessionState.cacheUserId;
    if (sessionState.persistTimer !== null) {
      clearTimeout(sessionState.persistTimer);
      sessionState.persistTimer = null;
    }
    channelMessages.clear();
    sessionState.cacheUserId = null;
    drafts.set({});
    pendingSends.set({});
    recoveredSends.set({});
    composerAttachmentCounts.clear();
    sessionState.channelUsersVersion += 1;
    sessionState.reconfirmPendingSends = false;
    closeAllDeviceNotifications();
    sessionState.lastDeviceBadge = -1;
    setDeviceBadge(0);
    if (removeStorage) {
      try {
        if (currentAuth && cachedUserId) {
          void Storage.removeItem(cacheStorageKey(currentAuth, cachedUserId));
        }
        void Storage.removeItem(LEGACY_CACHE_KEY);
      } catch {
        // Ignore storage failures during sign-out.
      }
    }
  }

  function captureActiveMessages() {
    const channelId = activeChannelId();
    if (!channelId) return;
    if (isChannelEncryptedById(channelId)) {
      channelMessages.delete(channelId);
      return;
    }
    const list = selectCachedMessages(
      [...messageRows.values()].filter(
        (message) =>
          !message.deleted_at &&
          message.pending === undefined &&
          !sessionState.supplementalMessageIds.has(message.id),
      ),
    );
    if (list.length > 0 || messagesUpToDate()) {
      channelMessages.delete(channelId);
      channelMessages.set(channelId, list);
    }
    const existing = channelMessages.get(channelId);
    if (existing) {
      channelMessages.delete(channelId);
      channelMessages.set(channelId, existing);
    }
    while (channelMessages.size > MAX_CACHED_CHANNELS) {
      const oldest = channelMessages.keys().next().value;
      if (oldest === undefined || oldest === channelId) break;
      channelMessages.delete(oldest);
    }
  }

  function loadMessagesFromCache(channelId: string) {
    if (isChannelEncryptedById(channelId)) return;
    const cached = channelMessages.get(channelId);
    if (!cached) return;
    const list = cached.slice(0, MAX_CACHED_MESSAGES);
    channelMessages.delete(channelId);
    channelMessages.set(channelId, list);
    for (const message of list) {
      if (message.channel_id === channelId) messageRows.set(message.id, message);
    }
    rebuildMessages();
  }

  function isPersistableDraftKey(key: string): boolean {
    const channelId = key.split("#")[0];
    const channel = channelRows.get(channelId);
    return (
      channel !== undefined &&
      !channel.is_dm &&
      !isChannelEncrypted(channel)
    );
  }

  function pendingMessageRow(pending: PendingSend, currentMe: User): Message {
    return {
      id: pending.id,
      user_id: currentMe.id,
      channel_id: pending.channel_id,
      content: pending.text,
      card: null,
      components: null,
      app_blocks: null,
      created_at: pending.created_at,
      updated_at: null,
      deleted_at: null,
      parent_id: pending.thread_root_id,
      message_kind: "message",
      ciphertext: null,
      epoch: null,
      revision: 0,
      forwarded_message_ids: [],
      display_data: {
        author: {
          id: currentMe.id,
          user_name: currentMe.user_name,
          display_name: displayNameOf(currentMe),
          avatar_url: currentMe.avatar_url,
        },
        attachments: pending.attachments.map((attachment) => ({ ...attachment })),
      },
      pending: pending.status,
    };
  }

  function syncPendingRows() {
    const active = activeChannelId();
    const map = pendingSends();
    for (const [id, row] of [...messageRows.entries()]) {
      if (row.pending !== undefined && !map[id]) {
        messageRows.delete(id);
        optimisticIds.delete(id);
      }
    }
    if (active) {
      const currentMe = me();
      if (currentMe) {
        for (const pending of Object.values(map)) {
          if (pending.channel_id !== active) continue;
          const existing = messageRows.get(pending.id);
          // Shape で本物の行が届いたら、そちらを優先する。
          if (existing && existing.pending === undefined) continue;
          messageRows.set(pending.id, pendingMessageRow(pending, currentMe));
          optimisticIds.add(pending.id);
        }
      }
    }
    rebuildMessages();
  }

  function removePendingRecord(id: string, deleteRow = true): boolean {
    const map = pendingSends();
    if (!(id in map)) return false;
    const next = { ...map };
    delete next[id];
    pendingSends.set(next);
    optimisticIds.delete(id);
    if (deleteRow) {
      const row = messageRows.get(id);
      if (row && row.pending !== undefined) messageRows.delete(id);
    }
    return true;
  }

  function updatePendingStatus(id: string, status: PendingSendStatus) {
    const map = pendingSends();
    const current = map[id];
    if (!current || current.status === status) return;
    pendingSends.set({ ...map, [id]: { ...current, status } });
  }

  function markPendingUnconfirmed(id: string) {
    const current = pendingSends()[id];
    if (!current || current.status === "failed") return;
    updatePendingStatus(id, "unconfirmed");
    syncPendingRows();
  }

  function pendingMemberNow(channelId: string): boolean {
    const currentMe = me();
    return (
      channelUsersUpToDate() &&
      currentMe !== null &&
      sessionState.membershipRows[`${channelId}:${currentMe.id}`] === true
    );
  }

  async function confirmPendingSends(): Promise<void> {
    if (sessionState.disposed || !isCurrent() || !auth()) return;
    const initialIds = Object.keys(pendingSends());
    if (initialIds.length === 0) return;
    if (sessionState.confirmingPendingSends) {
      sessionState.reconfirmPendingSends = true;
      return;
    }
    sessionState.confirmingPendingSends = true;
    sessionState.reconfirmPendingSends = false;
    let failed = false;
    try {
      for (let offset = 0; offset < initialIds.length; offset += 100) {
        if (!isCurrent() || !auth()) return;
        const chunk = initialIds
          .slice(offset, offset + 100)
          .filter((id) => pendingSends()[id] !== undefined);
        if (chunk.length === 0) continue;
        const version = sessionState.channelUsersVersion;
        let raw: unknown;
        try {
          const response = await apiFetch("/api/messages/forwards/resolve", {
            method: "POST",
            body: JSON.stringify({ ids: chunk }),
          });
          raw = await response.json();
        } catch {
          failed = true;
          for (const id of chunk) markPendingUnconfirmed(id);
          continue;
        }
        if (!isCurrent() || !auth()) return;
        const items = parseJsonObject(parseJsonObject(parseJsonObject(raw)?.data)?.items);
        if (!items) {
          failed = true;
          for (const id of chunk) markPendingUnconfirmed(id);
          continue;
        }
        if (version !== sessionState.channelUsersVersion) {
          sessionState.reconfirmPendingSends = true;
          continue;
        }
        let changed = false;
        for (const id of chunk) {
          const pending = pendingSends()[id];
          if (!pending) continue;
          const item = parseJsonObject(items[id]);
          const status = item ? asString(item.status) : null;
          if (status === "ok" || status === "deleted") {
            removePendingRecord(id, true);
            changed = true;
          } else if (status === "unavailable") {
            if (pendingMemberNow(pending.channel_id)) {
              updatePendingStatus(id, "failed");
            } else {
              if (pending.status !== "failed") updatePendingStatus(id, "unconfirmed");
            }
            changed = true;
          } else {
            if (pending.status !== "failed") updatePendingStatus(id, "unconfirmed");
            changed = true;
          }
        }
        if (changed) {
          syncPendingRows();
          await persistCache();
        }
      }
    } finally {
      sessionState.confirmingPendingSends = false;
      if (sessionState.reconfirmPendingSends && isCurrent() && auth()) {
        sessionState.reconfirmPendingSends = false;
        void confirmPendingSends();
      }
    }
    if (failed) {
      // 失敗した分は「送信中（確認できませんでした）」のまま残し、Check again で再試行できる。
      syncPendingRows();
      schedulePersist();
    }
  }

  async function persistCache(trimmed = false): Promise<void> {
    if (!isCurrent()) return;
    captureActiveMessages();
    const currentMe = me();
    const currentAuth = auth();
    const cacheUserId = sessionState.cacheUserId;
    if (
      !currentMe ||
      !cacheUserId ||
      !currentAuth ||
      currentMe.id !== cacheUserId ||
      knownAuthUserId(currentAuth) !== cacheUserId
    ) {
      return;
    }
    const savedDrafts: Record<string, string> = {};
    for (const [key, value] of Object.entries(drafts())) {
      if (value !== "" && isPersistableDraftKey(key)) savedDrafts[key] = value;
    }
    const savedPending: PendingSend[] = [];
    for (const pending of Object.values(pendingSends())) {
      if (
        (pending.text === "" && pending.attachments.length === 0) ||
        !isPersistableDraftKey(pending.key)
      ) {
        continue;
      }
      savedPending.push({
        ...pending,
        status: pending.status === "failed" ? "failed" : "sending",
        attachments: pending.attachments.map((attachment) => ({ ...attachment })),
      });
    }
    const savedRecovered: Record<string, RecoveredSend> = {};
    for (const [key, recovered] of Object.entries(recoveredSends())) {
      if (!isPersistableDraftKey(key)) continue;
      if (recovered.text === "" && (recovered.attachments?.length ?? 0) === 0) continue;
      savedRecovered[key] = {
        id: recovered.id,
        text: recovered.text,
        attachment_ids: [...recovered.attachment_ids],
        ...(recovered.attachments && recovered.attachments.length > 0
          ? { attachments: recovered.attachments.map((attachment) => ({ ...attachment })) }
          : {}),
      };
    }
    const entries = [...channelMessages.entries()].filter(([channelId]) =>
      channelRows.has(channelId),
    );
    const channelLimit = trimmed ? 8 : MAX_CACHED_CHANNELS;
    const messageLimit = trimmed ? 40 : MAX_CACHED_MESSAGES;
    const messagesByChannel: Record<string, Message[]> = {};
    for (const [channelId, list] of entries.slice(-channelLimit)) {
      messagesByChannel[channelId] = list.slice(0, messageLimit);
    }
    const data: CacheData = {
      version: CACHE_VERSION,
      userId: cacheUserId,
      me: currentMe,
      channels: [...channelRows.values()],
      users: [...userRows.values()],
      memberships: { ...sessionState.membershipRows },
      messagesByChannel,
      activeChannelId: activeChannelId(),
      drafts: savedDrafts,
      pendingSends: savedPending,
      recoveredSends: savedRecovered,
      notifications: [...notificationRows.values()].slice(0, trimmed ? 20 : 80),
      readStates: Object.values(sessionState.readStateRows),
      pinned: { ...sessionState.pinnedPositions },
      themeTopics: [...themeTopics()],
      savedAt: Date.now(),
    };
    try {
      await Storage.setItem(cacheStorageKey(currentAuth, cacheUserId), JSON.stringify(data));
    } catch {
      if (!trimmed) await persistCache(true);
    }
  }

  function schedulePersist() {
    if (sessionState.disposed || sessionState.persistTimer !== null) return;
    sessionState.persistTimer = setTimeout(() => {
      sessionState.persistTimer = null;
      void persistCache();
    }, 300);
  }

  function preserveReauthInputs(cacheKey: string | null): boolean {
    if (!cacheKey) {
      sessionState.reauthInputs = null;
      return false;
    }
    const existing =
      sessionState.reauthInputs?.cacheKey === cacheKey
        ? sessionState.reauthInputs
        : null;
    const savedDrafts: Record<string, string> = { ...(existing?.drafts ?? {}) };
    let hasNonPersistableInputs = existing?.hasNonPersistableInputs ?? false;
    for (const [key, value] of Object.entries(drafts())) {
      if (value !== "") {
        savedDrafts[key] = value;
        if (!isPersistableDraftKey(key)) hasNonPersistableInputs = true;
      }
    }
    const savedPending: Record<string, PendingSend> = {
      ...(existing?.pendingSends ?? {}),
    };
    for (const [id, pending] of Object.entries(pendingSends())) {
      if (pending.text !== "" || pending.attachments.length > 0) {
        savedPending[id] = pending;
        if (!isPersistableDraftKey(pending.key)) hasNonPersistableInputs = true;
      }
    }
    const savedRecovered: Record<string, RecoveredSend> = {
      ...(existing?.recoveredSends ?? {}),
    };
    for (const [key, recovered] of Object.entries(recoveredSends())) {
      if (recovered.text !== "" || (recovered.attachments?.length ?? 0) > 0) {
        savedRecovered[key] = recovered;
        if (!isPersistableDraftKey(key)) hasNonPersistableInputs = true;
      }
    }
    const attachmentCounts: Record<string, number> = {
      ...(existing?.attachmentCounts ?? {}),
    };
    for (const [key, count] of composerAttachmentCounts) {
      if (count > 0) {
        attachmentCounts[key] = count;
        if (!isPersistableDraftKey(key)) hasNonPersistableInputs = true;
      }
    }
    const hasAny =
      Object.keys(savedDrafts).length > 0 ||
      Object.keys(savedPending).length > 0 ||
      Object.keys(savedRecovered).length > 0 ||
      Object.keys(attachmentCounts).length > 0;
    sessionState.reauthInputs = hasAny
      ? {
          cacheKey,
          drafts: savedDrafts,
          pendingSends: savedPending,
          recoveredSends: savedRecovered,
          attachmentCounts,
          hasNonPersistableInputs,
        }
      : null;
    return hasNonPersistableInputs;
  }

  async function mergeReauthCache(cacheKey: string | null): Promise<void> {
    if (!cacheKey) return;
    try {
      const existing = parseCache(await Storage.getItem(cacheKey));
      if (!existing) return;
      const mergedDrafts: Record<string, string> = { ...existing.drafts };
      for (const [key, value] of Object.entries(drafts())) {
        if (value !== "" && isPersistableDraftKey(key) && !(key in mergedDrafts)) {
          mergedDrafts[key] = value;
        }
      }
      const mergedPending: PendingSend[] = [...(existing.pendingSends ?? [])];
      const pendingIds = new Set(mergedPending.map((pending) => pending.id));
      for (const pending of Object.values(pendingSends())) {
        if (
          !pendingIds.has(pending.id) &&
          (pending.text !== "" || pending.attachments.length > 0) &&
          isPersistableDraftKey(pending.key)
        ) {
          mergedPending.push({
            ...pending,
            status: pending.status === "failed" ? "failed" : "sending",
            attachments: pending.attachments.map((attachment) => ({ ...attachment })),
          });
        }
      }
      const mergedRecovered: Record<string, RecoveredSend> = {
        ...existing.recoveredSends,
      };
      for (const [key, recovered] of Object.entries(recoveredSends())) {
        if (
          !(key in mergedRecovered) &&
          !(recovered.text === "" && (recovered.attachments?.length ?? 0) === 0) &&
          isPersistableDraftKey(key)
        ) {
          mergedRecovered[key] = {
            id: recovered.id,
            text: recovered.text,
            attachment_ids: [...recovered.attachment_ids],
            ...(recovered.attachments && recovered.attachments.length > 0
              ? { attachments: recovered.attachments.map((attachment) => ({ ...attachment })) }
              : {}),
          };
        }
      }
      await Storage.setItem(
        cacheKey,
        JSON.stringify({
          ...existing,
          drafts: mergedDrafts,
          pendingSends: mergedPending,
          recoveredSends: mergedRecovered,
          savedAt: Date.now(),
        } satisfies CacheData),
      );
    } catch {
      // 共有キャッシュを読めない・書けない場合も退避済みのメモリー入力で復元する。
    }
  }

  function restoreReauthInputs(cacheKey: string | null): boolean {
    const preserved = sessionState.reauthInputs;
    sessionState.reauthInputs = null;
    if (!preserved || !cacheKey || preserved.cacheKey !== cacheKey) return false;
    if (Object.keys(preserved.drafts).length > 0) {
      drafts.update((current) => ({ ...current, ...preserved.drafts }));
    }
    if (Object.keys(preserved.pendingSends).length > 0) {
      pendingSends.update((current) => ({ ...current, ...preserved.pendingSends }));
    }
    if (Object.keys(preserved.recoveredSends).length > 0) {
      recoveredSends.update((current) => ({ ...current, ...preserved.recoveredSends }));
    }
    for (const [key, count] of Object.entries(preserved.attachmentCounts)) {
      composerAttachmentCounts.set(key, count);
    }
    return true;
  }

  return {
    restoreUser,
    restoreChannel,
    restoreMessage,
    restorePendingSend,
    restoreRecoveredSend,
    parseCache,
    restoreCache,
    clearCachedState,
    captureActiveMessages,
    loadMessagesFromCache,
    isPersistableDraftKey,
    pendingMessageRow,
    syncPendingRows,
    removePendingRecord,
    updatePendingStatus,
    markPendingUnconfirmed,
    pendingMemberNow,
    confirmPendingSends,
    persistCache,
    schedulePersist,
    preserveReauthInputs,
    restoreReauthInputs,
    mergeReauthCache,
  };
}
