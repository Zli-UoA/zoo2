import { summarizeStats, type PeerStatsSample } from "../lib/call/call-diagnostics";
import { callStatsCache } from "../lib/call/stats-cache";

/** Kotlin の通信状況（docs/android.md）に送る、相手ごとの値。IP・mDNS 名・URL・SDP は入れない。 */
export interface AndroidPeerStats {
  session_id: string;
  connection_state: string;
  ice_state: string;
  candidate_type: string | null;
  rtt_ms: number | null;
  loss_ratio: number | null;
  outbound_loss_ratio: number | null;
  jitter_ms: number | null;
  inbound_kbps: number | null;
  outbound_kbps: number | null;
}

/** ICE サーバーの種類（stun・turn・turns）。URL そのものは送らない。 */
export function iceServerKinds(servers: RTCIceServer[]): string[] {
  const kinds = new Set<string>();
  for (const server of servers) {
    for (const url of Array.isArray(server.urls) ? server.urls : [server.urls]) {
      const scheme = /^(stuns?|turns?):/i.exec(url)?.[1]?.toLowerCase();
      if (scheme) kinds.add(scheme === "stuns" ? "stun" : scheme);
    }
  }
  return ["stun", "turn", "turns"].filter((kind) => kinds.has(kind));
}

/** 相手ごとの統計を Web と同じ式で集計する。前回の値は `previous` に残し、kbps を差分で出す。 */
export async function collectPeerStats(
  peers: [string, RTCPeerConnection][],
  previous: Map<string, PeerStatsSample>,
  now = Date.now(),
): Promise<AndroidPeerStats[]> {
  // 壁時計の now と同じ時点の performance.now()。共有した統計の時刻を、待った時間を含めずに直す
  const perfNow = performance.now();
  const ids = new Set(peers.map(([id]) => id));
  for (const id of previous.keys()) if (!ids.has(id)) previous.delete(id);
  return Promise.all(
    peers.map(async ([id, pc]) => {
      let summary: ReturnType<typeof summarizeStats> | null = null;
      try {
        // 送信の調整と同じ時期に読むときは 1 回にまとめる（stats-cache.ts）。速度は読んだ時刻の差で
        // 求めるので、少し前に読んだ値なら、その時刻（壁時計）に直す
        const snapshot = await callStatsCache.read(pc);
        const at = snapshot.reused ? now - (perfNow - snapshot.at) : now;
        summary = summarizeStats(snapshot.items, at, previous.get(id), snapshot.id);
        previous.set(id, summary.sample);
      } catch {}
      return {
        session_id: id,
        connection_state: pc.connectionState,
        ice_state: pc.iceConnectionState,
        candidate_type: summary?.candidateType ?? null,
        rtt_ms: summary?.rttMs ?? null,
        loss_ratio: summary?.lossRatio ?? null,
        outbound_loss_ratio: summary?.outboundLossRatio ?? null,
        jitter_ms: summary?.jitterMs ?? null,
        inbound_kbps: summary?.inboundKbps ?? null,
        outbound_kbps: summary?.outboundKbps ?? null,
      };
    }),
  );
}

/** 接続中の経路の、リモート側の candidate の種類（host・srflx・prflx・relay）。取れなければ null。 */
export async function peerCandidateType(pc: RTCPeerConnection): Promise<string | null> {
  try {
    const items: Record<string, unknown>[] = [];
    (await pc.getStats()).forEach((value) => items.push(value as Record<string, unknown>));
    return summarizeStats(items, Date.now()).candidateType ?? null;
  } catch {
    return null;
  }
}
