import { Image, signal } from "nsh";
import { MAX_ATTACHMENT_FILE_SIZE, MAX_ENCRYPTED_ATTACHMENT_CACHE_BYTES, MAX_ENCRYPTED_ATTACHMENT_CACHE_ENTRIES, MAX_PDF_PREVIEW_BYTES, encryptedAttachmentCacheKey, isImagePreviewType, receivedAttachmentView } from "../attachments";
import { BrowserAuthError } from "../browserAuth";
import type { E2eeStatus } from "../e2ee";
import { asString, parseJsonObject } from "../types";
import type { Channel, DecryptedMessage, EncryptedAttachmentInfo, Message, User } from "../types";
import { messageOrder } from "./contract";
import type { AttachmentBytesResult, EncryptedAttachmentLoadCode, EncryptedAttachmentLoadResult } from "./contract";
import { t } from "nsh/i18n";
import { Zoo } from "zoo-native";
import type { SessionMutableState } from "./state";
import type { Signal } from "nsh";

export interface MessagesAndAttachmentsDeps {
  apiFetch: (path: string, init?: RequestInit, retry?: boolean) => Promise<Response>;
  attachmentUrlRequests: Map<string, Promise<string | null>>;
  attachmentUrls: Signal<Record<string, string>>;
  channelRows: Map<string, Channel>;
  decryptedMessages: Signal<Record<string, DecryptedMessage>>;
  e2eeStatus: Signal<E2eeStatus>;
  encryptedAttachmentCache: Map<string, Uint8Array>;
  encryptedAttachmentFailures: Map<string, EncryptedAttachmentLoadCode>;
  encryptedAttachmentRequests: Map<string, Promise<EncryptedAttachmentLoadResult>>;
  isCurrent: () => boolean;
  messageRows: Map<string, Message>;
  messages: Signal<Message[]>;
  rememberedEncryptedChannels: Set<string>;
  sessionState: SessionMutableState;
  threadReplies: Signal<Message[]>;
  threadRoot: Signal<Message | null>;
  threadRootId: Signal<string | null>;
  users: Signal<Record<string, User>>;
}

export interface MessagesAndAttachments {
  isChannelEncrypted: (channel: Channel | undefined) => boolean;
  isChannelEncryptedById: (channelId: string) => boolean;
  syncRememberedEncryptedChannels: () => void;
  e2eeErrorMessage: (error: unknown) => { message: string; code?: string };
  encryptedMentionsFor: (content: string, currentMe: User) => Record<string, unknown>;
  decryptVisibleMessages: () => void;
  rebuildMessages: () => void;
  fetchAttachmentUrl: (attachmentId: string) => Promise<string | null>;
  requestAttachmentUrl: (attachmentId: string) => Promise<string | null>;
  forgetAttachmentUrl: (attachmentId: string, attemptedUrl: string) => void;
  ensureAttachmentUrls: () => void;
  loadPlainAttachmentBytes: (attachmentId: string, maxBytes?: number, signal?: AbortSignal) => Promise<AttachmentBytesResult>;
  peekEncryptedAttachment: (key: string) => Uint8Array | null;
  rememberEncryptedAttachment: (key: string, bytes: Uint8Array) => void;
  readBoundedBytes: (response: Response, maxBytes: number) => Promise<Uint8Array | null>;
  readAttachmentImageSize: (file: File, contentType: string) => Promise<{ width: number; height: number } | null>;
  loadEncryptedAttachment: (info: EncryptedAttachmentInfo, options?: { retry?: boolean }) => Promise<EncryptedAttachmentLoadResult>;
}

export function createMessagesAndAttachments(deps: MessagesAndAttachmentsDeps): MessagesAndAttachments {
  const {
    users,
    messages,
    threadRootId,
    threadRoot,
    threadReplies,
    e2eeStatus,
    decryptedMessages,
    attachmentUrls,
    sessionState,
    channelRows,
    messageRows,
    attachmentUrlRequests,
    encryptedAttachmentCache,
    encryptedAttachmentFailures,
    encryptedAttachmentRequests,
    rememberedEncryptedChannels,
    isCurrent,
    apiFetch,
  } = deps;



  function isChannelEncrypted(channel: Channel | undefined): boolean {
    if (!channel) return false;
    return (
      channel.encrypted ||
      channel.channel_name.startsWith("edm:") ||
      rememberedEncryptedChannels.has(channel.id)
    );
  }

  function isChannelEncryptedById(channelId: string): boolean {
    return isChannelEncrypted(channelRows.get(channelId));
  }

  function syncRememberedEncryptedChannels() {
    for (const channel of channelRows.values()) {
      if (channel.encrypted && !rememberedEncryptedChannels.has(channel.id)) {
        rememberedEncryptedChannels.add(channel.id);
        if (sessionState.e2eeManager) {
          void sessionState.e2eeManager.setEncryptionReady(channel.id).catch(() => {});
        }
      }
    }
  }

  function e2eeErrorMessage(error: unknown): { message: string; code?: string } {
    const object =
      error && typeof error === "object"
        ? (error as { code?: unknown; message?: unknown })
        : {};
    const code = asString(object.code) ?? undefined;
    let message = error instanceof Error ? error.message : String(error);
    if (code === "needs_unlock") message = t("e2ee.errors.locked");
    else if (code === "E2EE_STALE_EPOCH") message = t("e2ee.errors.staleEpoch");
    else if (code === "E2EE_STALE_REVISION") message = t("e2ee.errors.editConflict");
    else if (code === "E2EE_REAUTH_REQUIRED") message = t("e2ee.errors.reauthRequired");
    else if (code === "E2EE_SLOTS_REQUIRED") message = t("e2ee.errors.lastSlot");
    else if (
      code === "InvalidRecoveryKey" ||
      code === "invalid_recovery_key" ||
      code === "wrong_recovery_key"
    ) {
      message = t("e2ee.errors.invalidRecoveryKey");
    } else if (
      code === "KeySlotUnlock" ||
      code === "NoKeySlot" ||
      code === "SsssKeyMismatch"
    ) {
      message = t("e2ee.errors.wrongRecoveryKey");
    } else if (code === "not_set_up") {
      message = t("e2ee.errors.notSetUp");
    } else if (code === "E2EE_LIMIT_EXCEEDED") {
      message = t("e2ee.errors.limitExceeded");
    } else if (code === "E2EE_SSSS_CONFLICT") {
      message = t("e2ee.errors.ssssConflict");
    }
    if (!message && error instanceof Error && error.name === "BrowserAuthError") {
      message = error.message;
    }
    if (!message) message = t("common.error");
    return { message, code };
  }

  function encryptedMentionsFor(content: string, currentMe: User): Record<string, unknown> {
    const userNames: Record<string, string> = {};
    for (const user of Object.values(users())) {
      if (user.user_name) userNames[user.id] = user.user_name;
    }
    if (currentMe.user_name) userNames[currentMe.id] = currentMe.user_name;
    try {
      const parsed = parseJsonObject(
        JSON.parse(Zoo.encryptedMentions(content, JSON.stringify(userNames))),
      );
      if (parsed) return parsed;
    } catch {
      // Mentions are optional; send the encrypted body without them.
    }
    return { user_ids: [], channel: false, here: false };
  }

  function decryptVisibleMessages() {
    const manager = sessionState.e2eeManager;
    const next: Record<string, DecryptedMessage> = {};
    for (const message of messageRows.values()) {
      if (message.deleted_at) continue;
      if (message.ciphertext === null && message.epoch === null) continue;
      if (!rememberedEncryptedChannels.has(message.channel_id)) {
        rememberedEncryptedChannels.add(message.channel_id);
        if (manager) {
          void manager.setEncryptionReady(message.channel_id).catch(() => {});
        }
      }
      if (message.ciphertext === null && message.epoch !== null) {
        next[message.id] = { status: "undecryptable", reason: "unencrypted" };
        continue;
      }
      if (!manager) {
        next[message.id] = { status: "undecryptable", reason: "locked" };
        continue;
      }
      try {
        const result = JSON.parse(
          manager.store.decryptMessage(
            JSON.stringify({
              channel_id: message.channel_id,
              message_id: message.id,
              parent_id: message.parent_id,
              user_id: message.user_id,
              message_kind: message.message_kind ?? "message",
              epoch: message.epoch,
              revision: message.revision,
              ciphertext: message.ciphertext,
            }),
          ),
        ) as DecryptedMessage;
        next[message.id] = result;
      } catch {
        next[message.id] = { status: "undecryptable", reason: "failed" };
      }
    }
    decryptedMessages.set(next);
  }

  function rebuildMessages() {
    const alive = [...messageRows.values()].filter((message) => !message.deleted_at);
    const roots = alive
      .filter(
        (message) =>
          !message.parent_id && !sessionState.supplementalMessageIds.has(message.id),
      )
      .sort((a, b) => messageOrder(b) - messageOrder(a) || b.id.localeCompare(a.id));
    messages.set(roots);
    const rootId = threadRootId();
    if (!rootId) {
      threadRoot.set(null);
      threadReplies.set([]);
      ensureAttachmentUrls();
      decryptVisibleMessages();
      return;
    }
    const root = messageRows.get(rootId) ?? null;
    threadRoot.set(root && !root.deleted_at ? root : null);
    const replies = alive
      .filter((message) => message.parent_id === rootId)
      .sort((a, b) => messageOrder(b) - messageOrder(a) || b.id.localeCompare(a.id));
    threadReplies.set(replies);
    ensureAttachmentUrls();
    decryptVisibleMessages();
  }

  async function fetchAttachmentUrl(attachmentId: string): Promise<string | null> {
    try {
      const response = await apiFetch(
        `/api/attachments/${encodeURIComponent(attachmentId)}/url`,
      );
      const raw: unknown = await response.json();
      const envelope =
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : null;
      const data =
        envelope?.data && typeof envelope.data === "object" && !Array.isArray(envelope.data)
          ? (envelope.data as Record<string, unknown>)
          : envelope;
      const url = asString(data?.download_url);
      if (!url) throw new Error("Attachment URL response was invalid");
      if (!isCurrent()) return null;
      sessionState.attachmentUrlRows = { ...sessionState.attachmentUrlRows, [attachmentId]: url };
      attachmentUrls.set({ ...sessionState.attachmentUrlRows });
      return url;
    } catch {
      return null;
    }
  }

  function requestAttachmentUrl(attachmentId: string): Promise<string | null> {
    const existing = attachmentUrlRequests.get(attachmentId);
    if (existing) return existing;
    let request: Promise<string | null>;
    request = fetchAttachmentUrl(attachmentId).finally(() => {
      if (attachmentUrlRequests.get(attachmentId) === request) {
        attachmentUrlRequests.delete(attachmentId);
      }
    });
    attachmentUrlRequests.set(attachmentId, request);
    return request;
  }

  function forgetAttachmentUrl(attachmentId: string, attemptedUrl: string) {
    if (sessionState.attachmentUrlRows[attachmentId] !== attemptedUrl) return;
    const next = { ...sessionState.attachmentUrlRows };
    delete next[attachmentId];
    sessionState.attachmentUrlRows = next;
    attachmentUrls.set(next);
  }

  function ensureAttachmentUrls() {
    const targets = new Map<string, Message>();
    for (const message of messages()) targets.set(message.id, message);
    const root = threadRoot();
    if (root) targets.set(root.id, root);
    for (const reply of threadReplies()) targets.set(reply.id, reply);
    for (const message of targets.values()) {
      if (isChannelEncryptedById(message.channel_id)) continue;
      for (const attachment of message.display_data.attachments ?? []) {
        const id = attachment.id;
        if (!id || sessionState.attachmentUrlRows[id] || attachmentUrlRequests.has(id)) continue;
        void requestAttachmentUrl(id);
      }
    }
  }

  async function loadPlainAttachmentBytes(
    attachmentId: string,
    maxBytes = MAX_PDF_PREVIEW_BYTES,
    signal?: AbortSignal,
  ): Promise<AttachmentBytesResult> {
    let attemptedUrl: string | null = null;
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener("abort", abort, { once: true });
    const timeout = setTimeout(abort, 15_000);
    try {
      const url =
        sessionState.attachmentUrlRows[attachmentId] ??
        (await requestAttachmentUrl(attachmentId));
      if (!url) return { ok: false, code: "download" };
      attemptedUrl = url;
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) {
        forgetAttachmentUrl(attachmentId, url);
        return { ok: false, code: "download" };
      }
      const bytes = await readBoundedBytes(response, maxBytes);
      if (!bytes) return { ok: false, code: "too_large" };
      return { ok: true, bytes };
    } catch {
      if (attemptedUrl && !signal?.aborted) {
        forgetAttachmentUrl(attachmentId, attemptedUrl);
      }
      return { ok: false, code: "download" };
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
    }
  }

  function peekEncryptedAttachment(key: string): Uint8Array | null {
    const bytes = encryptedAttachmentCache.get(key);
    if (!bytes) return null;
    encryptedAttachmentCache.delete(key);
    encryptedAttachmentCache.set(key, bytes);
    return bytes;
  }

  function rememberEncryptedAttachment(key: string, bytes: Uint8Array) {
    const existing = encryptedAttachmentCache.get(key);
    if (existing) {
      sessionState.encryptedAttachmentCacheBytes -= existing.byteLength;
      encryptedAttachmentCache.delete(key);
    }
    encryptedAttachmentCache.set(key, bytes);
    sessionState.encryptedAttachmentCacheBytes += bytes.byteLength;
    while (
      encryptedAttachmentCache.size > MAX_ENCRYPTED_ATTACHMENT_CACHE_ENTRIES ||
      sessionState.encryptedAttachmentCacheBytes > MAX_ENCRYPTED_ATTACHMENT_CACHE_BYTES
    ) {
      const oldest = encryptedAttachmentCache.keys().next().value;
      if (oldest === undefined) break;
      const evicted = encryptedAttachmentCache.get(oldest);
      encryptedAttachmentCache.delete(oldest);
      if (evicted) sessionState.encryptedAttachmentCacheBytes -= evicted.byteLength;
    }
  }

  async function readBoundedBytes(
    response: Response,
    maxBytes: number,
  ): Promise<Uint8Array | null> {
    const header = response.headers.get("content-length");
    if (header !== null) {
      const length = Number(header);
      if (Number.isFinite(length) && length > maxBytes) return null;
    }
    const reader = response.body?.getReader();
    if (!reader) {
      const bytes = new Uint8Array(await response.arrayBuffer());
      return bytes.byteLength > maxBytes ? null : bytes;
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        if (!part.value) continue;
        total += part.value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(part.value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }

  async function readAttachmentImageSize(
    file: File,
    contentType: string,
  ): Promise<{ width: number; height: number } | null> {
    if (!isImagePreviewType(contentType)) return null;
    let url: string | null = null;
    try {
      url = URL.createObjectURL(file);
      const size = await Image.getSize(url);
      const width = Math.round(size.width);
      const height = Math.round(size.height);
      if (width > 0 && height > 0) return { width, height };
    } catch {
      // The image size is optional; leave it out when it cannot be read.
    } finally {
      if (url) URL.revokeObjectURL(url);
    }
    return null;
  }

  async function loadEncryptedAttachment(
    info: EncryptedAttachmentInfo,
    options: { retry?: boolean } = {},
  ): Promise<EncryptedAttachmentLoadResult> {
    const key = encryptedAttachmentCacheKey(info);
    const cached = peekEncryptedAttachment(key);
    if (cached) return { ok: true, bytes: cached };
    const view = receivedAttachmentView(info);
    if (view.blocked) return { ok: false, code: "blocked" };
    const recorded = encryptedAttachmentFailures.get(key);
    if (recorded && !options.retry) return { ok: false, code: recorded };
    if (options.retry) encryptedAttachmentFailures.delete(key);
    const manager = sessionState.e2eeManager;
    if (!manager || e2eeStatus() !== "unlocked") {
      return { ok: false, code: "locked" };
    }
    if (info.size > MAX_ATTACHMENT_FILE_SIZE) {
      encryptedAttachmentFailures.set(key, "too_large");
      return { ok: false, code: "too_large" };
    }
    const existing = encryptedAttachmentRequests.get(key);
    if (existing) return existing;
    const task = (async (): Promise<EncryptedAttachmentLoadResult> => {
      const fail = (code: EncryptedAttachmentLoadCode): EncryptedAttachmentLoadResult => {
        encryptedAttachmentFailures.set(key, code);
        return { ok: false, code };
      };
      let ciphertext: Uint8Array | null = null;
      let attemptedUrl: string | null = null;
      try {
        const url =
          sessionState.attachmentUrlRows[info.attachment_id] ??
          (await requestAttachmentUrl(info.attachment_id));
        if (!url) return fail("download");
        attemptedUrl = url;
        const response = await fetch(url);
        if (!response.ok) {
          forgetAttachmentUrl(info.attachment_id, url);
          return fail("download");
        }
        ciphertext = await readBoundedBytes(response, info.size);
      } catch {
        if (attemptedUrl) forgetAttachmentUrl(info.attachment_id, attemptedUrl);
        return fail("download");
      }
      if (!isCurrent() || sessionState.e2eeManager !== manager) {
        return { ok: false, code: "locked" };
      }
      if (!ciphertext || ciphertext.byteLength !== info.size) {
        return fail("decrypt");
      }
      let plaintext: Uint8Array;
      try {
        plaintext = manager.decryptAttachment(info, ciphertext);
      } catch {
        return fail("decrypt");
      }
      if (plaintext.byteLength !== info.size) {
        return fail("decrypt");
      }
      if (!isCurrent() || sessionState.e2eeManager !== manager) {
        return { ok: false, code: "locked" };
      }
      rememberEncryptedAttachment(key, plaintext);
      encryptedAttachmentFailures.delete(key);
      return { ok: true, bytes: plaintext };
    })();
    encryptedAttachmentRequests.set(key, task);
    try {
      return await task;
    } finally {
      if (encryptedAttachmentRequests.get(key) === task) {
        encryptedAttachmentRequests.delete(key);
      }
    }
  }

  return {
    isChannelEncrypted,
    isChannelEncryptedById,
    syncRememberedEncryptedChannels,
    e2eeErrorMessage,
    encryptedMentionsFor,
    decryptVisibleMessages,
    rebuildMessages,
    fetchAttachmentUrl,
    requestAttachmentUrl,
    forgetAttachmentUrl,
    ensureAttachmentUrls,
    loadPlainAttachmentBytes,
    peekEncryptedAttachment,
    rememberEncryptedAttachment,
    readBoundedBytes,
    readAttachmentImageSize,
    loadEncryptedAttachment,
  };
}
