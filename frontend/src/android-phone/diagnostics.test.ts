import { describe, expect, it, vi } from "vite-plus/test";
import type { PeerStatsSample } from "../lib/call/call-diagnostics";
import { callStatsCache } from "../lib/call/stats-cache";
import { collectPeerStats, iceServerKinds } from "./diagnostics";

function fakePc(report: Record<string, unknown>[], state = "connected") {
  return {
    connectionState: state,
    iceConnectionState: state,
    getStats: async () => report,
  } as unknown as RTCPeerConnection;
}

const report = (bytesReceived: number, bytesSent: number) => [
  { id: "t", type: "transport", selectedCandidatePairId: "p" },
  {
    id: "p",
    type: "candidate-pair",
    currentRoundTripTime: 0.182,
    localCandidateId: "l",
    remoteCandidateId: "r",
  },
  // 統計には IP が入るが、集計の結果には入れない。
  { id: "l", type: "local-candidate", candidateType: "srflx", address: "192.0.2.10" },
  { id: "r", type: "remote-candidate", candidateType: "relay", address: "198.51.100.7" },
  {
    id: "in",
    type: "inbound-rtp",
    kind: "audio",
    packetsReceived: 988,
    packetsLost: 12,
    jitter: 0.0094,
    bytesReceived,
  },
  { id: "out", type: "outbound-rtp", kind: "audio", bytesSent },
];

describe("collectPeerStats", () => {
  it("summarizes like Web and computes kbps from the previous sample", async () => {
    const previous = new Map<string, PeerStatsSample>();
    const first = await collectPeerStats([["b", fakePc(report(0, 0))]], previous, 1_000);
    expect(first[0]).toMatchObject({
      session_id: "b",
      connection_state: "connected",
      candidate_type: "relay",
      rtt_ms: 182,
      loss_ratio: 0.012,
      inbound_kbps: null,
    });
    expect(first[0].jitter_ms).toBeCloseTo(9.4);
    const second = await collectPeerStats([["b", fakePc(report(8_000, 7_500))]], previous, 3_000);
    expect(second[0].inbound_kbps).toBe(32);
    expect(second[0].outbound_kbps).toBe(30);
    expect(JSON.stringify(second)).not.toMatch(/192\.0\.2|198\.51\.100/);
  });

  it("dates a shared snapshot by when it was read, not by how long it waited", async () => {
    let perf = 2_000;
    const spy = vi.spyOn(performance, "now").mockImplementation(() => perf);
    try {
      let resolve!: (r: unknown) => void;
      const pc = {
        connectionState: "connected",
        iceConnectionState: "connected",
        getStats: () => new Promise((r) => (resolve = r)),
      } as unknown as RTCPeerConnection;
      const previous = new Map<string, PeerStatsSample>([
        ["b", { at: 1_000, bytesReceived: 0, bytesSent: 0 }],
      ]);
      // The send quality starts the read at 2.0 s; the diagnostics join at 2.1 s (wall clock 3.1 s)
      const quality = callStatsCache.read(pc);
      perf = 2_100;
      const stats = collectPeerStats([["b", pc]], previous, 3_100);
      // The read ends at 2.6 s
      perf = 2_600;
      resolve(report(8_000, 0));
      await quality;
      const [b] = await stats;
      // Read at wall clock 3.0 s: 8,000 bytes over 2 seconds
      expect(b.inbound_kbps).toBe(32);
    } finally {
      spy.mockRestore();
    }
  });

  it("drops samples of peers that are gone and survives getStats failures", async () => {
    const previous = new Map<string, PeerStatsSample>([
      ["gone", { at: 0, bytesReceived: 0, bytesSent: 0 }],
    ]);
    const broken = {
      connectionState: "failed",
      iceConnectionState: "failed",
      getStats: async () => {
        throw new Error("closed");
      },
    } as unknown as RTCPeerConnection;
    const stats = await collectPeerStats([["b", broken]], previous, 1_000);
    expect(previous.has("gone")).toBe(false);
    expect(stats).toEqual([
      {
        session_id: "b",
        connection_state: "failed",
        ice_state: "failed",
        candidate_type: null,
        rtt_ms: null,
        loss_ratio: null,
        outbound_loss_ratio: null,
        jitter_ms: null,
        inbound_kbps: null,
        outbound_kbps: null,
      },
    ]);
  });
});

describe("iceServerKinds", () => {
  it("returns kinds only, in a fixed order, without URLs", () => {
    expect(
      iceServerKinds([
        { urls: "turns:turn.example:443?transport=tcp", username: "u", credential: "c" },
        { urls: ["stun:stun.example:3478", "turn:turn.example:3478?transport=udp"] },
        { urls: "https://not-ice.example" },
      ]),
    ).toEqual(["stun", "turn", "turns"]);
    expect(iceServerKinds([])).toEqual([]);
  });
});
