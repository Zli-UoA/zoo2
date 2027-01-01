import { signal } from "nsh";
import { asString, normalizeApubNotification, notificationTimestamp, normalizeSearchItem, normalizeThreadList, parseJsonObject } from "../types";
import type { ApubNotification, Message, NotificationItem, ReadState } from "../types";
import type { ApiResultInfo, Session, ThreadListResult } from "./contract";
import { t } from "nsh/i18n";
import type { Signal } from "nsh";
import type { SessionMutableState } from "./state";

export interface ApubNotificationMethodsDeps {
  refreshReadStates: () => Promise<void>;
  actionError: (error: unknown) => ApiResultInfo;
  apiFetch: (path: string, init?: RequestInit, retry?: boolean) => Promise<Response>;
  apubNotificationUnread: Signal<number>;
  apubNotifications: Signal<ApubNotification[]>;
  apubNotificationsError: Signal<string | null>;
  apubNotificationsLoading: Signal<boolean>;
  apubNotificationsLoadingMore: Signal<boolean>;
  apubNotificationsNextCursor: Signal<string | null>;
  dismissDeviceNotification: (notificationId: string) => void;
  getSession: () => Session;
  isCurrent: () => boolean;
  notice: Signal<string | null>;
  notificationRows: Map<string, NotificationItem>;
  notifications: Signal<NotificationItem[]>;
  readStates: Signal<Record<string, ReadState>>;
  rebuildNotifications: () => void;
  schedulePersist: () => void;
  sessionState: SessionMutableState;
  threadReplies: Signal<Message[]>;
  threadRoot: Signal<Message | null>;
  threadRootId: Signal<string | null>;
}

export function createApubNotificationMethods(deps: ApubNotificationMethodsDeps): Pick<Session, "refreshApubNotifications" | "loadMoreApubNotifications" | "markApubNotificationsRead" | "respondApubFollowRequest" | "markNotificationsRead" | "refreshReadStates" | "unreadState" | "listThreads" | "search" | "closeThread"> {
  const {
    refreshReadStates,
    actionError,
    apiFetch,
    apubNotificationUnread,
    apubNotifications,
    apubNotificationsError,
    apubNotificationsLoading,
    apubNotificationsLoadingMore,
    apubNotificationsNextCursor,
    dismissDeviceNotification,
    getSession,
    isCurrent,
    notice,
    notificationRows,
    notifications,
    readStates,
    rebuildNotifications,
    schedulePersist,
    sessionState,
    threadReplies,
    threadRoot,
    threadRootId,
  } = deps;

  return {
    refreshApubNotifications() {
      if (sessionState.apubNotificationRefreshTask) return sessionState.apubNotificationRefreshTask;
      const controller = new AbortController();
      sessionState.apubNotificationAbort = controller;
      apubNotificationsLoading.set(true);
      apubNotificationsError.set(null);
      const run = async (): Promise<void> => {
        try {
          const response = await apiFetch("/api/activitypub/notifications", {
            signal: controller.signal,
          });
          const raw: unknown = await response.json();
          const object = parseJsonObject(raw);
          if (!object || !Array.isArray(object.items)) {
            throw new Error("Invalid notifications response");
          }
          const pageItems = object.items
            .map(normalizeApubNotification)
            .filter((item): item is ApubNotification => item !== null);
          const rawUnread = object.unread_count;
          const unreadCount =
            typeof rawUnread === "number"
              ? Math.max(0, rawUnread)
              : Math.max(0, Number(asString(rawUnread) ?? "0") || 0);
          const nextCursor = asString(object.next_cursor);
          if (!isCurrent() || controller.signal.aborted) return;
          const previous = apubNotifications();
          const previousCursor = apubNotificationsNextCursor();
          const headIds = new Set(pageItems.map((item) => item.id));
          const retained = previous.filter((item) => !headIds.has(item.id));
          const items = nextCursor
            ? [...pageItems, ...retained].sort(
                (a, b) =>
                  notificationTimestamp(b.created_at) -
                    notificationTimestamp(a.created_at) ||
                  b.id.localeCompare(a.id),
              )
            : pageItems;
          const mergedCursor = !nextCursor
            ? null
            : previous.length === 0
              ? nextCursor
              : previousCursor !== null
                ? previousCursor
                : retained.length > 0
                  ? null
                  : nextCursor;
          apubNotifications.set(items);
          apubNotificationUnread.set(unreadCount);
          apubNotificationsNextCursor.set(mergedCursor);
          apubNotificationsError.set(null);
        } catch {
          if (!controller.signal.aborted && isCurrent()) {
            apubNotificationsError.set(t("notifications.apub.error"));
          }
        } finally {
          if (sessionState.apubNotificationAbort === controller) {
            sessionState.apubNotificationAbort = null;
            sessionState.apubNotificationRefreshTask = null;
            if (isCurrent()) apubNotificationsLoading.set(false);
          }
        }
      };
      const task = run();
      sessionState.apubNotificationRefreshTask = task;
      return task;
    },

    async loadMoreApubNotifications() {
      if (apubNotificationsLoadingMore()) return;
      const cursor = apubNotificationsNextCursor();
      if (!cursor) return;
      if (sessionState.apubNotificationMoreAbort) sessionState.apubNotificationMoreAbort.abort();
      const controller = new AbortController();
      sessionState.apubNotificationMoreAbort = controller;
      apubNotificationsLoadingMore.set(true);
      apubNotificationsError.set(null);
      try {
        const response = await apiFetch(
          `/api/activitypub/notifications?before=${encodeURIComponent(cursor)}`,
          { signal: controller.signal },
        );
        const raw: unknown = await response.json();
        const object = parseJsonObject(raw);
        if (!object || !Array.isArray(object.items)) {
          throw new Error("Invalid notifications response");
        }
        const pageItems = object.items
          .map(normalizeApubNotification)
          .filter((item): item is ApubNotification => item !== null);
        const nextCursor = asString(object.next_cursor);
        if (!isCurrent() || controller.signal.aborted) return;
        const current = apubNotifications();
        const ids = new Set(current.map((item) => item.id));
        apubNotifications.set(
          [...current, ...pageItems.filter((item) => !ids.has(item.id))].sort(
            (a, b) =>
              notificationTimestamp(b.created_at) -
                notificationTimestamp(a.created_at) ||
              b.id.localeCompare(a.id),
          ),
        );
        apubNotificationsNextCursor.set(nextCursor);
      } catch {
        if (!controller.signal.aborted && isCurrent()) {
          apubNotificationsError.set(t("notifications.apub.error"));
        }
      } finally {
        if (sessionState.apubNotificationMoreAbort === controller) {
          sessionState.apubNotificationMoreAbort = null;
          apubNotificationsLoadingMore.set(false);
        }
      }
    },

    async markApubNotificationsRead(ids) {
      const all = ids === undefined;
      const unique = all
        ? apubNotifications()
            .filter((item) => !item.is_read)
            .map((item) => item.id)
        : [...new Set(ids)];
      if (!all && unique.length === 0) return { ok: true };
      if (
        all &&
        apubNotificationUnread() === 0 &&
        apubNotifications().every((item) => item.is_read)
      ) {
        return { ok: true };
      }
      const previousItems = apubNotifications();
      const previousUnread = apubNotificationUnread();
      const selected = new Set(unique);
      const changedUnread: string[] = [];
      const updated = previousItems.map((item) => {
        if (!item.is_read && (all || selected.has(item.id))) {
          changedUnread.push(item.id);
          return { ...item, is_read: true };
        }
        return item;
      });
      apubNotifications.set(updated);
      apubNotificationUnread.set(
        all ? 0 : Math.max(0, previousUnread - changedUnread.length),
      );
      try {
        await apiFetch("/api/activitypub/notifications/read", {
          method: "POST",
          body: JSON.stringify(all ? {} : { ids: unique }),
        });
        return { ok: true };
      } catch (error) {
        const rollback = new Set(
          all
            ? previousItems
                .filter((item) => !item.is_read)
                .map((item) => item.id)
            : changedUnread,
        );
        apubNotifications.set(
          apubNotifications().map((item) =>
            rollback.has(item.id) && item.is_read
              ? { ...item, is_read: false }
              : item,
          ),
        );
        apubNotificationUnread.set(previousUnread);
        const message = error instanceof Error ? error.message : String(error);
        notice.set(message);
        return { ok: false, error: message };
      }
    },

    async respondApubFollowRequest(actorId, activityId, accept) {
      try {
        await apiFetch("/api/activitypub/follows/respond", {
          method: "POST",
          body: JSON.stringify({
            actor: actorId,
            activity_id: activityId,
            accept,
          }),
        });
        let marked = 0;
        apubNotifications.set(
          apubNotifications().map((item) => {
            if (
              item.kind === "follow_request" &&
              item.actor_id === actorId &&
              item.activity_id === activityId
            ) {
              if (!item.is_read) marked += 1;
              return { ...item, pending: false, is_read: true };
            }
            return item;
          }),
        );
        if (marked > 0) {
          apubNotificationUnread.update((count) => Math.max(0, count - marked));
        }
        void getSession().refreshApubNotifications();
        return { ok: true };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async markNotificationsRead(ids) {
      const unique = [...new Set(ids)];
      if (unique.length === 0) return { ok: true };
      const previous: NotificationItem[] = [];
      for (const id of unique) {
        const item = notificationRows.get(id);
        if (item && !item.is_read) {
          previous.push(item);
          notificationRows.set(id, { ...item, is_read: true });
          dismissDeviceNotification(id);
        }
      }
      if (previous.length === 0) return { ok: true };
      rebuildNotifications();
      schedulePersist();
      try {
        await apiFetch("/api/notifications/read", {
          method: "POST",
          body: JSON.stringify({ ids: unique }),
        });
        return { ok: true };
      } catch (error) {
        for (const item of previous) {
          const current = notificationRows.get(item.id);
          if (current && current.is_read) notificationRows.set(item.id, item);
        }
        rebuildNotifications();
        schedulePersist();
        const message = error instanceof Error ? error.message : String(error);
        notice.set(message);
        return { ok: false, error: message };
      }
    },

    refreshReadStates() {
      return refreshReadStates();
    },

    unreadState(channelId) {
      return readStates()[channelId] ?? null;
    },

    async listThreads(options = {}) {
      try {
        const params = new URLSearchParams();
        if (options.channelId) params.set("channel_id", options.channelId);
        if (options.before) params.set("before", options.before);
        if (options.limit) params.set("limit", String(options.limit));
        const query = params.toString();
        const response = await apiFetch(`/api/threads${query ? `?${query}` : ""}`, {
          signal: options.signal,
        });
        const page = normalizeThreadList(await response.json());
        if (!page) throw new Error("Invalid threads response");
        return { ok: true, page };
      } catch (error) {
        return actionError(error) as ThreadListResult;
      }
    },

    async search(kind, query, cursor) {
      const trimmed = query.trim();
      if (!trimmed) return { ok: true, page: { items: [], next_cursor: null, searched_until: null } };
      try {
        const params = new URLSearchParams();
        params.set("type", kind);
        params.set("q", trimmed);
        if (cursor) params.set("cursor", cursor);
        const response = await apiFetch(`/api/search?${params.toString()}`);
        const raw: unknown = await response.json();
        const object =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : {};
        const items = Array.isArray(object.items)
          ? object.items
              .map(normalizeSearchItem)
              .filter((item): item is NonNullable<typeof item> => item !== null)
          : [];
        return {
          ok: true,
          page: {
            items,
            next_cursor: asString(object.next_cursor),
            searched_until: asString(object.searched_until),
          },
        };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    closeThread() {
      threadRootId.set(null);
      threadRoot.set(null);
      threadReplies.set([]);
    },
  };
}
