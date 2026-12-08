import { useOfflineStatus } from "../../../lib/offline/offline-context";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { useTranslation } from "react-i18next";

import { READ_STATE_CHANGED, type ChannelReadState } from "../../../hooks/useUnread";
import { getAuthSessionGeneration } from "../../../lib/auth";
import { createConfiguredApiClient } from "../../../lib/api/client";
import { getCollections } from "../../../lib/electric/collections";
import { useOptionalCollections } from "../../../lib/electric/collections-context";
import {
  getReadPositionsGeneration,
  isFreshReadPosition,
  loadReadPosition,
  readPositionsNamespace,
  saveReadPosition,
} from "../../../lib/offline/readPositions";
import { useOnlineStatus } from "../../../lib/offline/online";
import { parseUtcTimestamp } from "../../../lib/timestamps";
import type { FeedMessage } from "./messageFormat";
import { apiPath } from "../../../lib/api/path";

export function firstUnreadMessage(
  messages: FeedMessage[],
  userId: string,
  lastRead: number,
): string | null {
  return (
    messages.find(
      (message) =>
        message.user_id !== userId && parseUtcTimestamp(message.created_at).getTime() > lastRead,
    )?.id ?? null
  );
}

interface ReadStateRequests {
  reads: number;
  write?: Promise<void>;
  lastWrite?: { timestamp: number };
}

const requestsByChannel = new Map<string, ReadStateRequests>();

function trackReadStateRequests(key: string): ReadStateRequests {
  const current = requestsByChannel.get(key);
  if (current) return current;
  const requests: ReadStateRequests = { reads: 0 };
  requestsByChannel.set(key, requests);
  return requests;
}

function forgetSettledRequests(key: string, requests: ReadStateRequests): void {
  if (!requests.reads && !requests.write) requestsByChannel.delete(key);
}

function canRequestReadState(): boolean {
  return navigator.onLine && document.visibilityState !== "hidden";
}

/** Keep the visit's boundary visible while advancing the server's read position. */
export function useMessageReadState(
  channelId: string | undefined,
  userId: string | null,
  messages: FeedMessage[],
  pending: boolean,
  writePending = false,
  /** チャットが表示されているか。ノートのタブを見ている間は、既読位置を進めない。 */
  isPaneActive = true,
) {
  const { t } = useTranslation();
  const isOnline = useOnlineStatus();
  const { sessionSync } = useOfflineStatus();
  const hasConversation = !!channelId && !!userId;
  const enabled = hasConversation && isPaneActive;
  const injected = useOptionalCollections();
  const config = injected?.config ?? (hasConversation ? getCollections().config : null);
  const client = useMemo(
    () => (hasConversation && config ? createConfiguredApiClient(config) : null),
    [config, hasConversation],
  );
  const visit = useMemo(() => {
    if (!client || !config || !channelId || !userId) return null;
    const namespace = readPositionsNamespace(config, userId);
    const cached = loadReadPosition(namespace, channelId);
    return {
      namespace,
      channelId,
      path: apiPath`/api/channels/${channelId}/read-state`,
      cached,
      fresh: isFreshReadPosition(cached),
    };
  }, [channelId, client, config, userId]);
  const [result, setResult] = useState<{
    visit: typeof visit;
    lastRead: number | null;
    isError: boolean;
    saved: number | null;
    verifyBeforeWrite?: boolean;
  } | null>(null);
  const current = result?.visit === visit ? result : null;
  // An expired cursor must not drive online positioning or history paging.
  const fallback = visit && (visit.fresh || !isOnline) ? visit.cached?.lastReadAt : null;
  const lastRead = current ? current.lastRead : (fallback ?? null);
  const isError = current?.isError ?? false;
  const visitStateRef = useRef<{
    visit: typeof visit;
    confirmed: boolean;
    saved: number | null;
    resetObserved: boolean;
    lastAutomaticWrite: number | null;
  } | null>(null);
  const controls = useRef<{
    visit: typeof visit;
    verify: () => void;
    write: (id: string, timestamp: number, onError: () => void) => void;
  } | null>(null);

  useEffect(() => {
    if (!isPaneActive || !client || !visit) return;
    const controller = new AbortController();
    const cacheGeneration = getReadPositionsGeneration(visit.namespace);
    const authGeneration = getAuthSessionGeneration();
    const requestKey = JSON.stringify([
      visit.namespace,
      visit.channelId,
      cacheGeneration,
      authGeneration,
    ]);
    const sameSession = () =>
      cacheGeneration === getReadPositionsGeneration(visit.namespace) &&
      authGeneration === getAuthSessionGeneration();
    const isActive = () => !controller.signal.aborted && sameSession();
    const visitState =
      visitStateRef.current?.visit === visit
        ? visitStateRef.current
        : {
            visit,
            confirmed: false,
            saved: null,
            resetObserved: false,
            lastAutomaticWrite: null,
          };
    visitStateRef.current = visitState;
    let loading = false;
    let needsVerification = !visitState.confirmed && !visit.fresh;

    const verify = async () => {
      needsVerification = true;
      if (!isActive() || loading || visitState.confirmed || !canRequestReadState()) return;
      loading = true;
      const requests = trackReadStateRequests(requestKey);
      requests.reads += 1;
      try {
        // A previous visit may still be saving this channel. Read after that write settles.
        await requests.write;
        if (!isActive() || !canRequestReadState()) return;
        const written = requests.lastWrite;
        const cached = loadReadPosition(visit.namespace, visit.channelId);
        const state = await client.get<ChannelReadState>(visit.path, { signal: controller.signal });
        if (!isActive()) return;
        const timestamp = state.last_read_at ? parseUtcTimestamp(state.last_read_at).getTime() : 0;
        if (!Number.isFinite(timestamp)) throw new Error("Invalid read position");
        const latest = loadReadPosition(visit.namespace, visit.channelId);
        const changedOnDisk =
          latest && (latest.savedAt !== cached?.savedAt || latest.lastReadAt !== cached.lastReadAt)
            ? latest.lastReadAt
            : undefined;
        const localWrite = requests.lastWrite !== written ? requests.lastWrite : null;
        // Keep a newer POST even when an already issued GET returns after it.
        const newerPosition = localWrite?.timestamp ?? changedOnDisk;
        if (newerPosition !== undefined) {
          setResult({
            visit,
            lastRead: newerPosition,
            isError: false,
            saved: null,
            verifyBeforeWrite: true,
          });
          return;
        }
        visitState.confirmed = true;
        const baseline = Math.max(
          written?.timestamp ?? cached?.lastReadAt ?? 0,
          visit.cached?.lastReadAt ?? 0,
        );
        // A regressed cursor can be an explicit reset. Do not advance it based
        // on a scroll position we initialized from the old cache.
        visitState.resetObserved ||= timestamp < baseline;
        visitState.saved = visitState.resetObserved ? null : timestamp;
        saveReadPosition(visit.namespace, visit.channelId, timestamp);
        setResult((previous) => ({
          visit,
          lastRead:
            timestamp === visitState.lastAutomaticWrite && previous?.visit === visit
              ? previous.lastRead
              : timestamp,
          isError: false,
          saved: visitState.saved,
        }));
      } catch {
        if (!isActive()) return;
        const cached = loadReadPosition(visit.namespace, visit.channelId) ?? visit.cached;
        setResult((previous) => {
          const visitBoundary = previous?.visit === visit ? previous.lastRead : null;
          const lastRead = visitBoundary ?? cached?.lastReadAt ?? null;
          return { visit, lastRead, isError: lastRead === null, saved: null };
        });
      } finally {
        loading = false;
        requests.reads -= 1;
        forgetSettledRequests(requestKey, requests);
      }
    };

    const resume = () => {
      if (needsVerification || (!visitState.confirmed && !isFreshReadPosition(visit.cached))) {
        void verify();
      }
    };
    const reconnect = () => {
      visitState.confirmed = false;
      visitState.saved = null;
      void verify();
    };
    controls.current = {
      visit,
      verify: () => void verify(),
      write: (id, timestamp, onError) => {
        if (!isActive() || visitState.saved === null || timestamp <= visitState.saved) return;
        const requests = trackReadStateRequests(requestKey);
        if (requests.write) return;
        requests.write = client
          .post<ChannelReadState>(visit.path, { message_id: id })
          .then(({ data }) => {
            if (!sameSession()) return;
            const response = data.last_read_at
              ? parseUtcTimestamp(data.last_read_at).getTime()
              : timestamp;
            if (!Number.isFinite(response)) throw new Error("Invalid read position");
            visitState.saved = response;
            visitState.lastAutomaticWrite = response;
            requests.lastWrite = { timestamp: response };
            saveReadPosition(visit.namespace, visit.channelId, response);
            window.dispatchEvent(new Event(READ_STATE_CHANGED));
            if (isActive()) {
              setResult((previous) =>
                previous?.visit === visit ? { ...previous, saved: response } : previous,
              );
            }
          })
          .catch(() => {
            if (isActive()) onError();
          })
          .finally(() => {
            requests.write = undefined;
            forgetSettledRequests(requestKey, requests);
          });
      },
    };
    resume();
    window.addEventListener("focus", resume);
    window.addEventListener("online", reconnect);
    document.addEventListener("visibilitychange", resume);
    return () => {
      controller.abort();
      controls.current = null;
      window.removeEventListener("focus", resume);
      window.removeEventListener("online", reconnect);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [isPaneActive, client, visit]);

  const firstUnreadId =
    hasConversation && userId && !pending && lastRead !== null
      ? firstUnreadMessage(messages, userId, lastRead)
      : null;
  const markRead = useCallback(() => {
    if (
      !isPaneActive ||
      !visit ||
      pending ||
      writePending ||
      sessionSync ||
      lastRead === null ||
      !canRequestReadState() ||
      !document.hasFocus()
    )
      return;
    const latest = messages.at(-1);
    if (!latest) return;
    const timestamp = parseUtcTimestamp(latest.created_at).getTime();
    if (!Number.isFinite(timestamp)) return;
    const activeControls = controls.current;
    if (activeControls?.visit !== visit) return;
    if (current?.saved != null) {
      activeControls.write(latest.id, timestamp, () =>
        toast.error(t("common.writeError"), { id: "read-state-write-error" }),
      );
    } else if ((!current || current.verifyBeforeWrite) && timestamp > lastRead) {
      // A cache hit or a concurrent write can leave a cursor to verify.
      activeControls.verify();
    }
  }, [isPaneActive, visit, current, messages, pending, writePending, sessionSync, lastRead, t]);
  return {
    firstUnreadId,
    lastRead,
    markRead,
    isLoading: enabled && lastRead === null && !isError,
    isError,
  };
}
