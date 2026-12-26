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
    const sent = new Set<string>();
    const writes = new Map<string, Promise<void>>();
    let active = true;
    let tail = Promise.resolve();
    let batch: { ids: string[]; result: Promise<void> } | undefined;

    function track(ids: string[], request: Promise<void>): Promise<void> {
      const result = request
        .then(() => {
          for (const id of ids) sent.add(id);
        })
        .finally(() => {
          for (const id of ids) writes.delete(id);
        });
      for (const id of ids) writes.set(id, result);
      return result;
    }

    function nextBatch() {
      const ids: string[] = [];
      // Keep the batch open until the previous POST settles, including this turn's other rows.
      const request = tail.then(async () => {
        if (batch?.ids === ids) batch = undefined;
        if (!active) throw new Error("Notification feed closed");
        await client.post("/api/notifications/read", { ids });
        if (active) acknowledge(ids);
      });
      const result = track(ids, request);
      // A failed batch must not block later batches. Inbox callers still await the original result.
      tail = result.catch(() => undefined);
      return { ids, result };
    }
    return {
      start() {
        active = true;
      },
      stop() {
        active = false;
        batch = undefined;
      },
      readFromInbox: async (ids: string[], write: (ids: string[]) => Promise<void>) => {
        const shared = new Set<Promise<void>>();
        const selected: string[] = [];
        for (const id of ids) {
          const request = writes.get(id);
          if (request) shared.add(request);
          else if (!sent.has(id)) selected.push(id);
        }
        if (selected.length) shared.add(track(selected, write(selected)));
        await Promise.all(shared);
      },
      enqueue: (ids: string[]) => {
        for (const id of ids) {
          if (sent.has(id) || writes.has(id)) continue;
          if (!batch || batch.ids.length === 500) batch = nextBatch();
          batch.ids.push(id);
          writes.set(id, batch.result);
        }
      },
    };
  }, [config, acknowledge]);
  useEffect(() => {
    queue.start();
    return () => queue.stop();
  }, [queue]);
  return queue;
}
