import { createConfiguredApiClient } from "../lib/api/client";
import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useMemo,
  useEffect,
  type ReactNode,
} from "react";
import { useCurrentUser } from "./useCurrentUser";
import { useCollections } from "../lib/electric/collections-context";
import { useNotifications } from "./useNotifications";
import { useActivityPubNotifications } from "./useActivityPubNotifications";
import { useHomeVisible } from "../lib/homeVisibility";
import { unifiedNotificationFeed } from "../components/chat/notifications/groupNotifications";

function useNotificationFeed(includeActivityPub: boolean) {
  const channel = useNotifications();
  const activitypub = useActivityPubNotifications(includeActivityPub);
  const { enqueue, readFromInbox } = useSelectedReads(activitypub.acknowledge);
  const feed = useMemo(
    () =>
      unifiedNotificationFeed(channel.notifications, activitypub.items, !!activitypub.next_cursor),
    [channel.notifications, activitypub.items, activitypub.next_cursor],
  );
  const markRead = useCallback(
    async (ids?: readonly string[]) => {
      if (ids === undefined) {
        await Promise.all([channel.markRead(), activitypub.markRead()]);
        return;
      }
      const local = ids.filter((id) => !id.startsWith("activitypub:"));
      const remote = new Set(
        ids.filter((id) => id.startsWith("activitypub:")).map((id) => id.slice(12)),
      );
      for (const mirror of feed.mirrors)
        if (local.includes(mirror.channelId)) remote.add(mirror.item.id);
      await Promise.all([
        readFromInbox(local, channel.markRead),
        readFromInbox([...remote], activitypub.markRead),
      ]);
    },
    [channel.markRead, activitypub.markRead, feed.mirrors, readFromInbox],
  );
  return {
    channel,
    activitypub,
    entries: feed.entries,
    mirrors: feed.mirrors,
    enqueue,
    markRead,
    unreadCount: channel.unreadCount + activitypub.unread_count - feed.duplicateUnreadCount,
  };
}

const NotificationsContext = createContext<ReturnType<typeof useNotificationFeed> | null>(null);

function NotificationFeedProvider({
  includeActivityPub,
  children,
}: {
  includeActivityPub: boolean;
  children: ReactNode;
}) {
  const value = useNotificationFeed(includeActivityPub);
  return createElement(NotificationsContext.Provider, { value }, children);
}

/** One feed and live subscription for the rail and screen, scoped to the active account. */
export function NotificationsProvider({ children }: { children: ReactNode }) {
  const { currentUserId } = useCurrentUser();
  const { config } = useCollections();
  // 設定でホームを隠すと、ActivityPub の通知（件数を含む）を一覧から外す。画面は作り直さない。
  const includeActivityPub = useHomeVisible();
  return createElement(NotificationFeedProvider, {
    key: JSON.stringify([config.apiBaseUrl, config.devUserId, currentUserId]),
    includeActivityPub,
    children,
  });
}

export function useUnifiedNotifications() {
  const notifications = useContext(NotificationsContext);
  if (!notifications) throw new Error("NotificationsProvider is required");
  return notifications;
}

export function useOptionalNotifications() {
  return useContext(NotificationsContext);
}

function useSelectedReads(acknowledge: (ids: string[]) => void) {
  const { config } = useCollections();
  const queue = useMemo(() => {
    const client = createConfiguredApiClient(config);
    const pending = new Set<string>();
    const sent = new Set<string>();
    let active = true;
    let writing = false;
    async function flush() {
      if (writing) return;
      writing = true;
      while (active && pending.size) {
        const ids = [...pending].slice(0, 500);
        for (const id of ids) {
          pending.delete(id);
          sent.add(id);
        }
        try {
          await client.post("/api/notifications/read", { ids });
          if (active) acknowledge(ids);
        } catch {
          // A later exposure may retry. Never fall back to the collection's read-all writer.
          for (const id of ids) sent.delete(id);
        }
      }
      writing = false;
    }
    return {
      start() {
        active = true;
      },
      stop() {
        active = false;
        pending.clear();
      },
      readFromInbox: async (ids: string[], write: (ids: string[]) => Promise<void>) => {
        // Reserve synchronously so a Home timer cannot submit these IDs during the inbox write.
        const selected = ids.filter((id) => !pending.has(id) && !sent.has(id));
        if (!selected.length) return;
        for (const id of selected) sent.add(id);
        try {
          await write(selected);
        } catch (error) {
          for (const id of selected) sent.delete(id);
          throw error;
        }
      },
      enqueue: (ids: string[]) => {
        for (const id of ids) if (!sent.has(id)) pending.add(id);
        queueMicrotask(() => void flush());
      },
    };
  }, [config, acknowledge]);
  useEffect(() => {
    queue.start();
    return () => queue.stop();
  }, [queue]);
  return queue;
}
