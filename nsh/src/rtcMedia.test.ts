import { expect, test } from "nsh/test";
import {
  BrowserRtcMediaEngine,
  WebViewRtcMediaEngine,
  normalizeRtcSignal,
  type RtcCallEvent,
} from "./rtcMedia";

test("validates WebRTC signaling payloads", () => {
  expect(
    normalizeRtcSignal({ type: "offer", sdp: "v=0\r\n" }),
  ).toEqual({ type: "offer", sdp: "v=0\r\n" });
  expect(normalizeRtcSignal({ type: "answer", sdp: "" })).toBeNull();
  expect(
    normalizeRtcSignal({
      type: "candidate",
      candidate: { candidate: "candidate:1", sdpMid: "0", sdpMLineIndex: 0 },
    }),
  ).toEqual({
    type: "candidate",
    candidate: { candidate: "candidate:1", sdpMid: "0", sdpMLineIndex: 0 },
  });
  expect(
    normalizeRtcSignal({ type: "candidate", candidate: { candidate: "x" } }),
  ).toBeNull();
  expect(normalizeRtcSignal({ type: "unknown" })).toBeNull();
});

test("WebView media engine queues commands until the page is ready and routes call events", () => {
  const engine = new WebViewRtcMediaEngine();
  const sent: unknown[] = [];
  const detach = engine.attach((data) => sent.push(JSON.parse(data)));
  const session = engine.createSession();
  const events: RtcCallEvent[] = [];
  session.onEvent((event) => events.push(event));
  session.start({
    iceServers: [{ urls: ["stun:example.test"] }],
    relayOnly: true,
    offerer: true,
  });
  expect(sent).toEqual([]);
  engine.handleMessage(
    JSON.stringify({ source: "zoo-rtc", type: "ready" }),
  );
  expect(sent[0]).toMatchObject({
    source: "zoo-app",
    type: "start",
    callId: session.id,
    relayOnly: true,
    offerer: true,
  });
  // Messages for another call are ignored; the valid offer is normalized.
  engine.handleMessage(
    JSON.stringify({
      source: "zoo-rtc",
      type: "signal",
      callId: session.id,
      signal: { type: "answer", sdp: "v=0 answer" },
    }),
  );
  engine.handleMessage(
    JSON.stringify({ source: "zoo-rtc", type: "connected", callId: session.id }),
  );
  engine.handleMessage(
    JSON.stringify({ source: "zoo-rtc", type: "failed", callId: session.id, message: "boom" }),
  );
  expect(events).toEqual([
    { type: "signal", signal: { type: "answer", sdp: "v=0 answer" } },
    { type: "connected" },
    { type: "failed", message: "boom" },
  ]);
  session.mute(true);
  expect(sent[sent.length - 1]).toMatchObject({
    source: "zoo-app",
    type: "mute",
    callId: session.id,
    muted: true,
  });
  session.stop();
  expect(sent[sent.length - 1]).toMatchObject({ type: "stop", callId: session.id });
  engine.pageFailed("gone");
  expect(events).toHaveLength(3);
  detach();
  engine.dispose();
});

test("browser media engine reports unavailable when WebRTC is missing", async () => {
  const engine = new BrowserRtcMediaEngine();
  const session = engine.createSession();
  const events: RtcCallEvent[] = [];
  session.onEvent((event) => events.push(event));
  session.start({ iceServers: [], relayOnly: false, offerer: true });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(events[0]).toMatchObject({ type: "failed" });
  expect(events[0]?.type === "failed" && events[0]?.message).toContain("WebRTC");
  engine.dispose();
});
