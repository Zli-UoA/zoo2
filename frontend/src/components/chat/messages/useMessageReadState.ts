import { useOfflineStatus } from "../../../lib/offline/offline-context";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { useTranslation } from "react-i18next";

import { READ_STATE_CHANGED, type ChannelReadState } from "../../../hooks/useUnread";
import { getAuthSessionGeneration } from "../../../lib/auth";
import { createConfiguredApiClient } from "../../../lib/api/client";
import type { MessageCursor, UnreadWindow } from "../../../hooks/useUnreadHistory";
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
  pagination?: { hasOlder: boolean; lookaheadAt?: string },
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
    boundaryFailed?: boolean;
    boundary?: MessageCursor | null;
    window?: UnreadWindow | null;
    hasUnread?: boolean;
  } | null>(null);
  const current = result?.visit === visit ? result : null;
  // An expired cursor must not drive online positioning or history paging.
  const fallback = visit && (visit.fresh || !isOnline) ? visit.cached?.lastReadAt : null;
  const lastRead = current ? current.lastRead : (fallback ?? null);
  const isError = current?.isError ?? false;
  const canSeekHistory = useRef(false);
  const visitStateRef = useRef<{
    visit: typeof visit;
    confirmed: boolean;
    saved: number | null;
    resetObserved: boolean;
    lastAutomaticWrite: number | null;
    boundaryFailed: boolean;
  } | null>(null);
  const controls = useRef<{
    visit: typeof visit;
    verify: (boundary?: boolean) => void;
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
            boundaryFailed: false,
          };
    visitStateRef.current = visitState;
    let loading = false;
    let needsBoundary = false;
    let boundaryRequest: AbortController | undefined;
    let needsVerification = !visitState.confirmed && !visit.fresh;

    const verify = async (boundary = false) => {
      if (boundary && boundaryRequest) return;
      needsBoundary ||= boundary;
      needsVerification = true;
      if (
        !isActive() ||
        loading ||
        (visitState.confirmed && !needsBoundary) ||
        !canRequestReadState()
      )
        return;
      const includeBoundary = needsBoundary;
      needsBoundary = false;
      const request = includeBoundary ? new AbortController() : controller;
      if (includeBoundary) boundaryRequest = request;
      loading = true;
      const requests = trackReadStateRequests(requestKey);
      requests.reads += 1;
      try {
        // A previous visit may still be saving this channel. Read after that write settles.
        await requests.write;
        if (!isActive() || request.signal.aborted) return;
        if (!canRequestReadState()) {
          needsBoundary ||= includeBoundary;
          return;
        }
        const written = requests.lastWrite;
        const cached = loadReadPosition(visit.namespace, visit.channelId);
        const state = await client.get<
          ChannelReadState & {
            unread_boundary?: MessageCursor | null;
            unread_window?: UnreadWindow | null;
          }
        >(includeBoundary ? `${visit.path}?boundary=1&window=1` : visit.path, {
          signal: request.signal,
        });
        if (!isActive() || request.signal.aborted) return;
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
          visitState.confirmed = false;
          visitState.saved = null;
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
        if (includeBoundary) visitState.boundaryFailed = false;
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
          hasUnread: state.has_unread,
          boundaryFailed: visitState.boundaryFailed,
          window: includeBoundary
            ? (state.unread_window ?? null)
            : previous?.visit === visit && previous.lastRead === timestamp
              ? previous.window
              : undefined,
          boundary: includeBoundary
            ? (state.unread_boundary ?? null)
            : previous?.visit === visit && previous.lastRead === timestamp
              ? previous.boundary
              : undefined,
        }));
      } catch {
        if (!isActive() || request.signal.aborted) return;
        if (includeBoundary) {
          visitState.confirmed = false;
          visitState.saved = null;
          visitState.boundaryFailed = true;
        }
        const cached = loadReadPosition(visit.namespace, visit.channelId) ?? visit.cached;
        setResult((previous) => {
          const prior = previous?.visit === visit ? previous : null;
          const lastRead = prior?.lastRead ?? cached?.lastReadAt ?? null;
          return {
            visit,
            lastRead,
            isError: lastRead === null,
            saved: null,
            verifyBeforeWrite: includeBoundary,
            hasUnread: prior?.hasUnread,
            boundaryFailed: visitState.boundaryFailed,
            window: prior?.window,
            boundary: prior?.boundary,
          };
        });
      } finally {
        boundaryRequest = undefined;
        loading = false;
        requests.reads -= 1;
        forgetSettledRequests(requestKey, requests);
        if (needsBoundary && isActive() && canRequestReadState()) void verify();
      }
    };

    const resume = () => {
      if (visitState.boundaryFailed && canSeekHistory.current) {
        void verify(true);
        return;
      }
      if (needsVerification || (!visitState.confirmed && !isFreshReadPosition(visit.cached))) {
        void verify();
      }
    };
    const suspendBoundary = () => {
      if (!boundaryRequest) return;
      needsBoundary = true;
      boundaryRequest.abort();
    };
    const onVisibility = () => {
      if (canRequestReadState()) resume();
      else suspendBoundary();
    };
    const reconnect = () => {
      visitState.confirmed = false;
      visitState.saved = null;
      void verify(visitState.boundaryFailed && canSeekHistory.current);
    };
    controls.current = {
      visit,
      verify: (boundary) => void verify(boundary),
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
    window.addEventListener("offline", suspendBoundary);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      controller.abort();
      boundaryRequest?.abort();
      controls.current = null;
      window.removeEventListener("focus", resume);
      window.removeEventListener("online", reconnect);
      window.removeEventListener("offline", suspendBoundary);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [isPaneActive, client, visit]);

  const firstUnreadId =
    hasConversation && userId && !pending && lastRead !== null
      ? firstUnreadMessage(messages, userId, lastRead)
      : null;
  const [initialWindow, setInitialWindow] = useState<{
    visit: typeof visit;
    oldest: number;
    hasUnread: boolean;
    hasOlder: boolean;
  } | null>(null);
  const oldest = messages[0];
  // Once positioned, new arrivals can move the latest page without opening history again.
  if (pagination && !pending && lastRead !== null && oldest && initialWindow?.visit !== visit) {
    setInitialWindow({
      visit,
      hasOlder: pagination.hasOlder,
      oldest: parseUtcTimestamp(pagination.lookaheadAt ?? oldest.created_at).getTime(),
      hasUnread: Boolean(
        current?.hasUnread || firstUnreadId || (fallback !== null && lastRead > 0),
      ),
    });
  }
  const needsHistory =
    pagination !== undefined &&
    !pending &&
    lastRead !== null &&
    initialWindow?.visit === visit &&
    initialWindow.hasOlder &&
    initialWindow.hasUnread &&
    initialWindow.oldest > lastRead &&
    oldest !== undefined &&
    parseUtcTimestamp(oldest.created_at).getTime() > lastRead;
  const boundary = current?.boundary;
  const boundaryFailed = current?.boundaryFailed ?? false;
  canSeekHistory.current = needsHistory;
  useEffect(() => {
    if (
      needsHistory &&
      boundary === undefined &&
      !boundaryFailed &&
      controls.current?.visit === visit
    ) {
      controls.current?.verify(true);
    }
  }, [needsHistory, boundary, boundaryFailed, lastRead, visit, isPaneActive]);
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
    needsHistory,
    boundary,
    boundaryFailed,
    window: current?.window ?? null,
    markRead,
    isLoading: enabled && lastRead === null && !isError,
    isError,
  };
}
