import { Sound } from "nsh";
import { CallController, callInviteExpiresAt } from "../call";
import type { CallInvite, CallState } from "../call";
import { CALL_SOUND_KINDS, RINGBACK_INTERVAL_MS, RINGTONE_INTERVAL_MS, callSoundWav, shouldPlayRemoteJoin, shouldPlayRemoteLeave } from "../callSounds";
import type { CallSoundKind } from "../callSounds";
import type { User } from "../types";
import type { SessionMutableState } from "./state";
import type { Signal } from "nsh";

export interface CallSoundRuntimeDeps {
  callController: CallController;
  callInviteRows: Map<string, CallInvite>;
  callInvites: Signal<CallInvite[]>;
  callSoundObjects: Map<CallSoundKind, Sound>;
  callSoundsEnabled: Signal<boolean>;
  isCurrent: () => boolean;
  me: Signal<User | null>;
  sessionState: SessionMutableState;
}

export interface CallSoundRuntime {
  ensureCallSoundsLoaded: () => Promise<void>;
  playCallSound: (kind: CallSoundKind) => void;
  stopCallSound: (kind: CallSoundKind) => void;
  stopRingtone: () => void;
  stopRingback: () => void;
  refreshCallInviteSounds: () => void;
  handleCallSoundState: (prev: CallState, next: CallState) => void;
  rebuildCallInvites: () => void;
}

export function createCallSoundRuntime(deps: CallSoundRuntimeDeps): CallSoundRuntime {
  const {
    me,
    callInvites,
    callSoundsEnabled,
    sessionState,
    callInviteRows,
    callSoundObjects,
    isCurrent,
    callController,
  } = deps;



  async function ensureCallSoundsLoaded(): Promise<void> {
    if (sessionState.disposed || sessionState.callSoundLoadDone) return;
    if (sessionState.callSoundLoad) return sessionState.callSoundLoad;
    sessionState.callSoundLoad = (async () => {
      try {
        const available = await Sound.available().catch(() => false);
        if (!available) {
          sessionState.callSoundLoadDone = true;
          return;
        }
        for (const kind of CALL_SOUND_KINDS) {
          if (sessionState.disposed) return;
          try {
            const sound = await Sound.load(callSoundWav(kind));
            if (sessionState.disposed) {
              sound.dispose();
              return;
            }
            callSoundObjects.set(kind, sound);
          } catch {
            // A platform that cannot decode one sound still keeps the others.
          }
        }
        sessionState.callSoundLoadDone = true;
      } finally {
        sessionState.callSoundLoad = null;
      }
    })();
    return sessionState.callSoundLoad;
  }

  function playCallSound(kind: CallSoundKind): void {
    if (!callSoundsEnabled() || sessionState.disposed) return;
    const sound = callSoundObjects.get(kind);
    if (sound) {
      try {
        sound.play();
      } catch {
        // Sound failures must not affect the call.
      }
      return;
    }
    if (sessionState.callSoundLoadDone) return;
    void ensureCallSoundsLoaded().then(() => {
      if (sessionState.disposed || !callSoundsEnabled()) return;
      const loaded = callSoundObjects.get(kind);
      if (!loaded) return;
      try {
        loaded.play();
      } catch {
        // Sound failures must not affect the call.
      }
    });
  }

  function stopCallSound(kind: CallSoundKind): void {
    const sound = callSoundObjects.get(kind);
    if (!sound) return;
    try {
      sound.stop();
    } catch {
      // Already freed or unsupported.
    }
  }

  function stopRingtone(): void {
    if (sessionState.ringtoneTimer !== null) {
      clearInterval(sessionState.ringtoneTimer);
      sessionState.ringtoneTimer = null;
    }
    stopCallSound("ring");
  }

  function stopRingback(): void {
    if (sessionState.ringbackTimer !== null) {
      clearInterval(sessionState.ringbackTimer);
      sessionState.ringbackTimer = null;
    }
    stopCallSound("ringback");
  }

  function refreshCallInviteSounds(): void {
    if (sessionState.disposed) return;
    const userId = me()?.id ?? null;
    const enabled = callSoundsEnabled();
    const invites = callInvites();
    const hasIncoming =
      enabled &&
      userId !== null &&
      invites.some((invite) => invite.invitee_id === userId);
    if (!hasIncoming) {
      stopRingtone();
    } else if (sessionState.ringtoneTimer === null) {
      playCallSound("ring");
      sessionState.ringtoneTimer = setInterval(() => {
        const currentUser = me()?.id ?? null;
        if (
          sessionState.disposed ||
          !callSoundsEnabled() ||
          currentUser === null ||
          !callInvites().some((invite) => invite.invitee_id === currentUser)
        ) {
          stopRingtone();
          return;
        }
        playCallSound("ring");
      }, RINGTONE_INTERVAL_MS);
    }
    const state = callController.snapshot();
    const active = state.phase === "connecting" || state.phase === "connected";
    const hasOutgoing =
      enabled &&
      userId !== null &&
      active &&
      state.channelId !== null &&
      invites.some(
        (invite) =>
          invite.inviter_id === userId && invite.channel_id === state.channelId,
      );
    if (!hasOutgoing) {
      stopRingback();
    } else if (sessionState.ringbackTimer === null) {
      playCallSound("ringback");
      sessionState.ringbackTimer = setInterval(() => {
        const currentUser = me()?.id ?? null;
        const current = callController.snapshot();
        if (
          sessionState.disposed ||
          !callSoundsEnabled() ||
          currentUser === null ||
          (current.phase !== "connecting" && current.phase !== "connected") ||
          current.channelId === null ||
          !callInvites().some(
            (invite) =>
              invite.inviter_id === currentUser &&
              invite.channel_id === current.channelId,
          )
        ) {
          stopRingback();
          return;
        }
        playCallSound("ringback");
      }, RINGBACK_INTERVAL_MS);
    }
  }

  function handleCallSoundState(prev: CallState, next: CallState): void {
    const sameSession =
      prev.sessionId !== null && prev.sessionId === next.sessionId;
    if (next.phase === "connected") {
      if (prev.phase !== "connected" || !sameSession) {
        sessionState.knownCallParticipantSessions = new Set(
          next.participants.map((participant) => participant.session_id),
        );
        sessionState.callSoundBaselineReady =
          next.sessionId !== null &&
          next.participants.some(
            (participant) => participant.session_id === next.sessionId,
          );
        playCallSound("join");
      } else {
        const self = next.sessionId;
        const hasSelf =
          self !== null &&
          next.participants.some((participant) => participant.session_id === self);
        if (!sessionState.callSoundBaselineReady && hasSelf) {
          sessionState.knownCallParticipantSessions = new Set(
            next.participants.map((participant) => participant.session_id),
          );
          sessionState.callSoundBaselineReady = true;
        } else {
          const current = new Set(
            next.participants.map((participant) => participant.session_id),
          );
          let joined = false;
          let left = false;
          if (self) {
            for (const id of current) {
              if (
                shouldPlayRemoteJoin(
                  id,
                  self,
                  sessionState.knownCallParticipantSessions,
                  new Set(),
                )
              ) {
                joined = true;
              }
            }
            for (const id of sessionState.knownCallParticipantSessions) {
              if (shouldPlayRemoteLeave(id, self, current)) left = true;
            }
          }
          if (joined) playCallSound("join");
          if (left) playCallSound("leave");
          sessionState.knownCallParticipantSessions = current;
        }
      }
    } else if (next.phase === "idle" || next.phase === "error") {
      sessionState.knownCallParticipantSessions = new Set();
      sessionState.callSoundBaselineReady = false;
    }
    if (
      sameSession &&
      prev.phase !== "idle" &&
      prev.phase !== "error" &&
      next.phase !== "idle" &&
      next.phase !== "error" &&
      prev.muted !== next.muted
    ) {
      playCallSound(next.muted ? "mute" : "unmute");
    }
  }

  function rebuildCallInvites() {
    const now = Date.now();
    for (const [id, row] of [...callInviteRows]) {
      if (row.status !== "pending" || callInviteExpiresAt(row) <= now) {
        callInviteRows.delete(id);
      }
    }
    const list = [...callInviteRows.values()].sort(
      (a, b) =>
        callInviteExpiresAt(a) - callInviteExpiresAt(b) || a.id.localeCompare(b.id),
    );
    callInvites.set(list);
    if (list.length > 0 && sessionState.callInviteExpiryTimer === null) {
      sessionState.callInviteExpiryTimer = setInterval(() => {
        if (!isCurrent()) {
          if (sessionState.callInviteExpiryTimer !== null) {
            clearInterval(sessionState.callInviteExpiryTimer);
            sessionState.callInviteExpiryTimer = null;
          }
          return;
        }
        rebuildCallInvites();
      }, 1000);
    } else if (list.length === 0 && sessionState.callInviteExpiryTimer !== null) {
      clearInterval(sessionState.callInviteExpiryTimer);
      sessionState.callInviteExpiryTimer = null;
    }
    refreshCallInviteSounds();
  }

  return {
    ensureCallSoundsLoaded,
    playCallSound,
    stopCallSound,
    stopRingtone,
    stopRingback,
    refreshCallInviteSounds,
    handleCallSoundState,
    rebuildCallInvites,
  };
}
