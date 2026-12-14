import { describe, expect, it, vi } from "vite-plus/test";

import {
  candidateForOtherGeneration,
  ICE_DISCONNECT_GRACE_MS,
  ICE_MAX_BACKOFF_MS,
  ICE_RESTART_TIMEOUT_MS,
  IceRecovery,
  type IceRecoveryTimers,
  sameDtlsSession,
} from "./ice-recovery";

class FakePc extends EventTarget {
  iceConnectionState: RTCIceConnectionState = "connected";
  signalingState: RTCSignalingState = "stable";
  remoteDescription: { sdp: string } | null = null;
  set(state: RTCIceConnectionState) {
    this.iceConnectionState = state;
    this.dispatchEvent(new Event("iceconnectionstatechange"));
  }
}

/** Manual clock: `advance` runs due timers in order. */
function clock() {
  let now = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const api: IceRecoveryTimers = {
    set: (fn, ms) => {
      const id = ++seq;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clear: (id) => void timers.delete(id as number),
  };
  const advance = async (ms: number) => {
    const end = now + ms;
    for (;;) {
      const due = [...timers.entries()]
        .filter(([, t]) => t.at <= end)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].fn();
      // Let the attempt's awaits settle.
      for (let i = 0; i < 10; i++) await Promise.resolve();
    }
    now = end;
  };
  return { api, advance, pending: () => timers.size };
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

function setup(
  offerer: boolean,
  extra: Partial<ConstructorParameters<typeof IceRecovery>[0]> = {},
) {
  const pc = new FakePc();
  const c = clock();
  const calls: string[] = [];
  const recovery = new IceRecovery({
    pc: pc as unknown as RTCPeerConnection,
    offerer,
    timers: c.api,
    restart: vi.fn(async () => {
      calls.push("restart");
      return true;
    }),
    rebuild: vi.fn(async () => {
      calls.push("rebuild");
    }),
    request: vi.fn(async () => {
      calls.push("request");
    }),
    ...extra,
  });
  return { pc, c, calls, recovery };
}

describe("IceRecovery", () => {
  it("waits out a short disconnection without offering", async () => {
    const { pc, c, calls } = setup(true);
    pc.set("disconnected");
    await c.advance(ICE_DISCONNECT_GRACE_MS - 1);
    pc.set("connected");
    await c.advance(ICE_RESTART_TIMEOUT_MS * 4);
    expect(calls).toEqual([]);
    expect(c.pending()).toBe(0);
  });

  it("restarts ICE after the grace, again on timeout, then rebuilds the connection", async () => {
    const { pc, c, calls, recovery } = setup(true);
    pc.set("disconnected");
    await c.advance(ICE_DISCONNECT_GRACE_MS);
    expect(calls).toEqual(["restart"]);
    await c.advance(ICE_RESTART_TIMEOUT_MS);
    expect(calls).toEqual(["restart", "restart"]);
    await c.advance(ICE_RESTART_TIMEOUT_MS);
    expect(calls).toEqual(["restart", "restart", "rebuild"]);
    // The rebuilt connection has its own recovery; this one is done.
    expect(recovery.attemptCount).toBe(3);
    expect(c.pending()).toBe(0);
  });

  it("restarts at once on failed and forgets the failures once connected again", async () => {
    const { pc, c, calls } = setup(true);
    pc.set("failed");
    await settle();
    expect(calls).toEqual(["restart"]);
    pc.set("connected");
    expect(c.pending()).toBe(0);
    pc.set("failed");
    await settle();
    await c.advance(ICE_RESTART_TIMEOUT_MS);
    // Two restarts again, not a rebuild: the earlier restart worked.
    expect(calls).toEqual(["restart", "restart", "restart"]);
  });

  it("never runs two attempts at once, so a restart cannot race another offer", async () => {
    let release: (ok: boolean) => void = () => {};
    const restart = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          release = resolve;
        }),
    );
    const { pc, c, recovery } = setup(true, { restart });
    pc.set("failed");
    await settle();
    // State flaps and the answerer asks too, while the restart offer is still being made.
    pc.set("disconnected");
    pc.set("failed");
    recovery.requested();
    await c.advance(ICE_DISCONNECT_GRACE_MS * 2);
    expect(restart).toHaveBeenCalledTimes(1);
    release(true);
    await settle();
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it("rebuilds instead of restarting while an earlier offer is unanswered", async () => {
    const { pc, calls } = setup(true);
    pc.signalingState = "have-local-offer";
    pc.set("failed");
    await settle();
    expect(calls).toEqual(["rebuild"]);
  });

  it("keeps restarting ICE, never rebuilding, for a peer that cannot take a new connection (iOS)", async () => {
    const { pc, c, calls } = setup(true, { canRebuild: () => false });
    pc.set("failed");
    await settle();
    await c.advance(ICE_RESTART_TIMEOUT_MS * 3);
    expect(calls).toEqual(["restart", "restart", "restart", "restart"]);
    // Even with an unanswered offer: the restart rolls it back instead.
    pc.signalingState = "have-local-offer";
    await c.advance(ICE_MAX_BACKOFF_MS);
    expect(calls.at(-1)).toBe("restart");
    expect(calls).not.toContain("rebuild");
  });

  it("rebuilds when the restart offer could not be sent", async () => {
    const { pc, c, calls } = setup(true, {
      restart: async () => {
        calls.push("restart");
        return false;
      },
    });
    pc.set("failed");
    await settle();
    await c.advance(ICE_RESTART_TIMEOUT_MS);
    expect(calls).toEqual(["restart", "rebuild"]);
  });

  it("answerer asks the offerer instead of offering, with a growing wait", async () => {
    const { pc, c, calls } = setup(false);
    pc.set("failed");
    await settle();
    expect(calls).toEqual(["request"]);
    await c.advance(ICE_RESTART_TIMEOUT_MS * 3);
    expect(calls).toEqual(["request", "request", "request", "request"]);
    // Past the restarts, the wait doubles up to the cap.
    await c.advance(ICE_RESTART_TIMEOUT_MS * 2);
    expect(calls).toHaveLength(5);
    await c.advance(ICE_MAX_BACKOFF_MS);
    expect(calls).toHaveLength(6);
    await c.advance(ICE_MAX_BACKOFF_MS - 1);
    expect(calls).toHaveLength(6);
  });

  it("the offerer restarts when the answerer asks, even if it still looks connected", async () => {
    const { calls, recovery } = setup(true);
    recovery.requested();
    await settle();
    expect(calls).toEqual(["restart"]);
  });

  it("a request during the grace starts the restart at once", async () => {
    const { pc, c, calls, recovery } = setup(true);
    pc.set("disconnected");
    await c.advance(ICE_DISCONNECT_GRACE_MS / 2);
    recovery.requested();
    await settle();
    expect(calls).toEqual(["restart"]);
  });

  it("a request while a restart waits for its answer joins it instead of rebuilding early", async () => {
    const { pc, c, calls, recovery } = setup(true);
    pc.set("failed");
    await settle();
    expect(calls).toEqual(["restart"]);
    // Both ends saw the drop: the far side's request arrives before the restart's answer.
    pc.signalingState = "have-local-offer";
    recovery.requested();
    recovery.requested();
    await settle();
    expect(calls).toEqual(["restart"]);
    // The answer arrives and the connection comes back within the wait.
    pc.signalingState = "stable";
    pc.set("connected");
    await c.advance(ICE_RESTART_TIMEOUT_MS * 2);
    expect(calls).toEqual(["restart"]);
    // A later request (a new drop on the far side) is answered again.
    recovery.requested();
    await settle();
    expect(calls).toEqual(["restart", "restart"]);
  });

  it("gives up after maxAttempts", async () => {
    const giveUp = vi.fn();
    const { pc, c, calls } = setup(false, { maxAttempts: 2, giveUp });
    pc.set("failed");
    await settle();
    await c.advance(ICE_RESTART_TIMEOUT_MS * 2);
    expect(calls).toEqual(["request", "request"]);
    expect(giveUp).toHaveBeenCalledTimes(1);
    expect(c.pending()).toBe(0);
  });

  it("a rebuilt connection is checked later even if it never reaches failed", async () => {
    const { calls, c, pc } = setup(true, { attemptsSoFar: 3 });
    pc.iceConnectionState = "new";
    pc.signalingState = "have-local-offer";
    await c.advance(ICE_RESTART_TIMEOUT_MS);
    expect(calls).toEqual(["rebuild"]);
  });

  it("stops on dispose and on a closed connection", async () => {
    const { pc, c, calls, recovery } = setup(true);
    pc.set("disconnected");
    recovery.dispose();
    await c.advance(ICE_DISCONNECT_GRACE_MS * 2);
    expect(calls).toEqual([]);

    const other = setup(true);
    other.pc.signalingState = "closed";
    other.pc.set("failed");
    await settle();
    expect(other.calls).toEqual([]);
  });
});

describe("candidateForOtherGeneration", () => {
  const pc = (sdp: string | null) =>
    ({ remoteDescription: sdp === null ? null : { sdp } }) as unknown as RTCPeerConnection;
  it("holds a candidate whose ufrag is not the remote description's", () => {
    const remote = pc("v=0\r\na=ice-ufrag:old1\r\n");
    expect(candidateForOtherGeneration(remote, { candidate: "c", usernameFragment: "new2" })).toBe(
      true,
    );
    expect(candidateForOtherGeneration(remote, { candidate: "c", usernameFragment: "old1" })).toBe(
      false,
    );
    // Without a ufrag on the candidate there is nothing to compare.
    expect(candidateForOtherGeneration(remote, { candidate: "c" })).toBe(false);
    expect(candidateForOtherGeneration(pc(null), { candidate: "c", usernameFragment: "x" })).toBe(
      false,
    );
  });
});

describe("sameDtlsSession", () => {
  const pc = (sdp: string | null) =>
    ({ remoteDescription: sdp === null ? null : { sdp } }) as unknown as RTCPeerConnection;
  const sdp = (fp: string, ufrag: string) =>
    `v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=ice-ufrag:${ufrag}\r\na=fingerprint:sha-256 ${fp}\r\n`;

  it("matches an ICE restart on the same connection (new ufrag, same certificate)", () => {
    expect(sameDtlsSession(pc(sdp("AA:BB", "u1")), sdp("aa:bb", "u2"))).toBe(true);
  });

  it("tells a new connection (another certificate) apart", () => {
    expect(sameDtlsSession(pc(sdp("AA:BB", "u1")), sdp("CC:DD", "u2"))).toBe(false);
  });

  it("is false without a remote description or fingerprints", () => {
    expect(sameDtlsSession(pc(null), sdp("AA:BB", "u1"))).toBe(false);
    expect(sameDtlsSession(pc("v=0\r\n"), "v=0\r\n")).toBe(false);
  });
});
