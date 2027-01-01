import { Notifications, Storage } from "nsh";
import type { NotificationPermission } from "nsh";
import { NativePushController } from "../nativePush";
import type { NotificationItem } from "../types";
import type { WebPushConfigResult, WebPushDeleteResult, WebPushHostStatus, WebPushSaveResult, WebPushSubscribeResult, WebPushSubscription, WebPushUnsubscribeResult } from "../webPush";
import { DEVICE_NOTIFICATIONS_KEY } from "./contract";
import type { LoginPrefs, Session } from "./contract";
import { t } from "nsh/i18n";
import type { Signal } from "nsh";
import type { SessionMutableState } from "./state";

export interface DeviceNotificationMethodsDeps {
  closeAllDeviceNotifications: () => void;
  deviceNotificationsEnabled: Signal<boolean>;
  fetchWebPushConfigInternal: () => Promise<WebPushConfigResult>;
  loginPrefs: Signal<LoginPrefs>;
  nativePushController: NativePushController;
  normalizeNotificationPermission: (value: unknown) => NotificationPermission;
  notice: Signal<string | null>;
  notificationPermission: Signal<NotificationPermission>;
  notifications: Signal<NotificationItem[]>;
  refreshDndUntilInternal: (generation?: number) => Promise<void>;
  refreshNotificationPermissionInternal: () => Promise<void>;
  registerWebPushSubscriptionInternal: (subscription: WebPushSubscription) => Promise<WebPushSaveResult>;
  requestNotificationPermissionInternal: () => Promise<NotificationPermission>;
  savePrefs: () => Promise<void>;
  sessionState: SessionMutableState;
  setDeviceBadge: (count: number) => void;
  subscribeWebPushInternal: (publicKey: string) => Promise<WebPushSubscribeResult>;
  unregisterWebPushSubscriptionInternal: (identifier: string) => Promise<WebPushDeleteResult>;
  unsubscribeWebPushInternal: (timeout?: number) => Promise<WebPushUnsubscribeResult>;
  webPushStatusInternal: () => Promise<WebPushHostStatus>;
}

export function createDeviceNotificationMethods(deps: DeviceNotificationMethodsDeps): Pick<Session, "clearNotice" | "refreshNotificationPermission" | "refreshDndUntil" | "requestNotificationPermission" | "webPushStatus" | "fetchWebPushConfig" | "subscribeWebPush" | "registerWebPushSubscription" | "unregisterWebPushSubscription" | "unsubscribeWebPush" | "setNativePushEnabled" | "sendNativePushTest" | "refreshNativePush" | "setDeviceNotificationsEnabled" | "setDeviceNotificationFocus" | "syncNotificationBadge" | "updatePrefs"> {
  const {
    closeAllDeviceNotifications,
    deviceNotificationsEnabled,
    fetchWebPushConfigInternal,
    loginPrefs,
    nativePushController,
    normalizeNotificationPermission,
    notice,
    notificationPermission,
    notifications,
    refreshDndUntilInternal,
    refreshNotificationPermissionInternal,
    registerWebPushSubscriptionInternal,
    requestNotificationPermissionInternal,
    savePrefs,
    sessionState,
    setDeviceBadge,
    subscribeWebPushInternal,
    unregisterWebPushSubscriptionInternal,
    unsubscribeWebPushInternal,
    webPushStatusInternal,
  } = deps;

  return {
    clearNotice() {
      notice.set(null);
    },

    refreshNotificationPermission() {
      return refreshNotificationPermissionInternal();
    },

    refreshDndUntil() {
      return refreshDndUntilInternal();
    },

    requestNotificationPermission() {
      return requestNotificationPermissionInternal();
    },

    webPushStatus() {
      return webPushStatusInternal();
    },

    fetchWebPushConfig() {
      return fetchWebPushConfigInternal();
    },

    subscribeWebPush(publicKey) {
      return subscribeWebPushInternal(publicKey);
    },

    registerWebPushSubscription(subscription) {
      return registerWebPushSubscriptionInternal(subscription);
    },

    unregisterWebPushSubscription(identifier) {
      return unregisterWebPushSubscriptionInternal(identifier);
    },

    unsubscribeWebPush() {
      return unsubscribeWebPushInternal();
    },

    setNativePushEnabled(enabled) {
      return nativePushController.setEnabled(enabled);
    },

    sendNativePushTest() {
      return nativePushController.sendTest();
    },

    refreshNativePush() {
      return nativePushController.refresh();
    },

    async setDeviceNotificationsEnabled(enabled) {
      if (!enabled) {
        deviceNotificationsEnabled.set(false);
        try {
          await Storage.setItem(DEVICE_NOTIFICATIONS_KEY, "false");
        } catch {
          // Keep the in-memory preference for this run.
        }
        closeAllDeviceNotifications();
        return { ok: true };
      }
      let permission: NotificationPermission;
      try {
        permission = normalizeNotificationPermission(
          await Notifications.requestPermission(),
        );
      } catch {
        await refreshNotificationPermissionInternal();
        permission = notificationPermission();
      }
      notificationPermission.set(permission);
      if (permission !== "granted") {
        const message =
          permission === "denied" || permission === "default"
            ? t("notifications.device.blocked")
            : t("notifications.device.unavailable");
        return { ok: false, error: message };
      }
      deviceNotificationsEnabled.set(true);
      try {
        await Storage.setItem(DEVICE_NOTIFICATIONS_KEY, "true");
      } catch {
        // Keep the in-memory preference for this run.
      }
      return { ok: true };
    },

    setDeviceNotificationFocus(channelId) {
      sessionState.focusedNotificationChannelId = channelId;
    },

    syncNotificationBadge(count) {
      setDeviceBadge(count);
    },

    updatePrefs(update) {
      loginPrefs.update(update);
      void savePrefs();
    },
  };
}
