import { Sound } from "nsh";
import type { StoredAuth } from "../auth";
import { CallController } from "../call";
import type { CallSoundKind } from "../callSounds";
import { NativePushController } from "../nativePush";
import type { RtcMediaEngine } from "../rtcMedia";
import { SipController } from "../sip";
import { displayNameOf, normalizeReadState, parseJsonObject, parseOneToOneDmIds } from "../types";
import type { Channel, PendingSend, ReadState, RecoveredSend, User } from "../types";
import { newId, type Session } from "./contract";
import { t } from "nsh/i18n";
import type { Signal } from "nsh";
import type { SessionMutableState } from "./state";

export interface ChannelMethodsDeps {
  apiFetch: (path: string, init?: RequestInit, retry?: boolean) => Promise<Response>;
  auth: Signal<StoredAuth | null>;
  callController: CallController;
  callSoundObjects: Map<CallSoundKind, Sound>;
  channels: Signal<Channel[]>;
  composerAttachmentCounts: Map<string, number>;
  confirmPendingSends: () => Promise<void>;
  drafts: Signal<Record<string, string>>;
  me: Signal<User | null>;
  memberships: Signal<Record<string, true>>;
  nativePushController: NativePushController;
  notice: Signal<string | null>;
  pendingSends: Signal<Record<string, PendingSend>>;
  persistCache: (trimmed?: boolean) => Promise<void>;
  pinnedChannels: Signal<Record<string, number>>;
  readStates: Signal<Record<string, ReadState>>;
  recoveredSends: Signal<Record<string, RecoveredSend>>;
  removePendingRecord: (id: string, deleteRow?: boolean) => boolean;
  rtcEngine: RtcMediaEngine;
  schedulePersist: () => void;
  sessionState: SessionMutableState;
  sipController: SipController;
  stopRingback: () => void;
  stopRingtone: () => void;
  stopSubscriptions: () => void;
  syncPendingRows: () => void;
  users: Signal<Record<string, User>>;
}

export function createChannelMethods(deps: ChannelMethodsDeps): Pick<Session, "joinChannel" | "markChannelRead" | "getDraft" | "setDraft" | "clearDraft" | "setComposerAttachmentCount" | "removeRecoveredAttachment" | "recheckPendingSends" | "recoverPendingSend" | "isMember" | "joinedChannels" | "publicChannels" | "channelTitle" | "channelDescription" | "dispose"> {
  const {
    apiFetch,
    auth,
    callController,
    callSoundObjects,
    channels,
    composerAttachmentCounts,
    confirmPendingSends,
    drafts,
    me,
    memberships,
    nativePushController,
    notice,
    pendingSends,
    persistCache,
    pinnedChannels,
    readStates,
    recoveredSends,
    removePendingRecord,
    rtcEngine,
    schedulePersist,
    sessionState,
    sipController,
    stopRingback,
    stopRingtone,
    stopSubscriptions,
    syncPendingRows,
    users,
  } = deps;

  return {
    async joinChannel(channelId) {
      try {
        await apiFetch(`/api/channels/${encodeURIComponent(channelId)}/join`, {
          method: "POST",
        });
        notice.set(null);
        return { ok: true };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        notice.set(message);
        return { ok: false, error: message };
      }
    },

    async markChannelRead(channelId, messageId) {
      try {
        const response = await apiFetch(`/api/channels/${encodeURIComponent(channelId)}/read-state`, {
          method: "POST",
          body: JSON.stringify({ message_id: messageId }),
        });
        let state: ReadState | null = null;
        try {
          const raw: unknown = await response.json();
          const envelope = parseJsonObject(raw);
          const data = parseJsonObject(envelope?.data) ?? envelope;
          state = normalizeReadState(data);
        } catch {
          state = null;
        }
        if (state && state.channel_id === channelId) {
          sessionState.readStateRows = {
            ...sessionState.readStateRows,
            [channelId]: state,
          };
        } else {
          const existing = sessionState.readStateRows[channelId] ?? {
            channel_id: channelId,
            has_unread: false,
            last_read_at: null,
            unread_count: null,
            unread_count_truncated: false,
            first_unread_at: null,
          };
          sessionState.readStateRows = {
            ...sessionState.readStateRows,
            [channelId]: {
              ...existing,
              has_unread: false,
              unread_count: 0,
              unread_count_truncated: false,
              first_unread_at: null,
            },
          };
        }
        readStates.set({ ...sessionState.readStateRows });
        schedulePersist();
      } catch {
        // Read-state updates are best-effort.
      }
    },

    getDraft(key) {
      return drafts()[key] ?? "";
    },

    setDraft(key, value) {
      const current = drafts();
      if ((current[key] ?? "") === value) return;
      const next = { ...current };
      if (value === "") delete next[key];
      else next[key] = value;
      drafts.set(next);
      // 本文を変えたら（空にしたときも）、戻した送信の元 ID は使わない。
      const recovered = recoveredSends();
      if (key in recovered) {
        const nextRecovered = { ...recovered };
        delete nextRecovered[key];
        recoveredSends.set(nextRecovered);
      }
      schedulePersist();
    },

    clearDraft(key) {
      const current = drafts();
      const recovered = recoveredSends();
      if (!(key in current) && !(key in recovered)) return;
      if (key in current) {
        const next = { ...current };
        delete next[key];
        drafts.set(next);
      }
      if (key in recovered) {
        const nextRecovered = { ...recovered };
        delete nextRecovered[key];
        recoveredSends.set(nextRecovered);
      }
      schedulePersist();
    },

    setComposerAttachmentCount(key, count) {
      if (count <= 0) composerAttachmentCounts.delete(key);
      else composerAttachmentCounts.set(key, count);
    },

    removeRecoveredAttachment(key, attachmentId) {
      const recovered = recoveredSends();
      const entry = recovered[key];
      if (!entry) return;
      const remainingAttachments = (entry.attachments ?? []).filter(
        (attachment) => attachment.id !== attachmentId,
      );
      const remainingIds = entry.attachment_ids.filter((id) => id !== attachmentId);
      if (
        remainingAttachments.length === (entry.attachments?.length ?? 0) &&
        remainingIds.length === entry.attachment_ids.length
      ) {
        return;
      }
      const nextRecovered = { ...recovered };
      if (entry.text === "" && remainingAttachments.length === 0) {
        delete nextRecovered[key];
      } else {
        nextRecovered[key] = {
          // 添付を変えたら、戻した送信とは別の内容として元の送信 ID は使わない。
          id: newId(),
          text: entry.text,
          attachment_ids: remainingIds,
          ...(remainingAttachments.length > 0 ? { attachments: remainingAttachments } : {}),
        };
      }
      recoveredSends.set(nextRecovered);
      schedulePersist();
    },

    recheckPendingSends() {
      void confirmPendingSends();
    },

    async recoverPendingSend(id) {
      const pending = pendingSends()[id];
      if (!pending || pending.status !== "failed") return { ok: false, error: "" };
      const key = pending.key;
      const draftText = drafts()[key] ?? "";
      if (draftText !== "" || (composerAttachmentCounts.get(key) ?? 0) > 0) {
        const message = t("chat.sendDraftFirst");
        notice.set(message);
        return { ok: false, error: message };
      }
      removePendingRecord(id, true);
      if (pending.text !== "") drafts.set({ ...drafts(), [key]: pending.text });
      recoveredSends.set({
        ...recoveredSends(),
        [key]: {
          id: pending.id,
          text: pending.text,
          attachment_ids: pending.attachments
            .map((attachment) => attachment.id)
            .filter((attachmentId): attachmentId is string => typeof attachmentId === "string" && attachmentId !== ""),
          ...(pending.attachments.length > 0
            ? { attachments: pending.attachments.map((attachment) => ({ ...attachment })) }
            : {}),
        },
      });
      syncPendingRows();
      await persistCache();
      return { ok: true, draftManaged: true };
    },

    isMember(channelId, userId) {
      const id = userId ?? me()?.id;
      if (!id) return false;
      return memberships()[`${channelId}:${id}`] === true;
    },

    joinedChannels() {
      const currentMe = me();
      if (!currentMe) return [];
      const memberKeys = memberships();
      const pinned = pinnedChannels();
      return channels()
        .filter(
          (channel) => channel.is_dm || memberKeys[`${channel.id}:${currentMe.id}`] === true,
        )
        .sort((a, b) => {
          const pa = pinned[a.id];
          const pb = pinned[b.id];
          if (pa !== undefined && pb !== undefined) return pa - pb;
          if (pa !== undefined) return -1;
          if (pb !== undefined) return 1;
          return a.channel_name.localeCompare(b.channel_name) || a.id.localeCompare(b.id);
        });
    },

    publicChannels() {
      const currentMe = me();
      if (!currentMe) return [];
      const memberKeys = memberships();
      return channels().filter(
        (channel) =>
          !channel.is_dm &&
          !channel.is_private &&
          memberKeys[`${channel.id}:${currentMe.id}`] !== true,
      );
    },

    channelTitle(channel) {
      if (!channel.is_dm) return channel.channel_name;
      const ids = parseOneToOneDmIds(channel.channel_name);
      if (ids) {
        const currentMe = me();
        const peer = ids.find((id) => id !== currentMe?.id) ?? ids[0];
        const user = users()[peer];
        if (currentMe && peer === currentMe.id) {
          return t("chat.selfDm", { name: displayNameOf(currentMe) });
        }
        return user ? displayNameOf(user) : t("chat.directMessage");
      }
      if (channel.channel_name.startsWith("dm:group:")) return t("chat.groupDm");
      return t("chat.directMessage");
    },

    channelDescription(channel) {
      return channel.description?.trim() || "";
    },

    dispose() {
      if (sessionState.persistTimer !== null) {
        clearTimeout(sessionState.persistTimer);
        sessionState.persistTimer = null;
      }
      if (auth() && sessionState.cacheUserId) void persistCache();
      sessionState.disposed = true;
      sessionState.notificationPressDispose?.();
      sessionState.notificationPressDispose = null;
      sessionState.pushClickDispose?.();
      sessionState.pushClickDispose = null;
      sessionState.pendingNotificationPress = null;
      sessionState.loginAbort?.abort();
      sessionState.loginAbort = null;
      sipController.disconnect();
      rtcEngine.dispose();
      callController.dispose();
      stopRingtone();
      stopRingback();
      for (const sound of callSoundObjects.values()) {
        try {
          sound.stop();
          sound.dispose();
        } catch {
          // Already freed.
        }
      }
      callSoundObjects.clear();
      nativePushController.dispose();
      stopSubscriptions();
    },
  };
}
