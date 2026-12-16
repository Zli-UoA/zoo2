import { selectedPairId } from "./candidate-pair";
/**
 * 通話の通信状況 (RTCStatsReport) の集計と整形。
 */
import type { QualityLevel as SendLevel, SendReason } from "./media-quality";
import type { VideoSlot } from "./rtc-video";

export interface PeerStatsSample {
  /** 計測時刻 (ms) */
  at: number;
  bytesReceived: number;
  bytesSent: number;
  /**
   * 集計した統計の取得の識別子（stats-cache.ts の `StatsSnapshot.id`）と、そのときの速度。同じ取得を
   * もう一度集計するとき（通信状況をすぐ取り直したときなど）は差分が 0 になるので、前の速度をそのまま使う。
   * 統計そのものは持たない（退出した相手の統計をメモリに残さない）。
   */
  sourceId?: number;
  inboundKbps?: number | null;
  outboundKbps?: number | null;
}

export interface PeerDiagnostics {
  sessionId: string;
  userId: string;
  connectionState: string;
  iceConnectionState: string;
  /** 往復遅延 (ms)。取得できなければ null */
  rttMs: number | null;
  /** 相手が直近に報告した音声の送信パケットロス率 (0-1) */
  outboundLossRatio: number | null;
  /** 受信パケットロス率 (0-1) */
  lossRatio: number | null;
  /** 受信ジッタ (ms) */
  jitterMs: number | null;
  /** 受信/送信ビットレート (kbps)。前回サンプルが無ければ null */
  inboundKbps: number | null;
  outboundKbps: number | null;
  /** 選択された経路: host / srflx / prflx / relay */
  candidateType: string | null;
  sample: PeerStatsSample;
  /** この相手への送信を下げているか。SFU では回線ごとの調整がないので、映像の実際の値だけ。 */
  sending?: SendDiagnostics;
}

/** 送っている映像1本の、実際の値（outbound-rtp）。 */
export interface OutboundVideo {
  mid: string | null;
  trackId: string | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  /** ブラウザー自身が画質を下げている理由（qualityLimitationReason）。Chromium と Safari のみ。 */
  limitation: "bandwidth" | "cpu" | "other" | null;
}

export interface SentVideoDiagnostics extends Omit<OutboundVideo, "mid" | "trackId"> {
  /** カメラか画面か。SFU では分からないので null。 */
  slot: VideoSlot | null;
  /** 実際に送っている段階（回線・人数・CPU の上限、音声の保護を含む）。SFU では null。 */
  level: SendLevel | null;
  /** 段階を下げている理由。 */
  reasons: SendReason[];
  /** 相手（受信側）が止めるよう頼んだので、止めている（表示していない・受信の不調）。 */
  pausedByReceiver: boolean;
}

export interface SendDiagnostics {
  /** メッシュ（相手ごとに送信を調整する）か、SFU か。 */
  mode: "mesh" | "sfu";
  /** 音声の保護で Opus にかけている上限（bps）。かけていなければ null。 */
  audioCapBps: number | null;
  video: SentVideoDiagnostics[];
}

export interface CallDiagnostics {
  collectedAt: number;
  connectionState: string;
  isMuted: boolean;
  micTrackState: string | null;
  micLabel: string | null;
  sseConnected: boolean;
  lastHeartbeatOkAt: number | null;
  heartbeatFailures: number;
  iceServerKinds: ("stun" | "turn")[];
  peers: PeerDiagnostics[];
}

export function kindsOfIceServers(servers: RTCIceServer[]): ("stun" | "turn")[] {
  const kinds = new Set<"stun" | "turn">();
  for (const s of servers) {
    const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
    for (const u of urls) {
      if (/^turns?:/i.test(u)) kinds.add("turn");
      else if (/^stuns?:/i.test(u)) kinds.add("stun");
    }
  }
  return [...kinds];
}

function kbps(prevBytes: number, nowBytes: number, prevAt: number, nowAt: number): number | null {
  const dt = (nowAt - prevAt) / 1000;
  if (dt <= 0 || nowBytes < prevBytes) return null;
  return ((nowBytes - prevBytes) * 8) / 1000 / dt;
}

/** RTCStatsReport から主要な値を取り出す。 */
export function summarizeStats(
  report: Iterable<Record<string, unknown>>,
  at: number,
  prev?: PeerStatsSample,
  /** 統計の取得の識別子（`StatsSnapshot.id`）。同じ取得の再集計を見分ける。 */
  sourceId?: number,
): Pick<
  PeerDiagnostics,
  | "rttMs"
  | "lossRatio"
  | "outboundLossRatio"
  | "jitterMs"
  | "inboundKbps"
  | "outboundKbps"
  | "candidateType"
  | "sample"
> {
  const stats = [...report];
  const byId = new Map<string, Record<string, unknown>>();
  for (const s of stats) if (typeof s.id === "string") byId.set(s.id, s);

  let rttMs: number | null = null;
  let candidateType: string | null = null;
  let outboundLossRatio: number | null = null;
  let lossRatio: number | null = null;
  let jitterMs: number | null = null;
  let bytesReceived = 0;
  let bytesSent = 0;

  // 使用中の候補ペアだけを集計する (成功済みでも未使用のペアは対象外)
  const pairId = selectedPairId(stats);
  for (const s of stats) {
    if (s.type === "candidate-pair" && pairId !== null && s.id === pairId) {
      if (typeof s.currentRoundTripTime === "number") rttMs = s.currentRoundTripTime * 1000;
      const local = typeof s.localCandidateId === "string" ? byId.get(s.localCandidateId) : null;
      if (local && typeof local.candidateType === "string") candidateType = local.candidateType;
      const remote = typeof s.remoteCandidateId === "string" ? byId.get(s.remoteCandidateId) : null;
      if (remote?.candidateType === "relay") candidateType = "relay";
    } else if (s.type === "inbound-rtp" && s.kind === "audio") {
      const received = typeof s.packetsReceived === "number" ? s.packetsReceived : 0;
      const lost = typeof s.packetsLost === "number" ? Math.max(0, s.packetsLost) : 0;
      if (received + lost > 0) lossRatio = lost / (received + lost);
      if (typeof s.jitter === "number") jitterMs = s.jitter * 1000;
      if (typeof s.bytesReceived === "number") bytesReceived += s.bytesReceived;
    } else if (s.type === "outbound-rtp" && s.kind === "audio") {
      if (typeof s.bytesSent === "number") bytesSent += s.bytesSent;
    } else if (s.type === "remote-inbound-rtp") {
      if (s.kind === "audio" && typeof s.fractionLost === "number")
        outboundLossRatio = s.fractionLost;
      if (rttMs === null && typeof s.roundTripTime === "number") rttMs = s.roundTripTime * 1000;
    }
  }

  // 前回と同じ統計: 速度は前回のまま、前回の計測を次の差分の基準に残す
  if (prev && sourceId !== undefined && prev.sourceId === sourceId)
    return {
      rttMs,
      outboundLossRatio,
      lossRatio,
      jitterMs,
      inboundKbps: prev.inboundKbps ?? null,
      outboundKbps: prev.outboundKbps ?? null,
      candidateType,
      sample: prev,
    };
  const inboundKbps = prev ? kbps(prev.bytesReceived, bytesReceived, prev.at, at) : null;
  const outboundKbps = prev ? kbps(prev.bytesSent, bytesSent, prev.at, at) : null;
  const sample = { at, bytesReceived, bytesSent, sourceId, inboundKbps, outboundKbps };
  return {
    rttMs,
    outboundLossRatio,
    lossRatio,
    jitterMs,
    inboundKbps,
    outboundKbps,
    candidateType,
    sample,
  };
}

/** 送っている映像（outbound-rtp の video）の解像度・コマ数・ブラウザーの制限を取り出す。 */
export function summarizeOutboundVideo(items: Iterable<Record<string, unknown>>): OutboundVideo[] {
  const stats = [...items];
  const byId = new Map<string, Record<string, unknown>>();
  for (const s of stats) if (typeof s.id === "string") byId.set(s.id, s);
  const num = (v: unknown) => (typeof v === "number" ? v : null);
  const out: OutboundVideo[] = [];
  for (const s of stats) {
    if (s.type !== "outbound-rtp" || s.kind !== "video") continue;
    const source = typeof s.mediaSourceId === "string" ? byId.get(s.mediaSourceId) : undefined;
    const reason = s.qualityLimitationReason;
    out.push({
      mid: typeof s.mid === "string" ? s.mid : null,
      trackId: typeof source?.trackIdentifier === "string" ? source.trackIdentifier : null,
      width: num(s.frameWidth),
      height: num(s.frameHeight),
      fps: num(s.framesPerSecond),
      limitation:
        reason === "bandwidth" || reason === "cpu"
          ? reason
          : typeof reason === "string" && reason !== "none"
            ? "other"
            : null,
    });
  }
  return out;
}

/** 解像度とコマ数（例: `640×360 · 15 fps`）。分からなければ `-`。 */
export function formatVideoSize(v: Pick<OutboundVideo, "width" | "height" | "fps">): string {
  const parts = [
    v.width !== null && v.height !== null ? `${v.width}×${v.height}` : null,
    v.fps !== null ? `${Math.round(v.fps)} fps` : null,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : "-";
}

export type QualityLevel = "good" | "fair" | "poor" | "unknown";

/** RTT・ロス率から大まかな品質を判定する。 */
export function assessQuality(p: Pick<PeerDiagnostics, "rttMs" | "lossRatio">): QualityLevel {
  if (p.rttMs === null && p.lossRatio === null) return "unknown";
  const rtt = p.rttMs ?? 0;
  const loss = p.lossRatio ?? 0;
  if (rtt > 400 || loss > 0.1) return "poor";
  if (rtt > 150 || loss > 0.03) return "fair";
  return "good";
}

export function formatMs(v: number | null): string {
  return v === null ? "-" : `${Math.round(v)} ms`;
}
export function formatPercent(v: number | null): string {
  return v === null ? "-" : `${(v * 100).toFixed(1)}%`;
}
export function formatKbps(v: number | null): string {
  return v === null ? "-" : `${v.toFixed(0)} kbps`;
}
