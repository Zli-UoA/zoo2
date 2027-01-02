import { Notifications, host } from "nsh";
import type { NotificationPermission } from "nsh";
import type { ThemeTopic } from "../admin";
import type { StoredAuth } from "../auth";
import { initialCallState } from "../call";
import type { CallInvite } from "../call";
import type { ChannelLinkTarget } from "../channelLinks";
import { buildDeviceNotification, deviceNotificationShowId, parseDeviceNotificationShowId, shouldShowDeviceNotification } from "../deviceNotifications";
import type { DeviceNotificationContext } from "../deviceNotifications";
import type { E2eeStatus, RevocationSummary } from "../e2ee";
import type { ShapeBatch } from "../electric";
import type { RevocationIntent } from "../revocation";
import { asString, displayNameOf, isDmName, normalizeNotification, parseJsonObject, parseTimestamp } from "../types";
import type { ApubNotification, AttachmentDisplay, Channel, DecryptedMessage, EncryptedAttachmentInfo, Message, NotificationItem, NotificationKeyword, NotificationLevel, ReadState, User } from "../types";
import { normalizeWebPushHostStatus, normalizeWebPushSubscription, readWebPushClickDestination, readWebPushPublicKey } from "../webPush";
import type { WebPushConfigResult, WebPushDeleteResult, WebPushHostStatus, WebPushSaveResult, WebPushSubscribeResult, WebPushSubscription, WebPushUnsubscribeResult } from "../webPush";
import { ApiError, DND_REFRESH_MS, messageOrderLike } from "./contract";
import type { EncryptedAttachmentLoadCode, EncryptedAttachmentLoadResult, Phase, SasEntry, Session } from "./contract";
import { Push } from "nsh-extra";
import { t } from "nsh/i18n";
import type { SessionMutableState } from "./state";
import type { Signal } from "nsh";

export interface NotificationsRuntimeDeps {
  activeChannelId: Signal<string | null>;
  apiFetch: (path: string, init?: RequestInit, retry?: boolean) => Promise<Response>;
  apubNotificationUnread: Signal<number>;
  apubNotifications: Signal<ApubNotification[]>;
  apubNotificationsError: Signal<string | null>;
  apubNotificationsLoading: Signal<boolean>;
  apubNotificationsLoadingMore: Signal<boolean>;
  apubNotificationsNextCursor: Signal<string | null>;
  apubSelfProfileVersion: Signal<number>;
  attachmentUrlRequests: Map<string, Promise<string | null>>;
  attachmentUrls: Signal<Record<string, string>>;
  auth: Signal<StoredAuth | null>;
  callInviteRows: Map<string, CallInvite>;
  callInvites: Signal<CallInvite[]>;
  channelRows: Map<string, Channel>;
  channelUsersUpToDate: Signal<boolean>;
  channels: Signal<Channel[]>;
  channelsUpToDate: Signal<boolean>;
  clearChannelLinks: () => void;
  clearEmojiAccounts: () => void;
  decryptedMessages: Signal<Record<string, DecryptedMessage>>;
  deviceNotificationsEnabled: Signal<boolean>;
  e2eeDeviceId: Signal<string | null>;
  e2eeError: Signal<string | null>;
  e2eeRevocationIntent: Signal<RevocationIntent | null>;
  e2eeRevocationStatus: Signal<RevocationSummary | null>;
  e2eeStatus: Signal<E2eeStatus>;
  encryptedAttachmentCache: Map<string, Uint8Array>;
  encryptedAttachmentFailures: Map<string, EncryptedAttachmentLoadCode>;
  encryptedAttachmentRequests: Map<string, Promise<EncryptedAttachmentLoadResult>>;
  encryptedAttachmentViewer: Signal<EncryptedAttachmentInfo | null>;
  isChannelEncrypted: (channel: Channel | undefined) => boolean;
  isCurrent: () => boolean;
  me: Signal<User | null>;
  memberships: Signal<Record<string, true>>;
  messageRows: Map<string, Message>;
  messages: Signal<Message[]>;
  messagesUpToDate: Signal<boolean>;
  messagesHasOlder: Signal<boolean>;
  messagesLoadingOlder: Signal<boolean>;
  navigateToChannelLink: (target: ChannelLinkTarget) => void;
  notice: Signal<string | null>;
  notificationKeywords: Signal<NotificationKeyword[]>;
  notificationLevels: Signal<Record<string, NotificationLevel>>;
  notificationPermission: Signal<NotificationPermission>;
  notificationRows: Map<string, NotificationItem>;
  notificationSettingRows: Map<string, { channelId: string; level: NotificationLevel }>;
  notificationSettingsUpToDate: Signal<boolean>;
  notifications: Signal<NotificationItem[]>;
  optimisticIds: Set<string>;
  phase: Signal<Phase>;
  pinnedChannels: Signal<Record<string, number>>;
  plainAttachmentViewer: Signal<AttachmentDisplay | null>;
  readStates: Signal<Record<string, ReadState>>;
  recovering: Signal<boolean>;
  rememberedEncryptedChannels: Set<string>;
  sasEntries: Signal<SasEntry[]>;
  sasReauths: Map<string, Promise<string | null>>;
  sessionState: SessionMutableState;
  shownDeviceNotifications: Map<string, string>;
  stopRingback: () => void;
  stopRingtone: () => void;
  themeTopics: Signal<ThemeTopic[]>;
  threadReplies: Signal<Message[]>;
  threadRoot: Signal<Message | null>;
  threadRootId: Signal<string | null>;
  translationCache: Map<string, string>;
  translationRequests: Map<string, Promise<string>>;
  userRows: Map<string, User>;
  users: Signal<Record<string, User>>;
  getSession: () => Session;
}

export interface NotificationsRuntime {
  stopSubscriptions: () => void;
  clearSessionState: () => void;
  rebuildChannels: () => void;
  rebuildMemberships: () => void;
  rebuildNotifications: () => void;
  notificationLevelOf: (channelId: string) => NotificationLevel;
  syncNotificationOverridesWithShape: () => void;
  rebuildNotificationLevels: () => void;
  normalizeNotificationPermission: (value: unknown) => NotificationPermission;
  refreshNotificationPermissionInternal: () => Promise<void>;
  requestNotificationPermissionInternal: () => Promise<NotificationPermission>;
  webPushErrorText: (error: unknown) => string;
  webPushStatusInternal: () => Promise<WebPushHostStatus>;
  fetchWebPushConfigInternal: () => Promise<WebPushConfigResult>;
  subscribeWebPushInternal: (publicKey: string) => Promise<WebPushSubscribeResult>;
  registerWebPushSubscriptionInternal: (subscription: WebPushSubscription) => Promise<WebPushSaveResult>;
  unregisterWebPushSubscriptionInternal: (identifier: string) => Promise<WebPushDeleteResult>;
  unsubscribeWebPushInternal: (timeout?: number) => Promise<WebPushUnsubscribeResult>;
  disableWebPushOnLogout: () => Promise<void>;
  setDeviceBadge: (count: number) => void;
  dismissDeviceNotification: (notificationId: string) => void;
  closeAllDeviceNotifications: () => void;
  reconcileShownDeviceNotifications: () => void;
  deviceNotificationActorName: (item: NotificationItem) => string;
  deviceNotificationChannelInfo: (item: NotificationItem) => {
    channelName: string | null;
    isDm: boolean;
    encrypted: boolean;
  };
  showDeviceNotification: (item: NotificationItem) => void;
  deviceNotificationContext: () => DeviceNotificationContext;
  collectDeviceNotifications: (batch: ShapeBatch) => NotificationItem[];
  stopNotificationWatch: () => void;
  refreshDndUntilInternal: (generation?: number) => Promise<void>;
  startNotificationWatch: () => void;
  handleDeviceNotificationPress: (pressId: string) => void;
  markNotificationReadFromDevice: (id: string) => void;
  handlePushNotificationClick: (payload: unknown) => void;
  flushPendingNotificationPress: () => void;
}

export function createNotificationsRuntime(deps: NotificationsRuntimeDeps): NotificationsRuntime {
  const {
    phase,
    notice,
    auth,
    me,
    users,
    channels,
    memberships,
    messages,
    activeChannelId,
    threadRootId,
    threadRoot,
    threadReplies,
    notifications,
    apubNotifications,
    apubNotificationUnread,
    apubNotificationsNextCursor,
    apubNotificationsLoading,
    apubNotificationsLoadingMore,
    apubNotificationsError,
    apubSelfProfileVersion,
    readStates,
    pinnedChannels,
    themeTopics,
    notificationLevels,
    notificationSettingsUpToDate,
    notificationKeywords,
    e2eeStatus,
    e2eeError,
    e2eeDeviceId,
    decryptedMessages,
    e2eeRevocationStatus,
    e2eeRevocationIntent,
    sasEntries,
    sasReauths,
    attachmentUrls,
    plainAttachmentViewer,
    encryptedAttachmentViewer,
    channelsUpToDate,
    channelUsersUpToDate,
    messagesUpToDate,
    messagesHasOlder,
    messagesLoadingOlder,
    recovering,
    notificationPermission,
    deviceNotificationsEnabled,
    callInvites,
    sessionState,
    shownDeviceNotifications,
    channelRows,
    userRows,
    messageRows,
    optimisticIds,
    notificationRows,
    notificationSettingRows,
    callInviteRows,
    attachmentUrlRequests,
    encryptedAttachmentCache,
    encryptedAttachmentFailures,
    encryptedAttachmentRequests,
    translationCache,
    translationRequests,
    rememberedEncryptedChannels,
    isCurrent,
    clearChannelLinks,
    navigateToChannelLink,
    stopRingtone,
    stopRingback,
    isChannelEncrypted,
    apiFetch,
    clearEmojiAccounts,
    getSession,
  } = deps;



  function stopSubscriptions() {
    stopNotificationWatch();
    sessionState.messageGeneration += 1;
    sessionState.markReadGeneration += 1;
    sessionState.markedReadChannelId = null;
    sessionState.markedReadMessageId = null;
    sessionState.e2eeStartSeq += 1;
    if (sessionState.messageAbort) {
      sessionState.messageAbort.abort();
      sessionState.messageAbort = null;
    }
    if (sessionState.shapesAbort) {
      sessionState.shapesAbort.abort();
      sessionState.shapesAbort = null;
    }
    if (sessionState.apubNotificationAbort) {
      sessionState.apubNotificationAbort.abort();
      sessionState.apubNotificationAbort = null;
    }
    if (sessionState.apubNotificationMoreAbort) {
      sessionState.apubNotificationMoreAbort.abort();
      sessionState.apubNotificationMoreAbort = null;
    }
    sessionState.apubNotificationRefreshTask = null;
    if (sessionState.e2eeAbort) {
      sessionState.e2eeAbort.abort();
      sessionState.e2eeAbort = null;
    }
    if (sessionState.toDeviceRetryTimer !== null) {
      clearTimeout(sessionState.toDeviceRetryTimer);
      sessionState.toDeviceRetryTimer = null;
    }
    sessionState.e2eeManager = null;
    sessionState.e2eeUserId = null;
    sessionState.toDeviceRows = new Map();
    sessionState.toDeviceBusy = false;
    sessionState.toDeviceAgain = false;
    rememberedEncryptedChannels.clear();
    e2eeStatus.set("unavailable");
    e2eeError.set(null);
    e2eeDeviceId.set(null);
    decryptedMessages.set({});
    e2eeRevocationStatus.set(null);
    e2eeRevocationIntent.set(null);
    sasReauths.clear();
    sasEntries.set([]);
    if (sessionState.sasExpireTimer !== null) {
      clearInterval(sessionState.sasExpireTimer);
      sessionState.sasExpireTimer = null;
    }
    if (sessionState.callInviteExpiryTimer !== null) {
      clearInterval(sessionState.callInviteExpiryTimer);
      sessionState.callInviteExpiryTimer = null;
    }
    callInviteRows.clear();
    callInvites.set([]);
    stopRingtone();
    stopRingback();
    sessionState.knownCallParticipantSessions = new Set();
    sessionState.callSoundBaselineReady = false;
    sessionState.callSoundPrevState = { ...initialCallState };
    clearEmojiAccounts();
    clearChannelLinks();
    channelRows.clear();
    userRows.clear();
    sessionState.membershipRows = {};
    messageRows.clear();
    sessionState.supplementalMessageIds.clear();
    optimisticIds.clear();
    notificationRows.clear();
    sessionState.readStateRows = {};
    sessionState.pinnedPositions = {};
    notificationSettingRows.clear();
    sessionState.notificationLevelOverrides = {};
    sessionState.attachmentUrlRows = {};
    attachmentUrlRequests.clear();
    encryptedAttachmentCache.clear();
    encryptedAttachmentFailures.clear();
    encryptedAttachmentRequests.clear();
    sessionState.encryptedAttachmentCacheBytes = 0;
    plainAttachmentViewer.set(null);
    encryptedAttachmentViewer.set(null);
    channels.set([]);
    users.set({});
    memberships.set({});
    messages.set([]);
    activeChannelId.set(null);
    threadRootId.set(null);
    threadRoot.set(null);
    threadReplies.set([]);
    notifications.set([]);
    apubNotifications.set([]);
    apubNotificationUnread.set(0);
    apubNotificationsNextCursor.set(null);
    apubNotificationsLoading.set(false);
    apubNotificationsLoadingMore.set(false);
    apubNotificationsError.set(null);
    apubSelfProfileVersion.set(0);
    readStates.set({});
    pinnedChannels.set({});
    themeTopics.set([]);
    notificationLevels.set({});
    notificationSettingsUpToDate.set(false);
    notificationKeywords.set([]);
    translationCache.clear();
    translationRequests.clear();
    attachmentUrls.set({});
    channelsUpToDate.set(false);
    channelUsersUpToDate.set(false);
    messagesUpToDate.set(false);
    messagesHasOlder.set(false);
    messagesLoadingOlder.set(false);
    recovering.set(false);
  }

  function clearSessionState() {
    me.set(null);
    stopSubscriptions();
  }

  function rebuildChannels() {
    const list = [...channelRows.values()].sort((a, b) => {
      return a.channel_name.localeCompare(b.channel_name) || a.id.localeCompare(b.id);
    });
    channels.set(list);
  }

  function rebuildMemberships() {
    memberships.set({ ...sessionState.membershipRows });
  }

  function rebuildNotifications() {
    const list = [...notificationRows.values()].sort((a, b) => {
      return messageOrderLike(b.created_at) - messageOrderLike(a.created_at) || b.id.localeCompare(a.id);
    });
    notifications.set(list);
  }

  function notificationLevelOf(channelId: string): NotificationLevel {
    return notificationLevels()[channelId] ?? "mentions";
  }

  function syncNotificationOverridesWithShape() {
    const byChannel = new Map<string, NotificationLevel>();
    for (const row of notificationSettingRows.values()) {
      byChannel.set(row.channelId, row.level);
    }
    for (const [channelId, override] of Object.entries(sessionState.notificationLevelOverrides)) {
      const fromShape = byChannel.get(channelId);
      if (fromShape === override.level) {
        delete sessionState.notificationLevelOverrides[channelId];
      } else if (
        fromShape === undefined &&
        override.level === "mentions" &&
        notificationSettingsUpToDate()
      ) {
        delete sessionState.notificationLevelOverrides[channelId];
      }
    }
  }

  function rebuildNotificationLevels() {
    const next: Record<string, NotificationLevel> = {};
    for (const row of notificationSettingRows.values()) {
      next[row.channelId] = row.level;
    }
    for (const [channelId, override] of Object.entries(sessionState.notificationLevelOverrides)) {
      next[channelId] = override.level;
    }
    notificationLevels.set(next);
  }

  function normalizeNotificationPermission(value: unknown): NotificationPermission {
    return value === "default" ||
      value === "granted" ||
      value === "denied" ||
      value === "unavailable"
      ? value
      : "unavailable";
  }

  async function refreshNotificationPermissionInternal(): Promise<void> {
    try {
      const permission = normalizeNotificationPermission(
        await Notifications.permission(),
      );
      if (!isCurrent()) return;
      notificationPermission.set(permission);
      if (permission !== "granted" && shownDeviceNotifications.size > 0) {
        closeAllDeviceNotifications();
      }
    } catch {
      if (!isCurrent()) return;
      notificationPermission.set("unavailable");
      if (shownDeviceNotifications.size > 0) closeAllDeviceNotifications();
    }
  }

  async function requestNotificationPermissionInternal(): Promise<NotificationPermission> {
    let permission: NotificationPermission;
    try {
      permission = normalizeNotificationPermission(
        await Notifications.requestPermission(),
      );
    } catch {
      await refreshNotificationPermissionInternal();
      permission = notificationPermission();
      return permission;
    }
    if (!isCurrent()) return permission;
    notificationPermission.set(permission);
    return permission;
  }

  function webPushErrorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  async function webPushStatusInternal(): Promise<WebPushHostStatus> {
    if (!host.available()) {
      return { supported: false, permission: "unavailable", subscription: null };
    }
    try {
      return normalizeWebPushHostStatus(await host.call("push.status"));
    } catch {
      return { supported: false, permission: "unavailable", subscription: null };
    }
  }

  async function fetchWebPushConfigInternal(): Promise<WebPushConfigResult> {
    try {
      const response = await apiFetch("/api/push/config");
      const value: unknown = await response.json().catch(() => null);
      const publicKey = readWebPushPublicKey(value);
      if (publicKey === undefined) {
        return { ok: false, error: "Invalid push configuration" };
      }
      return { ok: true, publicKey };
    } catch (error) {
      return { ok: false, error: webPushErrorText(error) };
    }
  }

  async function subscribeWebPushInternal(publicKey: string): Promise<WebPushSubscribeResult> {
    if (!host.available()) {
      return { ok: false, error: "Push notifications are unavailable" };
    }
    try {
      const value = await host.call("push.subscribe", { key: publicKey });
      const subscription = normalizeWebPushSubscription(value);
      if (!subscription) {
        return { ok: false, error: "Invalid push subscription" };
      }
      return { ok: true, subscription };
    } catch (error) {
      return { ok: false, error: webPushErrorText(error) };
    }
  }

  async function registerWebPushSubscriptionInternal(
    subscription: WebPushSubscription,
  ): Promise<WebPushSaveResult> {
    try {
      await apiFetch("/api/push/subscriptions", {
        method: "POST",
        body: JSON.stringify({
          endpoint: subscription.endpoint,
          keys: subscription.keys,
        }),
      });
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        status: error instanceof ApiError ? error.status : 0,
        error: webPushErrorText(error),
      };
    }
  }

  async function unregisterWebPushSubscriptionInternal(
    identifier: string,
  ): Promise<WebPushDeleteResult> {
    try {
      await apiFetch("/api/push/subscriptions", {
        method: "DELETE",
        body: JSON.stringify({ endpoint: identifier }),
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, error: webPushErrorText(error) };
    }
  }

  async function unsubscribeWebPushInternal(
    timeout?: number,
  ): Promise<WebPushUnsubscribeResult> {
    if (!host.available()) {
      return { ok: false, endpoint: null, error: "Push notifications are unavailable" };
    }
    try {
      const value =
        timeout !== undefined
          ? await host.call("push.unsubscribe", undefined, { timeout })
          : await host.call("push.unsubscribe");
      const object = parseJsonObject(value);
      const endpoint = asString(object?.endpoint);
      return { ok: true, endpoint: endpoint ?? null };
    } catch (error) {
      return { ok: false, endpoint: null, error: webPushErrorText(error) };
    }
  }

  async function disableWebPushOnLogout(): Promise<void> {
    if (!host.available()) return;
    const removal = await unsubscribeWebPushInternal(2000);
    if (removal.endpoint) {
      try {
        await apiFetch("/api/push/subscriptions", {
          method: "DELETE",
          body: JSON.stringify({ endpoint: removal.endpoint }),
        });
      } catch {
        // The server endpoint expires with 410; the local subscription is gone.
      }
    }
  }

  function setDeviceBadge(count: number) {
    sessionState.badgePending = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
    if (sessionState.badgeInFlight) return;
    sessionState.badgeInFlight = true;
    void (async () => {
      while (sessionState.badgePending !== null) {
        const next = sessionState.badgePending;
        sessionState.badgePending = null;
        if (next === sessionState.lastDeviceBadge) continue;
        try {
          await Notifications.setBadge(next);
          sessionState.lastDeviceBadge = next;
        } catch {
          // The platform has no badge or the capability is unavailable.
        }
      }
      sessionState.badgeInFlight = false;
    })();
  }

  function dismissDeviceNotification(notificationId: string) {
    const showId = shownDeviceNotifications.get(notificationId);
    if (showId === undefined) return;
    shownDeviceNotifications.delete(notificationId);
    try {
      void Notifications.close(showId).catch(() => {});
    } catch {
      // Already gone or notifications are unavailable.
    }
  }

  function closeAllDeviceNotifications() {
    shownDeviceNotifications.clear();
    try {
      void Notifications.closeAll().catch(() => {});
    } catch {
      // Notifications are unavailable.
    }
  }

  function reconcileShownDeviceNotifications() {
    for (const id of [...shownDeviceNotifications.keys()]) {
      const current = notificationRows.get(id);
      if (!current || current.is_read || current.in_app_only) {
        dismissDeviceNotification(id);
      }
    }
  }

  function deviceNotificationActorName(item: NotificationItem): string {
    const embedded = item.display_data.actor;
    const embeddedName =
      embedded?.display_name?.trim() || embedded?.user_name?.trim();
    if (embeddedName) return embeddedName;
    const actor = userRows.get(item.actor_id);
    if (actor) return displayNameOf(actor);
    const currentMe = me();
    if (currentMe && currentMe.id === item.actor_id) {
      return displayNameOf(currentMe);
    }
    return item.actor_id.slice(0, 8) || "?";
  }

  function deviceNotificationChannelInfo(item: NotificationItem): {
    channelName: string | null;
    isDm: boolean;
    encrypted: boolean;
  } {
    const channel = channelRows.get(item.channel_id);
    const embedded = item.display_data.channel;
    const isDm =
      channel?.is_dm === true ||
      embedded?.is_dm === true ||
      (channel !== undefined
        ? isDmName(channel.channel_name)
        : embedded?.channel_name !== undefined &&
          isDmName(embedded.channel_name));
    const rawName =
      channel !== undefined && !channel.is_dm
        ? channel.channel_name
        : embedded?.channel_name &&
            !isDmName(embedded.channel_name) &&
            !embedded.is_dm
          ? embedded.channel_name
          : null;
    return {
      channelName: isDm ? null : rawName,
      isDm,
      encrypted:
        channel !== undefined
          ? isChannelEncrypted(channel)
          : embedded?.encrypted === true,
    };
  }

  function showDeviceNotification(item: NotificationItem) {
    if (!deviceNotificationsEnabled()) return;
    const showId = deviceNotificationShowId(item);
    if (shownDeviceNotifications.has(item.id)) return;
    const channelInfo = deviceNotificationChannelInfo(item);
    const reactionEmoji = item.display_data.reactions?.[0]?.emoji ?? null;
    const content = buildDeviceNotification(item, {
      actorName: deviceNotificationActorName(item),
      channelName: channelInfo.channelName,
      isDm: channelInfo.isDm,
      reactionEmoji,
      reactionHidden: channelInfo.isDm || channelInfo.encrypted,
      translate: (key, params) => t(key, params),
    });
    if (!content) return;
    shownDeviceNotifications.set(item.id, showId);
    try {
      void Notifications.show({
        id: content.id,
        title: content.title,
        body: content.body !== "" ? content.body : undefined,
      })
        .then((shown) => {
          if (!isCurrent()) return;
          if (!shown) {
            if (shownDeviceNotifications.get(item.id) === showId) {
              shownDeviceNotifications.delete(item.id);
            }
            return;
          }
          if (shownDeviceNotifications.get(item.id) !== showId) {
            void Notifications.close(showId).catch(() => {});
            return;
          }
          const current = notificationRows.get(item.id);
          if (current && (current.is_read || current.in_app_only)) {
            dismissDeviceNotification(item.id);
          }
        })
        .catch(() => {
          if (shownDeviceNotifications.get(item.id) === showId) {
            shownDeviceNotifications.delete(item.id);
          }
        });
    } catch {
      shownDeviceNotifications.delete(item.id);
    }
  }

  function deviceNotificationContext(): DeviceNotificationContext {
    return {
      enabled: deviceNotificationsEnabled(),
      permission: notificationPermission(),
      notificationsSynced: sessionState.notificationsSynced,
      contextReady: sessionState.dndChecked,
      dndUntil: sessionState.dndUntil,
      now: Date.now(),
      meId: me()?.id ?? null,
      focusedChannelId: sessionState.focusedNotificationChannelId,
      notificationLevel: notificationLevelOf,
      notificationSettingKnown: (channelId: string) =>
        [...notificationSettingRows.values()].some(
          (row) => row.channelId === channelId,
        ) || sessionState.notificationLevelOverrides[channelId] !== undefined,
    };
  }

  function collectDeviceNotifications(batch: ShapeBatch): NotificationItem[] {
    if (batch.reset || !sessionState.notificationsSynced) return [];
    const knownBefore = new Set(notificationRows.keys());
    const byKey = new Map<string, NotificationItem | null>();
    const order: string[] = [];
    for (const change of batch.changes) {
      if (change.op === "delete") {
        if (byKey.has(change.key)) {
          byKey.set(change.key, null);
        }
        continue;
      }
      if (!change.row) continue;
      const notification = normalizeNotification(change.row);
      if (!notification || knownBefore.has(notification.id)) continue;
      if (!byKey.has(change.key)) order.push(change.key);
      byKey.set(change.key, notification);
    }
    const context = deviceNotificationContext();
    const result: NotificationItem[] = [];
    for (const key of order) {
      const item = byKey.get(key);
      if (item && shouldShowDeviceNotification(item, context)) {
        result.push(item);
      }
    }
    return result;
  }

  function stopNotificationWatch() {
    sessionState.dndGeneration += 1;
    if (sessionState.dndTimer !== null) {
      clearInterval(sessionState.dndTimer);
      sessionState.dndTimer = null;
    }
    sessionState.notificationsSynced = false;
    sessionState.dndChecked = false;
    sessionState.dndUntil = null;
    sessionState.focusedNotificationChannelId = null;
  }

  async function refreshDndUntilInternal(generation = sessionState.dndGeneration): Promise<void> {
    const current = auth();
    const currentMe = me();
    if (!current || !currentMe) return;
    try {
      const response = await apiFetch("/api/users/me/profile");
      const raw: unknown = await response.json();
      if (
        !isCurrent() ||
        generation !== sessionState.dndGeneration ||
        !auth() ||
        me()?.id !== currentMe.id
      ) {
        return;
      }
      const object = parseJsonObject(raw);
      const value = asString(object?.dnd_until);
      sessionState.dndUntil = value ? parseTimestamp(value)?.getTime() ?? null : null;
    } catch {
      if (!isCurrent() || generation !== sessionState.dndGeneration) return;
    } finally {
      if (isCurrent() && generation === sessionState.dndGeneration) sessionState.dndChecked = true;
    }
  }

  function startNotificationWatch() {
    stopNotificationWatch();
    const generation = sessionState.dndGeneration;
    sessionState.dndTimer = setInterval(() => {
      void refreshDndUntilInternal(generation);
    }, DND_REFRESH_MS);
  }

  function handleDeviceNotificationPress(pressId: string) {
    let target = parseDeviceNotificationShowId(pressId);
    if (!target) {
      const row = notificationRows.get(pressId);
      if (row) {
        target = {
          notificationId: row.id,
          channelId: row.channel_id,
          messageId: row.message_id,
        };
      }
    }
    for (const [id, showId] of shownDeviceNotifications) {
      if (showId === pressId) {
        shownDeviceNotifications.delete(id);
        break;
      }
    }
    if (parseDeviceNotificationShowId(pressId)) {
      try {
        void Notifications.close(pressId).catch(() => {});
      } catch {
        // Already gone.
      }
    }
    if (!target) return;
    sessionState.pendingNotificationPress = target;
    flushPendingNotificationPress();
  }

  function markNotificationReadFromDevice(id: string) {
    if (!id) return;
    if (notificationRows.has(id)) {
      void getSession().markNotificationsRead([id]);
      return;
    }
    if (!auth()) return;
    void apiFetch("/api/notifications/read", {
      method: "POST",
      body: JSON.stringify({ ids: [id] }),
    }).catch(() => {});
  }

  function handlePushNotificationClick(payload: unknown) {
    const destination = readWebPushClickDestination(payload);
    if (!destination) return;
    sessionState.pendingNotificationPress = {
      notificationId: destination.notificationId ?? "",
      channelId: destination.target.channelId,
      messageId: destination.target.messageId ?? destination.target.threadId ?? null,
    };
    flushPendingNotificationPress();
  }

  function flushPendingNotificationPress() {
    const target = sessionState.pendingNotificationPress;
    if (!target) return;
    if (phase() !== "ready" || !auth() || !me()) return;
    const channel = channels().find(
      (item) => item.id === target.channelId && !item.deleted_at,
    );
    if (!channel) {
      if (!channelsUpToDate()) return;
      sessionState.pendingNotificationPress = null;
      markNotificationReadFromDevice(target.notificationId);
      notice.set(t("channelLink.channelUnavailable"));
      return;
    }
    sessionState.pendingNotificationPress = null;
    markNotificationReadFromDevice(target.notificationId);
    navigateToChannelLink({
      channelId: target.channelId,
      messageId: target.messageId,
      threadId: null,
    });
  }

  return {
    stopSubscriptions,
    clearSessionState,
    rebuildChannels,
    rebuildMemberships,
    rebuildNotifications,
    notificationLevelOf,
    syncNotificationOverridesWithShape,
    rebuildNotificationLevels,
    normalizeNotificationPermission,
    refreshNotificationPermissionInternal,
    requestNotificationPermissionInternal,
    webPushErrorText,
    webPushStatusInternal,
    fetchWebPushConfigInternal,
    subscribeWebPushInternal,
    registerWebPushSubscriptionInternal,
    unregisterWebPushSubscriptionInternal,
    unsubscribeWebPushInternal,
    disableWebPushOnLogout,
    setDeviceBadge,
    dismissDeviceNotification,
    closeAllDeviceNotifications,
    reconcileShownDeviceNotifications,
    deviceNotificationActorName,
    deviceNotificationChannelInfo,
    showDeviceNotification,
    deviceNotificationContext,
    collectDeviceNotifications,
    stopNotificationWatch,
    refreshDndUntilInternal,
    startNotificationWatch,
    handleDeviceNotificationPress,
    markNotificationReadFromDevice,
    handlePushNotificationClick,
    flushPendingNotificationPress,
  };
}
