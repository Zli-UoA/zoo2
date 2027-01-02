import { signal } from "nsh";
import { normalizeCallInvite } from "../call";
import type { CallInvite } from "../call";
import { ShapeStream } from "../electric";
import type { ShapeBatch } from "../electric";
import { snapshotContainsChange } from "../electricProtocol";
import { asString, normalizeChannel, normalizeMessage, normalizeNotification, normalizeNotificationLevel, normalizeUser, parseJsonObject } from "../types";
import type { Channel, Message, NotificationItem, NotificationLevel, PendingSend, Row, User } from "../types";
import type { SessionMutableState } from "./state";
import { messageOrder } from "./contract";
import type { Signal } from "nsh";

const MESSAGE_PAGE_SIZE = 50;

export interface ShapeRuntimeDeps {
  apiFetch: (path: string, init?: RequestInit, retry?: boolean) => Promise<Response>;
  callInviteRows: Map<string, CallInvite>;
  callInvites: Signal<CallInvite[]>;
  channelRows: Map<string, Channel>;
  channelUsersUpToDate: Signal<boolean>;
  channels: Signal<Channel[]>;
  channelsUpToDate: Signal<boolean>;
  collectDeviceNotifications: (batch: ShapeBatch) => NotificationItem[];
  confirmPendingSends: () => Promise<void>;
  flushPendingNotificationPress: () => void;
  handleUnauthorized: () => Promise<boolean>;
  headersForShape: () => Promise<Record<string, string>>;
  isCurrent: () => boolean;
  maybeMarkRead: (channelId: string, generation: number) => void;
  messageRows: Map<string, Message>;
  messages: Signal<Message[]>;
  messagesUpToDate: Signal<boolean>;
  messagesHasOlder: Signal<boolean>;
  messagesLoadingOlder: Signal<boolean>;
  notice: Signal<string | null>;
  notificationRows: Map<string, NotificationItem>;
  notifyActiveMessageChanged: (channelId: string, messageId: string, message: Message | null) => void;
  notificationSettingRows: Map<string, { channelId: string; level: NotificationLevel }>;
  notificationSettingsUpToDate: Signal<boolean>;
  notifications: Signal<NotificationItem[]>;
  optimisticIds: Set<string>;
  pendingSends: Signal<Record<string, PendingSend>>;
  pinnedChannels: Signal<Record<string, number>>;
  rebuildCallInvites: () => void;
  rebuildChannels: () => void;
  rebuildMemberships: () => void;
  rebuildMessages: () => void;
  rebuildNotificationLevels: () => void;
  rebuildNotifications: () => void;
  reconcileShownDeviceNotifications: () => void;
  recovering: Signal<boolean>;
  refreshReadStates: () => Promise<void>;
  removePendingRecord: (id: string, deleteRow?: boolean) => boolean;
  schedulePersist: () => void;
  sessionState: SessionMutableState;
  showDeviceNotification: (item: NotificationItem) => void;
  syncNotificationOverridesWithShape: () => void;
  syncRememberedEncryptedChannels: () => void;
  threadRootId: Signal<string | null>;
  userRows: Map<string, User>;
  users: Signal<Record<string, User>>;
}

export interface ShapeRuntime {
  applyShapeBatch: (kind: | "channels"
      | "users"
      | "channelUsers"
      | "notifications"
      | "userPinnedChannels"
      | "channelNotificationSettings"
      | "callInvites", batch: ShapeBatch, seen: Set<string>, prune: boolean, channelId?: string, generation?: number, keys?: Map<string, string>) => void;
  spawnShape: (kind: | "channels"
      | "users"
      | "channelUsers"
      | "notifications"
      | "userPinnedChannels"
      | "channelNotificationSettings"
      | "callInvites"
      | "messages", url: string, params: Record<string, string>, signalForStream: AbortSignal, channelId?: string, generation?: number) => void;
  loadThreadMessages: (channelId: string, messageId: string) => void;
  loadOlderMessages: () => Promise<void>;
  fetchActiveMessageRow: (channelId: string, messageId: string, signal?: AbortSignal) => Promise<{ status: "found"; message: Message } | { status: "missing" }>;
}

export function createShapeRuntime(deps: ShapeRuntimeDeps): ShapeRuntime {
  const {
    apiFetch,
    notice,
    notifyActiveMessageChanged,
    threadRootId,
    users,
    channels,
    messages,
    notifications,
    pinnedChannels,
    notificationSettingsUpToDate,
    channelsUpToDate,
    channelUsersUpToDate,
    messagesUpToDate,
    messagesHasOlder,
    messagesLoadingOlder,
    recovering,
    pendingSends,
    callInvites,
    sessionState,
    channelRows,
    userRows,
    messageRows,
    optimisticIds,
    notificationRows,
    notificationSettingRows,
    callInviteRows,
    isCurrent,
    headersForShape,
    handleUnauthorized,
    refreshReadStates,
    maybeMarkRead,
    syncRememberedEncryptedChannels,
    rebuildMessages,
    rebuildCallInvites,
    rebuildChannels,
    rebuildMemberships,
    rebuildNotifications,
    syncNotificationOverridesWithShape,
    rebuildNotificationLevels,
    reconcileShownDeviceNotifications,
    showDeviceNotification,
    collectDeviceNotifications,
    flushPendingNotificationPress,
    removePendingRecord,
    confirmPendingSends,
    schedulePersist,
  } = deps;



  function applyShapeBatch(
    kind:
      | "channels"
      | "users"
      | "channelUsers"
      | "notifications"
      | "userPinnedChannels"
      | "channelNotificationSettings"
      | "callInvites",
    batch: ShapeBatch,
    seen: Set<string>,
    prune: boolean,
    channelId?: string,
    generation?: number,
    keys: Map<string, string> = new Map(),
  ) {
    if (!isCurrent()) return;
    if (channelId !== undefined && generation !== sessionState.messageGeneration) return;
    if (batch.reset) keys.clear();
    let changed = false;
    if (kind === "channels") {
      if (batch.reset) {
        channelRows.clear();
        seen.clear();
        changed = true;
      }
      for (const change of batch.changes) {
        changed = true;
        if (change.op === "delete") {
          const id = keys.get(change.key) ?? change.key;
          keys.delete(change.key);
          channelRows.delete(id);
          seen.delete(id);
        } else if (change.row) {
          const channel = normalizeChannel(change.row);
          if (channel) {
            channelRows.set(channel.id, channel);
            seen.add(channel.id);
            keys.set(change.key, channel.id);
          } else {
            const id = keys.get(change.key) ?? change.key;
            keys.delete(change.key);
            channelRows.delete(id);
            seen.delete(id);
          }
        }
      }
      if (prune) {
        for (const id of [...channelRows.keys()]) {
          if (!seen.has(id)) {
            channelRows.delete(id);
            changed = true;
          }
        }
      }
      if (changed) {
        rebuildChannels();
        syncRememberedEncryptedChannels();
      }
      if (batch.upToDate) {
        channelsUpToDate.set(true);
        recovering.set(false);
        flushPendingNotificationPress();
      }
    } else if (kind === "users") {
      if (batch.reset) {
        userRows.clear();
        seen.clear();
        changed = true;
      }
      for (const change of batch.changes) {
        changed = true;
        if (change.op === "delete") {
          const id = keys.get(change.key) ?? change.key;
          keys.delete(change.key);
          userRows.delete(id);
          seen.delete(id);
        } else if (change.row) {
          const user = normalizeUser(change.row);
          if (user) {
            userRows.set(user.id, user);
            seen.add(user.id);
            keys.set(change.key, user.id);
          }
        }
      }
      if (prune) {
        for (const id of [...userRows.keys()]) {
          if (!seen.has(id)) {
            userRows.delete(id);
            changed = true;
          }
        }
      }
      if (changed) {
        const record: Record<string, User> = {};
        for (const [id, user] of userRows) record[id] = user;
        users.set(record);
      }
      if (batch.upToDate) recovering.set(false);
    } else if (kind === "channelUsers") {
      if (batch.reset) {
        sessionState.membershipRows = {};
        seen.clear();
        changed = true;
        sessionState.channelUsersVersion += 1;
      }
      const next = { ...sessionState.membershipRows };
      let membershipChanged = false;
      for (const change of batch.changes) {
        changed = true;
        const key = change.key;
        if (change.op === "delete") {
          const mapKey = keys.get(key) ?? key;
          keys.delete(key);
          delete next[mapKey];
          seen.delete(mapKey);
          membershipChanged = true;
          continue;
        }
        const row = change.row as Row | undefined;
        if (!row) continue;
        const channelIdValue = asString(row.channel_id);
        const userId = asString(row.user_id);
        if (channelIdValue && userId) {
          const mapKey = `${channelIdValue}:${userId}`;
          next[mapKey] = true;
          seen.add(mapKey);
          keys.set(key, mapKey);
          membershipChanged = true;
        }
      }
      if (prune) {
        for (const key of Object.keys(next)) {
          if (!seen.has(key)) {
            delete next[key];
            changed = true;
            membershipChanged = true;
          }
        }
      }
      if (changed) {
        sessionState.membershipRows = next;
        rebuildMemberships();
      }
      if (membershipChanged) sessionState.channelUsersVersion += 1;
      if (batch.upToDate) {
        if (!channelUsersUpToDate()) sessionState.channelUsersVersion += 1;
        channelUsersUpToDate.set(true);
        recovering.set(false);
      }
      if (batch.upToDate || (membershipChanged && channelUsersUpToDate())) {
        void confirmPendingSends();
      }
    } else if (kind === "notifications") {
      const deviceNotificationsToShow = collectDeviceNotifications(batch);
      if (batch.reset) {
        sessionState.notificationsSynced = false;
        notificationRows.clear();
        seen.clear();
        changed = true;
      }
      for (const change of batch.changes) {
        changed = true;
        if (change.op === "delete") {
          const id = keys.get(change.key) ?? change.key;
          keys.delete(change.key);
          notificationRows.delete(id);
          seen.delete(id);
        } else if (change.row) {
          const notification = normalizeNotification(change.row);
          if (notification) {
            notificationRows.set(notification.id, notification);
            seen.add(notification.id);
            keys.set(change.key, notification.id);
          }
        }
      }
      if (prune) {
        for (const id of [...notificationRows.keys()]) {
          if (!seen.has(id)) {
            notificationRows.delete(id);
            changed = true;
          }
        }
      }
      if (changed) rebuildNotifications();
      if (batch.upToDate) {
        sessionState.notificationsSynced = true;
        recovering.set(false);
      }
      reconcileShownDeviceNotifications();
      for (const item of deviceNotificationsToShow) {
        showDeviceNotification(item);
      }
      if (sessionState.pendingNotificationPress && batch.upToDate) {
        flushPendingNotificationPress();
      }
    } else if (kind === "userPinnedChannels") {
      if (batch.reset) {
        sessionState.pinnedPositions = {};
        seen.clear();
        changed = true;
      }
      for (const change of batch.changes) {
        changed = true;
        if (change.op === "delete") {
          const channelId = keys.get(change.key) ?? change.key;
          keys.delete(change.key);
          delete sessionState.pinnedPositions[channelId];
          seen.delete(channelId);
        } else if (change.row) {
          const channelId = asString(change.row.channel_id);
          const position =
            typeof change.row.position === "number"
              ? change.row.position
              : Number(asString(change.row.position) ?? "0");
          if (channelId) {
            sessionState.pinnedPositions[channelId] = Number.isFinite(position) ? position : 0;
            seen.add(channelId);
            keys.set(change.key, channelId);
          }
        }
      }
      if (prune) {
        for (const channelId of Object.keys(sessionState.pinnedPositions)) {
          if (!seen.has(channelId)) {
            delete sessionState.pinnedPositions[channelId];
            changed = true;
          }
        }
      }
      if (changed) pinnedChannels.set({ ...sessionState.pinnedPositions });
    } else if (kind === "channelNotificationSettings") {
      if (batch.reset) {
        notificationSettingRows.clear();
        seen.clear();
        changed = true;
      }
      for (const change of batch.changes) {
        changed = true;
        if (change.op === "delete") {
          const mapKey = keys.get(change.key) ?? change.key;
          keys.delete(change.key);
          notificationSettingRows.delete(mapKey);
          seen.delete(mapKey);
        } else if (change.row) {
          const channelId = asString(change.row.channel_id);
          const level = normalizeNotificationLevel(change.row.notification_level);
          if (channelId && level) {
            notificationSettingRows.set(change.key, { channelId, level });
            seen.add(change.key);
            keys.set(change.key, change.key);
          } else {
            const mapKey = keys.get(change.key) ?? change.key;
            keys.delete(change.key);
            notificationSettingRows.delete(mapKey);
            seen.delete(mapKey);
          }
        }
      }
      if (prune) {
        for (const key of [...notificationSettingRows.keys()]) {
          if (!seen.has(key)) {
            notificationSettingRows.delete(key);
            changed = true;
          }
        }
      }
      if (batch.upToDate) notificationSettingsUpToDate.set(true);
      syncNotificationOverridesWithShape();
      rebuildNotificationLevels();
    } else if (kind === "callInvites") {
      if (batch.reset) {
        callInviteRows.clear();
        seen.clear();
        changed = true;
      }
      for (const change of batch.changes) {
        changed = true;
        if (change.op === "delete") {
          const id = keys.get(change.key) ?? change.key;
          keys.delete(change.key);
          callInviteRows.delete(id);
          seen.delete(id);
        } else if (change.row) {
          const invite = normalizeCallInvite(change.row);
          if (invite) {
            callInviteRows.set(invite.id, invite);
            seen.add(invite.id);
            keys.set(change.key, invite.id);
          } else {
            const id = keys.get(change.key) ?? change.key;
            keys.delete(change.key);
            callInviteRows.delete(id);
            seen.delete(id);
          }
        }
      }
      if (prune) {
        for (const id of [...callInviteRows.keys()]) {
          if (!seen.has(id)) {
            callInviteRows.delete(id);
            changed = true;
          }
        }
      }
      rebuildCallInvites();
    }
    if (kind !== "callInvites" && (changed || batch.upToDate)) schedulePersist();
  }

  interface MessageHistoryCursor {
    createdAt: string;
    id: string;
  }

  interface MessageHistoryChange {
    op: "update" | "delete";
    keys: string[];
    row?: Row;
    txids?: unknown[];
  }

  interface MessageHistoryChanges {
    operations: MessageHistoryChange[];
  }

  interface ActiveMessageContext {
    channelId: string;
    generation: number;
    url: string;
    params: Record<string, string>;
    stream: ShapeStream;
    keys: Map<string, string>;
    seen: Set<string>;
    historyCursor: MessageHistoryCursor | null;
    historyInitialized: boolean;
    hasOlder: boolean;
    loadingOlder: boolean;
    historyRequestId: number;
    historyAbort: AbortController | null;
    historyChanges: MessageHistoryChanges | null;
  }

  function publishOlderState(context: ActiveMessageContext) {
    if (!isCurrent() || activeMessageContext !== context) return;
    messagesHasOlder.set(context.hasOlder);
    messagesLoadingOlder.set(context.loadingOlder);
  }

  function isOlderMessage(candidate: Message, than: Message): boolean {
    return (
      messageOrder(than) - messageOrder(candidate) > 0 ||
      (messageOrder(than) === messageOrder(candidate) &&
        than.id.localeCompare(candidate.id) > 0)
    );
  }

  function resetHistory(context: ActiveMessageContext) {
    context.historyRequestId += 1;
    context.historyAbort?.abort();
    context.historyAbort = null;
    context.historyChanges = null;
    context.historyCursor = null;
    context.historyInitialized = false;
    context.hasOlder = false;
    context.loadingOlder = false;
    publishOlderState(context);
  }

  interface SubsetEntry {
    key: string | null;
    row: Row;
    message: Message | null;
  }

  let activeMessageContext: ActiveMessageContext | null = null;

  function parseSubsetSnapshot(payload: unknown): {
    entries: SubsetEntry[];
    metadata: unknown;
  } {
    const envelope = parseJsonObject(payload);
    const entries: unknown[] = Array.isArray(payload)
      ? payload
      : envelope && Array.isArray(envelope.data)
        ? envelope.data
        : [];
    const result: SubsetEntry[] = [];
    for (const entry of entries) {
      const object = parseJsonObject(entry);
      if (!object) continue;
      const value = parseJsonObject(object.value) ?? object;
      result.push({
        key: asString(object.key),
        row: value,
        message: normalizeMessage(value),
      });
    }
    return {
      entries: result,
      metadata:
        envelope && !Array.isArray(payload) && envelope.metadata !== undefined
          ? envelope.metadata
          : null,
    };
  }

  async function fetchSubset(
    context: ActiveMessageContext,
    subset: {
      where: string;
      params?: Record<string, string>;
      orderBy: string;
      limit: number;
    },
    signal?: AbortSignal,
  ): Promise<{ entries: SubsetEntry[]; metadata: unknown }> {
    if (
      !isCurrent() ||
      context.generation !== sessionState.messageGeneration ||
      activeMessageContext !== context
    ) {
      throw new Error("Channel changed");
    }
    await context.stream.waitReady();
    if (
      signal?.aborted ||
      !isCurrent() ||
      context.generation !== sessionState.messageGeneration ||
      activeMessageContext !== context
    ) {
      throw new Error("Aborted");
    }
    const query = new URLSearchParams({
      ...context.params,
      log: "changes_only",
      offset: context.stream.currentOffset(),
    });
    const handle = context.stream.currentHandle();
    if (handle) query.set("handle", handle);
    query.set("subset__where", subset.where);
    if (subset.params) query.set("subset__params", JSON.stringify(subset.params));
    query.set("subset__order_by", subset.orderBy);
    query.set("subset__limit", String(subset.limit));
    const response = await apiFetch(
      `/api/shapes/messages?${query.toString()}`,
      signal ? { signal } : {},
    );
    const responseHandle = response.headers.get("electric-handle");
    const currentHandle = context.stream.currentHandle();
    if (responseHandle && currentHandle && responseHandle !== currentHandle) {
      const conflict = new Error("Shape handle changed") as Error & { status?: number };
      conflict.status = 409;
      throw conflict;
    }
    const payload: unknown = await response.json();
    if (
      signal?.aborted ||
      !isCurrent() ||
      context.generation !== sessionState.messageGeneration ||
      activeMessageContext !== context
    ) {
      throw new Error("Aborted");
    }
    const snapshot = parseSubsetSnapshot(payload);
    if (snapshot.metadata !== null) {
      context.stream.recordSnapshot(
        snapshot.metadata,
        snapshot.entries
          .map((entry) => entry.key)
          .filter((key): key is string => key !== null),
      );
    }
    return snapshot;
  }

  function applySubsetEntry(
    context: ActiveMessageContext,
    entry: SubsetEntry,
    supplemental = true,
    rebuild = true,
  ): Message | null {
    if (
      !isCurrent() ||
      context.generation !== sessionState.messageGeneration ||
      activeMessageContext !== context
    ) {
      return null;
    }
    const message = entry.message;
    if (!message || message.channel_id !== context.channelId) {
      return null;
    }
    if (message.deleted_at) {
      const id = message.id;
      const removedRow = messageRows.delete(id);
      const removedOptimistic = optimisticIds.delete(id);
      const wasPresent = removedRow || removedOptimistic;
      const wasSupplemental = sessionState.supplementalMessageIds.delete(id);
      context.seen.delete(id);
      for (const [key, value] of context.keys) {
        if (value === id) context.keys.delete(key);
      }
      const hadPending = !!pendingSends()[id];
      if (hadPending) removePendingRecord(id, false);
      notifyActiveMessageChanged(context.channelId, id, null);
      if ((wasPresent || wasSupplemental || hadPending) && rebuild) {
        rebuildMessages();
        schedulePersist();
      }
      return null;
    }
    const wasPresent = messageRows.has(message.id);
    optimisticIds.delete(message.id);
    messageRows.set(message.id, message);
    if (supplemental) {
      if (!message.parent_id && !wasPresent) {
        sessionState.supplementalMessageIds.add(message.id);
      }
    } else {
      sessionState.supplementalMessageIds.delete(message.id);
    }
    if (entry.key) {
      context.keys.set(entry.key, message.id);
      context.seen.add(message.id);
      context.stream.seedRow(entry.key, entry.row);
    }
    if (pendingSends()[message.id]) removePendingRecord(message.id, false);
    if (rebuild) {
      rebuildMessages();
      schedulePersist();
    }
    return message;
  }

  function loadThreadMessages(channelId: string, messageId: string) {
    const context = activeMessageContext;
    if (
      !isCurrent() ||
      !context ||
      context.channelId !== channelId ||
      context.generation !== sessionState.messageGeneration
    ) {
      return;
    }
    void (async () => {
      try {
        const rootNeeded = !messageRows.has(messageId);
        const requests: Promise<{ entries: SubsetEntry[]; metadata: unknown }>[] = [
          fetchSubset(context, {
            where: "parent_id = $1",
            params: { "1": messageId },
            orderBy: "created_at DESC, id DESC",
            limit: 50,
          }),
        ];
        if (rootNeeded) {
          requests.push(
            fetchSubset(context, {
              where: "id = $1",
              params: { "1": messageId },
              orderBy: "id",
              limit: 1,
            }),
          );
        }
        const batches = await Promise.all(requests);
        if (
          !isCurrent() ||
          context.generation !== sessionState.messageGeneration ||
          activeMessageContext !== context
        ) {
          return;
        }
        for (const { entries } of batches) {
          for (const entry of entries) {
            if (entry.message?.channel_id !== channelId) continue;
            applySubsetEntry(context, entry);
          }
        }
      } catch {
        // チャンネルを切り替えた、または一時的に取得できなかった。
      }
    })();
  }

  async function loadOlderMessages(): Promise<void> {
    const context = activeMessageContext;
    if (
      !isCurrent() ||
      !context ||
      context.generation !== sessionState.messageGeneration ||
      !context.historyInitialized ||
      !context.hasOlder ||
      context.loadingOlder ||
      !context.historyCursor
    ) {
      return;
    }
    const cursor = { ...context.historyCursor };
    context.loadingOlder = true;
    const requestId = ++context.historyRequestId;
    const controller = new AbortController();
    const changesDuringFetch: MessageHistoryChanges = { operations: [] };
    context.historyAbort = controller;
    context.historyChanges = changesDuringFetch;
    publishOlderState(context);
    try {
      const { entries, metadata } = await fetchSubset(
        context,
        {
          where:
            "deleted_at IS NULL AND parent_id IS NULL AND created_at <= $1 AND (created_at < $1 OR (created_at = $1 AND id < $2))",
          params: { "1": cursor.createdAt, "2": cursor.id },
          orderBy: "created_at DESC, id DESC",
          limit: MESSAGE_PAGE_SIZE + 1,
        },
        controller.signal,
      );
      if (
        !isCurrent() ||
        context.generation !== sessionState.messageGeneration ||
        activeMessageContext !== context ||
        context.historyRequestId !== requestId
      ) {
        return;
      }
      const valid = entries.filter((entry) => {
        const message = entry.message;
        return (
          message !== null &&
          message.channel_id === context.channelId &&
          !message.deleted_at &&
          !message.parent_id
        );
      });
      const page = valid.slice(0, MESSAGE_PAGE_SIZE);
      const pageState = page.map((entry) => ({ entry, deleted: false }));
      const byKey = new Map<string, number>();
      const byId = new Map<string, number>();
      pageState.forEach(({ entry }, index) => {
        if (entry.key !== null) byKey.set(entry.key, index);
        if (entry.message) byId.set(entry.message.id, index);
      });
      for (const change of changesDuringFetch.operations) {
        if (snapshotContainsChange(metadata, change.txids)) continue;
        const indices = new Set<number>();
        for (const key of change.keys) {
          const keyIndex = byKey.get(key);
          if (keyIndex !== undefined) indices.add(keyIndex);
          const idIndex = byId.get(key);
          if (idIndex !== undefined) indices.add(idIndex);
        }
        for (const index of indices) {
          if (change.op === "delete") {
            pageState[index]!.deleted = true;
          } else if (change.row) {
            const current = pageState[index]!;
            const mergedRow = { ...current.entry.row, ...change.row };
            pageState[index] = {
              deleted: false,
              entry: {
                key: current.entry.key,
                row: mergedRow,
                message: normalizeMessage(mergedRow) ?? current.entry.message,
              },
            };
          }
        }
      }
      const applied = pageState
        .filter((state) => !state.deleted)
        .map((state) => state.entry);
      for (const entry of applied) {
        applySubsetEntry(context, entry, false, false);
      }
      const last = page[page.length - 1]?.message;
      if (last && last.created_at) {
        context.historyCursor = { createdAt: last.created_at, id: last.id };
      }
      context.hasOlder = valid.length > MESSAGE_PAGE_SIZE;
      context.loadingOlder = false;
      context.historyAbort = null;
      if (context.historyChanges === changesDuringFetch) {
        context.historyChanges = null;
      }
      if (applied.length > 0) {
        rebuildMessages();
        schedulePersist();
      }
      publishOlderState(context);
    } catch {
      if (
        !isCurrent() ||
        context.generation !== sessionState.messageGeneration ||
        activeMessageContext !== context ||
        context.historyRequestId !== requestId
      ) {
        return;
      }
      context.loadingOlder = false;
      context.historyAbort = null;
      if (context.historyChanges === changesDuringFetch) {
        context.historyChanges = null;
      }
      publishOlderState(context);
    } finally {
      if (context.historyAbort === controller) context.historyAbort = null;
      if (context.historyChanges === changesDuringFetch) {
        context.historyChanges = null;
      }
    }
  }

  async function fetchActiveMessageRow(
    channelId: string,
    messageId: string,
    signal?: AbortSignal,
  ): Promise<{ status: "found"; message: Message } | { status: "missing" }> {
    const existing = messageRows.get(messageId);
    if (existing) {
      return existing.deleted_at
        ? { status: "missing" }
        : { status: "found", message: existing };
    }
    const context = activeMessageContext;
    if (
      !isCurrent() ||
      !context ||
      context.channelId !== channelId ||
      context.generation !== sessionState.messageGeneration
    ) {
      throw new Error("No active message stream");
    }
    const { entries } = await fetchSubset(
      context,
      {
        where: "id = $1",
        params: { "1": messageId },
        orderBy: "id",
        limit: 1,
      },
      signal,
    );
    const entry = entries.find(
      (candidate) =>
        candidate.message?.id === messageId &&
        candidate.message.channel_id === channelId,
    );
    if (!entry?.message || entry.message.deleted_at) {
      return { status: "missing" };
    }
    const applied = applySubsetEntry(context, entry);
    if (!applied) return { status: "missing" };
    return { status: "found", message: applied };
  }

  function spawnShape(
    kind:
      | "channels"
      | "users"
      | "channelUsers"
      | "notifications"
      | "userPinnedChannels"
      | "channelNotificationSettings"
      | "callInvites"
      | "messages",
    url: string,
    params: Record<string, string>,
    signalForStream: AbortSignal,
    channelId?: string,
    generation?: number,
  ) {
    const seen = new Set<string>();
    const keys = new Map<string, string>();
    let pruned = false;
    let reloadThreadAfterReset = false;
    const stream = new ShapeStream({
      url,
      params,
      headers: headersForShape,
      signal: signalForStream,
      ...(kind === "messages"
        ? {
            changesOnly: true,
            snapshot: {
              where: "deleted_at IS NULL AND parent_id IS NULL",
              orderBy: "created_at DESC, id DESC",
              limit: MESSAGE_PAGE_SIZE,
            },
            onReconnect: () => {
              if (!isCurrent()) return;
              const historyContext = activeMessageContext;
              if (
                !historyContext ||
                historyContext.channelId !== channelId ||
                historyContext.generation !== sessionState.messageGeneration ||
                !historyContext.loadingOlder
              ) {
                return;
              }
              historyContext.historyRequestId += 1;
              historyContext.historyAbort?.abort();
              historyContext.historyAbort = null;
              historyContext.historyChanges = null;
              historyContext.loadingOlder = false;
              publishOlderState(historyContext);
              void loadOlderMessages();
            },
          }
        : {}),
      onBatch: (batch) => {
        if (!isCurrent()) return;
        if (kind === "messages") {
          if (generation !== sessionState.messageGeneration) return;
          const messageContext =
            activeMessageContext &&
            activeMessageContext.channelId === channelId &&
            activeMessageContext.generation === generation
              ? activeMessageContext
              : null;
          if (batch.reset) {
            const preservedRows = [...messageRows.values()].filter(
              (message) => message.pending !== undefined || optimisticIds.has(message.id),
            );
            messageRows.clear();
            optimisticIds.clear();
            for (const message of preservedRows) {
              messageRows.set(message.id, message);
              optimisticIds.add(message.id);
            }
            sessionState.supplementalMessageIds.clear();
            seen.clear();
            keys.clear();
            pruned = false;
            reloadThreadAfterReset = true;
            if (messageContext) resetHistory(messageContext);
          }
          const historyChanges = messageContext?.historyChanges ?? null;
          if (historyChanges) {
            for (const ignored of batch.ignoredUpdates ?? []) {
              const keysToUpdate = [ignored.key];
              const mappedId = keys.get(ignored.key);
              if (mappedId) keysToUpdate.push(mappedId);
              const rowId = asString(ignored.row.id);
              if (rowId) keysToUpdate.push(rowId);
              historyChanges.operations.push({
                op: "update",
                keys: keysToUpdate,
                row: ignored.row,
                ...(ignored.txids ? { txids: ignored.txids } : {}),
              });
            }
          }
          let changed = batch.reset;
          let pendingChanged = false;
          for (const change of batch.changes) {
            changed = true;
            if (historyChanges) {
              const mappedId = keys.get(change.key);
              if (change.op === "delete") {
                historyChanges.operations.push({
                  op: "delete",
                  keys: [change.key, mappedId].filter((key): key is string => !!key),
                  ...(change.txids ? { txids: change.txids } : {}),
                });
              } else if (change.row) {
                const keysToUpdate = [change.key];
                if (mappedId) keysToUpdate.push(mappedId);
                const rowId = asString(change.row.id);
                if (rowId) keysToUpdate.push(rowId);
                historyChanges.operations.push({
                  op: "update",
                  keys: keysToUpdate,
                  row: change.row,
                  ...(change.txids ? { txids: change.txids } : {}),
                });
              }
            }
            if (change.op === "delete") {
              const messageId = keys.get(change.key) ?? change.key;
              keys.delete(change.key);
              messageRows.delete(messageId);
              optimisticIds.delete(messageId);
              seen.delete(messageId);
              sessionState.supplementalMessageIds.delete(messageId);
              if (channelId) notifyActiveMessageChanged(channelId, messageId, null);
              if (pendingSends()[messageId]) {
                removePendingRecord(messageId, false);
                pendingChanged = true;
              }
            } else if (change.row) {
              const message = normalizeMessage(change.row);
              if (message) {
                optimisticIds.delete(message.id);
                messageRows.set(message.id, message);
                seen.add(message.id);
                keys.set(change.key, message.id);
                if (channelId) notifyActiveMessageChanged(channelId, message.id, message);
                if (pendingSends()[message.id]) {
                  removePendingRecord(message.id, false);
                  pendingChanged = true;
                }
              }
            }
          }
          if (batch.upToDate && !pruned) {
            for (const id of [...messageRows.keys()]) {
              if (!seen.has(id) && !optimisticIds.has(id)) {
                messageRows.delete(id);
                changed = true;
              }
            }
            pruned = true;
          }
          if (messageContext && batch.snapshot && !messageContext.historyInitialized) {
            let count = 0;
            let oldest: Message | null = null;
            for (const change of batch.changes) {
              if (change.op !== "upsert" || !change.row) continue;
              const message = normalizeMessage(change.row);
              if (
                !message ||
                message.deleted_at ||
                message.parent_id ||
                message.channel_id !== channelId
              ) {
                continue;
              }
              count += 1;
              if (!oldest || isOlderMessage(message, oldest)) oldest = message;
            }
            messageContext.historyInitialized = true;
            messageContext.historyCursor =
              oldest && oldest.created_at
                ? { createdAt: oldest.created_at, id: oldest.id }
                : null;
            messageContext.hasOlder =
              count >= MESSAGE_PAGE_SIZE && messageContext.historyCursor !== null;
            publishOlderState(messageContext);
          }
          if (changed) rebuildMessages();
          if (batch.upToDate) {
            messagesUpToDate.set(true);
            recovering.set(false);
            if (reloadThreadAfterReset && channelId && generation !== undefined) {
              reloadThreadAfterReset = false;
              const rootId = threadRootId();
              if (rootId) loadThreadMessages(channelId, rootId);
            }
            if (channelId && generation !== undefined) {
              maybeMarkRead(channelId, generation);
            }
          }
          if (changed || batch.upToDate || pendingChanged) schedulePersist();
        } else {
          if (batch.reset) {
            seen.clear();
            pruned = false;
          }
          const shouldPrune = batch.upToDate && !pruned;
          applyShapeBatch(kind, batch, seen, shouldPrune, channelId, generation, keys);
          if (batch.upToDate) pruned = true;
          if (kind === "notifications" && (batch.changes.length > 0 || batch.reset)) {
            void refreshReadStates();
          }
        }
      },
      onRecoverableError: () => {
        if (!isCurrent()) return;
        recovering.set(true);
        if (kind === "channelUsers") {
          if (channelUsersUpToDate()) sessionState.channelUsersVersion += 1;
          channelUsersUpToDate.set(false);
        }
      },
      onFatalError: (failure, message) => {
        if (!isCurrent()) return;
        if (failure === "unauthorized") return;
        notice.set(message);
      },
      onUnauthorized: handleUnauthorized,
    });
    if (kind === "messages" && channelId !== undefined && generation !== undefined) {
      const context: ActiveMessageContext = {
        channelId,
        generation,
        url,
        params,
        stream,
        keys,
        seen,
        historyCursor: null,
        historyInitialized: false,
        hasOlder: false,
        loadingOlder: false,
        historyRequestId: 0,
        historyAbort: null,
        historyChanges: null,
      };
      activeMessageContext = context;
      signalForStream.addEventListener(
        "abort",
        () => {
          context.historyRequestId += 1;
          context.historyAbort?.abort();
          context.historyAbort = null;
          context.historyChanges = null;
          if (activeMessageContext === context) activeMessageContext = null;
        },
        { once: true },
      );
    }
    void stream.run();
  }

  return {
    applyShapeBatch,
    spawnShape,
    loadThreadMessages,
    loadOlderMessages,
    fetchActiveMessageRow,
  };
}
