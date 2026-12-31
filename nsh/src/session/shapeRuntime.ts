import { signal } from "nsh";
import { normalizeCallInvite } from "../call";
import type { CallInvite } from "../call";
import { ShapeStream } from "../electric";
import type { ShapeBatch } from "../electric";
import { asString, normalizeChannel, normalizeMessage, normalizeNotification, normalizeNotificationLevel, normalizeUser } from "../types";
import type { Channel, Message, NotificationItem, NotificationLevel, PendingSend, Row, User } from "../types";
import type { SessionMutableState } from "./state";
import type { Signal } from "nsh";

export interface ShapeRuntimeDeps {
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
  notice: Signal<string | null>;
  notificationRows: Map<string, NotificationItem>;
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
}

export function createShapeRuntime(deps: ShapeRuntimeDeps): ShapeRuntime {
  const {
    notice,
    users,
    channels,
    messages,
    notifications,
    pinnedChannels,
    notificationSettingsUpToDate,
    channelsUpToDate,
    channelUsersUpToDate,
    messagesUpToDate,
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
    const stream = new ShapeStream({
      url,
      params,
      headers: headersForShape,
      signal: signalForStream,
      ...(kind === "messages"
        ? {
            changesOnly: true,
            snapshot: {
              where: "deleted_at IS NULL",
              orderBy: "created_at DESC, id DESC",
              limit: 50,
            },
          }
        : {}),
      onBatch: (batch) => {
        if (!isCurrent()) return;
        if (kind === "messages") {
          if (generation !== sessionState.messageGeneration) return;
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
            seen.clear();
            keys.clear();
            pruned = false;
          }
          let changed = batch.reset;
          let pendingChanged = false;
          for (const change of batch.changes) {
            changed = true;
            if (change.op === "delete") {
              const messageId = keys.get(change.key) ?? change.key;
              keys.delete(change.key);
              messageRows.delete(messageId);
              optimisticIds.delete(messageId);
              seen.delete(messageId);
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
          if (changed) rebuildMessages();
          if (batch.upToDate) {
            messagesUpToDate.set(true);
            recovering.set(false);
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
    void stream.run();
  }

  return {
    applyShapeBatch,
    spawnShape,
  };
}
