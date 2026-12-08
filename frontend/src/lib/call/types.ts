import type { CallDiagnostics } from "./call-diagnostics";

export interface PublicCallParticipant {
  user_id: string;
  user_name: string;
  display_name: string;
  is_muted: boolean;
  joined_at: string;
}

export interface CallParticipant extends PublicCallParticipant {
  session_id: string;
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
}
