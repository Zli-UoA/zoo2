import { expect, it, vi } from "vite-plus/test";
import { AudioCallMedia } from "../lib/call/audio-media";

it("keeps channel rooms open and retires a peer after SFU handoff", async () => {
  const context = new AudioContext();
  const stream = context.createMediaStreamDestination().stream;
  const pc = new RTCPeerConnection();
  const constructor = vi.spyOn(window, "RTCPeerConnection").mockImplementation(function () {
    return pc;
  });
  const events = vi.fn();
  const driver = new AudioCallMedia("a", [], events, async () => stream, false, undefined, {
    keepRoomOpen: true,
  });
  try {
    await driver.start();
    await driver.event("room_state", { participants: [{ session_id: "b" }] });
    for (const signal of [null, "bad", [], { type: "offer", sdp: 123 }])
      await driver.event("signal", { from_session_id: "b", signal });
    const addIce = vi.spyOn(pc, "addIceCandidate").mockResolvedValue(undefined);
    vi.spyOn(pc, "remoteDescription", "get").mockReturnValue({
      type: "answer",
    } as RTCSessionDescription);
    await driver.event("signal", {
      from_session_id: "b",
      signal: { type: "candidate", candidate: { candidate: "candidate:incomplete" } },
    });
    expect(addIce).not.toHaveBeenCalled();
    const candidate = { candidate: "candidate:valid", sdpMLineIndex: 0 };
    await driver.event("signal", {
      from_session_id: "b",
      signal: { type: "candidate", candidate },
    });
    expect(addIce).toHaveBeenCalledWith(candidate);
    expect(events).not.toHaveBeenCalledWith("failed");
    expect(driver.setPeerPlayback("b", false)).toBe(true);
    expect(pc.signalingState).not.toBe("closed");
    driver.retirePeer("b");
    expect(pc.signalingState).toBe("closed");
    await driver.event("participant_left", { session_id: "b" });
    expect(events).not.toHaveBeenCalledWith("ended");
    expect(stream.getAudioTracks()[0].readyState).toBe("live");
  } finally {
    driver.close();
    constructor.mockRestore();
    await context.close();
  }
});
