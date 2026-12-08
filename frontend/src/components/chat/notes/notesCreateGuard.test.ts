import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  notifyAuthSessionEnded,
  notifyAuthSessionLogoutBlocked,
  notifyAuthSessionReauthorizationStarted,
} from "../../../lib/auth";
import {
  MAX_CACHED_NOTES_GUARDS,
  acquireNotesCreateGuard,
  resetAllNotesCreateGuards,
  serializeNotesScopeKey,
  type NotesScopeKey,
} from "./notesCreateGuard";

function makeScope(overrides: Partial<NotesScopeKey> = {}): NotesScopeKey {
  return {
    apiBaseUrl: "https://zoo.example",
    authSessionGeneration: 1,
    userId: "user-1",
    channelId: "ch-1",
    ...overrides,
  };
}

afterEach(() => {
  resetAllNotesCreateGuards();
});

describe("notesCreateGuard", () => {
  it("isolates guards by every tuple field and avoids delimiter collisions", () => {
    const base = makeScope();
    const same = acquireNotesCreateGuard(base);
    expect(acquireNotesCreateGuard({ ...base })).toBe(same);

    const diffBaseUrl = acquireNotesCreateGuard(makeScope({ apiBaseUrl: "https://other.example" }));
    const diffGen = acquireNotesCreateGuard(makeScope({ authSessionGeneration: 2 }));
    const diffUser = acquireNotesCreateGuard(makeScope({ userId: "user-2" }));
    const diffChannel = acquireNotesCreateGuard(makeScope({ channelId: "ch-2" }));

    expect(diffBaseUrl).not.toBe(same);
    expect(diffGen).not.toBe(same);
    expect(diffUser).not.toBe(same);
    expect(diffChannel).not.toBe(same);

    // Delimiter injection collision check (e.g., ":" or "|" inside userId/channelId)
    const k1 = serializeNotesScopeKey(makeScope({ userId: "a:b", channelId: "c" }));
    const k2 = serializeNotesScopeKey(makeScope({ userId: "a", channelId: "b:c" }));
    expect(k1).not.toBe(k2);
  });

  it("tracks pendingCount and known/unknown outcomes with idempotent token completion", () => {
    const guard = acquireNotesCreateGuard(makeScope());
    const initialSnapshot = guard.getSnapshot();
    expect(initialSnapshot).toEqual({
      pendingCount: 0,
      needsFullPageConfirm: false,
      confirmGeneration: 0,
      confirming: false,
    });
    // Referential stability for useSyncExternalStore when unchanged
    expect(guard.getSnapshot()).toBe(initialSnapshot);
    expect(guard.isBlocked()).toBe(false);

    const t1 = guard.beginCreate();
    const t2 = guard.beginCreate();
    expect(guard.getSnapshot().pendingCount).toBe(2);
    expect(guard.isBlocked()).toBe(true);

    guard.finishKnown(t1);
    expect(guard.getSnapshot().pendingCount).toBe(1);
    expect(guard.getSnapshot().needsFullPageConfirm).toBe(false);

    // Double finish on already-completed token must be a no-op
    guard.finishKnown(t1);
    guard.finishUnknown(t1);
    expect(guard.getSnapshot().pendingCount).toBe(1);
    expect(guard.getSnapshot().needsFullPageConfirm).toBe(false);

    // Unknown outcome sets needsFullPageConfirm and increments confirmGeneration
    guard.finishUnknown(t2);
    expect(guard.getSnapshot().pendingCount).toBe(0);
    expect(guard.getSnapshot().needsFullPageConfirm).toBe(true);
    expect(guard.getSnapshot().confirmGeneration).toBe(1);
    expect(guard.isBlocked()).toBe(true);
  });

  it("prevents TOCTOU clear when a new unknown create races with an in-flight confirm scan", () => {
    const guard = acquireNotesCreateGuard(makeScope());

    // First create finishes unknown -> needs confirmation
    const t1 = guard.beginCreate();
    guard.finishUnknown(t1);
    expect(guard.getSnapshot().needsFullPageConfirm).toBe(true);

    // Cannot begin confirm scan while another create is pending
    const tPending = guard.beginCreate();
    expect(guard.beginConfirmScan()).toBeNull();
    guard.finishKnown(tPending);

    // Start confirm scan when pendingCount === 0
    const scan1 = guard.beginConfirmScan();
    expect(scan1).not.toBeNull();

    // While scan1 is in flight, another create starts and fails unknown!
    const t2 = guard.beginCreate();
    guard.finishUnknown(t2);

    // scan1 finishes successfully, but its confirmGeneration is stale -> MUST NOT clear!
    expect(guard.completeConfirmScan(scan1!, true)).toBe(false);
    expect(guard.getSnapshot().needsFullPageConfirm).toBe(true);
    expect(guard.isBlocked()).toBe(true);

    // A fresh scan started after t2 finishes can clear needsFullPageConfirm
    const scan2 = guard.beginConfirmScan();
    expect(scan2).not.toBeNull();

    // If scan fails, needsFullPageConfirm remains true
    expect(guard.completeConfirmScan(scan2!, false)).toBe(false);
    expect(guard.getSnapshot().needsFullPageConfirm).toBe(true);

    // If another create is pending when scan completes, MUST NOT clear
    const scan3 = guard.beginConfirmScan();
    const t3 = guard.beginCreate();
    expect(guard.completeConfirmScan(scan3!, true)).toBe(false);
    expect(guard.getSnapshot().needsFullPageConfirm).toBe(true);
    guard.finishKnown(t3);

    // Clean scan succeeds and clears needsFullPageConfirm
    const scan4 = guard.beginConfirmScan();
    expect(guard.completeConfirmScan(scan4!, true)).toBe(true);
    expect(guard.getSnapshot().needsFullPageConfirm).toBe(false);
    expect(guard.isBlocked()).toBe(false);
  });

  it("notifies subscribers on state transitions and stops notifying after unsubscribe", () => {
    const guard = acquireNotesCreateGuard(makeScope());
    const listener = vi.fn();
    const unsubscribe = guard.subscribe(listener);

    const token = guard.beginCreate();
    expect(listener).toHaveBeenCalledTimes(1);

    guard.finishKnown(token);
    expect(listener).toHaveBeenCalledTimes(2);

    // No-op double finish should not notify
    guard.finishKnown(token);
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    const token2 = guard.beginCreate();
    guard.finishUnknown(token2);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("clears all guards on logout, reset, and expired auth session events, even if unmounted", () => {
    for (const reason of ["logout", "reset", "expired"] as const) {
      const scope = makeScope({ channelId: `ch-${reason}` });
      const guard = acquireNotesCreateGuard(scope);
      const listener = vi.fn();
      guard.subscribe(listener);

      const token = guard.beginCreate();
      guard.finishUnknown(token);
      expect(guard.isBlocked()).toBe(true);

      const scanBeforeEnd = guard.beginConfirmScan();
      expect(scanBeforeEnd).not.toBeNull();

      notifyAuthSessionEnded(reason);

      expect(guard.getSnapshot().pendingCount).toBe(0);
      expect(guard.getSnapshot().needsFullPageConfirm).toBe(false);
      expect(guard.isBlocked()).toBe(false);
      expect(listener).toHaveBeenCalled();

      // Re-acquiring the same scope after auth end yields a fresh unblocked instance
      const nextGuard = acquireNotesCreateGuard(scope);
      expect(nextGuard).not.toBe(guard);
      expect(nextGuard.isBlocked()).toBe(false);

      // Stale scan completion against cleared guard is rejected
      expect(guard.completeConfirmScan(scanBeforeEnd!, true)).toBe(false);
    }
  });

  it("preserves guard state on reauthorize and logoutBlocked events", () => {
    const scope = makeScope();
    const guard = acquireNotesCreateGuard(scope);
    const t = guard.beginCreate();
    guard.finishUnknown(t);
    expect(guard.isBlocked()).toBe(true);

    notifyAuthSessionReauthorizationStarted();
    expect(acquireNotesCreateGuard(scope)).toBe(guard);
    expect(guard.isBlocked()).toBe(true);
    expect(guard.getSnapshot().needsFullPageConfirm).toBe(true);

    notifyAuthSessionLogoutBlocked();
    expect(acquireNotesCreateGuard(scope)).toBe(guard);
    expect(guard.isBlocked()).toBe(true);
    expect(guard.getSnapshot().needsFullPageConfirm).toBe(true);
  });

  it("handles confirm scan when already clean and invalidates tokens/scans on reset", () => {
    const guard = acquireNotesCreateGuard(makeScope());
    const listener = vi.fn();
    guard.subscribe(listener);

    // Confirm scan toggles confirming on/off even when needsFullPageConfirm is already false
    const cleanScan = guard.beginConfirmScan();
    expect(cleanScan).not.toBeNull();
    expect(guard.getSnapshot().confirming).toBe(true);
    expect(guard.completeConfirmScan(cleanScan!, true)).toBe(true);
    expect(guard.getSnapshot().confirming).toBe(false);
    expect(listener).toHaveBeenCalledTimes(2);

    // Start a pending create, then reset via auth end
    const pendingToken = guard.beginCreate();
    expect(guard.getSnapshot().pendingCount).toBe(1);
    const callsBeforeReset = listener.mock.calls.length;

    notifyAuthSessionEnded("logout");
    expect(listener.mock.calls.length).toBe(callsBeforeReset + 1);
    // Guard is now inactive: beginConfirmScan returns null
    expect(guard.beginConfirmScan()).toBeNull();
    // Stale token from before reset is ignored because activeTokens was cleared
    guard.finishKnown(pendingToken);
    guard.finishUnknown(pendingToken);
    expect(guard.getSnapshot().pendingCount).toBe(0);
    expect(guard.getSnapshot().needsFullPageConfirm).toBe(false);
    expect(guard.getSnapshot().confirming).toBe(false);
    expect(listener.mock.calls.length).toBe(callsBeforeReset + 1);
  });

  it("serializes confirm scans via confirming state and rejects stale scan completions", () => {
    const guard = acquireNotesCreateGuard(makeScope());
    const t = guard.beginCreate();
    guard.finishUnknown(t);

    const scan1 = guard.beginConfirmScan();
    expect(scan1).not.toBeNull();
    expect(guard.getSnapshot().confirming).toBe(true);

    // Second concurrent beginConfirmScan while first is active must be rejected
    expect(guard.beginConfirmScan()).toBeNull();

    // Completing scan1 with false clears confirming without clearing needsFullPageConfirm
    expect(guard.completeConfirmScan(scan1!, false)).toBe(false);
    expect(guard.getSnapshot().confirming).toBe(false);
    expect(guard.getSnapshot().needsFullPageConfirm).toBe(true);

    // Re-completing an already-completed scan token is rejected
    expect(guard.completeConfirmScan(scan1!, true)).toBe(false);

    // Next scan can now start and clear the guard
    const scan2 = guard.beginConfirmScan();
    expect(scan2).not.toBeNull();
    expect(guard.completeConfirmScan(scan2!, true)).toBe(true);
    expect(guard.getSnapshot().confirming).toBe(false);
    expect(guard.getSnapshot().needsFullPageConfirm).toBe(false);
  });

  it("evicts idle clean guards past MAX_CACHED_NOTES_GUARDS while preserving unknown-outcome and subscribed guards", () => {
    const unknownGuard = acquireNotesCreateGuard(makeScope({ channelId: "ch-unknown" }));
    const t = unknownGuard.beginCreate();
    unknownGuard.finishUnknown(t);

    const subscribedGuard = acquireNotesCreateGuard(makeScope({ channelId: "ch-subscribed" }));
    const unsub = subscribedGuard.subscribe(() => {});

    const idleGuards = [];
    for (let i = 0; i < MAX_CACHED_NOTES_GUARDS + 5; i += 1) {
      idleGuards.push(acquireNotesCreateGuard(makeScope({ channelId: `ch-idle-guard-${i}` })));
    }

    // Unknown-outcome and subscribed guards must survive eviction
    expect(acquireNotesCreateGuard(makeScope({ channelId: "ch-unknown" }))).toBe(unknownGuard);
    expect(unknownGuard.getSnapshot().needsFullPageConfirm).toBe(true);
    expect(acquireNotesCreateGuard(makeScope({ channelId: "ch-subscribed" }))).toBe(
      subscribedGuard,
    );

    // Earliest idle clean guard must have been evicted
    expect(acquireNotesCreateGuard(makeScope({ channelId: "ch-idle-guard-0" }))).not.toBe(
      idleGuards[0],
    );
    unsub();
  });

  it("tracks submitted normalized titles for unknown outcomes and clears them on confirmed scan", () => {
    const guard = acquireNotesCreateGuard(makeScope({ channelId: "ch-unknown-titles" }));
    const t1 = guard.beginCreate("障害対応");
    guard.finishUnknown(t1);

    const scan1 = guard.beginConfirmScan();
    expect(scan1?.unknownTitles).toEqual(["障害対応"]);
    expect(guard.completeConfirmScan(scan1!, false)).toBe(false);

    // Titles persist across failed scan until a scan succeeds
    const scan2 = guard.beginConfirmScan();
    expect(scan2?.unknownTitles).toEqual(["障害対応"]);
    expect(guard.completeConfirmScan(scan2!, true)).toBe(true);

    const scan3 = guard.beginConfirmScan();
    expect(scan3?.unknownTitles).toEqual([]);
    expect(guard.completeConfirmScan(scan3!, true)).toBe(true);
  });

  it("ignores beginCreate and finishUnknown after auth session reset so guard cannot stay permanently blocked", () => {
    const guard = acquireNotesCreateGuard(makeScope({ channelId: "ch-after-expired" }));
    notifyAuthSessionEnded("expired");

    const token = guard.beginCreate("期限切れ後の作成");
    guard.finishUnknown(token);

    expect(guard.getSnapshot().pendingCount).toBe(0);
    expect(guard.getSnapshot().needsFullPageConfirm).toBe(false);
    expect(guard.isBlocked()).toBe(false);
  });
});
