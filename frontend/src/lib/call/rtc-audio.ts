/** Shared audio-only WebRTC primitives for DM/channel and telephone calls. */
import {
  type CallAudioProcessing,
  callAudioConstraints,
  loadCallAudioProcessing,
} from "./call-audio-processing";
import { denoiseMicrophone, markDenoiseStatus } from "./denoise/pipeline";

/**
 * 通話のマイクを取得し、設定どおりの音声処理をかける。`processing` を省くと保存済みの設定を使う
 * （Android の通話エンジンは WebView に保存先がないので、Kotlin から受けた設定を渡す）。
 */
export async function acquireCallMicrophone(
  deviceId = "",
  allowFallback = true,
  processing: CallAudioProcessing = loadCallAudioProcessing(),
): Promise<{ stream: MediaStream; fellBack: boolean }> {
  const base = callAudioConstraints(processing);
  const finish = async (stream: MediaStream, fellBack: boolean) => {
    // 状態はストリームに記録するだけで、表示は使うと決めた側（adoptMicrophone）が切り替える
    if (processing.denoise === "off") return { stream: markDenoiseStatus(stream, "off"), fellBack };
    return { stream: await denoiseMicrophone(stream, processing.denoise), fellBack };
  };
  let fellBack = false;
  if (deviceId) {
    try {
      return await finish(
        await navigator.mediaDevices.getUserMedia({
          audio: { ...base, deviceId: { exact: deviceId } },
          video: false,
        }),
        fellBack,
      );
    } catch (error) {
      if (
        !allowFallback ||
        !["OverconstrainedError", "NotFoundError"].includes((error as Error).name)
      )
        throw error;
      fellBack = true;
    }
  }
  return finish(await navigator.mediaDevices.getUserMedia({ audio: base, video: false }), fellBack);
}
/**
 * 音声の送信側に、優先度（`priority`・`networkPriority` = high）と Opus の上限をかける。`maxBitrate` が
 * null ならブラウザーの既定に戻す。ネゴシエーション前で encodings がなければ何もせず false を返す
 * （つながったあとでかけ直す）。対応していない項目は、ブラウザーが無視する（Firefox は priority を持たない）。
 */
export async function applyAudioEncoding(
  sender: RTCRtpSender,
  maxBitrate: number | null,
): Promise<boolean> {
  const params = sender.getParameters();
  if (!params.encodings || params.encodings.length === 0) return false;
  for (const e of params.encodings) {
    e.priority = "high";
    e.networkPriority = "high";
    if (maxBitrate === null) delete e.maxBitrate;
    else e.maxBitrate = maxBitrate;
  }
  await sender.setParameters(params);
  return true;
}

export function createAudioPeer(iceServers: RTCIceServer[], relay = false) {
  return new RTCPeerConnection({
    iceServers,
    ...(relay ? { iceTransportPolicy: "relay" as const } : {}),
  });
}
export async function createAudioOffer(pc: RTCPeerConnection) {
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  return offer;
}
export async function addAudioCandidate(pc: RTCPeerConnection, candidate: RTCIceCandidateInit) {
  try {
    await pc.addIceCandidate(candidate);
  } catch {
    // A rejected candidate must not prevent other candidates from being tried.
  }
}
export async function flushAudioCandidates(
  pc: RTCPeerConnection,
  candidates: RTCIceCandidateInit[],
) {
  for (const candidate of candidates.splice(0)) await addAudioCandidate(pc, candidate);
}
export async function answerAudioOffer(
  pc: RTCPeerConnection,
  sdp: string,
  candidates: RTCIceCandidateInit[],
) {
  await pc.setRemoteDescription({ type: "offer", sdp });
  await flushAudioCandidates(pc, candidates);
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  return answer;
}
export async function applyAudioAnswer(
  pc: RTCPeerConnection,
  sdp: string,
  candidates: RTCIceCandidateInit[],
) {
  await pc.setRemoteDescription({ type: "answer", sdp });
  await flushAudioCandidates(pc, candidates);
}

// close() で閉じた接続の replaceTrack は解決しないまま残ることがあるので、閉じたことを待っている側へ知らせる
const closeWaiters = new WeakMap<RTCPeerConnection, Set<() => void>>();

/** 接続を閉じ、`replaceSenderTrack` で待っている差し替えを解放する。 */
export function closePeerConnection(pc: RTCPeerConnection): void {
  pc.close();
  const waiters = closeWaiters.get(pc);
  closeWaiters.delete(pc);
  for (const release of waiters ?? []) release();
}

/**
 * 送信側のトラックを差し替える。差し替えを待つあいだに `closePeerConnection` で閉じられたら、
 * 待たずに false を返す（差し替えの失敗はそのまま返す）。
 */
export async function replaceSenderTrack(
  pc: RTCPeerConnection,
  sender: RTCRtpSender,
  track: MediaStreamTrack | null,
): Promise<boolean> {
  if (pc.signalingState === "closed") return false;
  let release = () => {};
  const closed = new Promise<false>((resolve) => {
    release = () => resolve(false);
  });
  const waiters = closeWaiters.get(pc) ?? new Set();
  closeWaiters.set(pc, waiters);
  waiters.add(release);
  try {
    return await Promise.race([sender.replaceTrack(track).then(() => true as const), closed]);
  } finally {
    waiters.delete(release);
  }
}
