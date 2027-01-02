import { signal, type Signal } from "nsh";
import { t } from "nsh/i18n";
import { Zoo } from "zoo-native";
import { ShapeStream, type ShapeBatch } from "../electric";
import type { StoredAuth } from "../auth";
import type { E2eeStatus } from "../e2ee";
import { asString, normalizeMessage, parseJsonObject, type Channel, type Message, type Row } from "../types";
import { trimBaseUrl } from "../auth";
import {
  channelLinkKey,
  linkedMessageId,
  linkedMessageView,
  parseChannelLinkPlanJson,
  parseChannelLinkTargetJson,
  EMPTY_CHANNEL_LINK_PLAN,
  LINK_LOAD_TIMEOUT_MS,
  type ChannelLinkInfo,
  type ChannelLinkPlan,
  type ChannelLinkTarget,
} from "../channelLinks";
import type { SessionMutableState } from "./state";
import {
  ApiError,
  LinkedChannelClosedError,
  type ChannelLinkRequest,
  type LinkedChannelStreamEntry,
  type LinkedFetchTask,
  type LinkedMessageCacheEntry,
} from "./contract";

export interface SessionLinkDeps {
  notice: Signal<string | null>;
  auth: Signal<StoredAuth | null>;
  channels: Signal<Channel[]>;
  messages: Signal<Message[]>;
  activeChannelId: Signal<string | null>;
  threadRootId: Signal<string | null>;
  threadRoot: Signal<Message | null>;
  threadReplies: Signal<Message[]>;
  e2eeStatus: Signal<E2eeStatus>;
  channelsUpToDate: Signal<boolean>;
  messagesUpToDate: Signal<boolean>;
  messageRows: Map<string, Message>;
  rememberedEncryptedChannels: Set<string>;
  isCurrent: () => boolean;
  apiOrigin: () => string | null;
  authorNameOf: (message: Message) => string;
  authorAvatarOf: (message: Message) => string | null;
  authorIsBotOf: (message: Message) => boolean;
  isChannelEncrypted: (channel: Channel | undefined) => boolean;
  fetchActiveMessageRow: (channelId: string, messageId: string, signal: AbortSignal) => Promise<{ status: "found"; message: Message } | { status: "missing" }>;
  loadThreadMessages: (channelId: string, messageId: string) => void;
  rebuildMessages: () => void;
  headersForShape: () => Promise<Record<string, string>>;
  handleUnauthorized: () => Promise<boolean>;
  apiFetch: (path: string, init?: RequestInit, retry?: boolean) => Promise<Response>;
  selectChannelInternal: (channelId: string | null) => void;
  markEncryptionReady: (channelId: string) => void;
  sessionState: SessionMutableState;
}

export function createLinkRuntime(deps: SessionLinkDeps) {
  const {
    notice,
    auth,
    channels,
    messages,
    activeChannelId,
    threadRootId,
    threadRoot,
    threadReplies,
    e2eeStatus,
    channelsUpToDate,
    messagesUpToDate,
    messageRows,
    rememberedEncryptedChannels,
    isCurrent,
    apiOrigin,
    authorNameOf,
    authorAvatarOf,
    authorIsBotOf,
    isChannelEncrypted,
    fetchActiveMessageRow,
    loadThreadMessages,
    rebuildMessages,
    headersForShape,
    handleUnauthorized,
    apiFetch,
    selectChannelInternal,
    markEncryptionReady,
    sessionState,
  } = deps;

  const channelLinkRequest = signal<ChannelLinkRequest | null>(null);
  const linkedMessageVersion = signal(0);
  const linkedMessageCache = new Map<string, LinkedMessageCacheEntry>();
  const linkedFetchInFlight = new Set<string>();
  const linkedFetchAborts = new Map<string, AbortController>();
  const linkedMessageRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const linkedMessageAttempts = new Map<string, number>();
  const linkedLoadingSince = new Map<string, number>();
  const linkedStallTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const linkedChannelStreams = new Map<string, LinkedChannelStreamEntry>();
  const linkedChannelStarts = new Map<string, Promise<LinkedChannelStreamEntry>>();
  const linkedFetchQueue: LinkedFetchTask[] = [];
  const linkedLinkPlanCache = new Map<string, ChannelLinkPlan>();
  const linkedTargetCache = new Map<string, ChannelLinkTarget | null>();
  const linkedExcerptCache = new Map<string, string>();
  let channelLinkNonce = 0;

  function parseChannelLinkHref(href: string): ChannelLinkTarget | null {
    const origin = apiOrigin();
    if (!origin) return null;
    const key = `${origin}\n${href}`;
    if (linkedTargetCache.has(key)) return linkedTargetCache.get(key) ?? null;
    let target: ChannelLinkTarget | null = null;
    try {
      target = parseChannelLinkTargetJson(Zoo.parseChannelLink(href, origin));
    } catch {
      target = null;
    }
    if (linkedTargetCache.size > 500) linkedTargetCache.clear();
    linkedTargetCache.set(key, target);
    return target;
  }

  function analyzeChannelLinks(content: string): ChannelLinkPlan {
    const origin = apiOrigin();
    if (!origin) return EMPTY_CHANNEL_LINK_PLAN;
    const key = `${origin}\n${content}`;
    const cached = linkedLinkPlanCache.get(key);
    if (cached) return cached;
    let plan = EMPTY_CHANNEL_LINK_PLAN;
    try {
      plan = parseChannelLinkPlanJson(Zoo.channelLinkPlan(content, origin));
    } catch {
      plan = EMPTY_CHANNEL_LINK_PLAN;
    }
    if (linkedLinkPlanCache.size > 200) linkedLinkPlanCache.clear();
    linkedLinkPlanCache.set(key, plan);
    return plan;
  }

  function channelLinkExcerpt(content: string): string {
    const cached = linkedExcerptCache.get(content);
    if (cached !== undefined) return cached;
    let excerpt = content;
    try {
      excerpt = Zoo.channelLinkExcerpt(content);
    } catch {
      excerpt = content;
    }
    if (linkedExcerptCache.size > 300) linkedExcerptCache.clear();
    linkedExcerptCache.set(content, excerpt);
    return excerpt;
  }

  function markLinkedLoading(key: string): number {
    let since = linkedLoadingSince.get(key);
    if (since === undefined) {
      since = Date.now();
      linkedLoadingSince.set(key, since);
      if (!linkedStallTimers.has(key)) {
        const delay = Math.max(0, LINK_LOAD_TIMEOUT_MS - (Date.now() - since));
        const timer = setTimeout(() => {
          linkedStallTimers.delete(key);
          if (!isCurrent()) return;
          linkedMessageVersion.update((value) => value + 1);
        }, delay);
        linkedStallTimers.set(key, timer);
      }
    }
    return since;
  }

  function clearLinkedLoading(key: string) {
    linkedLoadingSince.delete(key);
    const timer = linkedStallTimers.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      linkedStallTimers.delete(key);
    }
  }

  function linkedLoadingStalled(key: string): boolean {
    const since = markLinkedLoading(key);
    return Date.now() - since >= LINK_LOAD_TIMEOUT_MS;
  }

  function clearLinkedRetry(key: string) {
    const timer = linkedMessageRetryTimers.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      linkedMessageRetryTimers.delete(key);
    }
    linkedMessageAttempts.delete(key);
  }

  function stopLinkedChannelStream(channelId: string) {
    const entry = linkedChannelStreams.get(channelId);
    if (entry) {
      entry.closed = true;
      linkedChannelStreams.delete(channelId);
      entry.abort.abort();
    }
    linkedChannelStarts.delete(channelId);
  }

  function abortLinkedFetchesForChannel(channelId: string) {
    const prefix = `${channelId}\u0000`;
    for (const [key, controller] of [...linkedFetchAborts]) {
      if (key.startsWith(prefix)) controller.abort();
    }
    for (let index = linkedFetchQueue.length - 1; index >= 0; index -= 1) {
      if (linkedFetchQueue[index].channelId === channelId) linkedFetchQueue.splice(index, 1);
    }
    for (const [key, timer] of [...linkedMessageRetryTimers]) {
      if (!key.startsWith(prefix)) continue;
      clearTimeout(timer);
      linkedMessageRetryTimers.delete(key);
    }
    for (const key of [...linkedMessageAttempts.keys()]) {
      if (key.startsWith(prefix)) linkedMessageAttempts.delete(key);
    }
  }

  function forgetLinkedChannel(channelId: string) {
    const prefix = `${channelId}\u0000`;
    stopLinkedChannelStream(channelId);
    abortLinkedFetchesForChannel(channelId);
    for (const key of [...linkedMessageCache.keys()]) {
      if (key.startsWith(prefix)) linkedMessageCache.delete(key);
    }
    for (const key of [...linkedLoadingSince.keys()]) {
      if (key.startsWith(prefix)) clearLinkedLoading(key);
    }
  }

  function failLinkedChannel(channelId: string) {
    const prefix = `${channelId}\u0000`;
    stopLinkedChannelStream(channelId);
    abortLinkedFetchesForChannel(channelId);
    let changed = false;
    for (const [key, entry] of [...linkedMessageCache]) {
      if (!key.startsWith(prefix)) continue;
      if (entry.status !== "failed") {
        linkedMessageCache.set(key, { status: "failed" });
        changed = true;
      }
      clearLinkedLoading(key);
    }
    if (changed) linkedMessageVersion.update((value) => value + 1);
  }

  function clearChannelLinks() {
    channelLinkRequest.set(null);
    for (const channelId of [...linkedChannelStreams.keys()]) stopLinkedChannelStream(channelId);
    linkedChannelStreams.clear();
    linkedChannelStarts.clear();
    linkedMessageCache.clear();
    linkedMessageAttempts.clear();
    for (const timer of linkedMessageRetryTimers.values()) clearTimeout(timer);
    linkedMessageRetryTimers.clear();
    for (const timer of linkedStallTimers.values()) clearTimeout(timer);
    linkedStallTimers.clear();
    linkedLoadingSince.clear();
    for (const controller of linkedFetchAborts.values()) controller.abort();
    linkedFetchAborts.clear();
    linkedFetchInFlight.clear();
    linkedFetchQueue.length = 0;
    linkedLinkPlanCache.clear();
    linkedTargetCache.clear();
    linkedExcerptCache.clear();
    linkedMessageVersion.update((value) => value + 1);
  }

  function rememberLinkedCiphertext(channelId: string, row: Row): boolean {
    const ciphertext = row.ciphertext;
    if (ciphertext === null || ciphertext === undefined) return false;
    if (rememberedEncryptedChannels.has(channelId)) return false;
    rememberedEncryptedChannels.add(channelId);
    markEncryptionReady(channelId);
    return true;
  }

  function refreshLinkedMessagesInChannel(channelId: string) {
    const prefix = `${channelId}\u0000`;
    if (!linkedChannelStreams.has(channelId)) return;
    for (const [cacheKey, cached] of [...linkedMessageCache]) {
      if (!cacheKey.startsWith(prefix)) continue;
      if (cached.status === "loading" || cached.status === "failed") continue;
      const messageId = cacheKey.slice(prefix.length);
      queueLinkedTask({ key: cacheKey, channelId, messageId, preserve: true });
    }
  }

  function handleLinkedChannelBatch(channelId: string, batch: ShapeBatch) {
    if (!isCurrent()) return;
    const entry = linkedChannelStreams.get(channelId);
    if (!entry || entry.closed) return;
    entry.lastUsed = Date.now();
    if (batch.reset) {
      entry.keys.clear();
      entry.ids.clear();
      refreshLinkedMessagesInChannel(channelId);
      return;
    }
    let versionChanged = false;
    for (const change of batch.changes) {
      if (change.op === "delete") {
        const messageId = entry.keys.get(change.key);
        entry.keys.delete(change.key);
        if (!messageId) continue;
        entry.ids.delete(messageId);
        const cacheKey = channelLinkKey(channelId, messageId);
        const cached = linkedMessageCache.get(cacheKey);
        if (!cached || cached.status === "loading" || cached.status === "missing") continue;
        linkedMessageCache.set(cacheKey, { status: "missing" });
        clearLinkedLoading(cacheKey);
        clearLinkedRetry(cacheKey);
        versionChanged = true;
        continue;
      }
      if (!change.row) continue;
      if (rememberLinkedCiphertext(channelId, change.row)) versionChanged = true;
      const rowId = asString(change.row.id);
      const messageId = rowId ?? entry.keys.get(change.key) ?? null;
      if (!messageId) continue;
      const cacheKey = channelLinkKey(channelId, messageId);
      const cached = linkedMessageCache.get(cacheKey);
      if (!cached) continue;
      let seeded = entry.keys.has(change.key);
      if (!seeded) {
        const incoming = normalizeMessage(change.row);
        // Only a complete row tells us that the key belongs to this message; a partial update
        // after a subscription reset waits for the subset refresh instead.
        if (!incoming || incoming.id !== messageId) continue;
        entry.keys.set(change.key, messageId);
        entry.ids.set(messageId, change.key);
        entry.stream.seedRow(change.key, change.row);
        seeded = true;
      }
      if (!seeded || cached.status === "loading") continue;
      const deletedAt = change.row.deleted_at;
      if (deletedAt !== null && deletedAt !== undefined && deletedAt !== "") {
        if (cached.status !== "missing") {
          linkedMessageCache.set(cacheKey, { status: "missing" });
          clearLinkedLoading(cacheKey);
          clearLinkedRetry(cacheKey);
          versionChanged = true;
        }
        continue;
      }
      const message = normalizeMessage(change.row);
      if (message && message.id === messageId) {
        linkedMessageCache.set(cacheKey, { status: "found", message });
        clearLinkedLoading(cacheKey);
        clearLinkedRetry(cacheKey);
        versionChanged = true;
      } else if (cached.status !== "failed") {
        linkedMessageCache.set(cacheKey, { status: "failed" });
        clearLinkedLoading(cacheKey);
        clearLinkedRetry(cacheKey);
        versionChanged = true;
      }
    }
    entry.stream.retainRows((key) => entry.keys.has(key));
    if (versionChanged) linkedMessageVersion.update((value) => value + 1);
  }

  function linkedMessageLoad(
    channelId: string,
    messageId: string,
  ):
    | { status: "loading" }
    | { status: "missing" }
    | { status: "failed" }
    | { status: "found"; message: Message } {
    activeChannelId();
    messages();
    threadRoot();
    threadReplies();
    messagesUpToDate();
    if (activeChannelId() === channelId) {
      const row = messageRows.get(messageId);
      if (row) {
        return row.deleted_at ? { status: "missing" } : { status: "found", message: row };
      }
      linkedMessageVersion();
      const cached = linkedMessageCache.get(channelLinkKey(channelId, messageId));
      if (!cached || cached.status === "loading") return { status: "loading" };
      if (cached.status === "failed") return { status: "failed" };
      if (cached.status === "missing") return { status: "missing" };
      return { status: "found", message: cached.message };
    }
    linkedMessageVersion();
    const cached = linkedMessageCache.get(channelLinkKey(channelId, messageId));
    if (!cached || cached.status === "loading") return { status: "loading" };
    if (cached.status === "failed") return { status: "failed" };
    if (cached.status === "missing") return { status: "missing" };
    return { status: "found", message: cached.message };
  }

  async function ensureLinkedChannelStream(
    channelId: string,
    baseUrl: string,
  ): Promise<LinkedChannelStreamEntry> {
    const existing = linkedChannelStreams.get(channelId);
    if (existing) {
      if (existing.baseUrl === baseUrl) {
        await existing.ready;
        if (existing.closed) throw new LinkedChannelClosedError();
        existing.lastUsed = Date.now();
        return existing;
      }
      stopLinkedChannelStream(channelId);
    }
    const starting = linkedChannelStarts.get(channelId);
    if (starting) return starting;
    if (linkedChannelStreams.size >= 8) {
      let oldestId: string | null = null;
      let oldest = Infinity;
      for (const [id, item] of linkedChannelStreams) {
        if (id === channelId) continue;
        if (item.lastUsed < oldest) {
          oldest = item.lastUsed;
          oldestId = id;
        }
      }
      if (oldestId) stopLinkedChannelStream(oldestId);
    }
    const abort = new AbortController();
    const keys = new Map<string, string>();
    const ids = new Map<string, string>();
    const stream = new ShapeStream({
      url: `${baseUrl}/api/shapes/messages`,
      params: { channel_id: channelId },
      changesOnly: true,
      headers: headersForShape,
      signal: abort.signal,
      onBatch: (batch) => handleLinkedChannelBatch(channelId, batch),
      onFatalError: (failure) => {
        if (!isCurrent()) return;
        if (failure === "unauthorized") return;
        failLinkedChannel(channelId);
      },
      onUnauthorized: handleUnauthorized,
    });
    const entry: LinkedChannelStreamEntry = {
      stream,
      abort,
      baseUrl,
      keys,
      ids,
      ready: stream.waitReady(),
      closed: false,
      lastUsed: Date.now(),
    };
    linkedChannelStreams.set(channelId, entry);
    void stream.run();
    let startingPromise: Promise<LinkedChannelStreamEntry> | undefined;
    const pending = (async () => {
      try {
        await entry.ready;
        if (entry.closed) throw new LinkedChannelClosedError();
        return entry;
      } catch (error) {
        if (linkedChannelStreams.get(channelId) === entry) {
          stopLinkedChannelStream(channelId);
        }
        if (entry.closed) throw new LinkedChannelClosedError();
        throw error;
      } finally {
        if (startingPromise !== undefined && linkedChannelStarts.get(channelId) === startingPromise) {
          linkedChannelStarts.delete(channelId);
        }
      }
    })();
    startingPromise = pending;
    linkedChannelStarts.set(channelId, pending);
    return pending;
  }

  async function fetchLinkedMessageRow(task: LinkedFetchTask, controller: AbortController) {
    const base = auth();
    if (!base) return;
    const baseUrl = trimBaseUrl(base.apiBaseUrl);
    const key = task.key;
    try {
      if (activeChannelId() === task.channelId) {
        const result = await fetchActiveMessageRow(
          task.channelId,
          task.messageId,
          controller.signal,
        );
        if (
          controller.signal.aborted ||
          !isCurrent() ||
          activeChannelId() !== task.channelId
        ) {
          return;
        }
        if (result.status === "found") {
          const found = result.message;
          if (found.ciphertext !== null || found.epoch !== null) {
            if (!rememberedEncryptedChannels.has(found.channel_id)) {
              rememberedEncryptedChannels.add(found.channel_id);
              markEncryptionReady(found.channel_id);
            }
          }
          linkedMessageCache.set(key, { status: "found", message: found });
        } else {
          linkedMessageCache.set(key, { status: "missing" });
        }
        linkedLoadingSince.delete(key);
        clearLinkedLoading(key);
        clearLinkedRetry(key);
        linkedMessageVersion.update((value) => value + 1);
        return;
      }
      const streamEntry = await ensureLinkedChannelStream(task.channelId, baseUrl);
      if (streamEntry.closed) throw new LinkedChannelClosedError();
      const stream = streamEntry.stream;
      const subsetParams = new URLSearchParams({
        channel_id: task.channelId,
        log: "changes_only",
        offset: stream.currentOffset(),
      });
      const handle = stream.currentHandle();
      if (handle) subsetParams.set("handle", handle);
      subsetParams.set("subset__where", "id = $1");
      subsetParams.set("subset__params", JSON.stringify({ "1": task.messageId }));
      subsetParams.set("subset__order_by", "id");
      subsetParams.set("subset__limit", "1");
      const response = await apiFetch(`/api/shapes/messages?${subsetParams.toString()}`, {
        signal: controller.signal,
      });
      const responseHandle = response.headers.get("electric-handle");
      const currentHandle = stream.currentHandle();
      if (responseHandle && currentHandle && responseHandle !== currentHandle) {
        throw new ApiError("Shape handle changed", 409);
      }
      const payload: unknown = await response.json();
      if (
        controller.signal.aborted ||
        !isCurrent() ||
        !auth() ||
        trimBaseUrl(auth()!.apiBaseUrl) !== baseUrl
      ) {
        return;
      }
      const envelope = parseJsonObject(payload);
      const entries: unknown[] = Array.isArray(payload)
        ? payload
        : envelope && Array.isArray(envelope.data)
          ? envelope.data
          : [];
      if (envelope && !Array.isArray(payload) && envelope.metadata !== undefined) {
        const keys: string[] = [];
        for (const entry of entries) {
          const key = asString(parseJsonObject(entry)?.key);
          if (key) keys.push(key);
        }
        stream.recordSnapshot(envelope.metadata, keys);
      }
      let found: Message | null = null;
      let foundKey: string | null = null;
      let foundRow: Row | null = null;
      for (const entry of entries) {
        const object = parseJsonObject(entry);
        if (!object) continue;
        const value = parseJsonObject(object.value) ?? object;
        const message = normalizeMessage(value);
        if (message && message.id === task.messageId) {
          found = message;
          foundKey = asString(object.key);
          foundRow = value;
          break;
        }
      }
      if (found && !found.deleted_at) {
        if (found.ciphertext !== null || found.epoch !== null) {
          if (!rememberedEncryptedChannels.has(found.channel_id)) {
            rememberedEncryptedChannels.add(found.channel_id);
            markEncryptionReady(found.channel_id);
          }
        }
        linkedMessageCache.set(key, { status: "found", message: found });
        if (foundKey && foundRow) {
          streamEntry.keys.set(foundKey, task.messageId);
          streamEntry.ids.set(task.messageId, foundKey);
          stream.seedRow(foundKey, foundRow);
        }
      } else {
        linkedMessageCache.set(key, { status: "missing" });
        const oldKey = streamEntry.ids.get(task.messageId);
        if (oldKey) {
          streamEntry.keys.delete(oldKey);
          streamEntry.ids.delete(task.messageId);
        }
      }
      stream.retainRows((rowKey) => streamEntry.keys.has(rowKey));
      trimLinkedMessageCache();
      linkedLoadingSince.delete(key);
      clearLinkedLoading(key);
      clearLinkedRetry(key);
      linkedMessageVersion.update((value) => value + 1);
    } catch (error) {
      if (controller.signal.aborted || !isCurrent()) return;
      if (error instanceof LinkedChannelClosedError) {
        if (linkedMessageCache.get(key)?.status === "loading") {
          linkedMessageCache.set(key, { status: "failed" });
          clearLinkedLoading(key);
          linkedMessageVersion.update((value) => value + 1);
        }
        return;
      }
      const current = auth();
      if (!current || trimBaseUrl(current.apiBaseUrl) !== baseUrl) return;
      const status =
        error instanceof ApiError
          ? error.status
          : typeof (error as { status?: unknown }).status === "number"
            ? (error as { status: number }).status
            : undefined;
      if (status === 409) {
        stopLinkedChannelStream(task.channelId);
      }
      const retryable =
        status === undefined ||
        status === 429 ||
        status === 409 ||
        (status >= 500 && status < 600);
      if (!retryable) {
        failLinkedChannel(task.channelId);
        return;
      }
      // 再試行できる失敗の間は読み込み中の枠（前に取得できた内容があればその内容）を保つ。
      // 10 秒たてば表示側で失敗に切り替わり、その後取得できれば内容に切り替わる。
      const attempt = linkedMessageAttempts.get(key) ?? 0;
      const delay = Math.min(30_000, 1_000 * 2 ** attempt);
      linkedMessageAttempts.set(key, attempt + 1);
      const previous = linkedMessageRetryTimers.get(key);
      if (previous !== undefined) clearTimeout(previous);
      const timer = setTimeout(() => {
        linkedMessageRetryTimers.delete(key);
        if (!isCurrent() || !auth()) return;
        const currentEntry = linkedMessageCache.get(key);
        if (!currentEntry) return;
        if (task.preserve) {
          if (currentEntry.status === "failed" || currentEntry.status === "loading") return;
        } else if (currentEntry.status !== "loading") {
          return;
        }
        queueLinkedTask(task);
      }, delay);
      linkedMessageRetryTimers.set(key, timer);
    }
  }

  function pumpLinkedMessageQueue() {
    while (linkedFetchInFlight.size < 8 && linkedFetchQueue.length > 0) {
      const task = linkedFetchQueue.shift()!;
      const cached = linkedMessageCache.get(task.key);
      if (task.preserve) {
        if (!cached || cached.status === "loading" || cached.status === "failed") continue;
      } else if (!cached || cached.status !== "loading") {
        continue;
      }
      if (linkedFetchInFlight.has(task.key)) continue;
      const controller = new AbortController();
      linkedFetchInFlight.add(task.key);
      linkedFetchAborts.set(task.key, controller);
      void fetchLinkedMessageRow(task, controller).finally(() => {
        linkedFetchInFlight.delete(task.key);
        if (linkedFetchAborts.get(task.key) === controller) linkedFetchAborts.delete(task.key);
        pumpLinkedMessageQueue();
      });
    }
  }

  function trimLinkedMessageCache() {
    while (linkedMessageCache.size > 256) {
      let removed = false;
      for (const [key, entry] of linkedMessageCache) {
        if (entry.status === "loading" || linkedFetchInFlight.has(key)) continue;
        linkedMessageCache.delete(key);
        removed = true;
        break;
      }
      if (!removed) break;
    }
  }

  function queueLinkedTask(task: LinkedFetchTask) {
    if (!isCurrent() || !auth()) return;
    if (linkedFetchInFlight.has(task.key)) return;
    if (linkedFetchQueue.some((queued) => queued.key === task.key)) return;
    linkedFetchQueue.push(task);
    pumpLinkedMessageQueue();
  }

  function queueLinkedMessage(channelId: string, messageId: string) {
    if (!isCurrent() || !auth()) return;
    const key = channelLinkKey(channelId, messageId);
    if (linkedMessageCache.get(key)?.status !== "loading") return;
    queueLinkedTask({ key, channelId, messageId });
  }

  function enqueueLinkedMessage(channelId: string, messageId: string) {
    if (!isCurrent() || !auth()) return;
    const key = channelLinkKey(channelId, messageId);
    if (linkedMessageCache.has(key)) return;
    linkedMessageCache.set(key, { status: "loading" });
    markLinkedLoading(key);
    linkedMessageVersion.update((value) => value + 1);
    queueLinkedMessage(channelId, messageId);
  }

  function ensureChannelLinkTargets(targets: ChannelLinkTarget[]) {
    if (!isCurrent() || !auth()) return;
    const visible = channels();
    channelsUpToDate();
    const active = activeChannelId();
    for (const target of targets) {
      const messageId = linkedMessageId(target);
      if (!messageId) continue;
      const channel = visible.find(
        (item) => item.id === target.channelId && !item.deleted_at,
      );
      if (!channel) continue;
      if (active === channel.id && messageRows.has(messageId)) continue;
      const key = channelLinkKey(channel.id, messageId);
      if (linkedMessageCache.has(key)) continue;
      enqueueLinkedMessage(channel.id, messageId);
    }
  }

  function channelLinkInfo(target: ChannelLinkTarget): ChannelLinkInfo {
    const list = channels();
    const ready = channelsUpToDate();
    const encryptionStatus = e2eeStatus();
    const channel = list.find(
      (item) => item.id === target.channelId && !item.deleted_at,
    );
    const messageId = linkedMessageId(target);
    if (!channel) {
      return ready
        ? { status: "unavailable", subject: messageId ? "message" : "channel" }
        : { status: "loading" };
    }
    const encrypted = isChannelEncrypted(channel);
    if (!messageId) return { status: "channel", channel, encrypted };
    const load = linkedMessageLoad(channel.id, messageId);
    const loadingKey = channelLinkKey(channel.id, messageId);
    if (load.status === "loading") {
      if (linkedLoadingStalled(loadingKey)) return { status: "failed" };
      return { status: "loading" };
    }
    if (load.status === "failed") {
      clearLinkedLoading(loadingKey);
      return { status: "failed" };
    }
    if (load.status === "missing") {
      clearLinkedLoading(loadingKey);
      return { status: "unavailable", subject: "message" };
    }
    const message = load.message;
    const preview = linkedMessageView(
      message,
      encrypted,
      authorNameOf(message),
      authorAvatarOf(message),
      authorIsBotOf(message),
      channelLinkExcerpt,
    );
    // 暗号ストアを開いている間は、格下げされたチャンネルの平文を本文として出さない。
    if (preview.kind === "text" && encryptionStatus === "loading") {
      if (linkedLoadingStalled(loadingKey)) return { status: "failed" };
      return { status: "loading" };
    }
    clearLinkedLoading(loadingKey);
    return {
      status: "message",
      channel,
      encrypted,
      message: preview,
    };
  }

  function openThreadInternal(messageId: string) {
    threadRootId.set(messageId);
    const channelId = activeChannelId();
    if (channelId) loadThreadMessages(channelId, messageId);
    rebuildMessages();
  }

  function updateActiveLinkedMessage(
    channelId: string,
    messageId: string,
    message: Message | null,
  ) {
    const key = channelLinkKey(channelId, messageId);
    const cached = linkedMessageCache.get(key);
    if (!cached) return;
    if (!message || message.deleted_at) {
      if (cached.status === "missing") return;
      linkedMessageCache.set(key, { status: "missing" });
      clearLinkedLoading(key);
      clearLinkedRetry(key);
      linkedMessageVersion.update((value) => value + 1);
      return;
    }
    linkedMessageCache.set(key, { status: "found", message });
    clearLinkedLoading(key);
    clearLinkedRetry(key);
    linkedMessageVersion.update((value) => value + 1);
  }

  function consumeChannelLink(nonce: number) {
    if (!isCurrent()) return;
    if (channelLinkRequest()?.nonce !== nonce) return;
    channelLinkRequest.set(null);
  }

  function navigateToChannelLink(target: ChannelLinkTarget) {
    const channel = channels().find(
      (item) => item.id === target.channelId && !item.deleted_at,
    );
    if (!channel) {
      notice.set(t("channelLink.channelUnavailable"));
      return;
    }
    if (activeChannelId() !== channel.id) selectChannelInternal(channel.id);
    let threadId = target.threadId;
    let revealMessage: Message | null = null;
    if (!threadId && target.messageId) {
      const load = linkedMessageLoad(channel.id, target.messageId);
      if (load.status === "found") {
        if (load.message.parent_id) threadId = load.message.parent_id;
        else revealMessage = load.message;
      }
    }
    if (threadId) {
      openThreadInternal(threadId);
    } else if (revealMessage && activeChannelId() === channel.id) {
      const existing = messageRows.get(revealMessage.id);
      if (!existing) messageRows.set(revealMessage.id, revealMessage);
      if (sessionState.supplementalMessageIds.delete(revealMessage.id) || !existing) {
        rebuildMessages();
      }
      if (threadRootId() !== null) {
        threadRootId.set(null);
        threadRoot.set(null);
        threadReplies.set([]);
        rebuildMessages();
      }
    } else if (threadRootId() !== null) {
      threadRootId.set(null);
      threadRoot.set(null);
      threadReplies.set([]);
      rebuildMessages();
    }
    channelLinkRequest.set({
      channelId: channel.id,
      messageId: linkedMessageId(target),
      threadId,
      nonce: ++channelLinkNonce,
    });
  }

  return {
    parseChannelLinkHref,
    analyzeChannelLinks,
    channelLinkExcerpt,
    markLinkedLoading,
    clearLinkedLoading,
    linkedLoadingStalled,
    clearLinkedRetry,
    stopLinkedChannelStream,
    abortLinkedFetchesForChannel,
    forgetLinkedChannel,
    failLinkedChannel,
    clearChannelLinks,
    rememberLinkedCiphertext,
    refreshLinkedMessagesInChannel,
    handleLinkedChannelBatch,
    linkedMessageLoad,
    ensureLinkedChannelStream,
    fetchLinkedMessageRow,
    pumpLinkedMessageQueue,
    trimLinkedMessageCache,
    queueLinkedTask,
    queueLinkedMessage,
    enqueueLinkedMessage,
    ensureChannelLinkTargets,
    channelLinkInfo,
    openThreadInternal,
    updateActiveLinkedMessage,
    consumeChannelLink,
    navigateToChannelLink,
    channelLinkRequest,
    linkedMessageVersion,
    linkedMessageCache,
    linkedFetchInFlight,
    linkedFetchAborts,
    linkedMessageRetryTimers,
    linkedMessageAttempts,
    linkedLoadingSince,
    linkedStallTimers,
    linkedChannelStreams,
    linkedChannelStarts,
    linkedFetchQueue,
    linkedLinkPlanCache,
    linkedTargetCache,
    linkedExcerptCache,
    channelLinkNonce,
  };
}
