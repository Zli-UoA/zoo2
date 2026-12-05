import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  getAuthSessionGeneration,
  notifyAuthSessionEnded,
  notifyAuthSessionLogoutBlocked,
  notifyAuthSessionReauthorizationStarted,
} from "./auth";
import {
  beginNotesCreateAttempt,
  getNotesCreateGuardState,
  isNotesCreateBlocked,
  isNotesCreatePending,
  resetNotesCreateBlockedForTests,
  setNotesCreateBlocked,
  settleNotesCreateAttempt,
  subscribeNotesCreateBlocked,
} from "./notesCreateGuard";

beforeEach(() => {
  resetNotesCreateBlockedForTests();
});

afterEach(() => {
  resetNotesCreateBlockedForTests();
  vi.restoreAllMocks();
});

describe("notes create guard", () => {
  it("keeps only the unconfirmed account and channel scope", () => {
    setNotesCreateBlocked("alice", "channel-1", true, getAuthSessionGeneration());
    expect(isNotesCreateBlocked("alice", "channel-1")).toBe(true);
    expect(isNotesCreateBlocked("alice", "channel-2")).toBe(false);
    expect(isNotesCreateBlocked("bob", "channel-1")).toBe(false);

    setNotesCreateBlocked("alice", "channel-1", false, getAuthSessionGeneration());
    expect(isNotesCreateBlocked("alice", "channel-1")).toBe(false);
  });

  it("notifies subscribers only when the duty changes", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeNotesCreateBlocked(listener);
    const generation = getAuthSessionGeneration();

    setNotesCreateBlocked("alice", "channel-1", true, generation);
    expect(listener).toHaveBeenCalledTimes(1);

    // 未確認スコープだけを保持し、同じ true の再通知では購読者を動かさない。
    setNotesCreateBlocked("alice", "channel-1", true, generation);
    expect(listener).toHaveBeenCalledTimes(1);

    setNotesCreateBlocked("alice", "channel-1", false, generation);
    expect(listener).toHaveBeenCalledTimes(2);
    setNotesCreateBlocked("alice", "channel-1", false, generation);
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
  });

  it("clears the duty when the auth session ends", () => {
    setNotesCreateBlocked("alice", "channel-1", true, getAuthSessionGeneration());
    expect(isNotesCreateBlocked("alice", "channel-1")).toBe(true);

    notifyAuthSessionEnded("reset");
    expect(isNotesCreateBlocked("alice", "channel-1")).toBe(false);
  });

  it("keeps the duty through reauthorization and a blocked logout", () => {
    const generation = getAuthSessionGeneration();
    setNotesCreateBlocked("alice", "channel-1", true, generation);

    notifyAuthSessionReauthorizationStarted();
    notifyAuthSessionLogoutBlocked();
    expect(isNotesCreateBlocked("alice", "channel-1")).toBe(true);

    // 認証セッションが続く間は、開始時と同じ世代の画面が義務を解除できる。
    setNotesCreateBlocked("alice", "channel-1", false, generation);
    expect(isNotesCreateBlocked("alice", "channel-1")).toBe(false);
  });

  it("does not let an ended session clear a new session's duty", () => {
    const oldGeneration = getAuthSessionGeneration();
    setNotesCreateBlocked("alice", "channel-1", true, oldGeneration);

    notifyAuthSessionEnded("logout");
    const newGeneration = getAuthSessionGeneration();
    expect(newGeneration).not.toBe(oldGeneration);
    setNotesCreateBlocked("alice", "channel-1", true, newGeneration);

    // 旧セッションの子が遅れて解除を通知しても、新セッションの義務は残る。
    setNotesCreateBlocked("alice", "channel-1", false, oldGeneration);
    expect(isNotesCreateBlocked("alice", "channel-1")).toBe(true);

    setNotesCreateBlocked("alice", "channel-1", false, newGeneration);
    expect(isNotesCreateBlocked("alice", "channel-1")).toBe(false);
  });

  it("does not let an ended session revive its old duty in a new session", () => {
    const oldGeneration = getAuthSessionGeneration();
    setNotesCreateBlocked("alice", "channel-1", true, oldGeneration);

    notifyAuthSessionEnded("reset");
    setNotesCreateBlocked("alice", "channel-1", true, oldGeneration);
    expect(isNotesCreateBlocked("alice", "channel-1")).toBe(false);
  });
});

describe("notes create pending ownership", () => {
  it("treats a pending POST as a create guard without a confirmation duty", () => {
    const generation = getAuthSessionGeneration();
    const attempt = beginNotesCreateAttempt("alice", "channel-1", generation);

    expect(attempt).not.toBeNull();
    expect(isNotesCreatePending("alice", "channel-1")).toBe(true);
    expect(isNotesCreateBlocked("alice", "channel-1")).toBe(true);
    expect(getNotesCreateGuardState("alice", "channel-1")).toEqual({
      blocked: false,
      pending: true,
      verificationRevision: 0,
    });

    // 確定した成功・失敗は確認義務を作らない。POST の所有権だけを外す。
    settleNotesCreateAttempt(attempt!, "applied");
    expect(isNotesCreatePending("alice", "channel-1")).toBe(false);
    expect(isNotesCreateBlocked("alice", "channel-1")).toBe(false);
    expect(getNotesCreateGuardState("alice", "channel-1").verificationRevision).toBe(0);
  });

  it("requires a newly started all-pages check after an unconfirmed settle", () => {
    const generation = getAuthSessionGeneration();
    const attempt = beginNotesCreateAttempt("alice", "channel-1", generation);
    settleNotesCreateAttempt(attempt!, "needsVerification");

    expect(isNotesCreatePending("alice", "channel-1")).toBe(false);
    expect(isNotesCreateBlocked("alice", "channel-1")).toBe(true);
    expect(getNotesCreateGuardState("alice", "channel-1").verificationRevision).toBe(1);

    // POST 完了より前に始まった確認（revision 0）では解除できない。
    setNotesCreateBlocked("alice", "channel-1", false, generation, 0);
    expect(isNotesCreateBlocked("alice", "channel-1")).toBe(true);

    // 完了後に始まった確認の revision だけが解除できる。
    setNotesCreateBlocked("alice", "channel-1", false, generation, 1);
    expect(isNotesCreateBlocked("alice", "channel-1")).toBe(false);
  });

  it("does not let a duty clear while another attempt is still pending", () => {
    const generation = getAuthSessionGeneration();
    const unconfirmed = beginNotesCreateAttempt("alice", "channel-1", generation);
    settleNotesCreateAttempt(unconfirmed!, "needsVerification");
    const newer = beginNotesCreateAttempt("alice", "channel-1", generation);

    setNotesCreateBlocked("alice", "channel-1", false, generation, 1);
    expect(isNotesCreateBlocked("alice", "channel-1")).toBe(true);

    settleNotesCreateAttempt(newer!, "applied");
    expect(isNotesCreatePending("alice", "channel-1")).toBe(false);
    // 古い未確認の義務は、新しい POST の確定成功では消えない。
    expect(isNotesCreateBlocked("alice", "channel-1")).toBe(true);
  });

  it("does not let an older attempt settle or clear a newer pending attempt", () => {
    const generation = getAuthSessionGeneration();
    const older = beginNotesCreateAttempt("alice", "channel-1", generation);
    const newer = beginNotesCreateAttempt("alice", "channel-1", generation);

    settleNotesCreateAttempt(older!, "applied");
    expect(isNotesCreatePending("alice", "channel-1")).toBe(true);
    expect(isNotesCreateBlocked("alice", "channel-1")).toBe(true);

    // 同じ token の二重 finally も、新しい pending を消さない。
    settleNotesCreateAttempt(older!, "needsVerification");
    expect(isNotesCreatePending("alice", "channel-1")).toBe(true);
    expect(getNotesCreateGuardState("alice", "channel-1").blocked).toBe(false);

    settleNotesCreateAttempt(newer!, "applied");
    expect(isNotesCreatePending("alice", "channel-1")).toBe(false);
  });

  it("does not create a duty for a definitive failure", () => {
    const generation = getAuthSessionGeneration();
    const attempt = beginNotesCreateAttempt("alice", "channel-1", generation);
    settleNotesCreateAttempt(attempt!, "failed");

    expect(isNotesCreatePending("alice", "channel-1")).toBe(false);
    expect(isNotesCreateBlocked("alice", "channel-1")).toBe(false);
    expect(getNotesCreateGuardState("alice", "channel-1").verificationRevision).toBe(0);
  });

  it("keeps attempts scoped by account and channel", () => {
    const generation = getAuthSessionGeneration();
    const alice = beginNotesCreateAttempt("alice", "channel-1", generation);
    const bob = beginNotesCreateAttempt("bob", "channel-1", generation);
    const otherChannel = beginNotesCreateAttempt("alice", "channel-2", generation);

    settleNotesCreateAttempt(alice!, "needsVerification");
    expect(isNotesCreateBlocked("alice", "channel-1")).toBe(true);
    expect(isNotesCreateBlocked("bob", "channel-1")).toBe(true);
    expect(isNotesCreatePending("alice", "channel-2")).toBe(true);

    setNotesCreateBlocked("alice", "channel-1", false, generation, 1);
    expect(isNotesCreateBlocked("alice", "channel-1")).toBe(false);
    expect(isNotesCreateBlocked("bob", "channel-1")).toBe(true);
    expect(isNotesCreateBlocked("alice", "channel-2")).toBe(true);

    settleNotesCreateAttempt(bob!, "failed");
    settleNotesCreateAttempt(otherChannel!, "failed");
  });

  it("does not let an ended session settle a new session's attempt", () => {
    const oldGeneration = getAuthSessionGeneration();
    const oldAttempt = beginNotesCreateAttempt("alice", "channel-1", oldGeneration);

    notifyAuthSessionEnded("reset");
    expect(isNotesCreatePending("alice", "channel-1")).toBe(false);

    const newGeneration = getAuthSessionGeneration();
    const newAttempt = beginNotesCreateAttempt("alice", "channel-1", newGeneration);
    settleNotesCreateAttempt(oldAttempt!, "needsVerification");

    // 終了したセッションの POST は、新しいセッションへ義務を復活させない。
    expect(getNotesCreateGuardState("alice", "channel-1").blocked).toBe(false);
    expect(isNotesCreatePending("alice", "channel-1")).toBe(true);

    settleNotesCreateAttempt(newAttempt!, "applied");
    expect(isNotesCreateBlocked("alice", "channel-1")).toBe(false);
  });
});
