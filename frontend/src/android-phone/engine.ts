import { AudioCallMedia } from "../lib/call/audio-media";
import {
  type CallAudioProcessing,
  parseCallAudioProcessing,
  sameCallAudioProcessing,
} from "../lib/call/call-audio-processing";
import type { PeerStatsSample } from "../lib/call/call-diagnostics";
import { getDenoiseStatus, subscribeDenoiseStatus } from "../lib/call/denoise/pipeline";
import { acquireCallMicrophone } from "../lib/call/rtc-audio";
import { probeMeshVideo } from "../lib/call/rtc-video";
import { collectPeerStats, iceServerKinds, peerCandidateType } from "./diagnostics";
import { AndroidSfuCall } from "./sfu-call";
import { AndroidVideo, type CameraFacing, parseVideoLabels, type VideoParticipant } from "./video";

declare global {
  interface Window {
    ZooNativePhone: { postMessage(message: string): void };
    ZooPhone: { execute(id: number, token: string, method: string, payload: unknown): void };
  }
}
let token = "";
let media: AudioCallMedia | null = null;
// SFU 移行中も、既存メッシュのネゴシエーションは完了させる。
let sfu: AndroidSfuCall | null = null;
let sfuMode = false;
let session = "";
let peerUserId: string | undefined;
let keepRoomOpen = false;
let latestSfuTracks: Record<string, unknown> | undefined;
const localSfuReady = new Set<string>();
const remoteSfuReady = new Set<string>();
const SFU_AUDIO_READY = "sfu_audio_ready";
const participants = new Map<string, { session_id: string }>();
// 映像タイルに出す相手の名前と映像の状態（docs/calls.md「ビデオと画面共有」）
const videoParticipants = new Map<string, VideoParticipant>();
let video: AndroidVideo | null = null;
let audioLevelTimer: ReturnType<typeof setTimeout> | undefined;
// 通信状況（docs/android.md）。シートを開いている間だけ、2 秒ごとに統計を送る。
let iceServers: RTCIceServer[] = [];
let diagWatch = 0; // 0 は止まっている。開くたびに増やし、古いループを止める。
let diagTimer: ReturnType<typeof setTimeout> | undefined;
const diagPrevious = new Map<string, PeerStatsSample>();
const DIAG_INTERVAL_MS = 2_000;
const emit = (event: string, payload?: unknown) =>
  window.ZooNativePhone.postMessage(JSON.stringify({ token, event, payload }));
// WebView には保存先がないので、音声処理の設定は Kotlin から rtc.start と audio.processing で受け取る。
let audioProcessing = parseCallAudioProcessing(null);
let muted = false;
function reportMuteState() {
  const meshTrack = media?.micTrack();
  const sfuTrack = sfu?.micTrack();
  const track = sfuTrack ?? meshTrack;
  if (!track || track.readyState !== "live") throw new Error("Microphone unavailable");
  if (sfuTrack && meshTrack?.readyState === "live" && meshTrack.enabled !== sfuTrack.enabled)
    throw new Error("Microphone mute state differs across routes");
  emit("mute_state", { muted: !track.enabled });
}
// 送信中のマイクを取得したときの設定。取得待ちのあいだに変わったら、取得後に取り直す。
let usedProcessing: CallAudioProcessing | null = null;
async function acquireWith(processing: CallAudioProcessing) {
  const { stream } = await acquireCallMicrophone("", true, processing);
  stream.getAudioTracks().forEach((track) => {
    track.enabled = !muted;
  });
  return stream;
}
// 送るマイクが決まったら（開始・差し替えの成功）、その AI ノイズ除去の状態を Kotlin へ知らせる
// processing は送っているマイクを取得したときの設定。audio.processing の応答が Kotlin の待ち時間を過ぎてから
// 反映できたときも、Kotlin がこれと照らして失敗の表示を消せるようにする
const emitDenoiseStatus = () =>
  emit("denoise_status", { status: getDenoiseStatus(), processing: usedProcessing });
// 通話中に高品質から軽量へ自動で切り替わったときも知らせる（送るトラックは変わらないので、差し替えの通知では届かない）
subscribeDenoiseStatus(() => {
  if (media) emitDenoiseStatus();
});
// 通話開始時のマイク（AudioCallMedia の取得）。取得中に別の通話へ移っていたら、設定を記録しない。
async function acquireMicrophone() {
  const processing = audioProcessing;
  const owner = media;
  const stream = await acquireWith(processing);
  if (media === owner) usedProcessing = processing;
  return stream;
}
// 設定の変更は 1 件ずつ、受け取った最新の設定で取り直す。
let microphoneQueue: Promise<void> = Promise.resolve();
function reacquireMicrophone() {
  const run = microphoneQueue.then(async () => {
    const current = media;
    // マイクの取得待ち（rtc.start の途中）なら、取得後の照合で取り直す
    if (!current || !current.micTrack() || !usedProcessing) return;
    if (sameCallAudioProcessing(audioProcessing, usedProcessing)) return;
    const processing = audioProcessing;
    const stream = await acquireWith(processing);
    const track = stream.getAudioTracks()[0];
    if (media !== current || !track) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    // SFU へは複製を送る（switchToSfu と同じ）。mesh の古いマイクを止める前に差し替える。
    // 差し替えに失敗したら、新しいマイクを解放して古いマイクのまま続ける。
    const before = current.micTrack();
    const currentSfu = sfu;
    if (currentSfu) {
      try {
        await currentSfu.replaceMicrophone(track.clone());
      } catch (error) {
        stream.getTracks().forEach((t) => t.stop());
        throw error;
      }
    }
    // mesh の差し替えに失敗すると新しいマイクは止まるので、SFU も古いマイクの複製に戻す
    // 待っているあいだに SFU へ移っていれば、その SFU も新しいマイクの複製を送っているので、今の SFU を読み直す。
    if (await current.replaceMicrophone(stream)) {
      usedProcessing = processing;
      emitDenoiseStatus();
      return;
    }
    if (media === current && sfu && before?.readyState === "live")
      await sfu.replaceMicrophone(before.clone()).catch(() => {});
    // 通話が続いていれば、Kotlin が反映の失敗を表示できるよう、失敗として返す
    if (media === current) throw new Error("microphone replacement failed");
  });
  microphoneQueue = run.catch(() => {});
  return run;
}
function watchRemoteAudio(current: AudioCallMedia, userId?: string) {
  let previous = 0;
  async function sample() {
    const levels = await Promise.all([
      current.remoteAudioLevel(userId),
      sfu?.remoteAudioLevel() ?? 0,
    ]);
    if (media !== current) return;
    const level = Math.round(Math.max(...levels) * 100) / 100;
    if (level !== previous) emit("remote_audio_level", { level });
    previous = level;
    audioLevelTimer = setTimeout(() => void sample(), 100);
  }
  audioLevelTimer = setTimeout(() => void sample(), 100);
}
async function sampleDiagnostics(watch: number) {
  const peers: [string, RTCPeerConnection][] = [
    ...(media?.peerConnections() ?? []),
    ...(sfu?.peerConnections() ?? []).map((pc, i): [string, RTCPeerConnection] => [`sfu-${i}`, pc]),
  ];
  const stats = await collectPeerStats(peers, diagPrevious);
  if (watch !== diagWatch) return;
  const track = media?.micTrack() ?? null;
  emit("peer_stats", {
    peers: stats,
    mic_track_state: track ? (track.enabled ? track.readyState : "disabled") : null,
    ice_server_kinds: iceServerKinds(iceServers),
  });
}
let diagCounter = 0;
function watchDiagnostics(on: boolean) {
  if (diagTimer !== undefined) clearTimeout(diagTimer);
  diagTimer = undefined;
  diagPrevious.clear();
  diagWatch = on ? ++diagCounter : 0;
  if (!on) return;
  const watch = diagWatch;
  // 開いてすぐに 1 回送り、そのあと前の集計が終わってから 2 秒ごとに送る。
  const loop = () =>
    void sampleDiagnostics(watch).finally(() => {
      if (watch === diagWatch) diagTimer = setTimeout(loop, DIAG_INTERVAL_MS);
    });
  loop();
}
function emitMedia(event: string, payload?: unknown) {
  emit(event, payload);
  if (event === "connected" && media && audioLevelTimer === undefined)
    watchRemoteAudio(media, peerUserId);
}
function finishMeshHandoff(id: string) {
  if (localSfuReady.has(id) && remoteSfuReady.has(id)) media?.retirePeer(id);
}
function toVideoParticipant(value: unknown): VideoParticipant | null {
  const p = value as Record<string, unknown> | null | undefined;
  if (!p || typeof p.session_id !== "string") return null;
  const name =
    (typeof p.display_name === "string" && p.display_name) ||
    (typeof p.user_name === "string" && p.user_name) ||
    "";
  return {
    session_id: p.session_id,
    name,
    is_video_on: p.is_video_on === true,
    is_screen_sharing: p.is_screen_sharing === true,
  };
}
function trackVideoParticipants(event: string, data: Record<string, unknown>) {
  if (event === "room_state" && Array.isArray(data.participants)) {
    videoParticipants.clear();
    for (const raw of data.participants) {
      const p = toVideoParticipant(raw);
      if (p) videoParticipants.set(p.session_id, p);
    }
  } else if (event === "participant_joined" || event === "participant_updated") {
    const p = toVideoParticipant(data.participant);
    if (p) videoParticipants.set(p.session_id, p);
  } else if (event === "participant_left" && typeof data.session_id === "string") {
    videoParticipants.delete(data.session_id);
  } else return;
  video?.render();
}
function trackParticipants(event: string, data: Record<string, unknown>) {
  trackVideoParticipants(event, data);
  if (event === "room_state" && Array.isArray(data.participants)) {
    participants.clear();
    for (const p of data.participants as { session_id?: string }[])
      if (typeof p.session_id === "string")
        participants.set(p.session_id, { session_id: p.session_id });
  } else if (event === "participant_joined") {
    const p = data.participant as { session_id?: string } | undefined;
    if (typeof p?.session_id === "string")
      participants.set(p.session_id, { session_id: p.session_id });
  } else if (event === "participant_left" && typeof data.session_id === "string") {
    participants.delete(data.session_id);
    if (participants.size === 0 || (participants.size === 1 && participants.has(session)))
      video?.resetUplinkBudget();
    localSfuReady.delete(data.session_id);
    remoteSfuReady.delete(data.session_id);
  }
}
async function switchToSfu() {
  if (sfuMode) return;
  sfuMode = true;
  // SFU の部屋では映像を送らない（docs/calls-sfu.md）。Kotlin は mode_changed でも状態をオフにする
  // カメラを開いている途中の要求も無効にする（取得後に送らずに止める）
  if (video) {
    const wasOn = video.cameraOn;
    video.cancelCamera();
    if (wasOn) emit("camera_ended", {});
  }
  // 参加者ごとに SFU の再生を開始し、双方の準備ができるまでメッシュを維持する。
  const source = media?.micTrack();
  const mic = source?.clone();
  if (!source || !mic) {
    emit("failed");
    return;
  }
  // 複製にもミュートの状態を引き継ぐ。
  mic.enabled = source.enabled;
  const next = new AndroidSfuCall(
    session,
    mic,
    emitMedia,
    [...participants.values()],
    keepRoomOpen,
    (id) => {
      emit("peer_state", { session_id: id, state: "connected" });
      if (localSfuReady.has(id) || !media?.setPeerPlayback(id, false)) return;
      localSfuReady.add(id);
      emit("signal", { target_session_id: id, signal: { type: SFU_AUDIO_READY } });
      finishMeshHandoff(id);
    },
    (id) => {
      if (localSfuReady.delete(id)) media?.setPeerPlayback(id, true);
      // Closing the SFU during teardown must not emit events for a finished call.
      if (sfu === next) emit("peer_state", { session_id: id, state: "disconnected" });
    },
    () => remoteSfuReady.clear(),
  );
  sfu = next;
  if (latestSfuTracks) next.event("sfu_tracks", latestSfuTracks);
  try {
    await next.start();
  } catch {
    // つながらなければ、通話の失敗にする（mesh は閉じていない）。
    if (sfu === next) emit("failed");
    return;
  }
}
async function dispatch(event: string, data: Record<string, unknown>) {
  trackParticipants(event, data);
  if (event === "sfu_tracks" && Number(data.version) > Number(latestSfuTracks?.version ?? -1))
    latestSfuTracks = data;
  if ((event === "room_state" || event === "mode_changed") && data.mode === "sfu") {
    // 接続の成立まで待つので、ここでは待たない（Kotlin の rtc.event の時間制限と、後続のイベントを止めないため）。
    if (sfu) sfu.event(event, data);
    else void switchToSfu();
    return;
  }
  if (
    event === "signal" &&
    (data.signal as { type?: string } | undefined)?.type === SFU_AUDIO_READY
  ) {
    const id = data.from_session_id;
    if (typeof id === "string" && id !== session && participants.has(id)) {
      remoteSfuReady.add(id);
      finishMeshHandoff(id);
    }
    return;
  }
  if (!sfuMode) {
    await media?.event(event, data);
    return;
  }
  sfu?.event(event, data);
  if (event === "participant_left") await media?.event(event, data);
  if (event === "signal") {
    const id = data.from_session_id;
    const type = (data.signal as { type?: unknown } | undefined)?.type;
    if (typeof id === "string" && (type === "answer" || type === "candidate"))
      await media?.signalExistingPeer(id, data);
  }
}
window.ZooPhone = {
  execute(id, nextToken, method, payload) {
    if (token && nextToken !== token) return;
    token = nextToken;
    void (async () => {
      const value = payload as Record<string, unknown>;
      if (method === "rtc.start") {
        if (audioLevelTimer !== undefined) clearTimeout(audioLevelTimer);
        audioLevelTimer = undefined;
        video?.close();
        video = null;
        videoParticipants.clear();
        media?.close();
        const previousSfu = sfu;
        sfu = null;
        previousSfu?.close();
        sfuMode = false;
        latestSfuTracks = undefined;
        participants.clear();
        localSfuReady.clear();
        remoteSfuReady.clear();
        keepRoomOpen = value.keep_room_open === true;
        audioProcessing = parseCallAudioProcessing(value.audio_processing);
        muted = value.muted === true;
        session = value.session_id as string;
        peerUserId = typeof value.peer_user_id === "string" ? value.peer_user_id : undefined;
        iceServers = Array.isArray(value.ice_servers) ? (value.ice_servers as RTCIceServer[]) : [];
        diagPrevious.clear();
        // 映像に対応しているか。Kotlin が申告（video=1）した通話だけで、実行時の検査も通ったときに使う。
        // 申告したのに検査が通らなければ、映像付きのオファーには video_declined を返して音声だけでつながる
        const videoRequested = value.video === true;
        const videoEnabled = videoRequested && (await probeMeshVideo());
        const videoLabels = parseVideoLabels(value.video_labels);
        const next = new AudioCallMedia(
          value.session_id as string,
          value.ice_servers as RTCIceServer[],
          (event, payload) => {
            if (media !== next) return;
            if (!sfuMode) emitMedia(event, payload);
            else if (event === "signal")
              emit("signal", { ...(payload as Record<string, unknown>), advisory: true });
          },
          acquireMicrophone,
          value.relay === true,
          undefined,
          {
            keepRoomOpen,
            video: { enabled: videoEnabled, onChange: () => video?.render() },
            // DM・チャンネル（mesh）だけ。SIP（GatewayPhone）はオファーを発信として送るので、つなぎ直さない
            iceRecovery: value.ice_recovery === true,
            onPeerState: (id, state) => {
              if (media === next && !localSfuReady.has(id))
                emit("peer_state", { session_id: id, state });
              // 入室から最初の相手とつながるまでの計測（Kotlin の call_connect）に、経路の種類を知らせる。
              if (media === next && state === "connected") {
                const pc = next.peerConnections().find(([peer]) => peer === id)?.[1];
                if (pc)
                  void peerCandidateType(pc).then((type) => {
                    if (media === next)
                      emit("peer_candidate", { session_id: id, candidate_type: type });
                  });
              }
            },
          },
        );
        media = next;
        if (videoEnabled)
          video = new AndroidVideo(next, emit, videoLabels, () => [...videoParticipants.values()]);
        // カメラのボタンを出すかを Kotlin が決める
        emit("video_available", { available: videoEnabled });
        usedProcessing = null;
        await next.start();
        next.mute(muted);
        if (media === next) reportMuteState();
        // マイクが取れた（Kotlin の call_connect の media_ms）
        if (media === next) emit("media_ready", {});
        if (media === next) emitDenoiseStatus();
        // マイクの取得待ちのあいだに届いた設定の変更を反映する。その audio.processing は取得前に成功を返して
        // いるので、ここで失敗したら Kotlin へ知らせ、失敗の表示と「もう一度反映する」を出させる
        if (media === next)
          void reacquireMicrophone().catch(() => {
            if (media === next) emit("audio_processing_failed", {});
          });
        if (media === next && value.room_state)
          await dispatch("room_state", value.room_state as Record<string, unknown>);
      } else if (method === "rtc.event") {
        await dispatch(value.event as string, value.data as Record<string, unknown>);
      } else if (method === "rtc.sfu.reply") {
        sfu?.reply(value);
      } else if (method === "mute") {
        muted = value.muted === true;
        media?.mute(muted);
        sfu?.mute(muted);
        reportMuteState();
      } else if (method === "mute.status") {
        reportMuteState();
      } else if (method === "audio.processing") {
        audioProcessing = parseCallAudioProcessing(value);
        await reacquireMicrophone();
      } else if (method === "video.quality") {
        const mode = value.mode;
        if (!video || sfuMode || (mode !== "auto" && mode !== "save" && mode !== "voice"))
          throw new Error("Invalid video mode");
        await video.setQuality(mode);
      } else if (method === "video.camera") {
        const on = value.on === true;
        if (on && (sfuMode || !media)) throw new Error("Video unavailable");
        if (!video) {
          if (on) throw new Error("Video unavailable");
        } else {
          const facing: CameraFacing = value.facing === "environment" ? "environment" : "user";
          await video.setCamera(on, facing);
        }
      } else if (method === "video.fullscreen") {
        // Kotlin の戻る操作・画面を離れたときに、全画面を閉じる（開くのはタイルのボタンだけ）
        if (value.on !== true) video?.setFullscreen(null);
      } else if (method === "diag.watch") {
        watchDiagnostics(value.on === true);
      } else if (method === "close") {
        watchDiagnostics(false);
        if (audioLevelTimer !== undefined) clearTimeout(audioLevelTimer);
        audioLevelTimer = undefined;
        video?.close();
        video = null;
        media?.close();
        media = null;
        const previousSfu = sfu;
        sfu = null;
        previousSfu?.close();
      } else throw new Error("Unknown phone command");
      emit("result", { id, ok: true });
    })().catch(() => emit("result", { id, ok: false }));
  },
};
window.ZooNativePhone.postMessage(JSON.stringify({ event: "loaded" }));
