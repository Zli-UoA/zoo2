import { createVolumeMeter } from "./volume-meter";
import {
  defaultVideoSettings,
  preferMotion,
  screenConstraints,
  screenEncoding,
  type VideoSettings,
} from "./video-settings";
import { discardPendingTracks, pendingTrack } from "./pending-track";
import {
  loadCallAudioProcessing,
  sameCallAudioProcessing,
  subscribeCallAudioProcessing,
} from "./call-audio-processing";
import { adoptMicrophone, microphoneLabel } from "./denoise/pipeline";
import { openCallStream, readCallEvents } from "./signaling";
import {
  acquireCallMicrophone as acquireMicStream,
  applyAudioEncoding,
  createAudioPeer,
  answerAudioOffer,
  applyAudioAnswer,
  closePeerConnection,
  flushAudioCandidates,
  replaceSenderTrack,
} from "./rtc-audio";
import {
  VIDEO_SLOTS,
  acquireCamera,
  type AcquiredCamera,
  acquireScreen,
  addVideoTransceivers,
  adoptVideoTransceivers,
  applyVideoEncoding,
  isVideoMids,
  MAX_SIGNAL_BYTES,
  packSdp,
  sdpOfSignal,
  signalBytes,
  probeMeshVideo,
  supportsScreenShare,
  videoMidsOf,
  type PeerVideo,
  type VideoSlot,
} from "./rtc-video";
import {
  audioBitrateFor,
  FrameRate,
  pickScreenFps,
  planEncoding,
  ScreenMotion,
  screenInputFps,
  UplinkBudget,
  explainSendLevel,
  isCrowded,
  sendsVideo,
  type SendReason,
  LinkQuality,
  lowerLevel,
  type BudgetReading,
  QUALITY_POLL_MS,
  sampleLink,
  type QualityLevel,
  summarizeSendLevels,
} from "./media-quality";
import {
  candidateForOtherGeneration,
  sameDtlsSession,
  createIceRestartOffer,
  ICE_RESTART_REQUEST,
  IceRecovery,
} from "./ice-recovery";
import {
  desiredPause,
  readVideoPause,
  ReceiveHealth,
  sampleReceive,
  samePause,
  VIDEO_PAUSE,
  type VideoPause,
} from "./video-demand";
import { visiblePoll } from "../visiblePoll";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { ApiError, createConfiguredApiClient } from "../api/client";
import { joinUrl, resolveConfig, type AppConfig } from "../config";
import { useCurrentUser } from "../../hooks/useCurrentUser";
import {
  isActiveCallSummary,
  isCallParticipant,
  type ActiveCallSummary,
  type CallConnectionState,
  type CallContextValue,
  type CallParticipant,
  type RemoteVideo,
  type SendQuality,
} from "./types";
import {
  playCallSound,
  primeCallSounds,
  setCallSoundSink,
  shouldPlayRemoteJoin,
  shouldPlayRemoteLeave,
} from "./call-sounds";
import {
  applySink,
  loadSelectedDevice,
  saveSelectedDevice,
  subscribeSelectedDevices,
} from "./call-devices";
import {
  kindsOfIceServers,
  summarizeOutboundVideo,
  summarizeStats,
  type SendDiagnostics,
  type CallDiagnostics,
  type PeerStatsSample,
} from "./call-diagnostics";
import { reportCallConnect, reportWebrtcEvent } from "../telemetry/capture";
import { getTelemetryReporter } from "../telemetry/reporter";
import { callStatsCache, type StatsSnapshot } from "./stats-cache";
import { CallConnectTimer, toCandidateType } from "./connect-timing";
import { apiPath } from "../api/path";
import { CfRealtimeAdapter, type CfTracksResponse } from "./sfu/cf-realtime-adapter";
import { createSfuMicSync, type SfuMicSync } from "./sfu/mic-sync";
import {
  isSfuJoinResponse,
  isSfuTrackInfo,
  type RoomMode,
  type SfuAdapter,
  type SfuAdapterCallbacks,
} from "./sfu/types";

const defaultCallContext: CallContextValue = {
  currentChannelId: null,
  connectionState: "idle",
  error: null,
  participants: [],
  isMuted: false,
  speakingUserIds: new Set(),
  activeCalls: new Map(),
  getActiveCallParticipantName: () => undefined,
  joinCall: async () => {},
  leaveCall: async () => {},
  toggleMute: async () => {},
  selectedMicId: "",
  selectedSpeakerId: "",
  setMicrophone: async () => {},
  setSpeaker: async () => {},
  getCallDiagnostics: async () => ({
    collectedAt: Date.now(),
    connectionState: "idle",
    isMuted: false,
    micTrackState: null,
    micLabel: null,
    sseConnected: false,
    lastHeartbeatOkAt: null,
    heartbeatFailures: 0,
    iceServerKinds: [],
    peers: [],
  }),
  currentSessionId: null,
  roomMode: "mesh",
  videoSupported: false,
  screenShareSupported: false,
  localCamera: null,
  localScreen: null,
  remoteVideos: new Map(),
  toggleCamera: async () => {},
  toggleScreenShare: async () => {},
  stopScreenShare: async () => {},
  selectedCameraId: "",
  setCamera: async () => {},
  sendQuality: null,
  setRemoteVideoVisible: () => {},
  setVideoDocument: () => {},
  receivePausedVideo: new Set(),
};

/**
 * オファーのシグナル。映像の transceiver がある相手には SDP を圧縮し、mids を付ける。
 * 上限（MAX_SIGNAL_BYTES）を超える・圧縮できないときは null。
 */
async function meshOfferSignal(
  video: PeerVideo | undefined,
  sdp: string,
  extra: Record<string, unknown> = {},
): Promise<Record<string, unknown> | null> {
  if (!video) return { type: "offer", sdp, ...extra };
  const mids = videoMidsOf(video);
  if (!mids) return null;
  let z: string;
  try {
    z = await packSdp(sdp);
  } catch {
    return null;
  }
  const signal = { type: "offer", z, mids, ...extra };
  // signal_id（送信時に付ける）の分を見込む
  return signalBytes(signal) + 64 <= MAX_SIGNAL_BYTES ? signal : null;
}

/** 参加者の映像の状態を落とす（SFU に移ったとき。映像は mesh だけで送る）。 */
function withoutVideo<T extends { is_video_on?: boolean; is_screen_sharing?: boolean }>(p: T): T {
  return p.is_video_on || p.is_screen_sharing
    ? { ...p, is_video_on: false, is_screen_sharing: false }
    : p;
}

export const CallContext = createContext<CallContextValue | null>(null);

export interface CallProviderProps {
  config?: AppConfig;
  children?: ReactNode;
}

export function CallProvider({ config: explicitConfig, children }: CallProviderProps) {
  const { t } = useTranslation();
  const { currentUserId } = useCurrentUser();
  const config = useMemo(() => explicitConfig ?? resolveConfig(), [explicitConfig]);
  const apiClient = useMemo(() => createConfiguredApiClient(config), [config]);

  const effectiveUserId = currentUserId ?? config.devUserId ?? "me";

  const [currentChannelId, setCurrentChannelId] = useState<string | null>(null);
  const [connectionState, setConnectionState] = useState<CallConnectionState>("idle");
  const [error, setError] = useState<string | null>(null);
  const [participants, setParticipants] = useState<CallParticipant[]>([]);
  const [isMuted, setIsMuted] = useState(false);
  const [speakingUserIds, setSpeakingUserIds] = useState<Set<string>>(new Set());
  const [activeCalls, setActiveCalls] = useState<Map<string, number>>(new Map());
  const [activeCallNames, setActiveCallNames] = useState(() => new Map<string, string>());
  const getActiveCallParticipantName = useCallback(
    (channelId: string, userId: string) => activeCallNames.get(`${channelId}\0${userId}`),
    [activeCallNames],
  );

  const currentChannelIdRef = useRef<string | null>(null);
  currentChannelIdRef.current = currentChannelId;

  const participantsRef = useRef<CallParticipant[]>([]);
  participantsRef.current = participants;

  const sessionUserMapRef = useRef<Map<string, string>>(new Map());
  // 効果音の判定用。state の反映 (次のレンダー) を待たず、イベント処理時に同期更新する
  const knownSessionIdsRef = useRef<Set<string>>(new Set());

  const sessionIdRef = useRef<string | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const localVolumeCleanupRef = useRef<(() => void) | null>(null);
  const sseAbortRef = useRef<AbortController | null>(null);
  const joinAbortRef = useRef<AbortController | null>(null);
  const isMutedRef = useRef(false);
  isMutedRef.current = isMuted;

  const [selectedMicId, setSelectedMicId] = useState(() => loadSelectedDevice("mic"));
  const [selectedSpeakerId, setSelectedSpeakerId] = useState(() => loadSelectedDevice("speaker"));
  const micIdRef = useRef(selectedMicId);
  micIdRef.current = selectedMicId;
  const speakerIdRef = useRef(selectedSpeakerId);
  speakerIdRef.current = selectedSpeakerId;
  // 実際に出力している先 (空文字はシステム既定)。適用に失敗した選択値はここへ戻す
  const activeSpeakerIdRef = useRef("");
  // 選択中の出力先を使えないときに、システム既定 (実際の出力先) へ選択値を戻して通知する
  const fallbackSpeaker = useCallback(
    (failedId: string) => {
      if (speakerIdRef.current !== failedId) return;
      // 復元先が失敗した出力先自身なら、システム既定へ戻す
      const fallback = activeSpeakerIdRef.current === failedId ? "" : activeSpeakerIdRef.current;
      activeSpeakerIdRef.current = fallback;
      speakerIdRef.current = fallback;
      saveSelectedDevice("speaker", fallback);
      setCallSoundSink(fallback);
      toast.error(t("call.speakerSwitchFailed"));
    },
    [t],
  );
  // 出力先の適用は 1 件ずつ実行し、常に最新の選択値 (speakerIdRef) を全参加者へ適用する。
  // 適用に失敗し、より新しい選択も無ければ、実際に出力している先 (activeSpeakerIdRef) へ選択値を戻して通知する
  const speakerApplyQueueRef = useRef<Promise<void>>(Promise.resolve());
  const applySpeakerToAll = useCallback(() => {
    const run = speakerApplyQueueRef.current.then(async () => {
      const target = speakerIdRef.current;
      // 効果音も選択中のスピーカーから鳴らす
      setCallSoundSink(target);
      let ok = true;
      let applied = 0;
      for (const audio of remoteAudioElements()) {
        applied++;
        if (!(await applySink(audio, target))) ok = false;
      }
      if (ok) {
        // 実際に適用できた要素があるときだけ、出力先として記録する
        if (applied > 0) activeSpeakerIdRef.current = target;
        return;
      }
      if (speakerIdRef.current !== target) return;
      fallbackSpeaker(target);
      for (const audio of remoteAudioElements()) {
        await applySink(audio, speakerIdRef.current);
      }
    });
    speakerApplyQueueRef.current = run.catch(() => {});
    return run;
  }, [fallbackSpeaker]);

  // 起動時に保存済みの出力先を効果音へ反映する
  useEffect(() => {
    setCallSoundSink(speakerIdRef.current);
  }, []);
  const heartbeatOkAtRef = useRef<number | null>(null);
  const heartbeatFailuresRef = useRef(0);
  const statsPrevRef = useRef<Map<string, PeerStatsSample>>(new Map());
  /**
   * 送信の調整・受信の状態・通信状況の 3 つが、同じ接続の getStats を同じ時期に読むときは 1 回にまとめる
   * （stats-cache.ts）。それぞれ自分の前回の値との差分を読むので、合計値を共有すればよい。
   */
  const statsCacheRef = useRef(callStatsCache);
  // マイク切替中 (置換待ち) の新トラック。ミュート操作の対象に含める
  const pendingMicTrackRef = useRef<MediaStreamTrack | null>(null);

  // 最後に適用/要求したマイク ID。保存イベントとの二重切替を防ぐ
  const appliedMicIdRef = useRef(selectedMicId);
  // 通話のマイクに反映済みの音声処理の設定（docs/calls.md の「マイクの音声処理」）
  const [processingFailed, setProcessingFailed] = useState(false);
  const appliedProcessingRef = useRef(loadCallAudioProcessing());
  const enqueueProcessingRef = useRef<(() => void) | null>(null);
  // 実際に送信へ使われているマイク（切替失敗時に選択値を戻す先）
  const activeMicIdRef = useRef(selectedMicId);

  // ---- 映像（docs/calls.md「映像と画面共有」）。mesh の部屋だけで送る ----
  // 映像に対応しているかは、圧縮の形式まで実際に試してから決める（probeMeshVideo）
  const [videoSupported, setVideoSupported] = useState(false);
  useEffect(() => {
    let live = true;
    void probeMeshVideo().then((ok) => {
      if (live) setVideoSupported(ok);
    });
    return () => {
      live = false;
    };
  }, []);
  const screenShareSupported = videoSupported && supportsScreenShare();
  // この通話で映像を扱うか。入室時に検査の結果を待って決め、申告（video=1）と送受信の処理で同じ値を使う
  // （state の videoSupported は、検査が済む前に始めた処理の closure に古い値が残る）
  const sessionVideoRef = useRef(false);
  // 映像を断られた相手（圧縮した SDP を読めない、アンサーが上限を超えたなど）。以後は音声だけでオファーする
  const audioOnlyPeersRef = useRef<Set<string>>(new Set());
  const [roomMode, setRoomMode] = useState<RoomMode>("mesh");
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(null);
  const [localCamera, setLocalCamera] = useState<MediaStreamTrack | null>(null);
  const [localScreen, setLocalScreen] = useState<MediaStreamTrack | null>(null);
  const localVideoRef = useRef<Record<VideoSlot, MediaStreamTrack | null>>({
    camera: null,
    screen: null,
  });
  const [remoteVideos, setRemoteVideos] = useState<Map<string, RemoteVideo>>(new Map());
  const [videoSettings, setVideoSettings] = useState(defaultVideoSettings);
  const videoSettingsRef = useRef(defaultVideoSettings);
  const [videoSettingsPending, setVideoSettingsPending] = useState(false);
  const [sendQuality, setSendQuality] = useState<SendQuality | null>(null);
  const [selectedCameraId, setSelectedCameraId] = useState(() => loadSelectedDevice("camera"));
  const cameraIdRef = useRef(selectedCameraId);
  cameraIdRef.current = selectedCameraId;
  // 同じ枠（カメラ・画面）の開始と停止を 1 件ずつ行い、取得中の二重押しで 2 本取らないようにする
  const videoQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  // 押した操作から決まる、枠ごとの希望（オンかオフか）。キューの処理は、この希望に合わせる
  const wantVideoRef = useRef<Record<VideoSlot, boolean>>({ camera: false, screen: false });
  // 枠ごとの操作の連番。失敗や停止で希望をオフに戻すのは、そのあとに操作がないときだけ（オフ・オンと
  // 続けて押した最後のオンを取り消さない）
  const videoOpSeqRef = useRef<Record<VideoSlot, number>>({ camera: 0, screen: 0 });
  // 選んだがまだ採用していない画面（キューが前の処理を待っている間）を捨てる関数。停止・退出・SFU への
  // 切り替えですぐ止める（まだ選択中なら、選ばれた時点で止める）
  const pendingScreenPicksRef = useRef(new Set<() => void>());
  // カメラの選択の連番（setCamera）。requested は最後に選んだもの、committed は表示と保存値に反映したもの。
  // 表示は、実際に送っているカメラ（またはオフのときの次に使うカメラ）に合わせる
  const cameraSelectSeqRef = useRef(0);
  // ストレージの購読（setCamera より前で登録する）から setCamera を呼ぶため
  const setCameraRef = useRef<(deviceId: string) => Promise<void>>(async () => {});
  const cameraCommittedSeqRef = useRef(0);
  // サーバーへの状態（ミュート・映像）の送信が失敗した。次の heartbeat で 1 件だけ送り直す
  const stateSyncFailedRef = useRef(false);
  // 段階の判定の CPU の上限（どの相手のエンコーダーも同じ CPU を使うので、全員にかける）
  const cpuLimitedRef = useRef(false);
  /**
   * 上り回線の予算（`UplinkBudget.scale`、docs/calls.md「上り回線の予算」）。どの相手のどの種類も、
   * 送信の上限にこの割合を掛ける。null は予算なし。
   */
  const uplinkBudgetRef = useRef<UplinkBudget | null>(null);
  /** 共有中の画面に動きが多いか（`ScreenMotion`）。多いときは解像度より、コマ数を保つ。 */
  const screenMotionRef = useRef(false);

  interface PeerEntry {
    pc: RTCPeerConnection;
    userId: string;
    audio?: HTMLAudioElement;
    cleanupAudio?: () => void;
    pendingCandidates: RTCIceCandidateInit[];
    /** 相手も映像に対応しているときの、カメラと画面の transceiver。 */
    video?: PeerVideo;
    /** この相手への送信の段階（media-quality.ts）。 */
    quality?: LinkQuality;
    /**
     * 送信側の設定（applyPeerEncodings）の直列のキュー。同じ sender の getParameters・setParameters が
     * 重なると、ブラウザーが後の呼び出しを拒否する（Chromium の InvalidStateError）。
     */
    encodingQueue?: Promise<void>;
    /** 前回の設定が失敗した。次のポーリングでかけ直す。 */
    encodingFailed?: boolean;
    /**
     * この相手の送信に、カメラと画面ごとに実際に設定できた段階（人数と CPU の上限、音声の保護を含む）。
     * 表示はこれで決める。
     */
    appliedLevel?: Partial<Record<VideoSlot, QualityLevel>>;
    /** 通信状況の表示用: `appliedLevel` を設定したときの理由と、受信側の依頼で止めたか。 */
    appliedSend?: Partial<Record<VideoSlot, { reasons: SendReason[]; requested: boolean }>>;
    /** 音声の送信側に実際に設定できた Opus の上限（bps）。上限なし・未設定は null。 */
    appliedAudioCapBps?: number | null;
    /** ICE が切れたときのつなぎ直し（ice-recovery.ts）。 */
    recovery?: IceRecovery;
    /** 相手（受信側）が止めるよう頼んだ映像（video-demand.ts）。止めた種類は `active = false` で送らない。 */
    remotePause?: VideoPause;
  }
  const peersRef = useRef<Map<string, PeerEntry>>(new Map());
  // 受信側からの停止の依頼（video-demand.ts）。タイルが画面に出ているか（`${session_id}:${slot}`）
  const remoteVisibleRef = useRef<Map<string, boolean>>(new Map());
  // 相手ごとの、受信の回線・デコードの状態（カメラを止めてもらうかの判定）
  const receiveHealthRef = useRef<Map<string, ReceiveHealth>>(new Map());
  // 受信判定ごとに、最後に渡した取得の識別子（同じ取得を二度渡さない）
  const receiveStatsIdsRef = useRef(new WeakMap<ReceiveHealth, number>());
  const [receivePausedVideo, setReceivePausedVideo] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  // 相手のカメラのタイルが画面に出ている間だけ、受信の状態を読む
  const [watchingRemoteCamera, setWatchingRemoteCamera] = useState(false);
  // 相手の映像のタイルを描いている文書（別のウィンドウ）。null ならメインの文書
  const videoDocumentRef = useRef<Document | null>(null);
  const [videoDocument, setVideoDocumentState] = useState<Document | null>(null);
  const setVideoDocument = useCallback((doc: Document | null) => {
    videoDocumentRef.current = doc;
    setVideoDocumentState(doc);
  }, []);
  // 送った依頼の通し番号。この通話の間は増えるだけなので、送信側は遅れて届いた古い依頼を捨てられる
  const pauseSeqRef = useRef(0);
  // 相手ごとに、最後に届けた依頼と、そのときの接続（作り直したら送り直す）
  const sentPauseRef = useRef<Map<string, { pc: RTCPeerConnection; pause: VideoPause }>>(new Map());
  // 送信側として、相手ごとに受け取った依頼の最新の通し番号
  const seenPauseSeqRef = useRef<Map<string, number>>(new Map());
  const demandTimerRef = useRef<number | null>(null);
  // つなぎ直しのシグナル（ice_restart_request・video_pause・restart/rebuild のオファー）を送ってきた相手。
  // 作り直した接続のオファーに、接続を作り直して応答できる（iOS は同じ接続に適用するので作り直さない）
  const recoveryPeersRef = useRef<Set<string>>(new Set());
  const demandDueRef = useRef(0);
  // SFU モード（docs/calls-sfu.md）。mesh の peersRef とは別に、SFU のアダプタと話者ごとの音声を持つ。
  const roomModeRef = useRef<RoomMode>("mesh");
  const sfuAdapterRef = useRef<SfuAdapter | null>(null);
  const sfuAudioRef = useRef<Map<string, { audio: HTMLAudioElement; cleanup: () => void }>>(
    new Map(),
  );
  const sfuStartSeqRef = useRef(0);
  // SFU へ渡すマイクの差し替え（切替と接続後のそろえ直し）を 1 件ずつ、実行時点のマイクで行う。
  // 切替中は切替先（置換待ちの新トラック）を、それ以外は使用中のマイクを送る
  const [sfuMicSync] = useState<SfuMicSync>(() =>
    createSfuMicSync({
      currentAdapter: () => sfuAdapterRef.current,
      desiredMic: () =>
        pendingMicTrackRef.current ?? localStreamRef.current?.getAudioTracks()[0] ?? null,
    }),
  );
  const latestSfuTracksRef = useRef<{ tracks: unknown[]; version: number } | null>(null);
  // アダプタを作る前（join の応答待ちなど）に届いた sfu_reassign。LiveKit の応答のあとで Cloudflare に移る。
  const sfuReassignPendingRef = useRef(false);
  const remoteAudioElements = () => {
    const list: HTMLAudioElement[] = [];
    for (const entry of peersRef.current.values()) if (entry.audio) list.push(entry.audio);
    for (const entry of sfuAudioRef.current.values()) list.push(entry.audio);
    return list;
  };
  /** 相手の映像の一覧を peersRef から作り直す。ピアの作成・破棄・映像のネゴシエーションのたびに呼ぶ。 */
  const refreshRemoteVideos = useCallback(() => {
    const next = new Map<string, RemoteVideo>();
    for (const [sid, entry] of peersRef.current) {
      if (!entry.video) continue;
      next.set(sid, {
        camera: entry.video.camera.receiver.track,
        screen: entry.video.screen.receiver.track,
      });
    }
    setRemoteVideos((prev) => {
      if (prev.size === next.size) {
        let same = true;
        for (const [sid, v] of next) {
          const p = prev.get(sid);
          if (!p || p.camera !== v.camera || p.screen !== v.screen) same = false;
        }
        if (same) return prev;
      }
      return next;
    });
  }, []);
  const pendingEarlyCandidatesRef = useRef<Map<string, RTCIceCandidateInit[]>>(new Map());
  const iceServersRef = useRef<RTCIceServer[]>([{ urls: "stun:stun.cloudflare.com:3478" }]);
  const callGenerationRef = useRef(0);
  // 入室から最初の相手とつながるまでの計測（1 入室につき 1 回だけ送る）
  const connectTimerRef = useRef<CallConnectTimer | null>(null);
  connectTimerRef.current ??= new CallConnectTimer(reportCallConnect);
  const leftSessionIdsRef = useRef<Set<string>>(new Set());
  const cachedAuthHeadersRef = useRef<Headers | null>(null);
  const lastHandledOffersRef = useRef<
    Map<string, { signalId?: string; sdp: string; answer?: Record<string, unknown> }>
  >(new Map());
  const muteSerialQueueRef = useRef<Promise<void>>(Promise.resolve());

  const sendSignalWithRetry = useCallback(
    async (
      channelId: string,
      mySessionId: string,
      targetSessionId: string,
      signal: unknown,
      retries = 2,
    ) => {
      // signal に signal_id がなければ付与して再試行間でも同一 ID を保持 ([P2])
      const signalPayload =
        typeof signal === "object" && signal !== null
          ? {
              signal_id:
                (signal as { signal_id?: string }).signal_id ??
                (typeof crypto !== "undefined" && crypto.randomUUID
                  ? crypto.randomUUID()
                  : `${Date.now()}-${Math.random()}`),
              ...signal,
            }
          : signal;

      for (let attempt = 0; attempt <= retries; attempt++) {
        try {
          await apiClient.request(apiPath`/api/channels/${channelId}/call/signal`, {
            method: "POST",
            body: {
              session_id: mySessionId,
              target_session_id: targetSessionId,
              signal: signalPayload,
            },
          });
          return;
        } catch (err: unknown) {
          const status =
            err instanceof ApiError ? err.status : (err as { status?: number })?.status;
          if (status === 404 || status === 403 || status === 400 || attempt === retries) {
            throw err;
          }
          await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
        }
      }
    },
    [apiClient],
  );

  /**
   * 受信したい映像を相手ごとに決め、変わった相手にだけ `video_pause` を送る（video-demand.ts）。
   * スクロールなどで続けて変わっても 1 回にまとめる。送れなかったら、5 秒後に送り直す。
   */
  const syncVideoDemand = useCallback(
    (delay = 300) => {
      const due = performance.now() + delay;
      if (demandTimerRef.current !== null) {
        // 先に予定した送信の方が早ければ、それにまとめる（送り直しの待ちより、新しい変更を先に送る）
        if (demandDueRef.current <= due) return;
        window.clearTimeout(demandTimerRef.current);
      }
      demandDueRef.current = due;
      demandTimerRef.current = window.setTimeout(() => {
        demandTimerRef.current = null;
        const channelId = currentChannelIdRef.current;
        const mySessionId = sessionIdRef.current;
        if (!channelId || !mySessionId || roomModeRef.current !== "mesh") return;
        const gen = callGenerationRef.current;
        // タイルを描いている文書（別のウィンドウに出している間は、その文書）が見えているか
        const viewDocument =
          videoDocumentRef.current ?? (typeof document === "undefined" ? null : document);
        const documentVisible = !viewDocument || viewDocument.visibilityState === "visible";
        for (const [sid, entry] of peersRef.current) {
          if (!entry.video || entry.pc.connectionState !== "connected") continue;
          const pause = desiredPause({
            visible: {
              camera: remoteVisibleRef.current.get(`${sid}:camera`) === true,
              screen: remoteVisibleRef.current.get(`${sid}:screen`) === true,
            },
            documentVisible,
            cameraUnhealthy: receiveHealthRef.current.get(sid)?.paused === true,
          });
          const sent = sentPauseRef.current.get(sid);
          if (sent?.pc === entry.pc && samePause(sent.pause, pause)) continue;
          const pc = entry.pc;
          // 送っている間に別の変更があっても、届いた順に関係なく新しい番号の方が残る
          sentPauseRef.current.set(sid, { pc, pause });
          void sendSignalWithRetry(channelId, mySessionId, sid, {
            type: VIDEO_PAUSE,
            seq: ++pauseSeqRef.current,
            ...pause,
          }).catch(() => {
            if (callGenerationRef.current !== gen) return;
            if (sentPauseRef.current.get(sid)?.pc === pc) sentPauseRef.current.delete(sid);
            syncVideoDemandRef.current(5_000);
          });
        }
      }, delay);
    },
    [sendSignalWithRetry],
  );
  const syncVideoDemandRef = useRef(syncVideoDemand);
  syncVideoDemandRef.current = syncVideoDemand;

  // アクティブな通話一覧の定期取得 (10秒ごと)
  const pollActiveCalls = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const list = await apiClient.request<ActiveCallSummary[]>("/api/calls/active", { signal });
        if (signal?.aborted || !Array.isArray(list)) return;
        const map = new Map<string, number>();
        const names = new Map<string, string>();
        for (const item of list) {
          if (isActiveCallSummary(item) && item.participant_count > 0) {
            map.set(item.channel_id, item.participant_count);
            for (const participant of item.participants) {
              names.set(
                `${item.channel_id}\0${participant.user_id}`,
                participant.display_name || participant.user_name,
              );
            }
          }
        }
        setActiveCalls((prev) => {
          if (prev.size !== map.size) return map;
          for (const [k, v] of map.entries()) {
            if (prev.get(k) !== v) return map;
          }
          return prev;
        });
        setActiveCallNames((prev) =>
          prev.size === names.size && [...names].every(([id, name]) => prev.get(id) === name)
            ? prev
            : names,
        );
      } catch {}
    },
    [apiClient],
  );

  useEffect(() => {
    const polling = visiblePoll(pollActiveCalls, { interval: 10000 });
    return () => polling.dispose();
  }, [pollActiveCalls]);

  const closeSfu = useCallback(() => {
    sfuStartSeqRef.current++;
    const adapter = sfuAdapterRef.current;
    sfuAdapterRef.current = null;
    adapter?.close();
    // 閉じたアダプタの差し替えを待っている切替・そろえ直しを解放する
    if (adapter) sfuMicSync.closed(adapter);
    for (const entry of sfuAudioRef.current.values()) entry.cleanup();
    sfuAudioRef.current.clear();
  }, [sfuMicSync]);

  const cleanupPeers = useCallback(() => {
    closeSfu();
    roomModeRef.current = "mesh";
    setRoomMode("mesh");
    setCurrentSessionId(null);
    setProcessingFailed(false);
    videoSettingsRef.current = defaultVideoSettings;
    setVideoSettings(defaultVideoSettings);
    setVideoSettingsPending(false);
    setRemoteVideos(new Map());
    setSendQuality(null);
    cpuLimitedRef.current = false;
    latestSfuTracksRef.current = null;
    sfuReassignPendingRef.current = false;
    for (const entry of peersRef.current.values()) {
      entry.recovery?.dispose();
      entry.cleanupAudio?.();
      closePeerConnection(entry.pc);
    }
    peersRef.current.clear();
    uplinkBudgetRef.current = null;
    pendingEarlyCandidatesRef.current.clear();
    sessionUserMapRef.current.clear();
    knownSessionIdsRef.current.clear();
    leftSessionIdsRef.current.clear();
    lastHandledOffersRef.current.clear();
    statsPrevRef.current.clear();
    heartbeatOkAtRef.current = null;
    heartbeatFailuresRef.current = 0;
    audioOnlyPeersRef.current.clear();
    receiveHealthRef.current.clear();
    sentPauseRef.current.clear();
    seenPauseSeqRef.current.clear();
    recoveryPeersRef.current.clear();
    setReceivePausedVideo(new Set());
    if (demandTimerRef.current !== null) window.clearTimeout(demandTimerRef.current);
    demandTimerRef.current = null;
    muteSerialQueueRef.current = Promise.resolve();
    stateSyncFailedRef.current = false;
  }, [closeSfu]);

  const closeMedia = useCallback(() => {
    localVolumeCleanupRef.current?.();
    localVolumeCleanupRef.current = null;

    if (localStreamRef.current) {
      for (const track of localStreamRef.current.getTracks()) {
        track.stop();
      }
      localStreamRef.current = null;
    }
    // 退出した通話の切替先マイクを、次の通話の送信に使わないよう解除して止める
    // （切替の処理は、閉じた接続から解放されたあとで古い通話の要求として破棄する）
    pendingMicTrackRef.current?.stop();
    pendingMicTrackRef.current = null;
    // カメラと画面も止める（退出・切断・アンマウント・アカウント切替はすべてここを通る）
    discardPendingTracks(pendingScreenPicksRef.current);
    for (const slot of VIDEO_SLOTS) {
      localVideoRef.current[slot]?.stop();
      localVideoRef.current[slot] = null;
    }
    setLocalCamera(null);
    setLocalScreen(null);
    wantVideoRef.current = { camera: false, screen: false };
    videoQueueRef.current = Promise.resolve();
  }, []);

  // Provider アンマウント時のクリーンアップ
  useEffect(() => {
    return () => {
      joinAbortRef.current?.abort();
      sseAbortRef.current?.abort();
      cleanupPeers();
      closeMedia();
    };
  }, [cleanupPeers, closeMedia]);

  const leaveCall = useCallback(
    async (options?: { advanceGen?: boolean; abortJoin?: boolean; silent?: boolean }) => {
      const advanceGen = options?.advanceGen ?? true;
      const abortJoin = options?.abortJoin ?? true;
      connectTimerRef.current?.abandon();

      // 世代を進めて古い非同期コールバックや SSE ループを無効化 ([P1])
      if (advanceGen) {
        callGenerationRef.current++;
      }

      // 進行中の joinCall があれば直ちに中断 ([P1])
      if (abortJoin && joinAbortRef.current) {
        joinAbortRef.current.abort();
        joinAbortRef.current = null;
      }

      const channelId = currentChannelIdRef.current;
      const sessionId = sessionIdRef.current;

      if (sseAbortRef.current) {
        sseAbortRef.current.abort();
        sseAbortRef.current = null;
      }

      // まずローカルのメディアおよび接続を即座に停止 ([P2])
      cleanupPeers();
      closeMedia();

      sessionIdRef.current = null;
      setCurrentChannelId(null);
      setConnectionState("idle");
      setError(null);
      setParticipants([]);
      setIsMuted(false);
      setSpeakingUserIds(new Set());
      void pollActiveCalls();

      // 自分の退出音 (ユーザー操作による退出のみ。自動退出・通話切替では鳴らさない)
      if (!options?.silent && channelId && sessionId) {
        playCallSound("leave");
      }

      // サーバーへの退出リクエストはメディア停止後に送信（待たされてもマイク停止や通話切替に影響しないよう非同期発火 [P3]）
      if (channelId && sessionId) {
        void apiClient
          .request(apiPath`/api/channels/${channelId}/call/leave`, {
            method: "POST",
            body: { session_id: sessionId },
          })
          .catch(() => {});
      }
    },
    [apiClient, cleanupPeers, closeMedia, pollActiveCalls],
  );

  // タブ閉じ・アンロード時の退出処理 (fetch keepalive + キャッシュ済み認証ヘッダーによる同期発火 [P2])
  useEffect(() => {
    const handleUnload = () => {
      const channelId = currentChannelIdRef.current;
      const sessionId = sessionIdRef.current;
      if (channelId && sessionId) {
        const payload = JSON.stringify({ session_id: sessionId });
        const url = joinUrl(config.apiBaseUrl, apiPath`/api/channels/${channelId}/call/leave`);
        const headers = cachedAuthHeadersRef.current
          ? new Headers(cachedAuthHeadersRef.current)
          : new Headers();
        headers.set("Content-Type", "application/json");
        try {
          void fetch(url, {
            method: "POST",
            headers,
            body: payload,
            keepalive: true,
          });
        } catch {}
      }
    };

    // つながる前にタブを閉じたら `abandoned` を送り、ページが消える前に keepalive で送り出す。
    // `beforeunload` は離脱の確認で取り消されることがあるので、離脱が決まった `pagehide` だけで行う。
    const handlePageHide = () => {
      connectTimerRef.current?.abandon();
      void getTelemetryReporter().flush({ keepalive: true });
    };
    window.addEventListener("beforeunload", handleUnload);
    window.addEventListener("pagehide", handleUnload);
    window.addEventListener("pagehide", handlePageHide);
    return () => {
      window.removeEventListener("beforeunload", handleUnload);
      window.removeEventListener("pagehide", handleUnload);
      window.removeEventListener("pagehide", handlePageHide);
    };
  }, [config.apiBaseUrl]);

  const syncMuteStateToServer = useCallback(
    (channelId: string, sessionId: string) => {
      // 要求を直列化キューで順次送信し、並列 POST による追い越し・逆転を排除 ([P2])
      const currentPromise = muteSerialQueueRef.current
        .then(async () => {
          const currentChannel = currentChannelIdRef.current;
          const currentSession = sessionIdRef.current;
          if (!currentChannel || !currentSession) return;
          if (currentChannel !== channelId || currentSession !== sessionId) return;
          const targetMuted = isMutedRef.current;
          await apiClient.request(apiPath`/api/channels/${currentChannel}/call/state`, {
            method: "POST",
            body: {
              session_id: currentSession,
              is_muted: targetMuted,
              // 映像に対応していないクライアントは送らない（サーバーは今の値を保つ）
              ...(sessionVideoRef.current
                ? {
                    is_video_on: !!localVideoRef.current.camera,
                    is_screen_sharing: !!localVideoRef.current.screen,
                  }
                : {}),
            },
          });
          if (sessionIdRef.current === currentSession) stateSyncFailedRef.current = false;
        })
        .catch((err) => {
          console.error("Failed to sync mute state to server", err);
          // heartbeat で送り直す（映像の状態が届かないと、相手はタイルを出さない）
          if (sessionIdRef.current === sessionId) stateSyncFailedRef.current = true;
        });

      muteSerialQueueRef.current = currentPromise;
      return currentPromise;
    },
    [apiClient],
  );

  const syncMuteStateToServerRef = useRef(syncMuteStateToServer);
  syncMuteStateToServerRef.current = syncMuteStateToServer;

  const toggleMute = useCallback(async () => {
    const channelId = currentChannelIdRef.current;
    const sessionId = sessionIdRef.current;
    if (!channelId || !sessionId || !localStreamRef.current) return;

    const nextMuted = !isMutedRef.current;
    isMutedRef.current = nextMuted;
    for (const track of localStreamRef.current.getAudioTracks()) {
      track.enabled = !nextMuted;
    }
    if (pendingMicTrackRef.current) pendingMicTrackRef.current.enabled = !nextMuted;
    void sfuAdapterRef.current?.setMuted(nextMuted).catch(() => {});
    setIsMuted(nextMuted);
    playCallSound(nextMuted ? "mute" : "unmute");

    // 自分の参加者アバターにもミュート状態を即座に反映 ([P3])
    setParticipants((prev) =>
      prev.map((p) => (p.session_id === sessionId ? { ...p, is_muted: nextMuted } : p)),
    );

    // 要求を直列化キューで順次送信し、並列 POST による追い越し・逆転を排除 ([P2])
    await syncMuteStateToServer(channelId, sessionId);
  }, [syncMuteStateToServer]);

  const updateSpeakingUser = useCallback((userId: string, isSpeaking: boolean) => {
    setSpeakingUserIds((prev) => {
      const next = new Set(prev);
      if (isSpeaking) next.add(userId);
      else next.delete(userId);

      if (prev.size !== next.size) return next;
      for (const id of next) {
        if (!prev.has(id)) return next;
      }
      return prev;
    });
  }, []);

  // 通話中の定期 heartbeat 送信 (10秒ごと、TTL 30秒に対して安全な間隔) ([P1])
  useEffect(() => {
    if (connectionState !== "connected" || !currentChannelId) {
      return;
    }
    const interval = window.setInterval(() => {
      const channelId = currentChannelIdRef.current;
      const sessionId = sessionIdRef.current;
      const sentGen = callGenerationRef.current;
      if (channelId && sessionId) {
        // 送れなかった状態（ミュート・映像）を送り直す。失敗が確定したときだけ、1 件ずつ（送信中は積まない）。
        // 送り直しも失敗したら、次の heartbeat でまた 1 件。成功するか退出するまで続ける
        if (stateSyncFailedRef.current) {
          stateSyncFailedRef.current = false;
          void syncMuteStateToServerRef.current(channelId, sessionId);
        }
        void apiClient
          .request(apiPath`/api/channels/${channelId}/call/heartbeat`, {
            method: "POST",
            body: { session_id: sessionId },
          })
          .then(() => {
            if (callGenerationRef.current !== sentGen) return;
            heartbeatOkAtRef.current = Date.now();
            heartbeatFailuresRef.current = 0;
          })
          .catch((err: unknown) => {
            if (callGenerationRef.current === sentGen) {
              heartbeatFailuresRef.current += 1;
              if (heartbeatFailuresRef.current === 3) {
                reportWebrtcEvent({ state: "heartbeat_timeout" });
              }
            }
            // 送信時の世代・セッション・チャンネルが現在の通話と一致する場合のみ退出処理を実行 ([P1])
            if (
              callGenerationRef.current !== sentGen ||
              sessionIdRef.current !== sessionId ||
              currentChannelIdRef.current !== channelId
            ) {
              return;
            }
            const status =
              err instanceof ApiError ? err.status : (err as { status?: number })?.status;
            if (status === 404 || status === 403) {
              connectTimerRef.current?.failed();
              void leaveCall({ silent: true });
            }
          });
      }
    }, 10000);

    return () => window.clearInterval(interval);
  }, [apiClient, connectionState, currentChannelId, leaveCall]);

  /**
   * 映像を送っている相手の数。エンコーダーは相手ごとに動くので、多いときは送信を抑える。
   * カメラも画面も止めるよう頼まれた相手には送らないので、数えない。
   */
  const videoPeerCount = () => {
    let n = 0;
    for (const entry of peersRef.current.values()) {
      const video = entry.video;
      // まだつながっていない・切れた相手や、送る track のない種類・止めるよう頼まれた種類は、
      // エンコードしていないので数えない。一時的な disconnected は数える（数が揺れると、ほかの相手の段も揺れる）
      const state = entry.pc.connectionState;
      if (
        video &&
        (state === "connected" || state === "disconnected") &&
        VIDEO_SLOTS.some(
          (slot) =>
            video[slot].sender.track &&
            !entry.remotePause?.[slot] &&
            // 回線の悪化で止めている種類（カメラの paused・audio、画面の audio）もエンコードしていない。
            // 求めた段階ではなく、送信側に最後に設定できた段階で見る（止める設定が拒まれたら、送り続けている）
            sendsVideo(slot, entry.appliedLevel?.[slot] ?? "high"),
        )
      )
        n++;
    }
    return n;
  };

  /**
   * 相手への送信の段階を、音声・カメラ・画面の送信側に反映する。音声は常に優先度を high にし、
   * 音声の保護（段階 `audio`）の間だけ Opus の上限をかける。相手ごとに 1 件ずつ、実行する時点の段階で
   * かける（呼び出しが重なっても、古い段階で上書きしない）。失敗したら、次のポーリングでかけ直す。
   */
  const applyPeerEncodings = useCallback((entry: PeerEntry): Promise<void> => {
    const run = async () => {
      const settings = videoSettingsRef.current;
      const network = entry.quality?.sendLevel ?? "high";
      const preference =
        settings.mode === "voice" ? "low" : settings.mode === "save" ? "medium" : "high";
      const level = lowerLevel(network, preference);
      let failed = false;
      const audioSender = entry.pc.getSenders().find((s) => s.track?.kind === "audio");
      const audioCap = audioBitrateFor(level);
      const applyAudio = audioSender
        ? applyAudioEncoding(audioSender, audioCap).then(
            (applied) => {
              // encodings がまだなく設定できなかったときは、前の値のまま、次のポーリングでかけ直す
              if (applied) entry.appliedAudioCapBps = audioCap;
              else failed = true;
            },
            () => {
              failed = true;
            },
          )
        : Promise.resolve();
      const video = entry.video;
      const count = videoPeerCount();
      const { reasons } = explainSendLevel(network, count, cpuLimitedRef.current, preference);
      await Promise.all([
        applyAudio,
        ...(video ? VIDEO_SLOTS : []).map(async (slot) => {
          const sender = video![slot].sender;
          if (!sender.track) return;
          // 設定と表示の記録で、同じ時点の依頼を使う（設定中に届いた依頼は、次の設定で反映する）
          const requested = entry.remotePause?.[slot] ?? false;
          try {
            const plan = planEncoding(slot, level, count, cpuLimitedRef.current, {
              // 上り回線の予算があれば、上限に予算の割合を掛けた中で、段階の中の細かい刻みを選ぶ
              budgetScale: uplinkBudgetRef.current?.scale,
              motion: slot === "screen" && preferMotion(settings, screenMotionRef.current),
            });
            const encoding =
              slot === "screen"
                ? screenEncoding(plan.encoding, settings, plan.level !== "high" || plan.budgeted)
                : plan.encoding;
            // 予算で下げたら、その分を表示に含める（下の段の解像度まで下げたら、その段を出す）
            const shownLevel = plan.level;
            // 下の段階の解像度まで下げても、予算の元になった段階の理由（人数など）は残す
            const shownReasons: SendReason[] = plan.budgeted ? [...reasons, "budget"] : reasons;
            // 受信側が止めるよう頼んだ種類は送らない（段階はそのまま覚えておき、再開したら戻す）
            await applyVideoEncoding(
              sender,
              slot,
              requested ? { ...encoding, active: false } : encoding,
            );
            // 設定できた種類だけ、表示の段階を進める（拒まれたら前に設定できた段階のまま）
            entry.appliedLevel = { ...entry.appliedLevel, [slot]: shownLevel };
            entry.appliedSend = {
              ...entry.appliedSend,
              [slot]: { reasons: shownReasons, requested },
            };
          } catch {
            // ネゴシエーション前は設定できないことがある。つながったあとで設定し直す。
            failed = true;
          }
        }),
      ]);
      entry.encodingFailed = failed;
    };
    const next = (entry.encodingQueue ?? Promise.resolve()).then(run, run);
    entry.encodingQueue = next;
    return next;
  }, []);

  /** 送信中のカメラと画面を、相手の transceiver に付ける（ピアを作り直したとき・途中参加のとき）。 */
  const attachLocalVideo = useCallback(
    async (entry: PeerEntry) => {
      const video = entry.video;
      if (!video) return;
      for (const slot of VIDEO_SLOTS) {
        // 差し替えを待つ間に送る track が変わったら（カメラの巻き戻しなど）、今の track で付け直す
        for (let i = 0; i < 3; i++) {
          const track = localVideoRef.current[slot];
          if (video[slot].sender.track === track) break;
          await replaceSenderTrack(entry.pc, video[slot].sender, track).catch(() => false);
        }
      }
      await applyPeerEncodings(entry);
    },
    [applyPeerEncodings],
  );

  // つなぎ直しで接続を作り直す（sendMeshOffer は createPeer のあとで作るので、ref で渡す）
  const rebuildPeerRef = useRef<
    (
      channelId: string,
      mySessionId: string,
      sid: string,
      attempts: number,
      isStale: () => boolean,
    ) => Promise<void>
  >(async () => {});

  const createPeer = useCallback(
    (
      channelId: string,
      mySessionId: string,
      targetSessionId: string,
      targetUserId: string,
      iceServers: RTCIceServer[],
      withVideo = false,
      recoveryAttempts = 0,
    ): RTCPeerConnection => {
      const existing = peersRef.current.get(targetSessionId);
      if (existing) {
        existing.recovery?.dispose();
        existing.cleanupAudio?.();
        closePeerConnection(existing.pc);
      }

      const pc = createAudioPeer(iceServers);
      pc.addEventListener("iceconnectionstatechange", () => {
        if (pc.iceConnectionState === "failed") {
          reportWebrtcEvent({ state: "ice_failed" });
        }
      });
      pc.addEventListener("connectionstatechange", () => {
        if (pc.connectionState === "failed") {
          // 1 人の相手との失敗では、計測を終えない（ほかの相手とつながることがある）。
          reportWebrtcEvent({ state: "connection_failed" });
        } else if (pc.connectionState === "connected") {
          // ネゴシエーション前には設定できなかった送信の段階を、つながったところで反映する。
          void applyPeerEncodings(entry);
          // 受信したい映像を伝える（作り直した接続にも送り直す）
          if (entry.video) syncVideoDemandRef.current(0);
          connectTimerRef.current?.connected(() =>
            pc.getStats().then((report) => {
              const items: Record<string, unknown>[] = [];
              report.forEach((v) => items.push(v as Record<string, unknown>));
              return toCandidateType(summarizeStats(items, performance.now()).candidateType);
            }),
          );
        }
      });
      const entry: PeerEntry = {
        pc,
        userId: targetUserId,
        // 作り直すとき、新しい接続の候補がオファーより先に届いて古い接続に保留されていることがある
        // （古い接続の候補は追加に失敗するだけ）
        pendingCandidates: existing ? [...existing.pendingCandidates] : [],
      };

      // peer 作成前に届いていた ICE candidate があればマージ ([P2])
      const earlyCandidates = pendingEarlyCandidatesRef.current.get(targetSessionId);
      if (earlyCandidates && earlyCandidates.length > 0) {
        entry.pendingCandidates.push(...earlyCandidates);
        pendingEarlyCandidatesRef.current.delete(targetSessionId);
      }

      peersRef.current.set(targetSessionId, entry);

      // ICE が切れたら、オファー側は同じ接続で ICE restart し、戻らなければ作り直す。
      // アンサー側はオファー側に頼む（ice-recovery.ts）。
      const generation = callGenerationRef.current;
      const current = () =>
        callGenerationRef.current === generation &&
        peersRef.current.get(targetSessionId) === entry &&
        roomModeRef.current === "mesh";
      // 映像の相手（Web）と、つなぎ直しのシグナルを送ってきた相手だけ、接続を作り直す
      const canRebuild = () => !!entry.video || recoveryPeersRef.current.has(targetSessionId);
      const recovery = new IceRecovery({
        pc,
        offerer: mySessionId.localeCompare(targetSessionId) < 0,
        attemptsSoFar: recoveryAttempts,
        canRebuild,
        restart: async () => {
          if (!current()) return false;
          const offer = await createIceRestartOffer(pc, { rollback: !canRebuild() });
          if (!offer?.sdp || !current()) return false;
          const signal = await meshOfferSignal(entry.video, offer.sdp, { restart: true });
          if (!signal || !current()) return false;
          await sendSignalWithRetry(channelId, mySessionId, targetSessionId, signal);
          return true;
        },
        rebuild: async () => {
          if (!current()) return;
          await rebuildPeerRef.current(
            channelId,
            mySessionId,
            targetSessionId,
            recovery.attemptCount,
            () => callGenerationRef.current !== generation,
          );
        },
        request: async () => {
          if (!current()) return;
          await sendSignalWithRetry(channelId, mySessionId, targetSessionId, {
            type: ICE_RESTART_REQUEST,
          });
        },
      });
      entry.recovery = recovery;

      if (localStreamRef.current) {
        for (const track of localStreamRef.current.getAudioTracks()) {
          pc.addTrack(track, localStreamRef.current);
        }
        // 音声の優先度は最初からかける（つながったときにもかけ直す）
        void applyPeerEncodings(entry);
      }
      // オファー側だけが映像の transceiver を足す。アンサー側は相手のオファーから受け取る。
      if (withVideo) {
        entry.video = addVideoTransceivers(pc);
        void attachLocalVideo(entry);
      }
      refreshRemoteVideos();

      pc.onicecandidate = (event) => {
        if (event.candidate) {
          void sendSignalWithRetry(channelId, mySessionId, targetSessionId, {
            type: "candidate",
            candidate: event.candidate.toJSON(),
          }).catch(() => {});
        }
      };

      pc.ontrack = (event) => {
        // 映像は transceiver の受信側から直接取る（refreshRemoteVideos）。ここは音声だけ。
        if (event.track.kind !== "audio") return;
        const stream = event.streams[0];
        if (!stream) return;

        const audio = new Audio();
        audio.srcObject = stream;
        entry.audio = audio;
        // 保存済みの出力先を適用してから再生を始め、既定スピーカーから漏れないようにする
        const startPlayback = () => {
          if (entry.audio !== audio) return;
          audio.autoplay = true;
          void audio.play().catch(() => {});
        };
        if (speakerIdRef.current) {
          // 出力先の適用は通常の変更と同じ直列キューに入れる。
          // 適用に失敗した場合のフォールバック・既存参加者への反映・選択値の再確認もキュー側で行う
          void applySpeakerToAll().then(startPlayback);
        } else {
          startPlayback();
        }

        const stopMeter = createVolumeMeter(stream, (speaking) => {
          updateSpeakingUser(targetUserId, speaking);
        });

        entry.cleanupAudio = () => {
          stopMeter();
          updateSpeakingUser(targetUserId, false);
          audio.pause();
          audio.srcObject = null;
        };
      };

      return pc;
    },
    [
      applyPeerEncodings,
      applySpeakerToAll,
      attachLocalVideo,
      refreshRemoteVideos,
      sendSignalWithRetry,
      updateSpeakingUser,
    ],
  );

  /**
   * 相手へオファーを送る。双方が映像に対応していれば、映像の m-line を足して SDP を圧縮して送る。
   * 上限（MAX_SIGNAL_BYTES）を超える・サーバーに断られたら、音声だけのオファーで作り直す
   * （映像のせいで音声までつながらなくなることを防ぐ）。
   */
  const sendMeshOffer = useCallback(
    async (
      channelId: string,
      mySessionId: string,
      target: Pick<CallParticipant, "session_id" | "user_id" | "video_capable">,
      iceServers: RTCIceServer[],
      isStale: () => boolean,
      /** つなぎ直しで作り直すとき（`{ rebuild: true }`）。相手も接続を作り直す。 */
      extra: Record<string, unknown> = {},
      recoveryAttempts = 0,
    ) => {
      const prepare = async (withVideo: boolean) => {
        const pc = createPeer(
          channelId,
          mySessionId,
          target.session_id,
          target.user_id,
          iceServers,
          withVideo,
          recoveryAttempts,
        );
        const offer = await pc.createOffer();
        if (isStale()) {
          closePeerConnection(pc);
          return null;
        }
        await pc.setLocalDescription(offer);
        if (isStale()) {
          closePeerConnection(pc);
          return null;
        }
        if (!withVideo)
          return { type: "offer", sdp: offer.sdp, ...extra } as Record<string, unknown>;
        const video = peersRef.current.get(target.session_id)?.video;
        if (!video || !offer.sdp) return {};
        return (await meshOfferSignal(video, offer.sdp, extra)) ?? {};
      };
      const withVideo =
        sessionVideoRef.current &&
        target.video_capable === true &&
        !audioOnlyPeersRef.current.has(target.session_id);
      let signal = await prepare(withVideo);
      if (!signal) return;
      if (withVideo && signal.type) {
        try {
          await sendSignalWithRetry(channelId, mySessionId, target.session_id, signal);
          return;
        } catch (err) {
          const status =
            err instanceof ApiError ? err.status : (err as { status?: number })?.status;
          if (status !== 400) throw err;
        }
      }
      if (withVideo) {
        console.warn("Video offer did not fit the signal limit; offering audio only");
        if (isStale()) return;
        signal = await prepare(false);
        if (!signal) return;
      }
      await sendSignalWithRetry(channelId, mySessionId, target.session_id, signal);
    },
    [createPeer, sendSignalWithRetry],
  );
  rebuildPeerRef.current = async (channelId, mySessionId, sid, attempts, isStale) => {
    const target = participantsRef.current.find((p) => p.session_id === sid);
    if (!target || leftSessionIdsRef.current.has(sid)) return;
    await sendMeshOffer(
      channelId,
      mySessionId,
      target,
      iceServersRef.current,
      isStale,
      { rebuild: true },
      attempts,
    );
  };

  const switchMicrophone = useCallback(
    async (deviceId: string, expectedGen: number): Promise<boolean> => {
      // 直列化されたキューの中で、直前の切替が確定した後の最新ストリームを取得する
      const oldStream = localStreamRef.current;
      if (!oldStream || !sessionIdRef.current) return true;
      const gen = callGenerationRef.current;
      // 予約時と異なる通話（退出・再参加を挟んだ場合）への要求は破棄する
      if (gen !== expectedGen) return true;
      let newStream: MediaStream;
      // 取得に使う設定。差し替えまで済んだら、通話に反映済みの設定として記録する
      const processing = loadCallAudioProcessing();
      try {
        newStream = (await acquireMicStream(deviceId, false, processing)).stream;
      } catch {
        // 取得中に退出・再参加した場合は、旧通話の失敗として扱わない
        if (callGenerationRef.current !== gen) return true;
        toast.error(t("call.micSwitchFailed"));
        return false;
      }
      // 取得中に退出・切替があった場合は破棄
      if (callGenerationRef.current !== gen || localStreamRef.current !== oldStream) {
        for (const track of newStream.getTracks()) track.stop();
        return true;
      }
      const newTrack = newStream.getAudioTracks()[0];
      if (!newTrack) {
        for (const track of newStream.getTracks()) track.stop();
        return false;
      }
      const stopNewStream = () => {
        for (const track of newStream.getTracks()) track.stop();
      };
      const oldTrack = oldStream.getAudioTracks()[0] ?? null;
      // 送信側へ渡す前にミュート状態を設定し、置換待ち中のミュート操作も新トラックへ反映する
      newTrack.enabled = !isMutedRef.current;
      pendingMicTrackRef.current = newTrack;
      const replaced: { pc: RTCPeerConnection; sender: RTCRtpSender }[] = [];
      const isStale = () =>
        callGenerationRef.current !== gen || localStreamRef.current !== oldStream;
      const clearPending = () => {
        if (pendingMicTrackRef.current === newTrack) pendingMicTrackRef.current = null;
      };
      // 待機中に同じ通話へ追加されたピアも取りこぼさないよう、未置換の送信側が無くなるまで走査し直す。
      // 世代が変われば isStale() で中止するので、別通話のピアには触れない
      const done = new Set<RTCRtpSender>();
      const nextSender = () => {
        for (const { pc } of peersRef.current.values()) {
          const sender = pc.getSenders().find((s) => s.track?.kind === "audio");
          if (sender && !done.has(sender)) return { pc, sender };
        }
        return null;
      };
      // 閉じた接続の差し替えは解決しないことがあるので、閉じたら待たずに次へ進む
      const revertMesh = () =>
        Promise.all(
          replaced.map(({ pc, sender }) =>
            replaceSenderTrack(pc, sender, oldTrack).catch(() => {}),
          ),
        );
      // SFU のアダプタも、送信側の 1 つとして差し替える。mesh の差し替えを待つあいだに作られたアダプタも
      // 対象にするため、差し替える直前に読む（それより後に作られたものは startSfu が今のマイクにそろえる）。
      // 差し替えは接続後のそろえ直しと同じキューで行い、送るマイクは実行時点の最新を読む。
      // 戻すときは、置換待ちを解除してから同じキューで使用中のマイクにそろえ直す。新トラックは、SFU がそれを使わなくなってから止める。
      const revertSfu = async () => {
        const adapter = sfuAdapterRef.current;
        if (adapter) await sfuMicSync.sync(adapter).catch(() => {});
      };
      try {
        for (let next = nextSender(); next && !isStale(); next = nextSender()) {
          done.add(next.sender);
          if (await replaceSenderTrack(next.pc, next.sender, newTrack)) replaced.push(next);
        }
        const sfuAdapter = isStale() ? null : sfuAdapterRef.current;
        if (sfuAdapter) await sfuMicSync.sync(sfuAdapter);
      } catch (err) {
        console.error("Failed to replace mic track", err);
        // 置換済みの送信側を旧トラックへ戻し、旧マイクを維持する
        await revertMesh();
        clearPending();
        await revertSfu();
        stopNewStream();
        if (isStale()) return true;
        toast.error(t("call.micSwitchFailed"));
        return false;
      }
      clearPending();
      // 置換待ちの間に退出・通話切替があった場合は、新しいストリームを破棄する
      if (isStale()) {
        await revertMesh();
        await revertSfu();
        stopNewStream();
        return true;
      }
      // 置換待ちの解除と使用中のストリームの更新は同期的に続けて行い、キューの次の処理が旧マイクを読まないようにする。
      // 置換待ちの間のミュート操作を取りこぼさないよう、切替直前に最新状態を反映する
      newTrack.enabled = !isMutedRef.current;
      localVolumeCleanupRef.current?.();
      localStreamRef.current = newStream;
      adoptMicrophone(newStream);
      localVolumeCleanupRef.current = createVolumeMeter(newStream, (speaking) => {
        updateSpeakingUser(effectiveUserId, speaking && !isMutedRef.current);
      });
      for (const track of oldStream.getTracks()) track.stop();
      activeMicIdRef.current = deviceId;
      appliedProcessingRef.current = processing;
      // 取り直しのあいだに設定がまた変わっていたら、もう一度取り直す
      if (!sameCallAudioProcessing(loadCallAudioProcessing(), processing))
        enqueueProcessingRef.current?.();
      return true;
    },
    [effectiveUserId, sfuMicSync, t, updateSpeakingUser],
  );

  // 連続した切替が同じ旧ストリームを参照して競合しないよう、1 件ずつ実行する
  const micSwitchQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const micRequestSeqRef = useRef(0);
  // 切替を予約する。失敗し、より新しい選択も無ければ、使用中のマイクへ表示と保存値を戻す
  const enqueueMicSwitch = useCallback(
    (deviceId: string, gen: number, reason: "device" | "processing" = "device") => {
      // 要求ごとの連番で「より新しい要求が無いか」を判定する（A→B→A のような同一 ID の再選択でも食い違わない）
      const seq = ++micRequestSeqRef.current;
      const run = micSwitchQueueRef.current.then(async () => {
        // 音声処理の変更による取り直しは、先の取り直しで最新の設定・同じマイクに反映済みなら省く
        if (
          reason === "processing" &&
          activeMicIdRef.current === deviceId &&
          sameCallAudioProcessing(loadCallAudioProcessing(), appliedProcessingRef.current)
        )
          return;
        const ok = await switchMicrophone(deviceId, gen);
        if (micRequestSeqRef.current !== seq || callGenerationRef.current !== gen) return;
        setProcessingFailed(
          !ok && !sameCallAudioProcessing(loadCallAudioProcessing(), appliedProcessingRef.current),
        );
        if (!ok) {
          appliedMicIdRef.current = activeMicIdRef.current;
          saveSelectedDevice("mic", activeMicIdRef.current);
        }
      });
      micSwitchQueueRef.current = run.catch(() => {});
      return run;
    },
    [switchMicrophone],
  );
  const setMicrophone = useCallback(
    (deviceId: string) => {
      appliedMicIdRef.current = deviceId;
      saveSelectedDevice("mic", deviceId);
      return enqueueMicSwitch(deviceId, callGenerationRef.current);
    },
    [enqueueMicSwitch],
  );

  const setSpeaker = useCallback(
    async (deviceId: string) => {
      speakerIdRef.current = deviceId;
      saveSelectedDevice("speaker", deviceId);
      await applySpeakerToAll();
    },
    [applySpeakerToAll],
  );

  // 設定画面や他タブでの変更を反映 (通話中なら送信マイクと再生中の出力先にも適用する)
  useEffect(
    () =>
      subscribeSelectedDevices(() => {
        const micId = loadSelectedDevice("mic");
        const speakerId = loadSelectedDevice("speaker");
        setSelectedMicId(micId);
        setSelectedSpeakerId(speakerId);
        // カメラは切替の処理を通す。送信中なら取り直しに成功してから表示を変え、表示は送っているカメラに合わせる
        const cameraId = loadSelectedDevice("camera");
        if (cameraId !== cameraIdRef.current) void setCameraRef.current(cameraId);
        if (micId !== appliedMicIdRef.current) {
          appliedMicIdRef.current = micId;
          // 通話外・切断後の選択も「より新しい要求」として扱い、進行中の切替失敗で上書きされないようにする
          micRequestSeqRef.current++;
          if (localStreamRef.current && sessionIdRef.current) {
            void enqueueMicSwitch(micId, callGenerationRef.current);
          }
        }
        if (speakerId !== speakerIdRef.current) {
          speakerIdRef.current = speakerId;
          void applySpeakerToAll();
        }
      }),
    [applySpeakerToAll, enqueueMicSwitch],
  );

  // 音声処理（AI ノイズ除去・標準の 3 つの処理）を変えたら、通話中のマイクを同じ設定で取り直して差し替える。
  // 取り直しはマイク切替と同じキューで行うので、切替中の操作と競合しない。
  // 比べる相手は通話に反映済みの設定（appliedProcessingRef）で、取り直しが成功したときだけ更新する。
  // 失敗したら古い設定のままなので、次の変更で取り直す。
  useEffect(() => {
    const enqueue = () => {
      if (sameCallAudioProcessing(loadCallAudioProcessing(), appliedProcessingRef.current)) {
        setProcessingFailed(false);
        return;
      }
      if (localStreamRef.current && sessionIdRef.current) {
        void enqueueMicSwitch(appliedMicIdRef.current, callGenerationRef.current, "processing");
      }
    };
    enqueueProcessingRef.current = enqueue;
    return subscribeCallAudioProcessing(enqueue);
  }, [enqueueMicSwitch]);

  // ---- 映像の開始・停止（docs/calls.md「映像と画面共有」） ----

  /** 枠（カメラ・画面）の送信トラックを替え、全ピアに反映してサーバーへ状態を送る。 */
  const setLocalVideo = useCallback(
    async (slot: VideoSlot, track: MediaStreamTrack | null, sync = true): Promise<boolean> => {
      const prev = localVideoRef.current[slot];
      const sessionId = sessionIdRef.current;
      const gen = callGenerationRef.current;
      const flag = slot === "camera" ? "is_video_on" : "is_screen_sharing";
      const show = (value: MediaStreamTrack | null) => {
        localVideoRef.current[slot] = value;
        if (slot === "camera") setLocalCamera(value);
        else setLocalScreen(value);
        setParticipants((list) =>
          list.map((p) => (p.session_id === sessionId ? { ...p, [flag]: !!value } : p)),
        );
      };
      show(track);
      // 画面を差し替えたら、動きの判定は「静か」から数え直す。前の共有で動きが多いと判定していても、
      // 新しい共有に動きの多い表をかけない（判定のやり直しは次のポーリング）
      if (slot === "screen") screenMotionRef.current = false;
      // 接続中のピアが差し替えを拒んだら（交渉済みの条件に合わないなど）、全ピアを元の track に戻す。
      // 接続が閉じて差し替えが打ち切られたものは、拒否として扱わない
      let rejected = false;
      await Promise.all(
        [...peersRef.current.values()].map(async (entry) => {
          const video = entry.video;
          if (!video) return;
          try {
            await replaceSenderTrack(entry.pc, video[slot].sender, track);
          } catch {
            if (entry.pc.signalingState !== "closed") rejected = true;
          }
        }),
      );
      // 送信の設定は、全ピアの差し替えが終わってからまとめてかける。人数の上限は全ピアの送る track で
      // 決まるので、途中でかけると、まだ差し替えていないピアの分を数え違える（Android の setLocalVideo と同じ）
      const applyAll = () =>
        Promise.all(
          [...peersRef.current.values()]
            .filter((entry) => entry.video)
            .map((entry) => applyPeerEncodings(entry)),
        );
      if (rejected && track) {
        // 差し替えを待つ間に退出・SFU への切り替えがあった（新しい track は外され、止められている）。
        // 元の track も戻さずに止める
        const left = () =>
          callGenerationRef.current !== gen ||
          sessionIdRef.current !== sessionId ||
          localVideoRef.current[slot] !== track;
        const abandon = () => {
          track.stop();
          if (prev && prev !== track) prev.stop();
          return false;
        };
        if (left()) return abandon();
        // 先に送る track を元に戻す。巻き戻しの間に参加したピアは、元の track を付ける
        // （付けている途中で変わったものは、attachLocalVideo が付け直す）
        show(prev);
        // 新しい track を載せた送信側をすべて元に戻す（差し替えの間に参加し、新しい track で
        // つながったピアも含める）
        await Promise.all(
          [...peersRef.current.values()].map(async (entry) => {
            const sender = entry.video?.[slot].sender;
            if (sender && sender.track === track)
              await replaceSenderTrack(entry.pc, sender, prev).catch(() => false);
          }),
        );
        // 巻き戻しを待つ間に退出していたら、元の track は退出の処理が止めている（表示中だったため）
        track.stop();
        if (callGenerationRef.current !== gen || sessionIdRef.current !== sessionId) {
          prev?.stop();
          return false;
        }
        // 戻した track の数で、全ピアの設定をかけ直す（失敗の前に差し替えたピアの数え違いを残さない）
        await applyAll();
        return false;
      }
      await applyAll();
      if (prev && prev !== track) prev.stop();
      const channelId = currentChannelIdRef.current;
      // 応答は待たない。待つと、次の操作（特に停止）が応答の遅れの分だけ遅れる。送信は直列で、送る時点の状態を読む
      if (sync && channelId && sessionId) void syncMuteStateToServer(channelId, sessionId);
      return true;
    },
    [applyPeerEncodings, syncMuteStateToServer],
  );

  /** SFU に移ったら映像を止める（SFU は音声だけ。サーバーも映像の状態を落とす）。 */
  const enterSfuMode = useCallback(() => {
    roomModeRef.current = "sfu";
    setRoomMode("sfu");
    discardPendingTracks(pendingScreenPicksRef.current);
    for (const slot of VIDEO_SLOTS) {
      localVideoRef.current[slot]?.stop();
      localVideoRef.current[slot] = null;
    }
    wantVideoRef.current = { camera: false, screen: false };
    setLocalCamera(null);
    setLocalScreen(null);
    setSendQuality(null);
    setParticipants((list) => list.map(withoutVideo));
  }, []);

  const enqueueVideo = useCallback((task: () => Promise<void>) => {
    const run = videoQueueRef.current.then(task);
    videoQueueRef.current = run.catch(() => {});
    return run;
  }, []);

  // Changes share the video queue with capture and replacement. Never reopen the picker.
  const changeVideoSettings = useCallback(
    (patch: Partial<VideoSettings>) => {
      const gen = callGenerationRef.current;
      setVideoSettingsPending(true);
      void enqueueVideo(async () => {
        if (gen !== callGenerationRef.current || roomModeRef.current !== "mesh") return;
        const prev = videoSettingsRef.current;
        const next = { ...prev, ...patch };
        const track = localVideoRef.current.screen;
        if (
          track?.readyState === "live" &&
          (prev.height !== next.height || prev.fps !== next.fps)
        ) {
          await track.applyConstraints(screenConstraints(next));
          if (gen !== callGenerationRef.current || roomModeRef.current !== "mesh") return;
        }
        videoSettingsRef.current = next;
        setVideoSettings(next);
        if (track?.readyState === "live")
          track.contentHint = preferMotion(next, screenMotionRef.current) ? "motion" : "detail";
        await Promise.all([...peersRef.current.values()].map(applyPeerEncodings));
      })
        .catch(() => {
          if (gen === callGenerationRef.current) toast.error(t("call.qualityChangeFailed"));
        })
        .finally(() => {
          if (gen === callGenerationRef.current) setVideoSettingsPending(false);
        });
    },
    [applyPeerEncodings, enqueueVideo, t],
  );

  /**
   * 映像のオン・オフ。押した時点で、どの通話（世代とセッション）の、どちらの操作かを決めてからキューに積む。
   * 退出して別の通話に入ったあとで、古い操作を新しい通話に当てないため。停止は、キューを待たずにすぐ送信を止める。
   */
  const startOrStopVideo = useCallback(
    (slot: VideoSlot, devices?: MediaDevices) => {
      const gen = callGenerationRef.current;
      const session = sessionIdRef.current;
      if (!session || roomModeRef.current !== "mesh" || !sessionVideoRef.current)
        return Promise.resolve();
      const want = !wantVideoRef.current[slot];
      wantVideoRef.current[slot] = want;
      const seq = ++videoOpSeqRef.current[slot];
      /** この操作のあとに操作がなければ、希望をオフに戻す */
      const giveUp = () => {
        if (videoOpSeqRef.current[slot] === seq) wantVideoRef.current[slot] = false;
      };
      // 止めた track は何も送らない。ピアからの取り外しとサーバーへの通知はキューで続ける
      if (!want) {
        localVideoRef.current[slot]?.stop();
        if (slot === "screen") discardPendingTracks(pendingScreenPicksRef.current);
      }
      // 画面の選択は、クリックの処理の中で開く（キューを待つと、操作による許可が切れて開けない）。
      // 採用はキューで行う。採用しないと決まったら（停止・退出を含む）、キューを待たずに止める
      const pickedSettings = videoSettingsRef.current;
      const screenPick =
        slot === "screen" && want
          ? pendingTrack(acquireScreen(devices, pickedSettings), pendingScreenPicksRef.current)
          : null;
      const discardPick = () => screenPick?.discard();
      const stale = () =>
        callGenerationRef.current !== gen ||
        sessionIdRef.current !== session ||
        roomModeRef.current !== "mesh";
      return enqueueVideo(async () => {
        if (stale()) {
          discardPick();
          return;
        }
        // 処理は、押した操作（want）のとおりに行う。オフの操作は外すだけで、取り直しはしない
        // （オフ・オンと続けて押したとき、取り直しは後のオンの処理だけが行う）
        if (!want) {
          if (localVideoRef.current[slot]) await setLocalVideo(slot, null);
          return;
        }
        // オンの操作のあとでオフにした
        if (!wantVideoRef.current[slot]) {
          discardPick();
          return;
        }
        // オフの操作で止めた track は、キューがまだ外していなくても「無い」と扱い、取り直す
        if (localVideoRef.current[slot]?.readyState === "live") {
          discardPick();
          return;
        }
        let acquired: AcquiredCamera | MediaStreamTrack;
        try {
          acquired =
            slot === "screen"
              ? await (screenPick?.promise ?? acquireScreen(undefined, videoSettingsRef.current))
              : await acquireCamera(cameraIdRef.current);
        } catch (err) {
          if (stale()) return;
          giveUp();
          const name = (err as Error).name;
          if (slot === "screen") {
            // 共有する画面を選ばずに閉じたときも NotAllowedError になる。知らせない。
            if (name !== "NotAllowedError" && name !== "AbortError")
              toast.error(t("call.screenShareFailed"));
          } else {
            toast.error(
              name === "NotAllowedError" || name === "PermissionDeniedError"
                ? t("call.cameraPermissionDenied")
                : name === "NotFoundError" || name === "DevicesNotFoundError"
                  ? t("call.cameraNotFound")
                  : t("call.cameraFailed"),
            );
          }
          return;
        }
        const track = "track" in acquired ? acquired.track : acquired;
        if (screenPick?.dropped || stale() || !wantVideoRef.current[slot]) {
          discardPick();
          track.stop();
          return;
        }
        // 採用を待つ間に、ブラウザーの「共有を停止」などで止まっていた
        if (track.readyState !== "live") {
          discardPick();
          giveUp();
          return;
        }
        if (slot === "screen") {
          const settings = videoSettingsRef.current;
          if (settings.height !== pickedSettings.height || settings.fps !== pickedSettings.fps) {
            try {
              await track.applyConstraints(screenConstraints(settings));
            } catch {
              const cancelled = screenPick?.dropped || stale();
              discardPick();
              if (!cancelled) {
                giveUp();
                toast.error(t("call.screenShareFailed"));
              }
              return;
            }
            if (
              screenPick?.dropped ||
              stale() ||
              !wantVideoRef.current.screen ||
              track.readyState !== "live"
            ) {
              if (!screenPick?.dropped && !stale()) giveUp();
              discardPick();
              return;
            }
          }
          screenPick?.adopt();
          track.contentHint = preferMotion(settings, false) ? "motion" : "detail";
        }
        // ブラウザーの「共有を停止」やカメラの取り外しで止まったら、状態も戻す
        track.addEventListener("ended", () => {
          if (localVideoRef.current[slot] !== track) return;
          wantVideoRef.current[slot] = false;
          void enqueueVideo(async () => {
            if (localVideoRef.current[slot] === track) await setLocalVideo(slot, null);
          });
        });
        if (!(await setLocalVideo(slot, track))) {
          giveUp();
          toast.error(t(slot === "camera" ? "call.cameraFailed" : "call.screenShareFailed"));
          return;
        }
        // 送り始めるまでの間に止まった（ended の通知は、送信中と登録する前に来て無視されている）
        if (track.readyState !== "live" && localVideoRef.current[slot] === track) {
          giveUp();
          await setLocalVideo(slot, null);
          return;
        }
        if ("track" in acquired && acquired.fellBack) toast.warning(t("call.cameraFellBack"));
      });
    },
    [enqueueVideo, setLocalVideo, t],
  );
  const toggleCamera = useCallback(() => startOrStopVideo("camera"), [startOrStopVideo]);
  const toggleScreenShare = useCallback(
    (devices?: MediaDevices) => startOrStopVideo("screen", devices),
    [startOrStopVideo],
  );
  /** 画面共有を止める。止めると決めた後（共有していない・停止の途中）なら何もしない。 */
  const stopScreenShare = useCallback(
    () => (wantVideoRef.current.screen ? startOrStopVideo("screen") : Promise.resolve()),
    [startOrStopVideo],
  );

  /** カメラの選択。通話中にカメラを送っていれば取り直し、取れたときだけ選択を確定する。 */
  const setCamera = useCallback(
    (deviceId: string) => {
      // 選択の連番。より新しい選択を反映済みなら、古い要求は表示も保存値も変えない
      const seq = ++cameraSelectSeqRef.current;
      const commit = () => {
        if (cameraCommittedSeqRef.current > seq) return;
        cameraCommittedSeqRef.current = seq;
        // 保存は同じタブの購読にも届くので、先に反映しておく（購読から setCamera を呼び直さない）
        cameraIdRef.current = deviceId;
        setSelectedCameraId(deviceId);
        saveSelectedDevice("camera", deviceId);
      };
      // カメラを送っていない（起動中でもない）なら、選ぶだけ
      if (!wantVideoRef.current.camera) {
        commit();
        return Promise.resolve();
      }
      // 送信中または起動中。起動と同じキューに積むので、起動が済んでから選んだカメラに替える
      const gen = callGenerationRef.current;
      const session = sessionIdRef.current;
      return enqueueVideo(async () => {
        // 後から選び直していれば、その要求に任せる
        if (callGenerationRef.current !== gen || cameraSelectSeqRef.current !== seq) return;
        const current = localVideoRef.current.camera;
        // 起動に失敗した、またはその間にオフにした。次にオンにするときに使う
        if (!current || !wantVideoRef.current.camera) {
          commit();
          return;
        }
        // 取得を待つ間のオン・オフの操作を見分ける
        const opSeq = videoOpSeqRef.current.camera;
        let track: MediaStreamTrack;
        try {
          // 選んだカメラが使えないときは、別のカメラに替えずに失敗にする（今の映像を送り続ける）
          track = (await acquireCamera(deviceId, { exact: true })).track;
        } catch {
          if (callGenerationRef.current === gen) toast.error(t("call.cameraSwitchFailed"));
          return;
        }
        if (
          callGenerationRef.current !== gen ||
          localVideoRef.current.camera !== current ||
          // 取得を待つ間にオフにした（オフ・オンと押したときも）。切り替え先の映像は送らず、選択だけを
          // 確定して、後のオンの処理に送信を任せる
          !wantVideoRef.current.camera ||
          videoOpSeqRef.current.camera !== opSeq
        ) {
          track.stop();
          if (callGenerationRef.current === gen) commit();
          return;
        }
        // 取得を待つ間に選び直した。送らずに、新しい要求に任せる（失敗しても今のカメラと表示のまま）
        if (cameraSelectSeqRef.current !== seq) {
          track.stop();
          return;
        }
        track.addEventListener("ended", () => {
          if (localVideoRef.current.camera !== track) return;
          wantVideoRef.current.camera = false;
          void enqueueVideo(async () => {
            if (localVideoRef.current.camera === track) await setLocalVideo("camera", null);
          });
        });
        const switched = await setLocalVideo("camera", track, false);
        // 差し替えを待つ間に退出していたら、古い通話の選択を保存しない
        if (callGenerationRef.current !== gen || sessionIdRef.current !== session) return;
        if (!switched) {
          toast.error(t("call.cameraSwitchFailed"));
          return;
        }
        commit();
      });
    },
    [enqueueVideo, setLocalVideo, t],
  );

  setCameraRef.current = setCamera;

  // mesh の通話中は、相手ごとの回線の状態を読み、送信の段階と音声の保護を決める（media-quality.ts、
  // docs/calls.md「音声の保護」）。音声だけの通話でも、Opus の上限のために読む。
  // 止める条件: SFU に移った・退出した・切断した。タブが非表示でも送信は続くので止めない。
  const hasLocalVideo = !!localCamera || !!localScreen;
  const hasLocalVideoRef = useRef(hasLocalVideo);
  hasLocalVideoRef.current = hasLocalVideo;
  useEffect(() => {
    if (!hasLocalVideo) setSendQuality(null);
  }, [hasLocalVideo]);
  useEffect(() => {
    if (roomMode !== "mesh" || connectionState !== "connected") {
      setSendQuality(null);
      return;
    }
    let disposed = false;
    let inFlight = false;
    let lastCount = -1;
    let lastCpu = false;
    let cpuHoldUntil = 0;
    uplinkBudgetRef.current = null;
    let motion = new ScreenMotion();
    let frames = new FrameRate();
    let motionTrack: MediaStreamTrack | null = null;
    screenMotionRef.current = false;
    // 動きの判定で変えた画面の track の種類を、文字の鮮明さを優先する既定（rtc-video.ts）に戻す
    const resetHint = () => {
      if (motionTrack && motionTrack.readyState === "live")
        motionTrack.contentHint = preferMotion(videoSettingsRef.current, false)
          ? "motion"
          : "detail";
    };
    const tick = async () => {
      // 前の取得が終わる前に次を始めない
      if (inFlight) return;
      inFlight = true;
      try {
        const budget = (uplinkBudgetRef.current ??= new UplinkBudget());
        const entries = [...peersRef.current.values()].filter(
          (e) => e.pc.connectionState === "connected",
        );
        const now = performance.now();
        const changed = new Set<PeerEntry>();
        // この回に新しく判定できた読み取り（予算に渡す）。取得に失敗した・同じ統計で無視した相手は入れない
        const fresh: BudgetReading[] = [];
        const screen = localVideoRef.current.screen;
        // 画面の入力のコマ数。接続ごとの値は、その接続の送信の上限で頭打ちになるので、全接続から選ぶ
        const screenSources: { fps: number | null; maxFramerate?: number }[] = [];
        await Promise.all(
          entries.map(async (entry) => {
            let snapshot: StatsSnapshot;
            try {
              snapshot = await statsCacheRef.current.read(entry.pc);
            } catch {
              return;
            }
            if (screen) {
              const sender = entry.video?.screen.sender;
              screenSources.push({
                fps: screenInputFps(snapshot.items, screen.id),
                maxFramerate:
                  sender?.track === screen
                    ? sender.getParameters().encodings?.[0]?.maxFramerate
                    : undefined,
              });
            }
            const quality = (entry.quality ??= new LinkQuality());
            const before = quality.sendLevel;
            const readingBefore = quality.reading;
            // 時刻は統計を読み始めた時刻（ほかの読み手が少し前に読んだ値を使うことがある）
            const result = quality.push(sampleLink(snapshot.items, snapshot.at));
            if (quality.reading && quality.reading !== readingBefore)
              fresh.push({
                congested: quality.reading.congested,
                observed: quality.reading.observed,
                key: entry.pc,
              });
            if (!result) return;
            changed.add(entry);
            // テレメトリーは従来どおり、自分が映像を送っている間の、映像の相手の段階の変化だけ
            // （entry.video は映像を交渉済みというだけで、音声だけの通話でも Web 同士なら付いている）
            if (!entry.video || !hasLocalVideoRef.current) return;
            if (result.level === "high") reportWebrtcEvent({ state: "recovered" });
            else if (before === "high")
              reportWebrtcEvent({
                state: "poor_quality",
                rttMs: result.reading.rttRiseMs ?? undefined,
                lossRatio: result.reading.lossRatio ?? undefined,
              });
          }),
        );
        if (disposed || uplinkBudgetRef.current !== budget) return;
        // CPU が足りないと見たら、しばらく全員の送信を抑えたままにする（抑えると制限が消えて、すぐ戻すと揺れる）
        if (entries.some((e) => e.quality?.reading?.cpuLimited)) cpuHoldUntil = now + 30_000;
        const cpu = now < cpuHoldUntil;
        cpuLimitedRef.current = cpu;
        const count = videoPeerCount();
        // 上り回線の予算: 全員（または 1 人を除く全員）で同時に混雑が見えたら、自分の上りが詰まっているとみて、
        // 全員の送信の上限を同じ割合で下げる
        const activeConnections = new Set([...peersRef.current.values()].map((e) => e.pc));
        const budgetChanged = budget.push(now, fresh, activeConnections);
        // 画面の動き: 共有を始め直したら、文字の鮮明さを優先する状態から数え直す
        let motionChanged = false;
        if (screen !== motionTrack) {
          resetHint();
          motionTrack = screen;
          motion = new ScreenMotion();
          frames = new FrameRate();
          motionChanged = screenMotionRef.current;
          screenMotionRef.current = false;
        }
        if (screen) {
          // track が数えるコマ数（エンコーダーの前。対応するブラウザーだけ）を優先し、なければ接続の統計を使う
          const stats = (screen as { stats?: { totalFrames?: number } | null }).stats;
          const fps = frames.push(now, stats?.totalFrames) ?? pickScreenFps(screenSources);
          if (motion.push(now, fps)) motionChanged = true;
          // setLocalVideo が差し替えで「静か」に戻したあと、同じ track に巻き戻したときも判定に合わせ直す
          if (screenMotionRef.current !== motion.motion) motionChanged = true;
        }
        if (motionChanged && screen) {
          screenMotionRef.current = motion.motion;
          screen.contentHint = preferMotion(videoSettingsRef.current, motion.motion)
            ? "motion"
            : "detail";
        }
        const all = cpu !== lastCpu || count !== lastCount || budgetChanged || motionChanged;
        lastCpu = cpu;
        lastCount = count;
        // 段階が変わった相手と、前回の設定に失敗した相手にかけ直す
        await Promise.all(
          (all ? entries : entries.filter((e) => changed.has(e) || e.encodingFailed)).map((e) =>
            applyPeerEncodings(e),
          ),
        );
        if (disposed || uplinkBudgetRef.current !== budget) return;
        // 映像を止めた・再開した設定が通ると、エンコードしている相手の数が変わる。数は記録し、3 人の境目を
        // またいだ（上限が変わった）ときだけ、全員にかけ直す（止める・再開するかは人数の上限で変わらないので、
        // 2 回目で落ち着く）
        const after = videoPeerCount();
        lastCount = after;
        if (isCrowded(after) !== isCrowded(count)) {
          await Promise.all(entries.map((e) => applyPeerEncodings(e)));
          if (disposed || uplinkBudgetRef.current !== budget) return;
        }
        // 表示は、カメラと画面ごとに、実際に設定できた段階（人数と CPU の上限、音声の保護を含む）で決める。
        // 音声の保護が一部の相手だけなら、ほかの相手には映像が届いているので、そのことが分かる表示にする
        const shown: SendQuality = { camera: null, screen: null };
        for (const slot of VIDEO_SLOTS) {
          const levels: QualityLevel[] = [];
          for (const e of entries) {
            if (!e.video?.[slot].sender.track) continue;
            // 受信側の依頼で止めている相手は、回線の段階の表示に含めない
            if (e.remotePause?.[slot]) continue;
            levels.push(e.appliedLevel?.[slot] ?? "high");
          }
          shown[slot] = summarizeSendLevels(slot, levels, { distinguishPaused: true });
        }
        setSendQuality((prev) =>
          prev && prev.camera === shown.camera && prev.screen === shown.screen ? prev : shown,
        );
      } finally {
        inFlight = false;
      }
    };
    const id = window.setInterval(() => void tick(), QUALITY_POLL_MS);
    return () => {
      disposed = true;
      window.clearInterval(id);
      resetHint();
      screenMotionRef.current = false;
    };
  }, [applyPeerEncodings, connectionState, roomMode]);

  /** 相手の映像のタイルが画面に出ているか（VideoTile が知らせる）。変わったら受信したい映像を伝え直す。 */
  const setRemoteVideoVisible = useCallback(
    (sessionId: string, slot: VideoSlot, visible: boolean) => {
      const map = remoteVisibleRef.current;
      const key = `${sessionId}:${slot}`;
      if (map.has(key) === visible) return;
      if (visible) map.set(key, true);
      else map.delete(key);
      setWatchingRemoteCamera([...map.keys()].some((k) => k.endsWith(":camera")));
      syncVideoDemand();
    },
    [syncVideoDemand],
  );

  // タブ（別のウィンドウに出している間は、そのウィンドウ）を隠したら映像を止めてもらい、
  // 戻したら再開してもらう
  useEffect(() => {
    const target = videoDocument ?? document;
    const onVisibility = () => syncVideoDemand(0);
    target.addEventListener("visibilitychange", onVisibility);
    // 描く文書が替わったら、その文書の見え方で送り直す
    syncVideoDemand(0);
    return () => target.removeEventListener("visibilitychange", onVisibility);
  }, [syncVideoDemand, videoDocument]);

  // 受信の回線とデコードの状態を読み、見られないほど悪い相手のカメラを止めてもらう（video-demand.ts）。
  // 動く条件: mesh の部屋で接続済み、相手のカメラのタイルが画面に出ていて、タブ（別のウィンドウに
  // 出している間は、そのウィンドウ）が表示されている間。
  // 止まる条件: タイルが消えた・タブを隠した・SFU に移った・退出した。読むのは手元の getStats だけ。
  useEffect(() => {
    if (!watchingRemoteCamera || roomMode !== "mesh" || connectionState !== "connected") return;
    const polling = visiblePoll(
      async () => {
        const changed: [string, boolean][] = [];
        await Promise.all(
          [...peersRef.current].map(async ([sid, entry]) => {
            if (!entry.video || entry.pc.connectionState !== "connected") return;
            if (!remoteVisibleRef.current.has(`${sid}:camera`)) return;
            let snapshot: StatsSnapshot;
            try {
              snapshot = await statsCacheRef.current.read(entry.pc);
            } catch {
              return;
            }
            if (peersRef.current.get(sid) !== entry) return;
            let health = receiveHealthRef.current.get(sid);
            if (!health) {
              health = new ReceiveHealth();
              receiveHealthRef.current.set(sid, health);
            }
            // 同じ取得をもう一度渡すと、差分ゼロの区間を数えてしまう（再表示・online で 1 秒以内に
            // 読み直したとき）。処理済みの取得だけを除き、ほかの読み手が取った未処理の統計は使う
            if (receiveStatsIdsRef.current.get(health) === snapshot.id) return;
            receiveStatsIdsRef.current.set(health, snapshot.id);
            const paused = health.push(
              sampleReceive(snapshot.items, {
                mid: entry.video.camera.mid,
                trackId: entry.video.camera.receiver.track.id,
              }),
            );
            if (paused !== null) changed.push([sid, paused]);
          }),
        );
        if (changed.length > 0) {
          setReceivePausedVideo((prev) => {
            const next = new Set(prev);
            for (const [sid, paused] of changed) {
              if (paused) next.add(sid);
              else next.delete(sid);
            }
            return next;
          });
          syncVideoDemand(0);
        }
        return true;
      },
      { interval: QUALITY_POLL_MS, document: videoDocument ?? undefined },
    );
    return () => polling.dispose();
  }, [connectionState, roomMode, syncVideoDemand, videoDocument, watchingRemoteCamera]);

  const getCallDiagnostics = useCallback(async (): Promise<CallDiagnostics> => {
    const now = Date.now();
    // 壁時計の now と同じ時点の performance.now()。共有した統計の時刻を、待った時間を含めずに直す
    const perfNow = performance.now();
    const track = localStreamRef.current?.getAudioTracks()[0] ?? null;
    const sfuPeers: [string, { pc: RTCPeerConnection; userId: string }][] = (
      sfuAdapterRef.current?.peerConnections() ?? []
    ).map((pc, i) => [`sfu-${sfuAdapterRef.current?.kind}-${i}`, { pc, userId: "sfu" }]);
    /**
     * この相手への送信をどれだけ下げているか。メッシュでは回線ごとの段階（media-quality.ts）と、
     * 人数・CPU の上限、受信側の停止の依頼を、映像の実際の値（outbound-rtp）と合わせて出す。
     */
    const sendingOf = (
      entry: PeerEntry | { pc: RTCPeerConnection; userId: string },
      items: Record<string, unknown>[],
    ): SendDiagnostics => {
      const outbound = summarizeOutboundVideo(items);
      if (!("pendingCandidates" in entry)) {
        // SFU: 回線ごとの調整はないので、映像の実際の値とブラウザーの制限だけ
        return {
          mode: "sfu",
          audioCapBps: null,
          video: outbound
            .filter((v) => v.width !== null || v.fps !== null)
            .map(({ mid: _mid, trackId: _trackId, ...v }) => ({
              ...v,
              slot: null,
              level: null,
              reasons: [],
              pausedByReceiver: false,
            })),
        };
      }
      // メッシュ: 送信側に実際に設定できた値（設定に失敗したら、前に設定できた値のまま）
      const video = entry.video;
      const sent = video
        ? VIDEO_SLOTS.flatMap((slot) => {
            const transceiver = video[slot];
            const track = transceiver.sender.track;
            if (!track) return [];
            const stats = outbound.find(
              (v) =>
                (v.mid !== null && v.mid === transceiver.mid) ||
                (v.trackId !== null && v.trackId === track.id),
            );
            const applied = entry.appliedSend?.[slot];
            return [
              {
                slot,
                level: entry.appliedLevel?.[slot] ?? "high",
                reasons: applied?.reasons ?? [],
                pausedByReceiver: applied?.requested ?? false,
                width: stats?.width ?? null,
                height: stats?.height ?? null,
                fps: stats?.fps ?? null,
                limitation: stats?.limitation ?? null,
              },
            ];
          })
        : [];
      return { mode: "mesh", audioCapBps: entry.appliedAudioCapBps ?? null, video: sent };
    };
    const peers = await Promise.all(
      [...peersRef.current.entries(), ...sfuPeers].map(async ([sessionId, entry]) => {
        let summary: ReturnType<typeof summarizeStats> | null = null;
        let sending: SendDiagnostics | undefined;
        try {
          const snapshot = await statsCacheRef.current.read(entry.pc);
          const items = snapshot.items;
          // 速度は読んだ時刻の差で求めるので、少し前に読んだ値なら、その時刻（壁時計）に直す
          const at = snapshot.reused ? now - (perfNow - snapshot.at) : now;
          summary = summarizeStats(items, at, statsPrevRef.current.get(sessionId), snapshot.id);
          statsPrevRef.current.set(sessionId, summary.sample);
          sending = sendingOf(entry, items);
        } catch {}
        return {
          sessionId,
          userId: entry.userId,
          connectionState: entry.pc.connectionState,
          iceConnectionState: entry.pc.iceConnectionState,
          rttMs: summary?.rttMs ?? null,
          lossRatio: summary?.lossRatio ?? null,
          outboundLossRatio: summary?.outboundLossRatio ?? null,
          jitterMs: summary?.jitterMs ?? null,
          inboundKbps: summary?.inboundKbps ?? null,
          outboundKbps: summary?.outboundKbps ?? null,
          candidateType: summary?.candidateType ?? null,
          sample: summary?.sample ?? { at: now, bytesReceived: 0, bytesSent: 0 },
          sending,
        };
      }),
    );
    return {
      collectedAt: now,
      connectionState,
      isMuted,
      micTrackState: track ? (track.enabled ? track.readyState : "disabled") : null,
      micLabel: (track && microphoneLabel(track)) || null,
      sseConnected: connectionState === "connected",
      lastHeartbeatOkAt: heartbeatOkAtRef.current,
      heartbeatFailures: heartbeatFailuresRef.current,
      iceServerKinds: kindsOfIceServers(iceServersRef.current),
      peers,
    };
  }, [connectionState, isMuted]);

  // ---- SFU（docs/calls-sfu.md） ----

  const detachSfuAudio = useCallback((speakerSessionId: string) => {
    const entry = sfuAudioRef.current.get(speakerSessionId);
    if (!entry) return;
    sfuAudioRef.current.delete(speakerSessionId);
    entry.cleanup();
  }, []);

  const attachSfuAudio = useCallback(
    (speakerSessionId: string, stream: MediaStream) => {
      detachSfuAudio(speakerSessionId);
      const userId = sessionUserMapRef.current.get(speakerSessionId) ?? speakerSessionId;
      const audio = new Audio();
      audio.srcObject = stream;
      const startPlayback = () => {
        if (sfuAudioRef.current.get(speakerSessionId)?.audio !== audio) return;
        audio.autoplay = true;
        void audio.play().catch(() => {});
      };
      const stopMeter = createVolumeMeter(stream, (speaking) => {
        updateSpeakingUser(userId, speaking);
      });
      sfuAudioRef.current.set(speakerSessionId, {
        audio,
        cleanup: () => {
          stopMeter();
          updateSpeakingUser(userId, false);
          audio.pause();
          audio.srcObject = null;
        },
      });
      if (speakerIdRef.current) void applySpeakerToAll().then(startPlayback);
      else startPlayback();
    },
    [applySpeakerToAll, detachSfuAudio, updateSpeakingUser],
  );

  /** mesh の接続をすべて閉じる（SFU に移ったあと）。 */
  const closeMeshPeers = useCallback(() => {
    for (const entry of peersRef.current.values()) {
      entry.recovery?.dispose();
      entry.cleanupAudio?.();
      closePeerConnection(entry.pc);
    }
    peersRef.current.clear();
    pendingEarlyCandidatesRef.current.clear();
    lastHandledOffersRef.current.clear();
    refreshRemoteVideos();
  }, [refreshRemoteVideos]);

  const startSfuRef = useRef<
    (channelId: string, mySessionId: string, gen: number, fallback: boolean) => Promise<void>
  >(async () => {});

  /** SFU に割り当ててもらい、つなぐ。LiveKit につながらなければ Cloudflare でやり直す。 */
  const startSfu = useCallback(
    async (channelId: string, mySessionId: string, gen: number, fallback: boolean) => {
      // 前のアダプタを閉じる（話者の音声も止まる）。
      closeSfu();
      const seq = sfuStartSeqRef.current;
      const isStale = () =>
        callGenerationRef.current !== gen ||
        sfuStartSeqRef.current !== seq ||
        sessionIdRef.current !== mySessionId;
      // マイクは切り替わることがあるので、使う直前に今のものを読む。切替中なら切替先で作り、
      // 切替が失敗したときは、切替の処理が同じキューで使用中のマイクへ戻す。
      const currentMic = () =>
        pendingMicTrackRef.current ?? localStreamRef.current?.getAudioTracks()[0];
      // SFU につながらないまま（mesh も張らない）にしないよう、通話を終えて参加し直せる状態にする。
      const failSfu = (message: string) => {
        if (isStale()) return;
        void leaveCall({ silent: true });
        setError(message);
        toast.error(message);
        setConnectionState("error");
      };
      if (!currentMic()) return;

      let joined: unknown;
      try {
        joined = await apiClient.request(apiPath`/api/channels/${channelId}/call/sfu/join`, {
          method: "POST",
          body: { session_id: mySessionId, fallback },
        });
      } catch (err) {
        if (isStale()) return;
        console.error("Failed to join the call SFU", err);
        reportWebrtcEvent({ state: "sfu_join_failed" });
        failSfu(t("call.connectError"));
        return;
      }
      if (isStale()) return;
      if (!isSfuJoinResponse(joined)) {
        reportWebrtcEvent({ state: "sfu_join_failed" });
        failSfu(t("call.connectError"));
        return;
      }
      const fallbackToCloudflare = () => {
        reportWebrtcEvent({ state: "sfu_fallback" });
        void startSfuRef.current(channelId, mySessionId, gen, true);
      };

      const callbacks: SfuAdapterCallbacks = {
        onRemoteAudio: (sid, stream) => {
          if (!isStale()) attachSfuAudio(sid, stream);
        },
        onRemoteGone: (sid) => detachSfuAudio(sid),
        onFailed: (reason) => {
          if (isStale()) return;
          console.warn("Call SFU connection failed", reason);
          if (sfuAdapterRef.current?.kind === "livekit") {
            fallbackToCloudflare();
          } else {
            reportWebrtcEvent({ state: "sfu_failed" });
            failSfu(t("call.disconnected"));
          }
        },
      };
      const cfApi = {
        publish: (offer: { type: string; sdp: string }) =>
          apiClient.request<CfTracksResponse>(
            apiPath`/api/channels/${channelId}/call/sfu/cf/publish`,
            { method: "POST", body: { session_id: mySessionId, offer } },
          ),
        pull: (trackIds: string[]) =>
          apiClient.request<CfTracksResponse>(
            apiPath`/api/channels/${channelId}/call/sfu/cf/pull`,
            {
              method: "POST",
              body: { session_id: mySessionId, track_ids: trackIds },
            },
          ),
        answer: async (answer: { type: string; sdp: string }) => {
          await apiClient.request(apiPath`/api/channels/${channelId}/call/sfu/cf/answer`, {
            method: "POST",
            body: { session_id: mySessionId, answer },
          });
        },
      };
      // join の応答と、そのあとに SSE で届いた一覧のうち、新しい方を使う。
      const latest = latestSfuTracksRef.current;
      const initial =
        latest && latest.version > joined.version
          ? { tracks: latest.tracks.filter(isSfuTrackInfo), version: latest.version }
          : { tracks: joined.tracks, version: joined.version };
      let adapter: SfuAdapter;
      if (joined.sfu === "livekit") {
        // livekit-client は大きいので、LiveKit に割り当てられたときだけ読み込む。
        // 読み込めなければ、LiveKit につながらなかったときと同じく Cloudflare でやり直す。
        let LiveKitAdapter: typeof import("./sfu/livekit-adapter").LiveKitAdapter;
        try {
          ({ LiveKitAdapter } = await import("./sfu/livekit-adapter"));
        } catch (err) {
          if (isStale()) return;
          console.error("Failed to load the LiveKit adapter", err);
          fallbackToCloudflare();
          return;
        }
        if (isStale()) return;
        const mic = currentMic();
        if (!mic) return;
        // ミュート中の通話から移るときに、ミュートしていない状態で publish しないよう、今の状態を渡す。
        adapter = new LiveKitAdapter(joined.url, joined.token, mic, callbacks, {
          muted: isMutedRef.current,
        });
        sfuMicSync.created(adapter, mic);
      } else {
        const mic = currentMic();
        if (!mic) return;
        adapter = new CfRealtimeAdapter(mySessionId, mic, cfApi, callbacks, initial, {
          muted: isMutedRef.current,
        });
        sfuMicSync.created(adapter, mic);
      }
      sfuAdapterRef.current = adapter;
      if (joined.sfu === "livekit" && sfuReassignPendingRef.current) {
        // 応答を待つあいだに sfu_reassign が届いていた。Cloudflare で join し直す。
        sfuReassignPendingRef.current = false;
        void startSfuRef.current(channelId, mySessionId, gen, false);
        return;
      }
      if (joined.sfu === "cloudflare") sfuReassignPendingRef.current = false;
      try {
        // Cloudflare は ICE・DTLS がつながるまで待つ（LiveKit の connect も同じ）。
        await adapter.start();
      } catch (err) {
        if (isStale()) return;
        console.error("Failed to connect to the call SFU", err);
        if (adapter.kind === "livekit") {
          fallbackToCloudflare();
        } else {
          reportWebrtcEvent({ state: "sfu_failed" });
          failSfu(t("call.connectError"));
        }
        return;
      }
      if (isStale()) return;
      // 生成から接続までのあいだにマイクが切り替わっていたら、今のマイクにそろえる。
      // 切替の差し替えと同じキューで行い、順番が来た時点のマイクを読む（古いマイクで上書きしない）。
      await sfuMicSync.sync(adapter).catch(() => {});
      if (isStale()) return;
      if (isMutedRef.current) await adapter.setMuted(true).catch(() => {});
      if (isStale()) return;
      // SFU で送れるようになったので、mesh を閉じる。
      closeMeshPeers();
    },
    [apiClient, attachSfuAudio, closeMeshPeers, closeSfu, detachSfuAudio, leaveCall, sfuMicSync, t],
  );
  startSfuRef.current = startSfu;

  const joinCall = useCallback(
    async (channelId: string, options?: { startedAt?: number }) => {
      if (currentChannelIdRef.current === channelId && connectionState === "connected") {
        return;
      }

      // 進行中の joinCall があれば直ちに中断 ([P1])
      if (joinAbortRef.current) {
        joinAbortRef.current.abort();
        joinAbortRef.current = null;
      }

      // 効果音の AudioContext をユーザー操作の中で有効化
      primeCallSounds();

      // 新しい通話参加要求の世代を即座に確定 ([P1])
      const currentGen = ++callGenerationRef.current;
      const joinAbort = new AbortController();
      joinAbortRef.current = joinAbort;

      if (currentChannelIdRef.current) {
        await leaveCall({ advanceGen: false, abortJoin: false, silent: true });
      }

      // leaveCall 待ちの間に新しい通話切替が要求されていた場合は中断 ([P1])
      if (callGenerationRef.current !== currentGen || joinAbort.signal.aborted) {
        return;
      }

      setCurrentChannelId(channelId);
      setConnectionState("connecting");
      setError(null);
      connectTimerRef.current?.start(options?.startedAt);

      // マイク取得前の既存状態クリーンアップ ([P1])
      cleanupPeers();
      closeMedia();

      // マイク取得
      let stream: MediaStream;
      let usedMicId = "";
      let micFellBack = false;
      let usedProcessing = loadCallAudioProcessing();
      try {
        usedMicId = appliedMicIdRef.current;
        activeMicIdRef.current = usedMicId;
        usedProcessing = loadCallAudioProcessing();
        const acquired = await acquireMicStream(usedMicId, true, usedProcessing);
        stream = acquired.stream;
        micFellBack = acquired.fellBack;
      } catch (err: unknown) {
        if (callGenerationRef.current !== currentGen || joinAbort.signal.aborted) return;
        cleanupPeers();
        closeMedia();
        const e = err as Error;
        const msg =
          e.name === "NotAllowedError" || e.name === "PermissionDeniedError"
            ? t("call.micPermissionDenied")
            : e.name === "NotFoundError" || e.name === "DevicesNotFoundError"
              ? t("call.micNotFound")
              : e.message || t("call.micNotFound");

        setError(msg);
        toast.error(msg);
        setConnectionState("error");
        setCurrentChannelId(null);
        sessionIdRef.current = null;
        setParticipants([]);
        return;
      }

      // マイク取得中に世代が変わった場合（退出や別通話への参加）は即座にトラックを停止して中止 ([P1])
      if (callGenerationRef.current !== currentGen || joinAbort.signal.aborted) {
        for (const track of stream.getTracks()) {
          track.stop();
        }
        return;
      }

      // 指定したマイクを使えず既定で取得した場合は、選択値・保存値・使用中の記録を既定へ揃えて通知する
      if (micFellBack && usedMicId) {
        activeMicIdRef.current = "";
        if (appliedMicIdRef.current === usedMicId) {
          appliedMicIdRef.current = "";
          saveSelectedDevice("mic", "");
          usedMicId = "";
        }
        toast.error(t("call.micFallbackToDefault"));
      }

      localStreamRef.current = stream;
      connectTimerRef.current?.media();
      adoptMicrophone(stream);
      appliedProcessingRef.current = usedProcessing;
      setIsMuted(false);
      isMutedRef.current = false;

      // 発話検知 (最新の isMutedRef を参照して通話切り替え後も正常に反映 [P3])
      localVolumeCleanupRef.current = createVolumeMeter(stream, (speaking) => {
        updateSpeakingUser(effectiveUserId, speaking && !isMutedRef.current);
      });

      const mySessionId = crypto.randomUUID();
      sessionIdRef.current = mySessionId;
      setCurrentSessionId(mySessionId);

      // マイク取得待ちの間に選択や音声処理の設定が変わっていた場合は、最新の選択・設定で取り直す
      if (
        appliedMicIdRef.current !== usedMicId ||
        !sameCallAudioProcessing(loadCallAudioProcessing(), usedProcessing)
      ) {
        const latestMicId = appliedMicIdRef.current;
        void enqueueMicSwitch(latestMicId, currentGen);
      }

      // SSE 接続
      const abortController = new AbortController();
      sseAbortRef.current = abortController;

      try {
        const canVideo = await probeMeshVideo();
        if (callGenerationRef.current !== currentGen) return;
        sessionVideoRef.current = canVideo;
        setVideoSupported(canVideo);
        const response = await openCallStream(
          config,
          `${apiPath`/api/channels/${channelId}/call/stream?session_id=${mySessionId}`}&sfu=1${
            canVideo ? "&video=1" : ""
          }`,
          {
            signal: abortController.signal,
            onAuth: (headers) => {
              if (callGenerationRef.current !== currentGen) abortController.abort();
              else cachedAuthHeadersRef.current = headers;
            },
          },
        );

        if (callGenerationRef.current !== currentGen) return;

        if (!response.ok) {
          const body = await response.text();
          let errorText = t("call.connectError");
          if (response.status === 409 && body.includes("CALL_SFU_UNSUPPORTED")) {
            errorText = t("call.connectError");
          } else if (response.status === 409) {
            errorText = t("call.full");
          } else if (response.status === 403) {
            errorText = t("call.archived");
          } else if (response.status === 404) {
            errorText = t("call.notFound");
          } else if (response.status === 503) {
            errorText = t("call.reconnecting");
          } else {
            try {
              const parsed = JSON.parse(body);
              if (parsed?.error) errorText = parsed.error;
            } catch {}
          }
          throw new Error(errorText);
        }

        setConnectionState("connected");
        playCallSound("join");
        void pollActiveCalls();

        let hasReceivedRoomState = false;
        interface PendingCallEvent {
          eventType: string;
          data: Record<string, unknown>;
        }
        const pendingEarlyEvents: PendingCallEvent[] = [];

        const handleNonRoomStateEvent = async (
          eventType: string,
          data: Record<string, unknown>,
        ) => {
          if (callGenerationRef.current !== currentGen) return;

          if (eventType === "mode_changed") {
            if (data.mode === "sfu" && roomModeRef.current !== "sfu") {
              // つながる前に SFU に移ったら、mesh の計測から外す。
              connectTimerRef.current?.cancel();
              enterSfuMode();
              void startSfu(channelId, mySessionId, currentGen, false);
            }
            return;
          }
          if (eventType === "sfu_tracks") {
            const version = typeof data.version === "number" ? data.version : -1;
            const tracks = Array.isArray(data.tracks) ? data.tracks.filter(isSfuTrackInfo) : [];
            const latest = latestSfuTracksRef.current;
            if (!latest || version > latest.version) {
              latestSfuTracksRef.current = { tracks, version };
            }
            sfuAdapterRef.current?.updateTracks(tracks, version);
            return;
          }
          if (eventType === "sfu_reassign") {
            // bridge がないので、LiveKit から Cloudflare に移る。
            const adapter = sfuAdapterRef.current;
            if (adapter?.kind === "livekit") {
              void startSfu(channelId, mySessionId, currentGen, false);
            } else if (!adapter && roomModeRef.current === "sfu") {
              // アダプタを作る前（join の応答待ち・LiveKit の読み込み中）なら、覚えておいて作ったあとに移る。
              sfuReassignPendingRef.current = true;
            }
            return;
          }

          if (eventType === "participant_joined") {
            const newP = isCallParticipant(data.participant) ? data.participant : null;
            if (newP && newP.session_id !== mySessionId) {
              // 既に退場済みのセッションの参加通知は無視 ([P2])
              if (leftSessionIdsRef.current.has(newP.session_id)) return;

              if (
                shouldPlayRemoteJoin(
                  newP.session_id,
                  mySessionId,
                  knownSessionIdsRef.current,
                  leftSessionIdsRef.current,
                )
              ) {
                playCallSound("join");
              }
              knownSessionIdsRef.current.add(newP.session_id);

              sessionUserMapRef.current.set(newP.session_id, newP.user_id);
              setParticipants((prev) => {
                if (prev.some((p) => p.session_id === newP.session_id)) return prev;
                return [...prev, newP];
              });
              void pollActiveCalls();

              // SFU モードでは mesh の接続を作らない。
              if (roomModeRef.current === "sfu") return;
              // 既にピアが存在する場合は重複作成・送信を防止 ([P2])
              if (peersRef.current.has(newP.session_id)) return;

              // 自身が Offer 送信側 (mySessionId < newP.session_id) の場合は新規参加者へ Offer を送信 ([P2])
              if (mySessionId.localeCompare(newP.session_id) < 0) {
                try {
                  await sendMeshOffer(
                    channelId,
                    mySessionId,
                    newP,
                    iceServersRef.current,
                    () => callGenerationRef.current !== currentGen,
                  );
                } catch (offerErr) {
                  console.error("Failed to send offer to new participant", offerErr);
                }
              }
            }
          } else if (eventType === "participant_left") {
            const leftSid = data.session_id as string;
            if (leftSid) {
              if (shouldPlayRemoteLeave(leftSid, mySessionId, knownSessionIdsRef.current)) {
                playCallSound("leave");
              }
              knownSessionIdsRef.current.delete(leftSid);
              // 次の参加者には予算を引き継がず、取得中の統計も使わない。
              const sessions = knownSessionIdsRef.current;
              if (sessions.size === 0 || (sessions.size === 1 && sessions.has(mySessionId)))
                uplinkBudgetRef.current = null;
              leftSessionIdsRef.current.add(leftSid);
              const entry = peersRef.current.get(leftSid);
              if (entry) {
                entry.recovery?.dispose();
                entry.cleanupAudio?.();
                closePeerConnection(entry.pc);
                peersRef.current.delete(leftSid);
                refreshRemoteVideos();
              }
              receiveHealthRef.current.delete(leftSid);
              sentPauseRef.current.delete(leftSid);
              seenPauseSeqRef.current.delete(leftSid);
              setReceivePausedVideo((prev) => {
                if (!prev.has(leftSid)) return prev;
                const next = new Set(prev);
                next.delete(leftSid);
                return next;
              });
              pendingEarlyCandidatesRef.current.delete(leftSid);
              sessionUserMapRef.current.delete(leftSid);
              setParticipants((prev) => prev.filter((p) => p.session_id !== leftSid));
              void pollActiveCalls();
            }
          } else if (eventType === "participant_updated") {
            const updatedP = isCallParticipant(data.participant) ? data.participant : null;
            if (updatedP) {
              sessionUserMapRef.current.set(updatedP.session_id, updatedP.user_id);
              const next = roomModeRef.current === "sfu" ? withoutVideo(updatedP) : updatedP;
              setParticipants((prev) =>
                prev.map((p) => (p.session_id === updatedP.session_id ? next : p)),
              );
            }
          } else if (eventType === "signal") {
            const fromSid = data.from_session_id as string;
            const signal = data.signal as {
              type:
                | "offer"
                | "answer"
                | "candidate"
                | "video_declined"
                | typeof ICE_RESTART_REQUEST
                | typeof VIDEO_PAUSE;
              sdp?: string;
              /** 圧縮した SDP（映像に対応した相手どうし）。 */
              z?: string;
              mids?: unknown;
              candidate?: RTCIceCandidateInit;
              /** 同じ接続での ICE restart のオファー。 */
              restart?: boolean;
              /** つなぎ直しで作り直した接続のオファー。 */
              rebuild?: boolean;
            };

            if (!fromSid || !signal) return;
            // SFU モードでは mesh のシグナルを受けない。
            if (roomModeRef.current === "sfu") return;
            if (
              signal.type === ICE_RESTART_REQUEST ||
              signal.type === VIDEO_PAUSE ||
              (signal.type === "offer" && (signal.restart === true || signal.rebuild === true))
            )
              recoveryPeersRef.current.add(fromSid);
            const sdp =
              signal.type === "offer" || signal.type === "answer"
                ? await sdpOfSignal(signal)
                : null;
            if (callGenerationRef.current !== currentGen) return;

            // 自分がオファー側で、まだ音声だけにしていなければ、その相手と音声だけのオファーで接続し直す
            const reofferAudioOnly = async (sid: string) => {
              if (mySessionId.localeCompare(sid) >= 0 || audioOnlyPeersRef.current.has(sid)) return;
              audioOnlyPeersRef.current.add(sid);
              const target = participantsRef.current.find((p) => p.session_id === sid);
              try {
                await sendMeshOffer(
                  channelId,
                  mySessionId,
                  {
                    session_id: sid,
                    user_id: target?.user_id ?? sessionUserMapRef.current.get(sid) ?? sid,
                    video_capable: false,
                  },
                  iceServersRef.current,
                  () => callGenerationRef.current !== currentGen,
                );
              } catch (err) {
                console.error("Failed to re-offer audio only", err);
              }
            };

            // 映像付きのオファーを扱えなかったことを伝える。オファー側は音声だけで作り直す
            const declineVideo = async () => {
              try {
                await sendSignalWithRetry(channelId, mySessionId, fromSid, {
                  type: "video_declined",
                });
              } catch (err) {
                console.error("Failed to decline video", err);
              }
            };

            if (signal.type === ICE_RESTART_REQUEST) {
              // アンサー側から見て接続が切れている。オファー側として ICE restart する
              if (mySessionId.localeCompare(fromSid) >= 0) return;
              const entry = peersRef.current.get(fromSid);
              if (entry) entry.recovery?.requested();
              else if (!leftSessionIdsRef.current.has(fromSid))
                await rebuildPeerRef.current(
                  channelId,
                  mySessionId,
                  fromSid,
                  0,
                  () => callGenerationRef.current !== currentGen,
                );
              return;
            }
            if (signal.type === VIDEO_PAUSE) {
              // 受信側が止める・再開するよう頼んだ映像。古い依頼（通し番号が小さい）は捨てる
              const request = readVideoPause(signal);
              const entry = peersRef.current.get(fromSid);
              if (!request || !entry) return;
              if (request.seq <= (seenPauseSeqRef.current.get(fromSid) ?? -Infinity)) return;
              seenPauseSeqRef.current.set(fromSid, request.seq);
              entry.remotePause = request.pause;
              await applyPeerEncodings(entry);
              return;
            }

            if (signal.type === "offer" && !sdp && typeof signal.z === "string") {
              // 圧縮した SDP を展開できない
              await declineVideo();
            } else if (
              signal.type === "video_declined" ||
              // 圧縮したアンサーを展開できない
              (signal.type === "answer" && !sdp && typeof signal.z === "string")
            ) {
              await reofferAudioOnly(fromSid);
            } else if (signal.type === "offer" && sdp) {
              const lastHandled = lastHandledOffersRef.current.get(fromSid);
              const signalId = (signal as { signal_id?: string }).signal_id;
              const isDuplicate =
                lastHandled &&
                ((signalId && lastHandled.signalId === signalId) || lastHandled.sdp === sdp);

              const existingEntry = peersRef.current.get(fromSid);
              // 自分がオファー側で、自分のオファーが応答待ちなら、相手（iOS のつなぎ直し）のオファーは受けない。
              // 相手が自分のオファーを取り下げて、こちらのオファーに応答する（NativeCallMedia.swift）
              if (
                mySessionId.localeCompare(fromSid) < 0 &&
                existingEntry?.pc.signalingState === "have-local-offer"
              )
                return;
              if (isDuplicate && existingEntry && existingEntry.pc.signalingState !== "closed") {
                // 再送された同一 Offer の重複処理を防止 ([P2]):
                // 既存の PeerConnection を破壊せず、生成済み Answer を再送するか処理をスキップする
                if (lastHandled.answer) {
                  try {
                    await sendSignalWithRetry(channelId, mySessionId, fromSid, lastHandled.answer);
                  } catch (reErr) {
                    console.error("Failed to resend answer for duplicated offer", reErr);
                  }
                }
                return;
              }

              // ICE restart は、同じ接続のまま応答する（トラック・transceiver・DTLS を保つ）。
              // restart の印がなくても、相手の DTLS の指紋が今の接続と同じなら、相手は同じ接続でつなぎ直している
              // （iOS はオファー側でも答え側でも、印を付けずに ICE restart する）。
              // 作り直し（rebuild）や、指紋の違うオファーは、今までどおり接続を作り直す。
              if (
                existingEntry &&
                existingEntry.pc.signalingState === "stable" &&
                existingEntry.pc.remoteDescription &&
                signal.rebuild !== true &&
                (signal.restart === true || sameDtlsSession(existingEntry.pc, sdp))
              ) {
                const entry = existingEntry;
                let answerSignal: Record<string, unknown> | null = null;
                try {
                  const answer = await answerAudioOffer(entry.pc, sdp, entry.pendingCandidates);
                  if (peersRef.current.get(fromSid) !== entry || !answer.sdp) return;
                  answerSignal = entry.video
                    ? { type: "answer", z: await packSdp(answer.sdp) }
                    : { type: "answer", sdp: answer.sdp };
                  lastHandledOffersRef.current.set(fromSid, {
                    signalId,
                    sdp,
                    answer: answerSignal,
                  });
                } catch (err) {
                  // 同じ接続では応答できない。下で接続を作り直して応答する
                  console.warn("Failed to answer an ICE restart in place; rebuilding", err);
                  if (callGenerationRef.current !== currentGen) return;
                }
                if (answerSignal) {
                  // 送れなくても接続は壊さない。相手が同じオファーを送り直したら、保存したアンサーを再送する
                  // （上の重複の扱い）。送り直されなければ、相手の IceRecovery が次の試行に進む
                  try {
                    await sendSignalWithRetry(channelId, mySessionId, fromSid, answerSignal);
                  } catch (err) {
                    console.error("Failed to send the answer to an ICE restart", err);
                  }
                  return;
                }
              }

              const targetUserId =
                sessionUserMapRef.current.get(fromSid) ??
                participantsRef.current.find((p) => p.session_id === fromSid)?.user_id ??
                fromSid;

              const pc = createPeer(
                channelId,
                mySessionId,
                fromSid,
                targetUserId,
                iceServersRef.current,
              );

              try {
                const entry = peersRef.current.get(fromSid);
                await pc.setRemoteDescription({ type: "offer", sdp });
                // 相手が映像の m-line を付けてきたら、その transceiver から送受信する。
                const mids =
                  sessionVideoRef.current && isVideoMids(signal.mids) ? signal.mids : null;
                if (mids && entry && entry.pc === pc) {
                  const video = adoptVideoTransceivers(pc, mids);
                  if (video) {
                    entry.video = video;
                    await attachLocalVideo(entry);
                    refreshRemoteVideos();
                  }
                }
                await flushAudioCandidates(pc, entry?.pendingCandidates ?? []);
                const answer = await pc.createAnswer();
                await pc.setLocalDescription(answer);
                let answerSignal: Record<string, unknown> | null = {
                  type: "answer",
                  sdp: answer.sdp,
                };
                if (entry?.video && answer.sdp) {
                  try {
                    const packed = { type: "answer", z: await packSdp(answer.sdp) };
                    // signal_id（送信時に付ける）の分を見込む
                    answerSignal = signalBytes(packed) + 64 <= MAX_SIGNAL_BYTES ? packed : null;
                  } catch {
                    answerSignal = null;
                  }
                }
                if (!answerSignal) {
                  // 映像付きのアンサーを送れない。オファー側に音声だけで作り直してもらう
                  await declineVideo();
                  return;
                }

                lastHandledOffersRef.current.set(fromSid, {
                  signalId,
                  sdp,
                  answer: answerSignal,
                });

                try {
                  await sendSignalWithRetry(channelId, mySessionId, fromSid, answerSignal);
                } catch (err) {
                  const status =
                    err instanceof ApiError ? err.status : (err as { status?: number })?.status;
                  if (status !== 400 || !entry?.video) throw err;
                  lastHandledOffersRef.current.delete(fromSid);
                  await declineVideo();
                }
              } catch (err) {
                console.error("Failed to handle offer", err);
              }
            } else if (signal.type === "answer" && sdp) {
              const entry = peersRef.current.get(fromSid);
              if (entry && entry.pc.signalingState === "have-local-offer") {
                try {
                  await applyAudioAnswer(entry.pc, sdp, entry.pendingCandidates);
                  void applyPeerEncodings(entry);
                } catch (err) {
                  console.error("Failed to set answer", err);
                }
              }
            } else if (signal.type === "candidate" && signal.candidate) {
              const entry = peersRef.current.get(fromSid);
              if (entry) {
                // ICE restart の新しい候補が、その ufrag を載せたオファー・アンサーより先に届いたら、適用まで待つ
                if (
                  entry.pc.remoteDescription &&
                  !candidateForOtherGeneration(entry.pc, signal.candidate)
                ) {
                  try {
                    await entry.pc.addIceCandidate(new RTCIceCandidate(signal.candidate));
                  } catch (err) {
                    console.error("Failed to add ice candidate", err);
                  }
                } else {
                  entry.pendingCandidates.push(signal.candidate);
                }
              } else {
                // Peer 作成前 (Offer 受信前) に届いた candidate を早期保留バッファに保存 ([P2])
                const list = pendingEarlyCandidatesRef.current.get(fromSid) ?? [];
                list.push(signal.candidate);
                pendingEarlyCandidatesRef.current.set(fromSid, list);
              }
            }
          }
        };

        for await (const { eventType, data } of readCallEvents(response)) {
          if (callGenerationRef.current !== currentGen) return;
          if (eventType === "room_state") {
            const rawParticipants = Array.isArray(data.participants) ? data.participants : [];
            const roomParticipants = rawParticipants.filter(isCallParticipant);
            const ice = (data.ice_servers as RTCIceServer[]) ?? [
              { urls: "stun:stun.cloudflare.com:3478" },
            ];
            iceServersRef.current = ice;
            const roomMode: RoomMode = data.mode === "sfu" ? "sfu" : "mesh";

            // 先行して受信した participant_left / participant_joined とマージ整合性を担保 ([P2])
            const leftSessionIds = leftSessionIdsRef.current;
            const validRoomParticipants = roomParticipants.filter(
              (p) => !leftSessionIds.has(p.session_id),
            );

            for (const p of validRoomParticipants) {
              sessionUserMapRef.current.set(p.session_id, p.user_id);
              knownSessionIdsRef.current.add(p.session_id);
            }
            connectTimerRef.current?.roomState(
              validRoomParticipants.filter((p) => p.session_id !== mySessionId).length,
              roomMode,
            );

            setParticipants((prev) => {
              const map = new Map<string, CallParticipant>();
              for (const p of validRoomParticipants) {
                const isSelf = p.session_id === mySessionId;
                map.set(p.session_id, isSelf ? { ...p, is_muted: isMutedRef.current } : p);
              }
              for (const p of prev) {
                if (!map.has(p.session_id) && !leftSessionIds.has(p.session_id)) {
                  const isSelf = p.session_id === mySessionId;
                  map.set(p.session_id, isSelf ? { ...p, is_muted: isMutedRef.current } : p);
                }
              }
              return Array.from(map.values());
            });

            // 接続完了前に設定されたミュート状態をバックエンドに即時反映 ([P2])
            // toggleMute と同一の直列化キュー（muteSerialQueueRef）を通して送信し、
            // 接続直後のミュート解除との並行送信による逆転・上書きを防止
            if (isMutedRef.current) {
              void syncMuteStateToServer(channelId, mySessionId);
            }

            // SFU モードの部屋なら、mesh を張らずに SFU につなぐ。
            if (roomMode === "sfu" && roomModeRef.current !== "sfu") {
              enterSfuMode();
              void startSfu(channelId, mySessionId, currentGen, false);
            }

            // 同時参加時の Offer 衝突 (Glare) 回避 & 冪等性ガード ([P2]):
            // 既に PeerConnection が存在する場合は重複作成しない。
            // セッション ID の辞書順比較で小さい側のみが Offer を送信する。
            for (const p of roomModeRef.current === "sfu" ? [] : validRoomParticipants) {
              if (callGenerationRef.current !== currentGen) return;
              if (p.session_id === mySessionId) continue;
              if (peersRef.current.has(p.session_id)) continue;
              if (mySessionId.localeCompare(p.session_id) < 0) {
                const isStale = () => callGenerationRef.current !== currentGen;
                try {
                  await sendMeshOffer(channelId, mySessionId, p, ice, isStale);
                  if (isStale()) {
                    const entry = peersRef.current.get(p.session_id);
                    if (entry) closePeerConnection(entry.pc);
                    return;
                  }
                } catch (offerErr) {
                  console.error("Failed to send offer", offerErr);
                }
              }
            }

            if (callGenerationRef.current !== currentGen) return;
            hasReceivedRoomState = true;

            // room_state 到着前に受信した先行イベントを順次再生 ([P2])
            while (pendingEarlyEvents.length > 0) {
              if (callGenerationRef.current !== currentGen) return;
              const pending = pendingEarlyEvents.shift()!;
              await handleNonRoomStateEvent(pending.eventType, pending.data);
              if (callGenerationRef.current !== currentGen) return;
            }
          } else if (!hasReceivedRoomState) {
            // room_state 受信前の場合: participant_left は即時記録し、イベントは保留 ([P2])
            if (eventType === "participant_left") {
              const leftSid = data.session_id as string;
              if (leftSid) {
                leftSessionIdsRef.current.add(leftSid);
              }
            }
            pendingEarlyEvents.push({ eventType, data });
          } else {
            await handleNonRoomStateEvent(eventType, data);
          }
        }

        // 古い世代のループ終了・後始末が新しい通話のリソースを破壊しないようガード ([P1])
        if (callGenerationRef.current !== currentGen) {
          return;
        }

        // SSE 終了時 (done) の後始末
        cleanupPeers();
        closeMedia();
        sessionIdRef.current = null;
        setCurrentChannelId(null);
        setParticipants([]);

        if (!abortController.signal.aborted) {
          connectTimerRef.current?.failed();
          // 意図しない切断の場合: エラーとして通知し、状態を error に設定 ([P2])
          const disconnectMsg = t("call.disconnected");
          setError(disconnectMsg);
          toast.error(disconnectMsg);
          setConnectionState("error");
        } else {
          setConnectionState("idle");
        }
      } catch (err: unknown) {
        if (callGenerationRef.current !== currentGen) {
          return;
        }

        cleanupPeers();
        closeMedia();
        sessionIdRef.current = null;
        setCurrentChannelId(null);
        setParticipants([]);

        if (!abortController.signal.aborted) {
          connectTimerRef.current?.failed();
          const e = err as Error;
          const errorMsg = e.message || t("call.connectError");
          setError(errorMsg);
          toast.error(errorMsg);
          setConnectionState("error");
        } else {
          setConnectionState("idle");
        }
      }
    },
    [
      apiClient,
      cleanupPeers,
      closeMedia,
      config.apiBaseUrl,
      config.devUserId,
      createPeer,
      effectiveUserId,
      leaveCall,
      pollActiveCalls,
      sendSignalWithRetry,
      enqueueMicSwitch,
      startSfu,
      syncMuteStateToServer,
      t,
      updateSpeakingUser,
      applyPeerEncodings,
      attachLocalVideo,
      enterSfuMode,
      refreshRemoteVideos,
      sendMeshOffer,
      videoSupported,
    ],
  );

  return (
    <CallContext.Provider
      value={{
        currentChannelId,
        connectionState,
        error,
        participants,
        isMuted,
        speakingUserIds,
        activeCalls,
        getActiveCallParticipantName,
        joinCall,
        leaveCall,
        toggleMute,
        selectedMicId,
        selectedSpeakerId,
        setMicrophone,
        setSpeaker,
        getCallDiagnostics,
        currentSessionId,
        roomMode,
        videoSupported,
        screenShareSupported,
        localCamera,
        localScreen,
        remoteVideos,
        toggleCamera,
        toggleScreenShare,
        stopScreenShare,
        selectedCameraId,
        setCamera,
        sendQuality,
        videoSettings,
        changeVideoSettings,
        videoSettingsPending,
        processingFailed,
        retryProcessing: () => enqueueProcessingRef.current?.(),
        setRemoteVideoVisible,
        setVideoDocument,
        receivePausedVideo,
      }}
    >
      {children}
    </CallContext.Provider>
  );
}

export function useCall(): CallContextValue {
  const context = useContext(CallContext);
  return context ?? defaultCallContext;
}
