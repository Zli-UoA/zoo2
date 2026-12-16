import type { VideoSettings } from "./video-settings";
import type { CallDiagnostics } from "./call-diagnostics";
import type { TileQuality } from "./media-quality";

/**
 * 送信の段階を、カメラと画面で別々に持つ（片方の設定だけが拒まれても、もう片方の表示を誤らない）。
 * 音声の保護が一部の相手だけなら `audioSome`（media-quality.ts の summarizeSendLevels）。
 */
export type SendQuality = { camera: TileQuality | null; screen: TileQuality | null };
import type { RoomMode } from "./sfu/types";

export interface PublicCallParticipant {
  user_id: string;
  user_name: string;
  display_name: string;
  is_muted: boolean;
  joined_at: string;
  /** 映像の状態。古いバックエンドは送らないので、無ければ false とみなす。 */
  is_video_on?: boolean;
  is_screen_sharing?: boolean;
}

export interface CallParticipant extends PublicCallParticipant {
  session_id: string;
  /** mesh の部屋で映像を送受信できるクライアント（docs/calls.md）。 */
  video_capable?: boolean;
}

/** 相手から届いている映像。映像を出すかどうかは参加者の `is_video_on` などで決める。 */
export interface RemoteVideo {
  camera: MediaStreamTrack | null;
  screen: MediaStreamTrack | null;
}

export interface CallStatusResponse {
  is_active: boolean;
  channel_id: string;
  participant_count: number;
  participants: PublicCallParticipant[];
  max_participants: number;
  ice_servers: RTCIceServer[];
}

export function isPublicCallParticipant(value: unknown): value is PublicCallParticipant {
  if (!value || typeof value !== "object") return false;
  const p = value as Record<string, unknown>;
  return (
    typeof p.user_id === "string" &&
    typeof p.user_name === "string" &&
    typeof p.display_name === "string" &&
    typeof p.is_muted === "boolean" &&
    typeof p.joined_at === "string"
  );
}

export function isCallParticipant(value: unknown): value is CallParticipant {
  if (!isPublicCallParticipant(value)) return false;
  const p = value as unknown as Record<string, unknown>;
  return typeof p.session_id === "string";
}

export function isActiveCallSummary(value: unknown): value is ActiveCallSummary {
  if (!value || typeof value !== "object") return false;
  const s = value as Record<string, unknown>;
  return (
    typeof s.channel_id === "string" &&
    typeof s.participant_count === "number" &&
    Array.isArray(s.participants) &&
    s.participants.every(isPublicCallParticipant)
  );
}

export interface ActiveCallSummary {
  channel_id: string;
  participant_count: number;
  participants: PublicCallParticipant[];
}

export type CallConnectionState = "idle" | "connecting" | "connected" | "error";

export interface CallContextValue {
  videoSettings?: VideoSettings;
  changeVideoSettings?: (patch: Partial<VideoSettings>) => void;
  videoSettingsPending?: boolean;
  processingFailed?: boolean;
  retryProcessing?: () => void;
  currentChannelId: string | null;
  connectionState: CallConnectionState;
  error: string | null;
  participants: CallParticipant[];
  isMuted: boolean;
  speakingUserIds: Set<string>;
  activeCalls: Map<string, number>;
  getActiveCallParticipantName: (channelId: string, userId: string) => string | undefined;
  /** `startedAt` は、着信への応答など、入室より前に利用者が操作した時刻（`performance.now()`）。接続時間の計測に使う。 */
  joinCall: (channelId: string, options?: { startedAt?: number }) => Promise<void>;
  leaveCall: () => Promise<void>;
  toggleMute: () => Promise<void>;
  /** 選択中のデバイス ID。空文字はシステム既定。 */
  selectedMicId: string;
  selectedSpeakerId: string;
  /** マイクを変更する。通話中ならトラックを差し替える。 */
  setMicrophone: (deviceId: string) => Promise<void>;
  /** スピーカーを変更する (setSinkId 対応ブラウザのみ有効)。 */
  setSpeaker: (deviceId: string) => Promise<void>;
  /** 自分・サーバー・各ピアの現在の状態を集計して返す (読み取り専用)。 */
  getCallDiagnostics: () => Promise<CallDiagnostics>;
  /** 自分のセッション（通話中だけ）。参加者一覧の自分の行を見分ける。 */
  currentSessionId: string | null;
  /** 部屋の mode。映像は mesh の部屋だけで送る。 */
  roomMode: RoomMode;
  /** このクライアントが mesh の映像を送受信できるか（実行時の検査）。 */
  videoSupported: boolean;
  /** 画面を共有できるか（`getDisplayMedia` があるか）。 */
  screenShareSupported: boolean;
  /** 送信中の自分のカメラ・画面。 */
  localCamera: MediaStreamTrack | null;
  localScreen: MediaStreamTrack | null;
  /** session_id ごとの相手の映像。 */
  remoteVideos: Map<string, RemoteVideo>;
  toggleCamera: () => Promise<void>;
  /**
   * 画面共有を始める・止める。`devices` は押したウィンドウの `mediaDevices`（別のウィンドウから
   * 始めるとき。省略するとメインのウィンドウ）。
   */
  toggleScreenShare: (devices?: MediaDevices) => Promise<void>;
  /** 画面共有を止める（共有していなければ何もしない）。別のウィンドウで取った共有を、閉じるときに止める。 */
  stopScreenShare: () => Promise<void>;
  selectedCameraId: string;
  setCamera: (deviceId: string) => Promise<void>;
  /**
   * カメラと画面ごとに、映像を送っている相手のうち、いちばん低い送信の段階（docs/calls.md）。
   * その映像を送っていなければ null。
   */
  sendQuality: SendQuality | null;
  /**
   * 相手の映像のタイルが画面に出ているかを知らせる。出ていない映像は、送信側に止めてもらう
   * （docs/calls.md「受信側からの停止の依頼」）。
   */
  setRemoteVideoVisible: (sessionId: string, slot: "camera" | "screen", visible: boolean) => void;
  /**
   * 相手の映像のタイルを描いている文書（別のウィンドウに出している間はその文書、null ならメインの
   * 文書）。その文書が隠れている間は、映像を止めてもらう。
   */
  setVideoDocument: (doc: Document | null) => void;
  /** 受信の回線やデコードが追いつかないため、カメラを止めてもらっている相手の session_id。 */
  receivePausedVideo: ReadonlySet<string>;
}
