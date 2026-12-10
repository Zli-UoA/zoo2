import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vite-plus/test";

import type { CallDiagnostics, PeerDiagnostics } from "../../lib/call/call-diagnostics";
import { LocaleProvider } from "../i18n/LocaleProvider";
import { CallStatusPanel } from "./CallStatusPanel";

const peer = (over: Partial<PeerDiagnostics>): PeerDiagnostics => ({
  sessionId: "s",
  userId: "u",
  connectionState: "connected",
  iceConnectionState: "connected",
  rttMs: 40,
  lossRatio: 0,
  jitterMs: 5,
  inboundKbps: 30,
  outboundKbps: 300,
  candidateType: "host",
  sample: { at: 0, bytesReceived: 0, bytesSent: 0 },
  ...over,
});

const diagnostics: CallDiagnostics = {
  collectedAt: 0,
  connectionState: "connected",
  isMuted: false,
  micTrackState: "live",
  micLabel: null,
  sseConnected: true,
  lastHeartbeatOkAt: null,
  heartbeatFailures: 0,
  iceServerKinds: [],
  peers: [
    peer({
      sessionId: "a",
      userId: "alice",
      sending: {
        audioCapBps: 16384,
        video: [
          {
            slot: "camera",
            level: "audio",
            reasons: ["link"],
            pausedByReceiver: false,
            width: null,
            height: null,
            fps: null,
            limitation: null,
          },
          {
            slot: "screen",
            level: "medium",
            reasons: ["link", "crowd"],
            pausedByReceiver: false,
            width: 1280,
            height: 720,
            fps: 5,
            limitation: null,
          },
        ],
      },
    }),
    peer({
      sessionId: "b",
      userId: "bob",
      sending: {
        audioCapBps: null,
        video: [
          {
            slot: "camera",
            level: "high",
            reasons: [],
            pausedByReceiver: false,
            width: 640,
            height: 360,
            fps: 15,
            limitation: "bandwidth",
          },
          {
            slot: "screen",
            level: "high",
            reasons: [],
            pausedByReceiver: true,
            width: null,
            height: null,
            fps: null,
            limitation: null,
          },
        ],
      },
    }),
  ],
};

vi.mock("../../lib/call/call-context", () => ({
  useCall: () => ({
    getCallDiagnostics: async () => diagnostics,
    participants: [
      { user_id: "alice", display_name: "Alice" },
      { user_id: "bob", display_name: "Bob" },
    ],
  }),
}));

it("相手ごとに、送信をどれだけ・なぜ下げているかを出す", async () => {
  render(
    <LocaleProvider>
      <CallStatusPanel />
    </LocaleProvider>,
  );
  // 音声の保護: 映像を止め、Opus に上限をかけている
  expect(await screen.findByText("16 kbps に制限（音声を優先）")).toBeDefined();
  expect(screen.getByText("音声を優先して止めています（回線）")).toBeDefined();
  // 回線と人数で、画面共有の画質を下げている
  expect(screen.getByText("1280×720 · 5 fps")).toBeDefined();
  expect(screen.getByText("画質を下げています（回線・人数）")).toBeDefined();
  // アプリは下げていないが、ブラウザーが帯域に合わせて調整している
  expect(screen.getByText("640×360 · 15 fps")).toBeDefined();
  expect(screen.getByText("ブラウザーが画質を調整しています（帯域）")).toBeDefined();
  expect(screen.getByText("相手が表示していないため止めています")).toBeDefined();
  expect(screen.getByText("下げていません")).toBeDefined();
});
