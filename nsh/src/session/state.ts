import type { Discovery, StoredAuth } from "../auth";
import type { CallState } from "../call";
import type { DeviceNotificationTarget } from "../deviceNotifications";
import type { E2eeManager } from "../e2ee";
import type { NotificationLevel, PendingSend, ReadState, RecoveredSend, Row, WorkspaceEmoji } from "../types";

export interface ReauthPreservedInputs {
  cacheKey: string;
  drafts: Record<string, string>;
  pendingSends: Record<string, PendingSend>;
  recoveredSends: Record<string, RecoveredSend>;
  attachmentCounts: Record<string, number>;
  hasNonPersistableInputs: boolean;
}

export interface SessionMutableState {
  loggingOut: boolean;
  reauthInputs: ReauthPreservedInputs | null;
  sasExpireTimer: ReturnType<typeof setInterval> | null;
  disposed: boolean;
  shapesAbort: AbortController | null;
  messageAbort: AbortController | null;
  apubNotificationAbort: AbortController | null;
  apubNotificationMoreAbort: AbortController | null;
  apubNotificationRefreshTask: Promise<void> | null;
  loginAbort: AbortController | null;
  messageGeneration: number;
  markReadGeneration: number;
  markedReadChannelId: string | null;
  markedReadMessageId: string | null;
  refreshPromise: Promise<"ok" | "expired" | "transient" | "stale"> | null;
  refreshIdentity: StoredAuth | null;
  refreshAbort: AbortController | null;
  unknownRefreshTokens: Set<string>;
  discovery: Discovery | null;
  discoveryIssuer: string | null;
  cacheUserId: string | null;
  reauthCacheKey: string | null;
  persistTimer: number | null;
  channelUsersVersion: number;
  confirmingPendingSends: boolean;
  notificationsSynced: boolean;
  focusedNotificationChannelId: string | null;
  dndUntil: number | null;
  dndChecked: boolean;
  dndGeneration: number;
  dndTimer: ReturnType<typeof setInterval> | null;
  lastDeviceBadge: number;
  badgePending: number | null;
  badgeInFlight: boolean;
  pendingNotificationPress: DeviceNotificationTarget | null;
  notificationPressDispose: (() => void) | null;
  pushClickDispose: (() => void) | null;
  reconfirmPendingSends: boolean;
  membershipRows: Record<string, true>;
  readStateRows: Record<string, ReadState>;
  pinnedPositions: Record<string, number>;
  callInviteExpiryTimer: ReturnType<typeof setInterval> | null;
  callSoundLoad: Promise<void> | null;
  callSoundLoadDone: boolean;
  ringtoneTimer: ReturnType<typeof setInterval> | null;
  ringbackTimer: ReturnType<typeof setInterval> | null;
  callSoundPrevState: CallState;
  knownCallParticipantSessions: Set<string>;
  callSoundBaselineReady: boolean;
  notificationLevelOverrides: Record<
    string,
    { level: NotificationLevel; confirmed: boolean }
  >;
  attachmentUrlRows: Record<string, string>;
  encryptedAttachmentCacheBytes: number;
  emojiList: WorkspaceEmoji[];
  emojiShortcodes: Record<string, string>;
  emojiCatalogBase: string | null;
  emojiCatalogFetchedAt: number;
  emojiCatalogLoading: Promise<void> | null;
  emojiAccountsBase: string | null;
  emojiAccountsFetchedAt: number;
  emojiAccountsLoading: Promise<void> | null;
  emojiAccountsTimer: ReturnType<typeof setInterval> | null;
  emojiAccountsGeneration: number;
  previewEndpointsBase: string | null;
  previewEndpointsPromise: Promise<{ summaly: string; media: string } | null> | null;
  previewEndpointsFailedAt: number;
  activePreviewFetches: number;
  e2eeManager: E2eeManager | null;
  e2eeAbort: AbortController | null;
  e2eeStartSeq: number;
  e2eeUserId: string | null;
  toDeviceRows: Map<string, Row>;
  supplementalMessageIds: Set<string>;
  toDeviceBusy: boolean;
  toDeviceAgain: boolean;
  toDeviceRetryTimer: number | null;
  savedAudioSelection: string;
  nativePushPrefsCache: {
    enabled: Record<string, boolean>;
    tests: Record<string, { id: string; received: boolean }>;
  } | null;
  nativePushPrefsWrite: Promise<void>;
}

export function createSessionMutableState(initialCallState: CallState): SessionMutableState {
  return {
    loggingOut: false,
    reauthInputs: null,
    sasExpireTimer: null,
    disposed: false,
    shapesAbort: null,
    messageAbort: null,
    apubNotificationAbort: null,
    apubNotificationMoreAbort: null,
    apubNotificationRefreshTask: null,
    loginAbort: null,
    messageGeneration: 0,
    markReadGeneration: 0,
    markedReadChannelId: null,
    markedReadMessageId: null,
    refreshPromise: null,
    refreshIdentity: null,
    refreshAbort: null,
    unknownRefreshTokens: new Set<string>(),
    discovery: null,
    discoveryIssuer: null,
    cacheUserId: null,
    reauthCacheKey: null,
    persistTimer: null,
    channelUsersVersion: 0,
    confirmingPendingSends: false,
    notificationsSynced: false,
    focusedNotificationChannelId: null,
    dndUntil: null,
    dndChecked: false,
    dndGeneration: 0,
    dndTimer: null,
    lastDeviceBadge: -1,
    badgePending: null,
    badgeInFlight: false,
    pendingNotificationPress: null,
    notificationPressDispose: null,
    pushClickDispose: null,
    reconfirmPendingSends: false,
    membershipRows: {},
    readStateRows: {},
    pinnedPositions: {},
    callInviteExpiryTimer: null,
    callSoundLoad: null,
    callSoundLoadDone: false,
    ringtoneTimer: null,
    ringbackTimer: null,
    callSoundPrevState: { ...initialCallState },
    knownCallParticipantSessions: new Set<string>(),
    callSoundBaselineReady: false,
    notificationLevelOverrides: {},
    attachmentUrlRows: {},
    encryptedAttachmentCacheBytes: 0,
    emojiList: [],
    emojiShortcodes: {},
    emojiCatalogBase: null,
    emojiCatalogFetchedAt: 0,
    emojiCatalogLoading: null,
    emojiAccountsBase: null,
    emojiAccountsFetchedAt: 0,
    emojiAccountsLoading: null,
    emojiAccountsTimer: null,
    emojiAccountsGeneration: 0,
    previewEndpointsBase: null,
    previewEndpointsPromise: null,
    previewEndpointsFailedAt: 0,
    activePreviewFetches: 0,
    e2eeManager: null,
    e2eeAbort: null,
    e2eeStartSeq: 0,
    e2eeUserId: null,
    toDeviceRows: new Map<string, Row>(),
    supplementalMessageIds: new Set<string>(),
    toDeviceBusy: false,
    toDeviceAgain: false,
    toDeviceRetryTimer: null,
    savedAudioSelection: "",
    nativePushPrefsCache: null,
    nativePushPrefsWrite: Promise.resolve(),
  };
}
