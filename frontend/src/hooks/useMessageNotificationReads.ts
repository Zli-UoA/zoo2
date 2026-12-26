import { useEffect, useMemo, useRef, type RefObject } from "react";
import { useOptionalNotifications } from "./useUnifiedNotifications";

export function observeMessageReads(
  root: HTMLElement,
  targets: Map<string, string[]>,
  send: (ids: string[]) => void,
) {
  const since = new Map<string, number>();
  // Suppress repeats only until the row leaves view. The shared queue owns POST success.
  const attempted = new Set<string>();
  let timer: number | undefined;
  function check() {
    window.clearTimeout(timer);
    const now = performance.now();
    const visible = new Set<string>();
    if (
      document.visibilityState === "visible" &&
      document.hasFocus() &&
      Array.from(document.querySelectorAll('[aria-modal="true"],dialog[open]')).every((modal) =>
        modal.contains(root),
      )
    ) {
      const bounds = root.getBoundingClientRect();
      const top = Math.max(0, bounds.top),
        bottom = Math.min(innerHeight, bounds.bottom);
      for (const row of root.querySelectorAll<HTMLElement>("[data-readable-message]")) {
        const ids = targets.get(row.dataset.readableMessage ?? "");
        if (!ids || !row.querySelector("[data-readable-content]")) continue;
        const r = row.getBoundingClientRect();
        const start = Math.max(r.top, top),
          end = Math.min(r.bottom, bottom);
        const x = (Math.max(0, r.left) + Math.min(innerWidth, r.right)) / 2;
        if (end <= start || end - start + 1 < Math.min(r.height, bottom - top) || r.width <= 0)
          continue;
        if (
          ![start + 0.5, (start + end) / 2, end - 0.5].every((y) =>
            row.contains(document.elementFromPoint(x, y)),
          )
        )
          continue;
        for (const id of ids) visible.add(id);
      }
    }
    for (const id of since.keys()) if (!visible.has(id)) since.delete(id);
    for (const id of attempted) if (!visible.has(id)) attempted.delete(id);
    const ready: string[] = [];
    let wait = Infinity;
    for (const id of visible) {
      if (attempted.has(id)) continue;
      const began = since.get(id) ?? now;
      since.set(id, began);
      const left = 400 - (now - began);
      if (left <= 0) {
        ready.push(id);
        attempted.add(id);
      } else wait = Math.min(left, wait);
    }
    if (ready.length) send(ready);
    if (Number.isFinite(wait)) timer = window.setTimeout(check, Math.ceil(wait));
  }
  const observer = new MutationObserver(check);
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: [
      "aria-modal",
      "open",
      "hidden",
      "data-state",
      "data-readable-message",
      "data-readable-content",
    ],
  });
  const resize = new ResizeObserver(check);
  resize.observe(root);
  const events = ["focus", "blur", "resize", "scroll", "visibilitychange"];
  for (const event of events) window.addEventListener(event, check, true);
  check();
  return {
    update(next: Map<string, string[]>) {
      targets = next;
      check();
    },
    close() {
      observer.disconnect();
      resize.disconnect();
      window.clearTimeout(timer);
      for (const event of events) window.removeEventListener(event, check, true);
    },
  };
}

export function useMessageNotificationReads(
  ref: RefObject<HTMLElement | null>,
  channelId: string | null | undefined,
  enabled: boolean,
  scope?: string,
) {
  const feed = useOptionalNotifications();
  const channel = feed?.channel;
  const enqueue = feed?.enqueue;
  const mirrors = feed?.mirrors;
  const targets = useMemo(() => {
    if (
      !enabled ||
      !channelId ||
      !channel ||
      !enqueue ||
      !channel.networkSynced ||
      channel.isSyncError ||
      channel.isLoading ||
      channel.isLoadingError ||
      channel.isCrashed
    ) {
      return null;
    }
    const targets = new Map<string, string[]>();
    const messages = new Map<string, string>();
    for (const row of channel.notifications) {
      if (
        row.channel_id !== channelId ||
        !row.message_id ||
        row.notification_type === "missed_call" ||
        row.notification_type.startsWith("follow_")
      )
        continue;
      messages.set(row.id, row.message_id);
      if (!row.is_read)
        targets.set(row.message_id, [...(targets.get(row.message_id) ?? []), row.id]);
    }
    for (const mirror of mirrors ?? []) {
      const message = messages.get(mirror.channelId);
      if (message && !mirror.item.is_read)
        targets.set(message, [...(targets.get(message) ?? []), mirror.item.id]);
    }
    return targets;
  }, [
    enabled,
    channelId,
    channel?.notifications,
    channel?.networkSynced,
    channel?.isSyncError,
    channel?.isLoading,
    channel?.isLoadingError,
    channel?.isCrashed,
    mirrors,
  ]);
  useReadObserver(ref, targets, enqueue, channelId, scope);
}

export function usePostNotificationReads(
  ref: RefObject<HTMLElement | null>,
  enabled: boolean,
  scope: string,
) {
  const feed = useOptionalNotifications();
  const items = feed?.activitypub.items;
  const mirrors = feed?.mirrors;
  const rows = feed?.channel.notifications;
  const targets = useMemo(() => {
    if (!enabled || !items) return null;
    const result = new Map<string, string[]>();
    const unread = new Set(rows?.filter((row) => !row.is_read).map((row) => row.id));
    const local = new Map<string, Set<string>>();
    for (const { item, channelId } of mirrors ?? []) {
      if (!unread.has(channelId)) continue;
      const ids = local.get(item.id) ?? new Set<string>();
      ids.add(channelId);
      local.set(item.id, ids);
    }
    for (const item of items) {
      if (!item.post_id || !["like", "repost", "reply"].includes(item.kind)) continue;
      const ids = result.get(item.post_id) ?? [];
      ids.push(...(local.get(item.id) ?? []));
      if (!item.is_read) ids.push(item.id);
      if (ids.length) result.set(item.post_id, ids);
    }
    return result;
  }, [enabled, items, mirrors, rows]);
  useReadObserver(ref, targets, feed?.enqueue, scope);
}

function useReadObserver(
  ref: RefObject<HTMLElement | null>,
  targets: Map<string, string[]> | null,
  enqueue: ((ids: string[]) => void) | undefined,
  channelId?: string | null,
  scope?: string,
) {
  const observer = useRef<ReturnType<typeof observeMessageReads> | null>(null);
  useEffect(
    () => () => {
      observer.current?.close();
      observer.current = null;
    },
    [ref, channelId, scope, enqueue],
  );
  useEffect(() => {
    const root = ref.current;
    if (!root || !enqueue || !targets?.size) {
      observer.current?.close();
      observer.current = null;
    } else if (observer.current) observer.current.update(targets);
    else observer.current = observeMessageReads(root, targets, enqueue);
  }, [ref, channelId, scope, targets, enqueue]);
}
