import type { Signal } from "nsh";
import { Sound, Storage } from "nsh";
import { CallController } from "../call";
import type { CallInvite } from "../call";
import { CALL_SOUNDS_KEY, callSoundsStorageValue } from "../callSounds";
import type { CallSoundKind } from "../callSounds";
import { CALL_AUDIO_PROCESSING_STORAGE_KEY, WebViewMeshMediaEngine } from "../meshMedia";
import type { MeshMediaEngine } from "../meshMedia";
import { WebViewRtcMediaEngine } from "../rtcMedia";
import type { RtcMediaEngine } from "../rtcMedia";
import { asString, parseJsonObject } from "../types";
import type { Channel, User } from "../types";
import { ApiError } from "./contract";
import type { Phase, Session } from "./contract";

export interface CallMethodsDeps {
  apiFetch: (path: string, init?: RequestInit, retry?: boolean) => Promise<Response>;
  callController: CallController;
  callInviteRows: Map<string, CallInvite>;
  callMediaEngine: MeshMediaEngine;
  callSoundObjects: Map<CallSoundKind, Sound>;
  callSoundsEnabled: Signal<boolean>;
  channels: Signal<Channel[]>;
  ensureCallSoundsLoaded: () => Promise<void>;
  me: Signal<User | null>;
  phase: Signal<Phase>;
  playCallSound: (kind: CallSoundKind) => void;
  rebuildCallInvites: () => void;
  refreshCallInviteSounds: () => void;
  rtcEngine: RtcMediaEngine;
  stopRingback: () => void;
  stopRingtone: () => void;
}

export function createCallMethods(deps: CallMethodsDeps): Pick<Session, "attachRtcWebView" | "handleRtcPageMessage" | "rtcPageFailed" | "joinCall" | "leaveCall" | "toggleCallMute" | "toggleCallCamera" | "switchCallCamera" | "setCallAudioProcessing" | "retryCallAudioProcessing" | "refreshCallAudioDevices" | "setCallMicrophone" | "setCallSpeaker" | "toggleCallScreenShare" | "setCallVideoQuality" | "toggleCallRemoteVideoPause" | "clearCallError" | "acceptCallInvite" | "declineCallInvite" | "cancelCallInvite" | "inviteToCall" | "setCallSoundsEnabled" | "attachCallMediaWebView" | "handleCallMediaMessage" | "callMediaPageFailed"> {
  const {
    apiFetch,
    callController,
    callInviteRows,
    callMediaEngine,
    callSoundObjects,
    callSoundsEnabled,
    channels,
    ensureCallSoundsLoaded,
    me,
    phase,
    playCallSound,
    rebuildCallInvites,
    refreshCallInviteSounds,
    rtcEngine,
    stopRingback,
    stopRingtone,
  } = deps;

  return {
    attachRtcWebView(post) {
      return rtcEngine instanceof WebViewRtcMediaEngine
        ? rtcEngine.attach(post)
        : () => {};
    },

    handleRtcPageMessage(data) {
      if (rtcEngine instanceof WebViewRtcMediaEngine) {
        rtcEngine.handleMessage(data);
      }
    },

    rtcPageFailed() {
      if (rtcEngine instanceof WebViewRtcMediaEngine) {
        rtcEngine.pageFailed();
      }
    },

    joinCall(channelId) {
      return callController.join(channelId);
    },

    leaveCall() {
      const phase = callController.snapshot().phase;
      if (phase === "connected" || phase === "connecting") {
        playCallSound("leave");
      }
      return callController.leave();
    },

    toggleCallMute() {
      return callController.toggleMute();
    },

    toggleCallCamera() {
      return callController.toggleCamera();
    },

    switchCallCamera() {
      callController.switchCamera();
    },

    setCallAudioProcessing(processing) {
      callController.setAudioProcessing(processing);
      void Storage.setItem(
        CALL_AUDIO_PROCESSING_STORAGE_KEY,
        JSON.stringify(callController.snapshot().audioProcessing),
      ).catch(() => {});
    },

    retryCallAudioProcessing() {
      callController.retryAudioProcessing();
    },

    refreshCallAudioDevices() {
      callController.listAudioDevices();
    },

    setCallMicrophone(deviceId) {
      callController.setMicrophone(deviceId);
    },

    setCallSpeaker(deviceId) {
      callController.setSpeaker(deviceId);
    },

    toggleCallScreenShare() {
      return callController.toggleScreenShare();
    },

    setCallVideoQuality(quality) {
      callController.setVideoQuality(quality);
    },

    toggleCallRemoteVideoPause() {
      callController.toggleRemoteVideoPause();
    },

    clearCallError() {
      callController.clearError();
    },

    async acceptCallInvite(inviteId) {
      try {
        const response = await apiFetch(
          `/api/call-invites/${encodeURIComponent(inviteId)}/accept`,
          { method: "POST" },
        );
        const data = parseJsonObject(await response.json());
        const channelId = asString(data?.channel_id);
        if (!channelId) return { ok: false, error: "failed" as const };
        callInviteRows.delete(inviteId);
        rebuildCallInvites();
        return { ok: true, channelId };
      } catch (error) {
        const status = error instanceof ApiError ? error.status : 0;
        if (status === 404 || status === 409) {
          callInviteRows.delete(inviteId);
          rebuildCallInvites();
          return { ok: false, error: "ended" as const };
        }
        return { ok: false, error: "failed" as const };
      }
    },

    async declineCallInvite(inviteId) {
      try {
        await apiFetch(`/api/call-invites/${encodeURIComponent(inviteId)}/decline`, {
          method: "POST",
        });
        callInviteRows.delete(inviteId);
        rebuildCallInvites();
      } catch (error) {
        const status = error instanceof ApiError ? error.status : 0;
        if (status === 404 || status === 409) {
          callInviteRows.delete(inviteId);
          rebuildCallInvites();
          return;
        }
        throw error;
      }
    },

    async cancelCallInvite(inviteId) {
      try {
        await apiFetch(`/api/call-invites/${encodeURIComponent(inviteId)}/cancel`, {
          method: "POST",
        });
        callInviteRows.delete(inviteId);
        rebuildCallInvites();
      } catch (error) {
        const status = error instanceof ApiError ? error.status : 0;
        if (status === 404 || status === 409) {
          callInviteRows.delete(inviteId);
          rebuildCallInvites();
          return;
        }
        throw error;
      }
    },

    async inviteToCall(channelId, userIds) {
      try {
        const response = await apiFetch(
          `/api/channels/${encodeURIComponent(channelId)}/call/invites`,
          {
            method: "POST",
            body: JSON.stringify({ user_ids: userIds }),
          },
        );
        const data = parseJsonObject(await response.json());
        const currentMe = me();
        const rawInvites = Array.isArray(data?.invites) ? data.invites : [];
        const now = Date.now();
        const created = new Date(now).toISOString();
        const expires = new Date(now + 30_000).toISOString();
        if (currentMe) {
          for (const raw of rawInvites) {
            const entry = parseJsonObject(raw);
            const id = asString(entry?.id);
            const inviteeId = asString(entry?.invitee_id);
            if (!id || !inviteeId) continue;
            callInviteRows.set(id, {
              id,
              channel_id: channelId,
              inviter_id: currentMe.id,
              invitee_id: inviteeId,
              status: "pending",
              created_at: created,
              expires_at: expires,
            });
          }
        }
        rebuildCallInvites();
        return true;
      } catch {
        return false;
      }
    },

    async setCallSoundsEnabled(enabled) {
      callSoundsEnabled.set(enabled);
      try {
        await Storage.setItem(CALL_SOUNDS_KEY, callSoundsStorageValue(enabled));
      } catch {
        // Keep the preference for this run when storage is unavailable.
      }
      if (enabled) {
        void ensureCallSoundsLoaded();
      } else {
        stopRingtone();
        stopRingback();
        for (const sound of callSoundObjects.values()) {
          try {
            sound.stop();
          } catch {
            // Already freed.
          }
        }
      }
      refreshCallInviteSounds();
    },

    attachCallMediaWebView(post) {
      return callMediaEngine instanceof WebViewMeshMediaEngine
        ? callMediaEngine.attach(post)
        : () => {};
    },

    handleCallMediaMessage(data) {
      if (callMediaEngine instanceof WebViewMeshMediaEngine) {
        callMediaEngine.handleMessage(data);
      }
    },

    callMediaPageFailed() {
      if (callMediaEngine instanceof WebViewMeshMediaEngine) {
        callMediaEngine.pageFailed();
      }
    },
  };
}
