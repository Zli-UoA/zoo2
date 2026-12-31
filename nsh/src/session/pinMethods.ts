import { trimBaseUrl } from "../auth";
import type { StoredAuth } from "../auth";
import { encodeAddNotificationKeyword, encodeGetNotificationKeywordsRequest, encodeRemoveNotificationKeyword, encodeSetNotificationKeywordDelivery } from "../rpc";
import { asString, normalizeNotificationLevel } from "../types";
import type { Channel, LinkPreviewData, NotificationItem, NotificationLevel, User, WorkspaceEmoji } from "../types";
import type { SendResult, Session } from "./contract";
import { t } from "nsh/i18n";
import type { Signal } from "nsh";
import type { SessionMutableState } from "./state";

export interface PinMethodsDeps {
  apiFetch: (path: string, init?: RequestInit, retry?: boolean) => Promise<Response>;
  auth: Signal<StoredAuth | null>;
  channelRows: Map<string, Channel>;
  channels: Signal<Channel[]>;
  fetchLinkPreview: (url: string) => Promise<LinkPreviewData | null>;
  me: Signal<User | null>;
  notice: Signal<string | null>;
  notificationLevelOf: (channelId: string) => NotificationLevel;
  notifications: Signal<NotificationItem[]>;
  pinnedChannels: Signal<Record<string, number>>;
  rebuildNotificationLevels: () => void;
  refreshMeInternal: () => Promise<User | null>;
  schedulePersist: () => void;
  sessionState: SessionMutableState;
  syncNotificationOverridesWithShape: () => void;
  updateNotificationKeywordsRpc: (method: "GetNotificationKeywords" | "UpdateNotificationKeyword", body: Uint8Array) => Promise<SendResult>;
  workspaceEmojiMap: Signal<Record<string, WorkspaceEmoji>>;
}

export function createPinMethods(deps: PinMethodsDeps): Pick<Session, "togglePin" | "notificationLevel" | "setNotificationLevel" | "loadNotificationKeywords" | "addNotificationKeyword" | "removeNotificationKeyword" | "setNotificationKeywordDelivery" | "workspaceEmoji" | "resolveUrl" | "loadLinkPreview" | "refreshMe"> {
  const {
    apiFetch,
    auth,
    channelRows,
    channels,
    fetchLinkPreview,
    me,
    notice,
    notificationLevelOf,
    notifications,
    pinnedChannels,
    rebuildNotificationLevels,
    refreshMeInternal,
    schedulePersist,
    sessionState,
    syncNotificationOverridesWithShape,
    updateNotificationKeywordsRpc,
    workspaceEmojiMap,
  } = deps;

  return {
    async togglePin(channelId) {
      try {
        const pinsResponse = await apiFetch("/api/channel-pins");
        const raw: unknown = await pinsResponse.json();
        const object =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : {};
        const data =
          object.data && typeof object.data === "object" && !Array.isArray(object.data)
            ? (object.data as Record<string, unknown>)
            : object;
        const version = typeof data.version === "number" ? data.version : 0;
        const pins = Array.isArray(data.pins) ? data.pins : [];
        const pinned = pins.some((entry) => {
          const pin = entry as Record<string, unknown>;
          return asString(pin.channel_id) === channelId;
        });
        if (pinned) {
          await apiFetch(
            `/api/channel-pins/${encodeURIComponent(channelId)}?expected_version=${version}`,
            { method: "DELETE" },
          );
          const next = { ...sessionState.pinnedPositions };
          delete next[channelId];
          sessionState.pinnedPositions = next;
        } else {
          await apiFetch("/api/channel-pins", {
            method: "POST",
            body: JSON.stringify({ channel_id: channelId, expected_version: version }),
          });
          const max = Math.max(-1, ...Object.values(sessionState.pinnedPositions));
          sessionState.pinnedPositions = { ...sessionState.pinnedPositions, [channelId]: max + 1 };
        }
        pinnedChannels.set({ ...sessionState.pinnedPositions });
        schedulePersist();
        notice.set(null);
        return { ok: true };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        notice.set(message);
        return { ok: false, error: message };
      }
    },

    notificationLevel(channelId) {
      return notificationLevelOf(channelId);
    },

    async setNotificationLevel(channelId, level) {
      const currentMe = me();
      if (!currentMe) return { ok: false, error: "Not signed in" };
      if (!channelRows.has(channelId)) {
        return { ok: false, error: "Channel not found" };
      }
      if (sessionState.membershipRows[`${channelId}:${currentMe.id}`] !== true) {
        const text = t("notifications.notMember");
        notice.set(text);
        return { ok: false, error: text };
      }
      const previousOverride = sessionState.notificationLevelOverrides[channelId];
      sessionState.notificationLevelOverrides = {
        ...sessionState.notificationLevelOverrides,
        [channelId]: { level, confirmed: false },
      };
      rebuildNotificationLevels();
      try {
        const response = await apiFetch(
          `/api/channels/${encodeURIComponent(channelId)}/notification-settings`,
          {
            method: "PATCH",
            body: JSON.stringify({ level }),
          },
        );
        const raw: unknown = await response.json().catch(() => null);
        const object =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : {};
        const data =
          object.data && typeof object.data === "object" && !Array.isArray(object.data)
            ? (object.data as Record<string, unknown>)
            : object;
        const saved = normalizeNotificationLevel(data.level) ?? level;
        sessionState.notificationLevelOverrides = {
          ...sessionState.notificationLevelOverrides,
          [channelId]: { level: saved, confirmed: true },
        };
        syncNotificationOverridesWithShape();
        rebuildNotificationLevels();
        notice.set(null);
        return { ok: true };
      } catch (error) {
        if (previousOverride) {
          sessionState.notificationLevelOverrides = {
            ...sessionState.notificationLevelOverrides,
            [channelId]: previousOverride,
          };
        } else {
          const next = { ...sessionState.notificationLevelOverrides };
          delete next[channelId];
          sessionState.notificationLevelOverrides = next;
        }
        rebuildNotificationLevels();
        const message = error instanceof Error ? error.message : String(error);
        notice.set(`${t("notifications.levelError")} ${message}`);
        return { ok: false, error: message };
      }
    },

    loadNotificationKeywords() {
      return updateNotificationKeywordsRpc(
        "GetNotificationKeywords",
        encodeGetNotificationKeywordsRequest(),
      );
    },

    addNotificationKeyword(keyword, inAppOnly) {
      return updateNotificationKeywordsRpc(
        "UpdateNotificationKeyword",
        encodeAddNotificationKeyword({ keyword, in_app_only: inAppOnly }),
      );
    },

    removeNotificationKeyword(keyword) {
      return updateNotificationKeywordsRpc(
        "UpdateNotificationKeyword",
        encodeRemoveNotificationKeyword(keyword),
      );
    },

    setNotificationKeywordDelivery(keyword, inAppOnly) {
      return updateNotificationKeywordsRpc(
        "UpdateNotificationKeyword",
        encodeSetNotificationKeywordDelivery({ keyword, in_app_only: inAppOnly }),
      );
    },

    workspaceEmoji(name) {
      return workspaceEmojiMap()[name] ?? null;
    },

    resolveUrl(url) {
      if (/^\/(?!\/)/.test(url)) {
        const current = auth();
        return current ? `${trimBaseUrl(current.apiBaseUrl)}${url}` : url;
      }
      return url;
    },

    loadLinkPreview(url) {
      return fetchLinkPreview(url);
    },

    refreshMe() {
      return refreshMeInternal();
    },
  };
}
