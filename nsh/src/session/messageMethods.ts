import { MAX_ATTACHMENTS_PER_MESSAGE } from "../attachments";
import { sameAuthIdentity, type StoredAuth } from "../auth";
import type { E2eeStatus } from "../e2ee";
import { asString, displayNameOf, parseJsonObject } from "../types";
import type { AttachmentDisplay, Channel, DecryptedMessage, Message, PendingSend, RecoveredSend, User } from "../types";
import { ApiError, draftKey, newId } from "./contract";
import type { Session } from "./contract";
import { t } from "nsh/i18n";
import type { Signal } from "nsh";
import type { SessionMutableState } from "./state";

export interface MessageMethodsDeps {
  activeChannelId: Signal<string | null>;
  apiFetch: (path: string, init?: RequestInit, retry?: boolean) => Promise<Response>;
  auth: Signal<StoredAuth | null>;
  channelRows: Map<string, Channel>;
  channels: Signal<Channel[]>;
  composerAttachmentCounts: Map<string, number>;
  confirmPendingSends: () => Promise<void>;
  decryptVisibleMessages: () => void;
  decryptedMessages: Signal<Record<string, DecryptedMessage>>;
  drafts: Signal<Record<string, string>>;
  e2eeErrorMessage: (error: unknown) => { message: string; code?: string };
  e2eeStatus: Signal<E2eeStatus>;
  encryptChannelErrorMessage: (error: unknown) => string;
  encryptedMentionsFor: (content: string, currentMe: User) => Record<string, unknown>;
  isChannelEncrypted: (channel: Channel | undefined) => boolean;
  markPendingUnconfirmed: (id: string) => void;
  me: Signal<User | null>;
  messageRows: Map<string, Message>;
  messages: Signal<Message[]>;
  notice: Signal<string | null>;
  optimisticIds: Set<string>;
  pendingMessageRow: (pending: PendingSend, currentMe: User) => Message;
  pendingSends: Signal<Record<string, PendingSend>>;
  persistCache: (trimmed?: boolean) => Promise<void>;
  rebuildChannels: () => void;
  rebuildMemberships: () => void;
  rebuildMessages: () => void;
  recoveredSends: Signal<Record<string, RecoveredSend>>;
  rememberedEncryptedChannels: Set<string>;
  removePendingRecord: (id: string, deleteRow?: boolean) => boolean;
  schedulePersist: () => void;
  selectChannelInternal: (channelId: string | null) => void;
  sessionState: SessionMutableState;
  syncPendingRows: () => void;
  updatePendingStatus: (id: string, status: "sending" | "failed" | "unconfirmed") => void;
}

export function createMessageMethods(deps: MessageMethodsDeps): Pick<Session, "editMessage" | "deleteMessage" | "toggleReaction" | "sendMessage" | "createChannel" | "createDm" | "encryptChannel"> {
  const {
    activeChannelId,
    apiFetch,
    auth,
    channelRows,
    channels,
    composerAttachmentCounts,
    confirmPendingSends,
    decryptVisibleMessages,
    decryptedMessages,
    drafts,
    e2eeErrorMessage,
    e2eeStatus,
    encryptChannelErrorMessage,
    encryptedMentionsFor,
    isChannelEncrypted,
    markPendingUnconfirmed,
    me,
    messageRows,
    messages,
    notice,
    optimisticIds,
    pendingMessageRow,
    pendingSends,
    persistCache,
    rebuildChannels,
    rebuildMemberships,
    rebuildMessages,
    recoveredSends,
    rememberedEncryptedChannels,
    removePendingRecord,
    schedulePersist,
    selectChannelInternal,
    sessionState,
    syncPendingRows,
    updatePendingStatus,
  } = deps;

  return {
    async editMessage(id, content) {
      const currentMe = me();
      const previous = messageRows.get(id);
      if (!currentMe || !previous) return { ok: false, error: "Message not found" };
      if (previous.user_id !== currentMe.id) {
        return { ok: false, error: "You can only edit your own messages" };
      }
      const text = content.trim();
      if (!text) return { ok: false, error: "" };
      const channel = channelRows.get(previous.channel_id);
      const encryptedRow =
        (previous.ciphertext !== null && previous.epoch !== null) ||
        previous.optimistic_text !== undefined;
      if (!encryptedRow && isChannelEncrypted(channel)) {
        const message = t("e2ee.errors.legacyEditForbidden");
        notice.set(message);
        return { ok: false, error: message };
      }
      if (encryptedRow) {
        const manager = sessionState.e2eeManager;
        if (!manager || e2eeStatus() !== "unlocked") {
          const status = e2eeStatus();
          const key =
            status === "locked"
              ? "e2ee.errors.locked"
              : status === "needs_setup"
                ? "e2ee.errors.needsSetup"
                : "e2ee.errors.notReady";
          const message = t(key);
          notice.set(message);
          return { ok: false, error: message };
        }
        const originalAttachments =
          previous.optimistic_attachments ??
          decryptedMessages()[id]?.attachments ??
          [];
        const optimistic: Message = {
          ...previous,
          optimistic_text: text,
          updated_at: new Date().toISOString(),
        };
        messageRows.set(id, optimistic);
        rebuildMessages();
        schedulePersist();
        try {
          const result = await manager.editEncryptedMessage({
            channelId: previous.channel_id,
            messageId: id,
            parentId: previous.parent_id,
            revision: previous.revision + 1,
            body: text,
            kind: previous.message_kind ?? "message",
            shapeEpoch: channel?.membership_epoch ?? null,
            mentions: encryptedMentionsFor(text, currentMe),
            attachments: originalAttachments,
          });
          const current = messageRows.get(id);
          if (current && current.optimistic_text === text) {
            const { optimistic_text: _optimistic, ...base } = current;
            messageRows.set(id, {
              ...base,
              ciphertext: result.ciphertext,
              epoch: result.epoch,
              revision: previous.revision + 1,
              updated_at: new Date().toISOString(),
            });
            rebuildMessages();
            schedulePersist();
          }
          return { ok: true };
        } catch (error) {
          const current = messageRows.get(id);
          if (current && current.optimistic_text === text) {
            const { optimistic_text: _optimistic, ...restored } = current;
            messageRows.set(id, { ...restored, updated_at: previous.updated_at });
            rebuildMessages();
            schedulePersist();
          }
          const failure = e2eeErrorMessage(error);
          notice.set(failure.message);
          return { ok: false, error: failure.message };
        }
      }
      const optimistic: Message = {
        ...previous,
        content: text,
        updated_at: new Date().toISOString(),
      };
      messageRows.set(id, optimistic);
      rebuildMessages();
      schedulePersist();
      try {
        await apiFetch(`/api/messages/${encodeURIComponent(id)}`, {
          method: "PATCH",
          body: JSON.stringify({ content: text }),
        });
        return { ok: true };
      } catch (error) {
        const current = messageRows.get(id);
        if (current && current.content === text) {
          messageRows.set(id, previous);
          rebuildMessages();
          schedulePersist();
        }
        const message = error instanceof Error ? error.message : String(error);
        notice.set(message);
        return { ok: false, error: message };
      }
    },

    async deleteMessage(id) {
      const currentMe = me();
      const previous = messageRows.get(id);
      if (!currentMe || !previous) return { ok: false, error: "Message not found" };
      if (previous.user_id !== currentMe.id) {
        return { ok: false, error: "You can only delete your own messages" };
      }
      messageRows.set(id, { ...previous, deleted_at: new Date().toISOString() });
      rebuildMessages();
      schedulePersist();
      try {
        await apiFetch(`/api/messages/${encodeURIComponent(id)}`, { method: "DELETE" });
        return { ok: true };
      } catch (error) {
        const current = messageRows.get(id);
        if (current && current.deleted_at) {
          messageRows.set(id, previous);
          rebuildMessages();
          schedulePersist();
        }
        const message = error instanceof Error ? error.message : String(error);
        notice.set(message);
        return { ok: false, error: message };
      }
    },

    async toggleReaction(messageId, emoji) {
      const currentMe = me();
      const previous = messageRows.get(messageId);
      if (!currentMe || !previous || !emoji) {
        return { ok: false, error: "Message not found" };
      }
      const reactions = previous.display_data.reactions ?? [];
      const existing = reactions.find(
        (reaction) => reaction.user_id === currentMe.id && reaction.emoji === emoji,
      );
      const reactionId = newId();
      const nextReactions = existing
        ? reactions.filter(
            (reaction) =>
              !(reaction.user_id === currentMe.id && reaction.emoji === emoji),
          )
        : [
            ...reactions,
            {
              id: reactionId,
              message_id: messageId,
              user_id: currentMe.id,
              emoji,
              created_at: new Date().toISOString(),
              user_name: currentMe.user_name,
              display_name: displayNameOf(currentMe),
            },
          ];
      const optimistic: Message = {
        ...previous,
        display_data: { ...previous.display_data, reactions: nextReactions },
      };
      messageRows.set(messageId, optimistic);
      rebuildMessages();
      schedulePersist();
      try {
        if (existing) {
          await apiFetch(
            `/api/messages/${encodeURIComponent(messageId)}/reactions?emoji=${encodeURIComponent(emoji)}`,
            { method: "DELETE" },
          );
        } else {
          await apiFetch(`/api/messages/${encodeURIComponent(messageId)}/reactions`, {
            method: "POST",
            body: JSON.stringify({ id: reactionId, emoji }),
          });
        }
        return { ok: true };
      } catch (error) {
        const current = messageRows.get(messageId);
        if (current && current.display_data.reactions === nextReactions) {
          messageRows.set(messageId, previous);
          rebuildMessages();
          schedulePersist();
        }
        const message = error instanceof Error ? error.message : String(error);
        notice.set(message);
        return { ok: false, error: message };
      }
    },

    async sendMessage(content, parentId, attachments, encryptedAttachments) {
      const active = activeChannelId();
      const currentMe = me();
      const session = auth();
      if (!active || !currentMe) return { ok: false, error: "No channel selected" };
      if (!session) return { ok: false, error: "Not signed in" };
      const sessionActive = () => {
        const latest = auth();
        return latest !== null && sameAuthIdentity(latest, session);
      };
      const channel = channelRows.get(active);
      const encryptedChannel = isChannelEncrypted(channel);
      const text = content.trim();
      const uploaded = (attachments ?? []).filter(
        (attachment): attachment is AttachmentDisplay & { id: string } =>
          typeof attachment.id === "string" && attachment.id !== "",
      );
      const encryptedUploaded = (encryptedAttachments ?? []).filter(
        (attachment) => typeof attachment.attachment_id === "string" && attachment.attachment_id !== "",
      );
      if (encryptedChannel && uploaded.length > 0) {
        const message = t("e2ee.errors.plaintextAttachment");
        notice.set(message);
        return { ok: false, error: message };
      }
      if (!encryptedChannel && encryptedUploaded.length > 0) {
        const message = t("e2ee.errors.encryptedAttachmentOnly");
        notice.set(message);
        return { ok: false, error: message };
      }
      if (encryptedUploaded.length > MAX_ATTACHMENTS_PER_MESSAGE) {
        const message = t("chat.attachmentTooMany");
        notice.set(message);
        return { ok: false, error: message };
      }
      if (encryptedChannel && (!sessionState.e2eeManager || e2eeStatus() !== "unlocked")) {
        const status = e2eeStatus();
        const key =
          status === "unavailable"
            ? "chat.encryptedUnsupported"
            : status === "loading"
              ? "e2ee.loading"
              : status === "needs_setup"
                ? "e2ee.errors.needsSetup"
                : status === "locked"
                  ? "e2ee.errors.locked"
                  : "e2ee.errors.notReady";
        const message = t(key);
        notice.set(message);
        return { ok: false, error: message };
      }
      if (!text && uploaded.length === 0 && encryptedUploaded.length === 0) {
        return { ok: false, error: "" };
      }
      const key = draftKey(active, parentId ?? null);
      const createdAt = new Date().toISOString();
      const uploadedIds = uploaded.map((attachment) => attachment.id);
      const recovered = !encryptedChannel ? recoveredSends()[key] : undefined;
      const reusesRecovered =
        recovered !== undefined &&
        recovered.text === text &&
        recovered.attachment_ids.length === uploadedIds.length &&
        recovered.attachment_ids.every((id, index) => id === uploadedIds[index]);
      const id = reusesRecovered ? recovered.id : newId();
      const pendingAttachments = uploaded.map((attachment) => ({ ...attachment }));

      const optimistic: Message = {
        id,
        user_id: currentMe.id,
        channel_id: active,
        content: encryptedChannel ? "" : text,
        card: null,
        components: null,
        app_blocks: null,
        forwarded_message_ids: [],
        ...(encryptedChannel ? { optimistic_text: text } : {}),
        ...(encryptedChannel && encryptedUploaded.length > 0
          ? {
              optimistic_attachments: encryptedUploaded.map((attachment) => ({
                ...attachment,
                file: { ...attachment.file },
              })),
            }
          : {}),
        created_at: createdAt,
        updated_at: null,
        deleted_at: null,
        parent_id: parentId ?? null,
        message_kind: "message",
        ciphertext: null,
        epoch: null,
        revision: 0,
        display_data: {
          author: {
            id: currentMe.id,
            user_name: currentMe.user_name,
            display_name: displayNameOf(currentMe),
            avatar_url: currentMe.avatar_url,
          },
          attachments: encryptedChannel
            ? []
            : pendingAttachments.map((attachment) => ({ ...attachment })),
        },
        pending: "sending",
      };

      if (encryptedChannel) {
        optimisticIds.add(id);
        messageRows.set(id, optimistic);
        rebuildMessages();
        schedulePersist();
        try {
          const manager = sessionState.e2eeManager;
          if (!manager) throw new Error(t("e2ee.errors.notReady"));
          await manager.sendEncryptedMessage({
            channelId: active,
            messageId: id,
            parentId: parentId ?? null,
            body: text,
            kind: "message",
            shapeEpoch: channel?.membership_epoch ?? null,
            mentions: encryptedMentionsFor(text, currentMe),
            attachments: encryptedUploaded,
          });
          if (!sessionActive()) return { ok: false, error: "Session changed", sessionChanged: true };
          if (optimisticIds.has(id)) {
            optimisticIds.delete(id);
            const row = messageRows.get(id);
            if (row && row.pending !== undefined) {
              const { pending: _pending, ...sent } = row;
              messageRows.set(id, sent);
              rebuildMessages();
              schedulePersist();
            }
          }
          return { ok: true };
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error);
          if (!sessionActive()) return { ok: false, error: errorMessage, sessionChanged: true };
          if (optimisticIds.has(id)) {
            optimisticIds.delete(id);
            messageRows.delete(id);
            rebuildMessages();
            schedulePersist();
          }
          const failure = e2eeErrorMessage(error);
          const code = error && typeof error === "object" ? asString((error as { code?: unknown }).code) : null;
          const message =
            code !== null && code !== undefined
              ? failure.message
              : error instanceof Error
                ? error.message
                : String(error);
          notice.set(message);
          return { ok: false, error: message };
        }
      }

      // 平文チャンネル: 下書きをすぐ消し、送信 ID ごとの送信待ちとして端末へ残してから要求する。
      const pending: PendingSend = {
        id,
        channel_id: active,
        thread_root_id: parentId ?? null,
        key,
        text,
        created_at: createdAt,
        status: "sending",
        attachments: pendingAttachments,
      };
      const nextDrafts = { ...drafts() };
      delete nextDrafts[key];
      drafts.set(nextDrafts);
      const currentRecovered = recoveredSends();
      if (key in currentRecovered) {
        const nextRecovered = { ...currentRecovered };
        delete nextRecovered[key];
        recoveredSends.set(nextRecovered);
      }
      pendingSends.set({ ...pendingSends(), [id]: pending });
      optimisticIds.add(id);
      messageRows.set(id, pendingMessageRow(pending, currentMe));
      rebuildMessages();
      // 要求を始める前に、送信待ちを端末へ書き終える。
      await persistCache();
      if (!sessionActive()) return { ok: false, error: "Session changed", draftManaged: true, sessionChanged: true };
      try {
        await apiFetch("/api/messages", {
          method: "POST",
          body: JSON.stringify({
            id,
            channel_id: active,
            content: text,
            ...(parentId ? { parent_id: parentId } : {}),
            ...(uploaded.length > 0 ? { attachment_ids: uploadedIds } : {}),
          }),
        });
        if (!sessionActive()) return { ok: false, error: "Session changed", draftManaged: true, sessionChanged: true };
        const existing = pendingSends()[id];
        const row = messageRows.get(id);
        if (existing) removePendingRecord(id, false);
        if (optimisticIds.has(id)) optimisticIds.delete(id);
        if (row && row.pending !== undefined) {
          const { pending: _pending, ...sent } = row;
          messageRows.set(id, sent);
          rebuildMessages();
        }
        await persistCache();
        return { ok: true, draftManaged: true };
      } catch (error) {
        const knownHttp = error instanceof ApiError;
        const message = error instanceof Error ? error.message : String(error);
        if (!sessionActive()) {
          return { ok: false, error: message, draftManaged: true, sessionChanged: true };
        }
        notice.set(message);
        if (knownHttp) {
          const composerFree =
            (drafts()[key] ?? "") === "" &&
            (composerAttachmentCounts.get(key) ?? 0) === 0;
          let restoredDraft = false;
          if (composerFree) {
            removePendingRecord(id, true);
            restoredDraft = true;
            if (text !== "") drafts.set({ ...drafts(), [key]: text });
            recoveredSends.set({
              ...recoveredSends(),
              [key]: {
                id,
                text,
                attachment_ids: uploadedIds,
                ...(pendingAttachments.length > 0
                  ? { attachments: pendingAttachments.map((attachment) => ({ ...attachment })) }
                  : {}),
              },
            });
          } else {
            // 入力欄が使用中でも失敗した投稿を失わない。後から「下書きに戻す」で復元できるよう行を残す。
            updatePendingStatus(id, "failed");
          }
          syncPendingRows();
          await persistCache();
          return { ok: false, error: message, draftManaged: true, restoredDraft };
        }
        // 応答を確かめられない。送信待ちを残し、元の ID で届いたかを照合する。
        markPendingUnconfirmed(id);
        void confirmPendingSends();
        await persistCache();
        return { ok: false, error: message, draftManaged: true, pending: true };
      }
    },

    async createChannel(name, description, isPrivate, encrypted) {
      const trimmed = name.trim();
      if (!trimmed) return { ok: false, error: "" };
      const wantsEncrypted = encrypted === true && isPrivate;
      try {
        const response = await apiFetch("/api/channels", {
          method: "POST",
          body: JSON.stringify({
            channel_name: trimmed,
            description: description.trim() ? description.trim() : null,
            is_private: isPrivate,
            ...(wantsEncrypted ? { encrypted: true } : {}),
          }),
        });
        const raw: unknown = await response.json();
        const envelope =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : null;
        const data =
          envelope?.data && typeof envelope.data === "object" && !Array.isArray(envelope.data)
            ? (envelope.data as Record<string, unknown>)
            : envelope;
        const id = asString(data?.id);
        if (!id) throw new Error("Server returned an invalid channel");
        const currentMe = me();
        const channel: Channel = {
          id,
          channel_name: asString(data?.channel_name) ?? trimmed,
          description: asString(data?.description) ?? (description.trim() || null),
          created_user_id: asString(data?.created_user_id) ?? currentMe?.id ?? "",
          is_private: data?.is_private === undefined ? isPrivate : data.is_private === true,
          is_dm: false,
          encrypted: data?.encrypted === true || wantsEncrypted,
          membership_epoch: Number(asString(data?.membership_epoch) ?? "0") || 0,
          archive_at: null,
          deleted_at: null,
          created_at: null,
        };
        channelRows.set(id, channel);
        if (wantsEncrypted && data?.encrypted !== true) {
          rememberedEncryptedChannels.add(id);
          if (sessionState.e2eeManager) void sessionState.e2eeManager.setEncryptionReady(id).catch(() => {});
          notice.set(t("e2ee.errors.downgraded"));
        }
        rebuildChannels();
        if (currentMe) {
          sessionState.membershipRows = { ...sessionState.membershipRows, [`${id}:${currentMe.id}`]: true };
          rebuildMemberships();
        }
        selectChannelInternal(id);
        schedulePersist();
        if (!(wantsEncrypted && data?.encrypted !== true)) notice.set(null);
        return { ok: true, channelId: id };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        notice.set(message);
        return { ok: false, error: message };
      }
    },

    async createDm(targetUserIds, encrypted) {
      if (targetUserIds.length === 0) return { ok: false, error: "" };
      const wantsEncrypted = encrypted === true;
      try {
        const response = await apiFetch("/api/dms", {
          method: "POST",
          body: JSON.stringify({ target_user_ids: targetUserIds, encrypted: wantsEncrypted }),
        });
        const raw: unknown = await response.json();
        const envelope =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : null;
        const data =
          envelope?.data && typeof envelope.data === "object" && !Array.isArray(envelope.data)
            ? (envelope.data as Record<string, unknown>)
            : envelope;
        const id = asString(data?.id);
        if (!id) throw new Error("Server returned an invalid DM");
        const currentMe = me();
        const channel: Channel = {
          id,
          channel_name: asString(data?.channel_name) ?? `dm:group:${id}`,
          description: asString(data?.description),
          created_user_id: asString(data?.created_user_id) ?? currentMe?.id ?? "",
          is_private: true,
          is_dm: true,
          encrypted: data?.encrypted === true || wantsEncrypted,
          membership_epoch: Number(asString(data?.membership_epoch) ?? "0") || 0,
          archive_at: null,
          deleted_at: null,
          created_at: null,
        };
        channelRows.set(id, channel);
        if (wantsEncrypted && data?.encrypted !== true) {
          rememberedEncryptedChannels.add(id);
          if (sessionState.e2eeManager) void sessionState.e2eeManager.setEncryptionReady(id).catch(() => {});
          notice.set(t("e2ee.errors.downgraded"));
        }
        rebuildChannels();
        const nextMemberships = { ...sessionState.membershipRows };
        if (currentMe) nextMemberships[`${id}:${currentMe.id}`] = true;
        for (const target of targetUserIds) nextMemberships[`${id}:${target}`] = true;
        sessionState.membershipRows = nextMemberships;
        rebuildMemberships();
        selectChannelInternal(id);
        schedulePersist();
        if (!(wantsEncrypted && data?.encrypted !== true)) notice.set(null);
        return { ok: true, channelId: id };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        notice.set(message);
        return { ok: false, error: message };
      }
    },

    async encryptChannel(channelId) {
      const existing = channelRows.get(channelId);
      if (!existing) {
        const message = t("e2ee.convert.errors.notFound");
        return { ok: false, error: message };
      }
      try {
        const response = await apiFetch(`/api/channels/${encodeURIComponent(channelId)}/encrypt`, {
          method: "POST",
        });
        const raw: unknown = await response.json().catch(() => null);
        const envelope = parseJsonObject(raw);
        const data = parseJsonObject(envelope?.data) ?? envelope;
        if (!data || data.encrypted !== true) {
          const message = t("e2ee.errors.downgraded");
          notice.set(message);
          return { ok: false, error: message, code: "downgraded" };
        }
        rememberedEncryptedChannels.add(channelId);
        const current = channelRows.get(channelId) ?? existing;
        const nextEpoch = Number(asString(data.membership_epoch) ?? "");
        channelRows.set(channelId, {
          ...current,
          channel_name: asString(data.channel_name) ?? current.channel_name,
          encrypted: true,
          membership_epoch: Number.isFinite(nextEpoch) ? nextEpoch : current.membership_epoch,
        });
        if (sessionState.e2eeManager) void sessionState.e2eeManager.setEncryptionReady(channelId).catch(() => {});
        rebuildChannels();
        decryptVisibleMessages();
        schedulePersist();
        notice.set(t("e2ee.convert.success"));
        return { ok: true };
      } catch (error) {
        const message = encryptChannelErrorMessage(error);
        const code = error instanceof ApiError ? error.code : undefined;
        notice.set(message);
        return { ok: false, error: message, code };
      }
    },
  };
}
