import {
  Image,
  Notifications,
  Sound,
  WebView,
  appInfo,
  host,
  openUrl,
  signal,
  Storage,
  type NotificationPermission,
  type Signal,
} from "nsh";
import { t } from "nsh/i18n";
import { hasNativeWebViewSurface, isWeb } from "./capabilities";
import { Push } from "nsh-extra";
import { E2eeStore, Zoo } from "zoo-native";
import {
  E2eeManager,
  isE2eeUserId,
  type E2eeKeySlot,
  type E2eeStatus,
  type RevocationScope,
  type RevocationSummary,
  type SasScanResult,
  type SasUpdate,
  type SasView,
} from "./e2ee";
import { reauthenticate } from "./reauth";
import {
  isSfuJoinResponse,
  parseSfuTracksResponse,
  type SfuJoinResponse,
  type SfuSessionDescription,
  type SfuTracksResponse,
} from "./sfu";
import { BrowserAuthError, defaultAuthRedirectUri, waitForAuthorizationCode } from "./browserAuth";
import { HomeLiveClient, homeLiveWebSocketUrl } from "./homeLive";
import {
  abandonRevocation,
  beginRevocation,
  continueRevocation,
  deleteDevicesForRevocation,
  newRevocationRecoveryKey,
  resumeRevocation,
  revocationErrorMessage,
  revocationIntent as loadRevocationIntent,
  validateRevocationRecoveryKey,
  type RevocationIntent,
} from "./revocation";
import {
  DEFAULTS,
  OidcTokenError,
  authStorageKey,
  createAuthorizationRequest,
  exchangeAuthorizationCode,
  fetchDiscovery,
  isSecureTransport,
  parseStoredAuth,
  refreshAccessToken,
  sleep,
  startDeviceAuthorization,
  tokenRequest,
  tokensFromResponse,
  trimBaseUrl,
  validateDevSettings,
  validateOidcSettings,
  type DevSettings,
  type DeviceAuthorization,
  type Discovery,
  type OidcSettings,
  type OidcStoredAuth,
  type StoredAuth,
} from "./auth";
import { ShapeStream, type ShapeBatch } from "./electric";
import {
  EMPTY_CHANNEL_LINK_PLAN,
  LINK_LOAD_TIMEOUT_MS,
  channelLinkKey,
  linkedMessageId,
  linkedMessageView,
  parseChannelLinkPlanJson,
  parseChannelLinkTargetJson,
  type ChannelLinkInfo,
  type ChannelLinkPlan,
  type ChannelLinkTarget,
} from "./channelLinks";
import {
  normalizeWebPushHostStatus,
  normalizeWebPushSubscription,
  readWebPushClickDestination,
  readWebPushPublicKey,
  type WebPushConfigResult,
  type WebPushDeleteResult,
  type WebPushHostStatus,
  type WebPushSaveResult,
  type WebPushSubscribeResult,
  type WebPushSubscription,
  type WebPushUnsubscribeResult,
} from "./webPush";
import {
  SseParser,
  SipController,
  createWebRtcSipDriver,
  initialSipState,
  normalizePhoneConnection,
  normalizeSipDirectory,
  type SipApi,
  type SipDirectory,
  type SipLineInput,
  type SipSseEvent,
  type SipState,
} from "./sip";
import {
  BrowserRtcMediaEngine,
  WebViewRtcMediaEngine,
  type RtcMediaEngine,
} from "./rtcMedia";
import {
  CallController,
  callInviteExpiresAt,
  initialCallState,
  normalizeCallInvite,
  type CallApi,
  type CallInvite,
  type CallState,
} from "./call";
import type { TranslationForm, TranslationTarget } from "./translation";
import {
  BrowserMeshMediaEngine,
  CALL_AUDIO_DEVICES_STORAGE_KEY,
  CALL_AUDIO_PROCESSING_STORAGE_KEY,
  WebViewMeshMediaEngine,
  normalizeMeshAudioProcessing,
  type MeshAudioProcessing,
  type MeshMediaEngine,
} from "./meshMedia";
import {
  CALL_SOUNDS_KEY,
  CALL_SOUND_KINDS,
  RINGBACK_INTERVAL_MS,
  RINGTONE_INTERVAL_MS,
  callSoundWav,
  callSoundsStorageValue,
  parseCallSoundsEnabled,
  shouldPlayRemoteJoin,
  shouldPlayRemoteLeave,
  type CallSoundKind,
} from "./callSounds";
import {
  NEW_APP_MANIFEST,
  normalizeAppAuditEntries,
  normalizeAppCollaborators,
  normalizeAppCredentials,
  normalizeAppDeliveries,
  normalizeAppDetail,
  normalizeAppList,
  normalizeAppVersions,
  normalizeAppWebhooks,
  normalizeChannelWebhook,
  normalizeEventCatalog,
  type AppAction,
  type AppAuditEntry,
  type AppCollaborator,
  type AppCredential,
  type AppDelivery,
  type AppDetail,
  type AppSummary,
  type AppVersion,
  type AppWebhook,
  type AppWebhooks,
  type ChannelWebhook,
  type EventCatalog,
} from "./apps";
import {
  normalizeAdminUsers,
  normalizeAppPostingSettings,
  normalizeDefaultChannelSettings,
  normalizeHomeSettings,
  normalizeIntegrationStatuses,
  normalizeSlackImport,
  normalizeSlackImportCreateResponse,
  normalizeSlackImportList,
  normalizeThemeTopics,
  type AdminUsers,
  type AppPostingSettings,
  type DefaultChannelSettings,
  type HomeSettings,
  type IntegrationStatus,
  type SlackChannelMapping,
  type SlackImport,
  type ThemeTopic,
} from "./admin";
import {
  ENCRYPTED_ATTACHMENT_CONTENT_TYPE,
  ENCRYPTED_ATTACHMENT_FILE_NAME,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_ATTACHMENT_FILE_SIZE,
  MAX_ENCRYPTED_ATTACHMENT_CACHE_BYTES,
  MAX_ENCRYPTED_ATTACHMENT_CACHE_ENTRIES,
  MAX_PDF_PREVIEW_BYTES,
  attachmentFileName,
  bytesToBase64,
  encryptedAttachmentCacheKey,
  isBlockedAttachment,
  isImagePreviewType,
  receivedAttachmentView,
  resolveAttachmentContentType,
} from "./attachments";
import { trimRustWhitespace } from "./notes";
import { secretStore } from "./secureStore";
import {
  APNS_RECEIPT_KEY,
  NativePushController,
  apnsEnvironment,
  apnsRegistrationId,
  normalizeApnsConfig,
  parsePushNotice,
  randomSecretHex,
  type ApnsPushReceipt,
  type NativePushAccount,
  type NativePushState,
  type PushNotice,
  type TestAttempt,
} from "./nativePush";
import {
  buildDeviceNotification,
  deviceNotificationShowId,
  parseDeviceNotificationShowId,
  shouldShowDeviceNotification,
  type DeviceNotificationTarget,
} from "./deviceNotifications";
import {
  decodeNotificationKeywordsResponse,
  encodeAddNotificationKeyword,
  encodeGetNotificationKeywordsRequest,
  encodeRemoveNotificationKeyword,
  encodeSetNotificationKeywordDelivery,
} from "./rpc";
import {
  asString,
  displayNameOf,
  isDmName,
  normalizeApubAccount,
  normalizeApubFollow,
  normalizeApubNotification,
  normalizeApubProfile,
  normalizeApubSearchUser,
  normalizeApubStatus,
  normalizeAuthZAccount,
  notificationTimestamp,
  normalizeChannel,
  normalizeChannelNote,
  normalizeChannelNoteSummary,
  normalizeDisplayData,
  normalizeZeeeCatalogue,
  normalizeHomePost,
  normalizeMessage,
  normalizeNotification,
  normalizeNotificationLevel,
  normalizeReadState,
  normalizeSearchItem,
  normalizeThreadList,
  normalizeUser,
  normalizeWorkspaceEmoji,
  parseJsonObject,
  parseOneToOneDmIds,
  parseTimestamp,
  type ApubAccount,
  type ApubFollow,
  type ApubNotification,
  type ApubProfile,
  type ApubSearchUser,
  type ApubStatus,
  type AttachmentDisplay,
  type AuthZAccount,
  type Channel,
  type ChannelNote,
  type ChannelNoteSummary,
  type DecryptedMessage,
  type EmojiSaveInput,
  type EmojiUploadInput,
  type EncryptedAttachmentInfo,
  type HomeImageInput,
  type HomeImageUploaded,
  type HomePost,
  type LinkPreviewData,
  type Message,
  type NotificationItem,
  type NotificationKeyword,
  type NotificationLevel,
  type PendingSend,
  type PendingSendStatus,
  type ReadState,
  type RecoveredSend,
  type Row,
  type SearchKind,
  type SearchPage,
  type ThreadListPage,
  type User,
  type ZeeeCatalogue,
  type WorkspaceEmoji,
} from "./types";

export type Phase = "booting" | "login" | "connecting" | "ready" | "failed";

export interface LoginPrefs {
  mode: "oidc" | "dev";
  oidc: OidcSettings;
  dev: DevSettings;
}

export interface DeviceFlowState {
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string | null;
}

export interface SendResult {
  ok: boolean;
  error?: string;
  /** 平文チャンネルの下書きの消去・復元をセッション側で行った。 */
  draftManaged?: boolean;
  restoredDraft?: boolean;
  /** 応答を確かめられず、送信待ちの行を残した。 */
  pending?: boolean;
}

export interface ApiResultInfo {
  ok: boolean;
  error?: string;
  status?: number;
  code?: string;
  connected?: boolean;
}

export interface NoteListResult extends ApiResultInfo {
  notes?: ChannelNoteSummary[];
}

export interface NoteResult extends ApiResultInfo {
  note?: ChannelNote;
}

export interface ZeeeOAuthResult extends ApiResultInfo {
  authorizeUrl?: string;
}

export interface ZeeeCatalogueResult extends ApiResultInfo {
  catalogue?: ZeeeCatalogue;
}

export interface ZeeeDisconnectResult extends ApiResultInfo {
  revocationConfirmed?: boolean;
  alreadyDisconnected?: boolean;
  reconnected?: boolean;
  statusUnknown?: boolean;
}

export interface AdminUsersResult extends ApiResultInfo {
  admins?: AdminUsers;
}

export interface DefaultChannelsResult extends ApiResultInfo {
  settings?: DefaultChannelSettings;
}

export interface ThemeTopicsResult extends ApiResultInfo {
  topics?: ThemeTopic[];
}

export interface ThreadListResult extends ApiResultInfo {
  page?: ThreadListPage;
}

export interface HomeSettingsResult extends ApiResultInfo {
  settings?: HomeSettings;
}

export interface AppPostingSettingsResult extends ApiResultInfo {
  settings?: AppPostingSettings;
}

export interface IntegrationStatusResult extends ApiResultInfo {
  integrations?: IntegrationStatus[];
}

export interface SlackImportsResult extends ApiResultInfo {
  imports?: SlackImport[];
}

export interface SlackImportResult extends ApiResultInfo {
  job?: SlackImport;
}

export interface SlackImportUploadOptions {
  onCreated?: (job: SlackImport) => void;
  onProgress?: (ratio: number | null) => void;
  signal?: AbortSignal;
}

export interface AppListResult extends ApiResultInfo {
  apps?: AppSummary[];
}

export interface AppDetailResult extends ApiResultInfo {
  app?: AppDetail;
}

export interface AppCreateResult extends ApiResultInfo {
  id?: string;
}

export interface AppUpdateResult extends ApiResultInfo {
  updatedAt?: string;
}

export interface AppEventCatalogResult extends ApiResultInfo {
  catalog?: EventCatalog;
}

export interface AppCredentialsResult extends ApiResultInfo {
  credentials?: AppCredential[];
}

export interface AppTokenResult extends ApiResultInfo {
  token?: string;
}

export interface AppSecretResult extends ApiResultInfo {
  secret?: string;
}

export interface AppDeliveriesResult extends ApiResultInfo {
  deliveries?: AppDelivery[];
}

export interface AppCollaboratorsResult extends ApiResultInfo {
  collaborators?: AppCollaborator[];
}

export interface AppVersionsResult extends ApiResultInfo {
  versions?: AppVersion[];
}

export interface AppAuditResult extends ApiResultInfo {
  entries?: AppAuditEntry[];
}

export interface AppWebhooksResult extends ApiResultInfo {
  webhooks?: AppWebhooks;
}

export interface AppWebhookResult extends ApiResultInfo {
  webhook?: ChannelWebhook;
}

export interface AppEndpointVerifyResult extends ApiResultInfo {
  verifiedAt?: string;
}

export interface SipDirectoryResult extends ApiResultInfo {
  directory?: SipDirectory;
}

export interface SipSaveResult extends ApiResultInfo {
  id?: string;
}

export type EncryptedAttachmentLoadCode =
  | "locked"
  | "blocked"
  | "too_large"
  | "download"
  | "decrypt";

export interface EncryptedAttachmentLoadResult {
  ok: boolean;
  bytes?: Uint8Array;
  code?: EncryptedAttachmentLoadCode;
}

export interface AttachmentBytesResult {
  ok: boolean;
  bytes?: Uint8Array;
  code?: "download" | "too_large";
}

export interface E2eeDevice {
  device_id: string;
  display_name: string | null;
  created_at: string;
  last_seen_at: string | null;
  current: boolean;
  signed: boolean;
}

export type SasSaveState = "idle" | "saving" | "saved" | "reauth" | "login" | "failed";
export type SasErrorCode = "needsUnlock" | "sendFailed" | "receiveFailed" | "failed";

export interface SasEntry {
  view: SasView;
  busy: boolean;
  save: SasSaveState;
  error: SasErrorCode | null;
}

const PREFS_KEY = "zoo.nsh.login";
const CACHE_KEY = "zoo.nsh.cache.v1";
const EMOJI_CACHE_KEY = "zoo.nsh.emojis.v1";
const TRANSLATION_KEY = "zoo.nsh.labs.translation";
const DEVICE_NOTIFICATIONS_KEY = "zoo.nsh.notifications.enabled";
const NATIVE_PUSH_PREFS_KEY = "zoo.nsh.nativePush.preferences";
const PENDING_E2EE_DELETIONS_KEY = "zoo.nsh.e2ee.pending_deletions";
const DND_REFRESH_MS = 5 * 60 * 1000;

interface PendingE2eeDeletion {
  baseUrl: string;
  userId: string;
  deviceId: string;
}

async function loadPendingE2eeDeletions(): Promise<PendingE2eeDeletion[]> {
  try {
    const raw = await Storage.getItem(PENDING_E2EE_DELETIONS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const result: PendingE2eeDeletion[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const object = entry as Record<string, unknown>;
      const baseUrl = asString(object.baseUrl);
      const userId = asString(object.userId);
      const deviceId = asString(object.deviceId);
      if (baseUrl && userId && deviceId) result.push({ baseUrl, userId, deviceId });
    }
    return result;
  } catch {
    return [];
  }
}

async function savePendingE2eeDeletions(list: PendingE2eeDeletion[]): Promise<void> {
  try {
    if (list.length === 0) await Storage.removeItem(PENDING_E2EE_DELETIONS_KEY);
    else await Storage.setItem(PENDING_E2EE_DELETIONS_KEY, JSON.stringify(list));
  } catch {
    // Best-effort; the server-side device is deleted again on the next explicit logout.
  }
}
const TRANSLATION_CACHE_LIMIT = 200;
const EMOJI_CACHE_TTL = 24 * 60 * 60 * 1000;
const EMOJI_ACCOUNTS_TTL = 60 * 1000;
const CACHE_VERSION = 1;
const MAX_CACHED_CHANNELS = 20;
const MAX_CACHED_MESSAGES = 150;

interface EmojiCacheData {
  version: 1;
  baseUrl: string;
  emojis: WorkspaceEmoji[];
  shortcodes: Record<string, string>;
  fetchedAt: number;
}

interface CacheData {
  version: number;
  userId: string;
  me: User | null;
  channels: Channel[];
  users: User[];
  memberships: Record<string, true>;
  messagesByChannel: Record<string, Message[]>;
  activeChannelId: string | null;
  drafts: Record<string, string>;
  pendingSends?: PendingSend[];
  recoveredSends?: Record<string, RecoveredSend>;
  notifications?: NotificationItem[];
  readStates?: ReadState[];
  pinned?: Record<string, number>;
  themeTopics?: ThemeTopic[];
  savedAt: number;
}

export function draftKey(channelId: string, threadRootId?: string | null): string {
  return threadRootId ? `${channelId}#${threadRootId}` : channelId;
}

function defaultPrefs(): LoginPrefs {
  return {
    mode: "oidc",
    oidc: {
      apiBaseUrl: DEFAULTS.apiBaseUrl,
      issuer: DEFAULTS.issuer,
      clientId: DEFAULTS.clientId,
      resource: DEFAULTS.resource,
      scope: DEFAULTS.scope,
      reauthRedirectUri: "",
    },
    dev: {
      apiBaseUrl: DEFAULTS.devApiBaseUrl,
      devUserId: DEFAULTS.devUserId,
    },
  };
}

function parsePrefs(raw: string | null): LoginPrefs {
  const base = defaultPrefs();
  if (!raw) return base;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return base;
    const object = parsed as Record<string, unknown>;
    const oidc = object.oidc && typeof object.oidc === "object" && !Array.isArray(object.oidc)
      ? (object.oidc as Record<string, unknown>)
      : {};
    const dev = object.dev && typeof object.dev === "object" && !Array.isArray(object.dev)
      ? (object.dev as Record<string, unknown>)
      : {};
    return {
      mode: object.mode === "dev" ? "dev" : "oidc",
      oidc: {
        apiBaseUrl: asString(oidc.apiBaseUrl) ?? base.oidc.apiBaseUrl,
        issuer: asString(oidc.issuer) ?? base.oidc.issuer,
        clientId: asString(oidc.clientId) ?? base.oidc.clientId,
        resource: asString(oidc.resource) ?? base.oidc.resource,
        scope: asString(oidc.scope) ?? base.oidc.scope,
        reauthRedirectUri: asString(oidc.reauthRedirectUri) ?? "",
      },
      dev: {
        apiBaseUrl: asString(dev.apiBaseUrl) ?? base.dev.apiBaseUrl,
        devUserId: asString(dev.devUserId) ?? base.dev.devUserId,
      },
    };
  } catch {
    return base;
  }
}

function newId(): string {
  const maybeCrypto = crypto as { randomUUID?: () => string };
  if (typeof maybeCrypto.randomUUID === "function") return maybeCrypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((value) => value.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function notificationTime(value: string): number {
  if (!value) return 0;
  const normalized = value.includes(" ") && !value.includes("T") ? value.replace(" ", "T") : value;
  const time = Date.parse(/[zZ]|[+-]\d\d(?::?\d\d)?$/.test(normalized) ? normalized : `${normalized}Z`);
  return Number.isNaN(time) ? 0 : time;
}

function messageOrderLike(value: string): number {
  return notificationTime(value);
}

function messageOrder(message: Message): number {
  const raw = message.created_at;
  if (!raw) return 0;
  const normalized = raw.includes(" ") && !raw.includes("T") ? raw.replace(" ", "T") : raw;
  const time = Date.parse(/[zZ]|[+-]\d\d(?::?\d\d)?$/.test(normalized) ? normalized : `${normalized}Z`);
  return Number.isNaN(time) ? 0 : time;
}

class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly body?: Record<string, unknown>,
  ) {
    super(message);
  }
}

class LinkedChannelClosedError extends Error {}

export interface Session {
  phase: Signal<Phase>;
  notice: Signal<string | null>;
  auth: Signal<StoredAuth | null>;
  me: Signal<User | null>;
  users: Signal<Record<string, User>>;
  channels: Signal<Channel[]>;
  memberships: Signal<Record<string, true>>;
  messages: Signal<Message[]>;
  activeChannelId: Signal<string | null>;
  threadRootId: Signal<string | null>;
  threadRoot: Signal<Message | null>;
  threadReplies: Signal<Message[]>;
  notifications: Signal<NotificationItem[]>;
  apubNotifications: Signal<ApubNotification[]>;
  apubNotificationUnread: Signal<number>;
  apubNotificationsNextCursor: Signal<string | null>;
  apubNotificationsLoading: Signal<boolean>;
  apubNotificationsLoadingMore: Signal<boolean>;
  apubNotificationsError: Signal<string | null>;
  apubSelfProfileVersion: Signal<number>;
  readStates: Signal<Record<string, ReadState>>;
  pinnedChannels: Signal<Record<string, number>>;
  themeTopics: Signal<ThemeTopic[]>;
  notificationLevels: Signal<Record<string, NotificationLevel>>;
  notificationSettingsUpToDate: Signal<boolean>;
  notificationKeywords: Signal<NotificationKeyword[]>;
  translationEnabled: Signal<boolean>;
  emojiCatalogVersion: Signal<number>;
  emojiAccountsVersion: Signal<number>;
  e2eeStatus: Signal<E2eeStatus>;
  e2eeError: Signal<string | null>;
  e2eeDeviceId: Signal<string | null>;
  decryptedMessages: Signal<Record<string, DecryptedMessage>>;
  e2eeRevocationStatus: Signal<RevocationSummary | null>;
  e2eeRevocationIntent: Signal<RevocationIntent | null>;
  sasEntries: Signal<SasEntry[]>;
  workspaceEmojiCatalog: Signal<Record<string, WorkspaceEmoji>>;
  attachmentUrls: Signal<Record<string, string>>;
  plainAttachmentViewer: Signal<AttachmentDisplay | null>;
  encryptedAttachmentViewer: Signal<EncryptedAttachmentInfo | null>;
  channelsUpToDate: Signal<boolean>;
  channelUsersUpToDate: Signal<boolean>;
  messagesUpToDate: Signal<boolean>;
  recovering: Signal<boolean>;
  deviceFlow: Signal<DeviceFlowState | null>;
  browserLoginUrl: Signal<string | null>;
  loginPrefs: Signal<LoginPrefs>;
  loginBusy: Signal<boolean>;
  drafts: Signal<Record<string, string>>;
  notificationPermission: Signal<NotificationPermission>;
  deviceNotificationsEnabled: Signal<boolean>;
  pendingSends: Signal<Record<string, PendingSend>>;
  recoveredSends: Signal<Record<string, RecoveredSend>>;
  sipState: Signal<SipState>;
  rtcMediaAvailable: Signal<boolean>;
  callMediaAvailable: Signal<boolean>;
  callState: Signal<CallState>;
  callInvites: Signal<CallInvite[]>;
  callSoundsEnabled: Signal<boolean>;

  boot(): void;
  retryStored(): void;
  beginDevLogin(settings: DevSettings): Promise<void>;
  beginOidcLogin(settings: OidcSettings): Promise<void>;
  beginOidcDeviceLogin(settings: OidcSettings): Promise<void>;
  openOidcLoginPage(): Promise<void>;
  openDeviceVerification(): Promise<void>;
  cancelLogin(): void;
  logout(): Promise<void>;
  refreshNotificationPermission(): Promise<void>;
  refreshDndUntil(): Promise<void>;
  requestNotificationPermission(): Promise<NotificationPermission>;
  setDeviceNotificationsEnabled(enabled: boolean): Promise<SendResult>;
  setDeviceNotificationFocus(channelId: string | null): void;
  syncNotificationBadge(count: number): void;
  webPushStatus(): Promise<WebPushHostStatus>;
  fetchWebPushConfig(): Promise<WebPushConfigResult>;
  subscribeWebPush(publicKey: string): Promise<WebPushSubscribeResult>;
  registerWebPushSubscription(subscription: WebPushSubscription): Promise<WebPushSaveResult>;
  unregisterWebPushSubscription(identifier: string): Promise<WebPushDeleteResult>;
  unsubscribeWebPush(): Promise<WebPushUnsubscribeResult>;
  nativePushState: Signal<NativePushState>;
  setNativePushEnabled(enabled: boolean): Promise<void>;
  sendNativePushTest(): Promise<boolean>;
  refreshNativePush(): Promise<void>;
  clearNotice(): void;
  updatePrefs(update: (prefs: LoginPrefs) => LoginPrefs): void;

  selectChannel(channelId: string | null): void;
  openThread(messageId: string): void;
  closeThread(): void;
  sendMessage(
    content: string,
    parentId?: string | null,
    attachments?: AttachmentDisplay[],
    encryptedAttachments?: EncryptedAttachmentInfo[],
  ): Promise<SendResult>;
  uploadAttachment(
    channelId: string,
    file: File,
  ): Promise<{ ok: boolean; attachment?: AttachmentDisplay; error?: string }>;
  uploadEncryptedAttachment(
    channelId: string,
    file: File,
  ): Promise<{ ok: boolean; attachment?: EncryptedAttachmentInfo; error?: string }>;
  attachmentUrl(attachmentId: string): string | null;
  loadAttachmentBytes(
    attachmentId: string,
    maxBytes?: number,
    signal?: AbortSignal,
  ): Promise<AttachmentBytesResult>;
  openPlainAttachment(attachment: AttachmentDisplay): void;
  closePlainAttachment(): void;
  openAttachment(attachmentId: string): Promise<void>;
  encryptedAttachmentBytes(info: EncryptedAttachmentInfo): Uint8Array | null;
  encryptedAttachmentFailure(info: EncryptedAttachmentInfo): EncryptedAttachmentLoadCode | null;
  loadEncryptedAttachment(
    info: EncryptedAttachmentInfo,
    options?: { retry?: boolean },
  ): Promise<EncryptedAttachmentLoadResult>;
  openEncryptedAttachment(info: EncryptedAttachmentInfo): void;
  closeEncryptedAttachment(): void;
  editMessage(id: string, content: string): Promise<SendResult>;
  deleteMessage(id: string): Promise<SendResult>;
  toggleReaction(messageId: string, emoji: string): Promise<SendResult>;
  markNotificationsRead(ids: string[]): Promise<SendResult>;
  refreshApubNotifications(): Promise<void>;
  loadMoreApubNotifications(): Promise<void>;
  markApubNotificationsRead(ids?: string[]): Promise<SendResult>;
  respondApubFollowRequest(
    actorId: string,
    activityId: string,
    accept: boolean,
  ): Promise<SendResult>;
  refreshReadStates(): Promise<void>;
  unreadState(channelId: string): ReadState | null;
  listThreads(options?: {
    channelId?: string;
    before?: string | null;
    limit?: number;
    signal?: AbortSignal;
  }): Promise<ThreadListResult>;
  search(
    kind: SearchKind,
    query: string,
    cursor?: string | null,
  ): Promise<{ ok: boolean; page?: SearchPage; error?: string }>;
  createChannel(
    name: string,
    description: string,
    isPrivate: boolean,
    encrypted?: boolean,
  ): Promise<{ ok: boolean; channelId?: string; error?: string }>;
  createDm(
    targetUserIds: string[],
    encrypted?: boolean,
  ): Promise<{ ok: boolean; channelId?: string; error?: string }>;
  encryptChannel(channelId: string): Promise<SendResult & { code?: string }>;
  fetchHomeTimeline(
    timeline: "home" | "local" | "social",
    before?: string | null,
    author?: string | null,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; posts?: HomePost[]; error?: string }>;
  fetchApubStatus(
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; status?: ApubStatus; error?: string }>;
  fetchApubFollows(
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; follows?: ApubFollow[]; error?: string }>;
  searchApubUsers(
    query: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; users?: ApubSearchUser[]; error?: string }>;
  fetchApubAccount(
    actor: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; account?: ApubAccount; error?: string }>;
  fetchEmojiService(
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; url?: string | null; error?: string }>;
  listManagedEmojis(
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; emojis?: WorkspaceEmoji[]; error?: string }>;
  uploadManagedEmoji(
    input: EmojiUploadInput,
  ): Promise<{ ok: boolean; emoji?: WorkspaceEmoji; error?: string; status?: number }>;
  saveManagedEmoji(
    input: EmojiSaveInput,
  ): Promise<{ ok: boolean; emoji?: WorkspaceEmoji; error?: string; status?: number }>;
  deleteManagedEmoji(
    name: string,
  ): Promise<{ ok: boolean; error?: string; status?: number }>;
  syncManagedEmojis(): Promise<{ ok: boolean; error?: string; status?: number }>;
  listWorkspaceAdmins(signal?: AbortSignal): Promise<AdminUsersResult>;
  setWorkspaceAdmin(userId: string, isAdmin: boolean): Promise<ApiResultInfo>;
  getDefaultChannels(signal?: AbortSignal): Promise<DefaultChannelsResult>;
  updateDefaultChannels(channelIds: string[]): Promise<DefaultChannelsResult>;
  getThemeTopics(signal?: AbortSignal): Promise<ThemeTopicsResult>;
  updateThemeTopics(topics: ThemeTopic[]): Promise<ThemeTopicsResult>;
  refreshThemeTopics(): Promise<void>;
  getHomeSettings(signal?: AbortSignal): Promise<HomeSettingsResult>;
  updateHomeSettings(pattern: string): Promise<ApiResultInfo>;
  getAppPostingSettings(signal?: AbortSignal): Promise<AppPostingSettingsResult>;
  updateAppPostingSettings(enabled: boolean): Promise<AppPostingSettingsResult>;
  fetchIntegrationStatuses(signal?: AbortSignal): Promise<IntegrationStatusResult>;
  listSlackImports(signal?: AbortSignal): Promise<SlackImportsResult>;
  getSlackImport(id: string, signal?: AbortSignal): Promise<SlackImportResult>;
  uploadSlackImport(
    file: File,
    options?: SlackImportUploadOptions,
  ): Promise<SlackImportResult>;
  startSlackImport(
    id: string,
    mappings: SlackChannelMapping[],
  ): Promise<SlackImportResult>;
  cancelSlackImport(id: string): Promise<SlackImportResult>;
  fetchSlackImportFiles(id: string): Promise<SlackImportResult>;
  listApps(signal?: AbortSignal): Promise<AppListResult>;
  getAppDetail(id: string, signal?: AbortSignal): Promise<AppDetailResult>;
  runAppAction(
    id: string,
    action: AppAction,
    body?: Record<string, unknown>,
  ): Promise<ApiResultInfo>;
  createApp(name: string, description: string): Promise<AppCreateResult>;
  updateApp(
    id: string,
    body: Record<string, unknown>,
  ): Promise<AppUpdateResult>;
  fetchAppEventCatalog(signal?: AbortSignal): Promise<AppEventCatalogResult>;
  listAppCredentials(
    id: string,
    signal?: AbortSignal,
  ): Promise<AppCredentialsResult>;
  issueAppToken(id: string): Promise<AppTokenResult>;
  fetchAppSigningSecret(id: string): Promise<AppSecretResult>;
  rotateAppSigningSecret(id: string): Promise<AppSecretResult>;
  revokeAppCredential(id: string, credentialId: string): Promise<ApiResultInfo>;
  listAppDeliveries(
    id: string,
    signal?: AbortSignal,
  ): Promise<AppDeliveriesResult>;
  retryAppDelivery(id: string, deliveryId: string): Promise<ApiResultInfo>;
  listAppCollaborators(
    id: string,
    signal?: AbortSignal,
  ): Promise<AppCollaboratorsResult>;
  addAppCollaborator(id: string, userId: string): Promise<ApiResultInfo>;
  removeAppCollaborator(id: string, userId: string): Promise<ApiResultInfo>;
  listAppVersions(
    id: string,
    signal?: AbortSignal,
  ): Promise<AppVersionsResult>;
  listAppAudit(id: string, signal?: AbortSignal): Promise<AppAuditResult>;
  listAppPostAudit(
    id: string,
    options?: { beforeAt?: string; beforeId?: string },
    signal?: AbortSignal,
  ): Promise<AppAuditResult>;
  listAppWebhooks(
    id: string,
    signal?: AbortSignal,
  ): Promise<AppWebhooksResult>;
  createChannelWebhook(
    channelId: string,
    name: string,
    appId: string,
  ): Promise<AppWebhookResult>;
  deleteChannelWebhook(
    channelId: string,
    webhookId: string,
  ): Promise<ApiResultInfo>;
  rotateChannelWebhook(
    channelId: string,
    webhookId: string,
  ): Promise<AppWebhookResult>;
  setChannelWebhookApp(
    channelId: string,
    webhookId: string,
    appId: string,
  ): Promise<AppWebhookResult>;
  verifyAppEndpoint(id: string): Promise<AppEndpointVerifyResult>;
  revokeAppAuthorization(id: string): Promise<ApiResultInfo>;
  fetchSipDirectory(signal?: AbortSignal): Promise<SipDirectoryResult>;
  saveSipLine(
    id: string | null,
    input: SipLineInput,
  ): Promise<SipSaveResult>;
  deleteSipLine(id: string): Promise<ApiResultInfo>;
  sipConnect(lineId: string): Promise<void>;
  sipDisconnect(): void;
  sipDial(number: string): Promise<void>;
  sipAnswer(): Promise<void>;
  sipHangup(): Promise<void>;
  sipToggleMute(): void;
  sipDtmf(tone: string): Promise<void>;
  attachRtcWebView(post: (data: string) => void): () => void;
  handleRtcPageMessage(data: string): void;
  rtcPageFailed(): void;
  joinCall(channelId: string): Promise<void>;
  leaveCall(): Promise<void>;
  toggleCallMute(): Promise<void>;
  toggleCallCamera(): Promise<void>;
  switchCallCamera(): void;
  setCallAudioProcessing(processing: MeshAudioProcessing): void;
  retryCallAudioProcessing(): void;
  refreshCallAudioDevices(): void;
  setCallMicrophone(deviceId: string): void;
  setCallSpeaker(deviceId: string): void;
  toggleCallScreenShare(): Promise<void>;
  setCallVideoQuality(quality: "auto" | "save" | "voice"): void;
  toggleCallRemoteVideoPause(): void;
  clearCallError(): void;
  acceptCallInvite(
    inviteId: string,
  ): Promise<{ ok: boolean; channelId?: string; error?: "ended" | "failed" }>;
  declineCallInvite(inviteId: string): Promise<void>;
  cancelCallInvite(inviteId: string): Promise<void>;
  inviteToCall(channelId: string, userIds: string[]): Promise<boolean>;
  setCallSoundsEnabled(enabled: boolean): Promise<void>;
  attachCallMediaWebView(post: (data: string) => void): () => void;
  handleCallMediaMessage(data: string): void;
  callMediaPageFailed(): void;
  fetchApubProfile(
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; profile?: ApubProfile; error?: string }>;
  updateApubProfile(
    displayName: string,
    summary: string,
  ): Promise<{ ok: boolean; profile?: ApubProfile; error?: string }>;
  followApubActor(actor: string): Promise<SendResult>;
  unfollowApubActor(actor: string): Promise<SendResult>;
  fetchHomeEntries(
    entries: string[],
    timeline: "home" | "local" | "social",
  ): Promise<{ ok: boolean; posts?: HomePost[]; error?: string }>;
  fetchHomeThread(id: string): Promise<{ ok: boolean; posts?: HomePost[]; error?: string }>;
  openHomeLive(onRefresh: () => void): { stop(): void };
  uploadHomeImage(
    file: File,
  ): Promise<{ ok: boolean; image?: HomeImageUploaded; error?: string }>;
  discardHomeImage(id: string): Promise<void>;
  createHomePost(
    content: string,
    visibility: "public" | "unlisted" | "followers",
    apub: boolean,
    inReplyTo?: string | null,
    quotePostId?: string | null,
    images?: HomeImageInput[],
  ): Promise<{ ok: boolean; id?: string; error?: string }>;
  editHomePost(id: string, content: string): Promise<SendResult>;
  deleteHomePost(id: string): Promise<{ ok: boolean; error?: string }>;
  setHomeReaction(
    postId: string,
    reaction: string,
    remove: boolean,
    emojiId?: string | null,
  ): Promise<SendResult>;
  toggleHomeRepost(postId: string, reposted: boolean): Promise<SendResult>;
  togglePin(channelId: string): Promise<{ ok: boolean; error?: string }>;
  notificationLevel(channelId: string): NotificationLevel;
  setNotificationLevel(channelId: string, level: NotificationLevel): Promise<SendResult>;
  loadNotificationKeywords(): Promise<SendResult>;
  addNotificationKeyword(keyword: string, inAppOnly: boolean): Promise<SendResult>;
  removeNotificationKeyword(keyword: string): Promise<SendResult>;
  setNotificationKeywordDelivery(keyword: string, inAppOnly: boolean): Promise<SendResult>;
  workspaceEmoji(name: string): WorkspaceEmoji | null;
  resolveUrl(url: string): string;
  loadLinkPreview(url: string): Promise<LinkPreviewData | null>;
  refreshMe(): Promise<User | null>;
  listChannelNotes(
    channelId: string,
    options?: { limit?: number; after?: string },
  ): Promise<NoteListResult>;
  getChannelNote(channelId: string, noteId: string): Promise<NoteResult>;
  createChannelNote(
    channelId: string,
    title: string,
    content: string,
  ): Promise<NoteResult>;
  updateChannelNote(
    channelId: string,
    noteId: string,
    title: string,
    content: string,
    version: number,
  ): Promise<NoteResult>;
  deleteChannelNote(
    channelId: string,
    noteId: string,
    version: number,
  ): Promise<ApiResultInfo>;
  reorderChannelNotes(
    channelId: string,
    expectedNoteIds: string[],
    noteIds: string[],
  ): Promise<ApiResultInfo>;
  startZeeeOAuth(channelId: string): Promise<ZeeeOAuthResult>;
  disconnectZeee(): Promise<ZeeeDisconnectResult>;
  listZeeeNotes(
    channelId: string,
    query: string,
    cursor?: string | null,
    signal?: AbortSignal,
  ): Promise<ZeeeCatalogueResult>;
  importZeeeNote(channelId: string, pageId: string): Promise<NoteResult>;
  unlinkZeeeNote(
    channelId: string,
    noteId: string,
    version: number,
  ): Promise<NoteResult>;
  setTranslationEnabled(value: boolean): void;
  translateMessage(
    messageId: string,
    version: string | null,
    target: "ja" | "en",
  ): Promise<{ ok: boolean; text?: string; error?: string; status?: number; code?: string }>;
  translateDraft(
    channelId: string,
    text: string,
    target: TranslationTarget,
    form?: TranslationForm,
  ): Promise<{ ok: boolean; text?: string; error?: string; status?: number; code?: string }>;
  prepareEncryptionSetup(): Promise<{
    ok: boolean;
    recoveryKey?: string;
    error?: string;
    code?: string;
  }>;
  completeEncryptionSetup(): Promise<SendResult & { code?: string }>;
  beginEncryptionReset(): Promise<{
    ok: boolean;
    recoveryKey?: string;
    error?: string;
    code?: string;
  }>;
  unlockEncryption(recoveryKey: string): Promise<SendResult & { code?: string }>;
  listEncryptionDevices(): Promise<{
    ok: boolean;
    devices?: E2eeDevice[];
    error?: string;
  }>;
  renameEncryptionDevice(deviceId: string, displayName: string): Promise<SendResult>;
  deleteEncryptionDevice(deviceId: string): Promise<SendResult>;
  listEncryptionKeySlots(): Promise<{
    ok: boolean;
    slots?: E2eeKeySlot[];
    error?: string;
  }>;
  prepareEncryptionRecoverySlot(recoveryKey: string): Promise<{
    ok: boolean;
    recoveryKey?: string;
    keyId?: string;
    slot?: Row;
    error?: string;
    code?: string;
  }>;
  saveEncryptionRecoverySlot(keyId: string, slot: Row): Promise<SendResult & { code?: string }>;
  deleteEncryptionKeySlot(slotId: string): Promise<SendResult & { code?: string }>;
  requestEncryptionVerification(
    userId: string,
  ): Promise<{ ok: boolean; transactionId?: string; error?: string; code?: string }>;
  acceptEncryptionVerification(transactionId: string): Promise<SendResult>;
  startEncryptionVerificationSas(transactionId: string): Promise<SendResult>;
  confirmEncryptionVerification(transactionId: string): Promise<SendResult>;
  mismatchEncryptionVerification(transactionId: string): Promise<SendResult>;
  cancelEncryptionVerification(transactionId: string): Promise<SendResult>;
  confirmEncryptionVerificationQr(transactionId: string): Promise<SendResult>;
  scanEncryptionVerificationQr(
    transactionId: string,
    imageBytes: Uint8Array,
  ): Promise<SendResult & { status?: SasScanResult }>;
  retrySaveEncryptionVerification(transactionId: string): Promise<SendResult>;
  dismissEncryptionVerification(transactionId: string): Promise<void>;
  refreshRevocationStatus(): Promise<void>;
  startEncryptionRevocation(
    scope: RevocationScope,
    recoveryKey: string,
    deviceIds: string[],
    replacing?: string | null,
  ): Promise<{
    ok: boolean;
    summary?: RevocationSummary;
    recoveryKey?: string;
    error?: string;
    code?: string;
  }>;
  newEncryptionRevocationRecoveryKey(): string | null;
  resumeEncryptionRevocation(recoveryKey: string): Promise<{
    ok: boolean;
    summary?: RevocationSummary;
    error?: string;
    code?: string;
  }>;
  continueEncryptionRevocation(): Promise<{
    ok: boolean;
    summary?: RevocationSummary;
    error?: string;
    code?: string;
  }>;
  abandonEncryptionRevocation(): Promise<SendResult>;
  refreshEncryptionStatus(): Promise<void>;
  decryptedMessage(id: string): DecryptedMessage | null;
  isChannelEncrypted(channel: Channel | undefined): boolean;
  channelLinkRequest: Signal<ChannelLinkRequest | null>;
  parseChannelLinkHref(href: string): ChannelLinkTarget | null;
  analyzeChannelLinks(content: string): ChannelLinkPlan;
  channelLinkExcerpt(content: string): string;
  channelLinkInfo(target: ChannelLinkTarget): ChannelLinkInfo;
  ensureChannelLinkTargets(targets: ChannelLinkTarget[]): void;
  navigateToChannelLink(target: ChannelLinkTarget): void;
  consumeChannelLink(nonce: number): void;
  joinChannel(channelId: string): Promise<SendResult>;
  markChannelRead(channelId: string, messageId: string): Promise<void>;

  getDraft(key: string): string;
  setDraft(key: string, value: string): void;
  clearDraft(key: string): void;
  setComposerAttachmentCount(key: string, count: number): void;
  recheckPendingSends(): void;
  recoverPendingSend(id: string): Promise<SendResult>;
  isMember(channelId: string, userId?: string | null): boolean;
  joinedChannels(): Channel[];
  publicChannels(): Channel[];
  authorName(message: Message): string;
  authorAvatar(message: Message): string | null;
  channelTitle(channel: Channel): string;
  channelDescription(channel: Channel): string;
  dispose(): void;
}

export interface ChannelLinkRequest extends ChannelLinkTarget {
  nonce: number;
}

type LinkedMessageCacheEntry =
  | { status: "loading" }
  | { status: "found"; message: Message }
  | { status: "missing" }
  | { status: "failed" };

interface LinkedChannelStreamEntry {
  stream: ShapeStream;
  abort: AbortController;
  baseUrl: string;
  keys: Map<string, string>;
  ids: Map<string, string>;
  ready: Promise<void>;
  closed: boolean;
  lastUsed: number;
}

interface LinkedFetchTask {
  key: string;
  channelId: string;
  messageId: string;
  preserve?: boolean;
}

export function createSession(): Session {
  const phase = signal<Phase>("booting");
  const notice = signal<string | null>(null);
  const auth = signal<StoredAuth | null>(null);
  const me = signal<User | null>(null);
  const users = signal<Record<string, User>>({});
  const channels = signal<Channel[]>([]);
  const memberships = signal<Record<string, true>>({});
  const messages = signal<Message[]>([]);
  const activeChannelId = signal<string | null>(null);
  const threadRootId = signal<string | null>(null);
  const threadRoot = signal<Message | null>(null);
  const threadReplies = signal<Message[]>([]);
  const notifications = signal<NotificationItem[]>([]);
  const apubNotifications = signal<ApubNotification[]>([]);
  const apubNotificationUnread = signal(0);
  const apubNotificationsNextCursor = signal<string | null>(null);
  const apubNotificationsLoading = signal(false);
  const apubNotificationsLoadingMore = signal(false);
  const apubNotificationsError = signal<string | null>(null);
  const apubSelfProfileVersion = signal(0);
  const readStates = signal<Record<string, ReadState>>({});
  const pinnedChannels = signal<Record<string, number>>({});
  const themeTopics = signal<ThemeTopic[]>([]);
  const notificationLevels = signal<Record<string, NotificationLevel>>({});
  const notificationSettingsUpToDate = signal(false);
  const notificationKeywords = signal<NotificationKeyword[]>([]);
  const translationEnabled = signal(false);
  const emojiCatalogVersion = signal(0);
  const emojiAccountsVersion = signal(0);
  const e2eeStatus = signal<E2eeStatus>("unavailable");
  const e2eeError = signal<string | null>(null);
  const e2eeDeviceId = signal<string | null>(null);
  const decryptedMessages = signal<Record<string, DecryptedMessage>>({});
  const e2eeRevocationStatus = signal<RevocationSummary | null>(null);
  const e2eeRevocationIntent = signal<RevocationIntent | null>(null);
  const sasEntries = signal<SasEntry[]>([]);
  const sasReauths = new Map<string, Promise<string | null>>();
  let sasExpireTimer: ReturnType<typeof setInterval> | null = null;
  const workspaceEmojiMap = signal<Record<string, WorkspaceEmoji>>({});
  const attachmentUrls = signal<Record<string, string>>({});
  const plainAttachmentViewer = signal<AttachmentDisplay | null>(null);
  const encryptedAttachmentViewer = signal<EncryptedAttachmentInfo | null>(null);
  const channelsUpToDate = signal(false);
  const channelUsersUpToDate = signal(false);
  const messagesUpToDate = signal(false);
  const recovering = signal(false);
  const deviceFlow = signal<DeviceFlowState | null>(null);
  const browserLoginUrl = signal<string | null>(null);
  const loginPrefs = signal<LoginPrefs>(defaultPrefs());
  const loginBusy = signal(false);
  const drafts = signal<Record<string, string>>({});
  const notificationPermission = signal<NotificationPermission>("default");
  const deviceNotificationsEnabled = signal(true);
  const pendingSends = signal<Record<string, PendingSend>>({});
  const recoveredSends = signal<Record<string, RecoveredSend>>({});
  const sipState = signal<SipState>(initialSipState);
  const rtcMediaAvailable = signal(isWeb);
  const callMediaAvailable = rtcMediaAvailable;
  const callState = signal<CallState>({ ...initialCallState });
  const callInvites = signal<CallInvite[]>([]);
  const callSoundsEnabled = signal(true);
  const rtcEngine: RtcMediaEngine =
    isWeb ? new BrowserRtcMediaEngine() : new WebViewRtcMediaEngine();
  const callMediaEngine: MeshMediaEngine =
    isWeb ? new BrowserMeshMediaEngine() : new WebViewMeshMediaEngine();
  if (hasNativeWebViewSurface) {
    void WebView.available()
      .then((available) => {
        if (!disposed) rtcMediaAvailable.set(available);
      })
      .catch(() => {});
  }
  const nativePushState = signal<NativePushState>({
    supported: false,
    enabled: false,
    permission: "default",
    registered: false,
    configured: false,
    busy: false,
    error: null,
    test: "idle",
    environment: apnsEnvironment(appInfo().development),
  });
  const channelLinkRequest = signal<ChannelLinkRequest | null>(null);
  const linkedMessageVersion = signal(0);

  let disposed = false;
  let shapesAbort: AbortController | null = null;
  let messageAbort: AbortController | null = null;
  let apubNotificationAbort: AbortController | null = null;
  let apubNotificationMoreAbort: AbortController | null = null;
  let apubNotificationRefreshTask: Promise<void> | null = null;
  let loginAbort: AbortController | null = null;
  let messageGeneration = 0;
  let markReadGeneration = 0;
  let refreshPromise: Promise<boolean> | null = null;
  let discovery: Discovery | null = null;
  let discoveryIssuer: string | null = null;
  let cacheUserId: string | null = null;
  let persistTimer: number | null = null;
  let channelUsersVersion = 0;
  let confirmingPendingSends = false;
  let notificationsSynced = false;
  let focusedNotificationChannelId: string | null = null;
  let dndUntil: number | null = null;
  let dndChecked = false;
  let dndGeneration = 0;
  let dndTimer: ReturnType<typeof setInterval> | null = null;
  const shownDeviceNotifications = new Map<string, string>();
  let lastDeviceBadge = -1;
  let badgePending: number | null = null;
  let badgeInFlight = false;
  let pendingNotificationPress: DeviceNotificationTarget | null = null;
  let notificationPressDispose: (() => void) | null = null;
  let pushClickDispose: (() => void) | null = null;
  let reconfirmPendingSends = false;
  const composerAttachmentCounts = new Map<string, number>();

  const channelRows = new Map<string, Channel>();
  const userRows = new Map<string, User>();
  let membershipRows: Record<string, true> = {};
  const messageRows = new Map<string, Message>();
  const optimisticIds = new Set<string>();
  const channelMessages = new Map<string, Message[]>();
  const notificationRows = new Map<string, NotificationItem>();
  let readStateRows: Record<string, ReadState> = {};
  let pinnedPositions: Record<string, number> = {};
  const notificationSettingRows = new Map<string, { channelId: string; level: NotificationLevel }>();
  const callInviteRows = new Map<string, CallInvite>();
  let callInviteExpiryTimer: ReturnType<typeof setInterval> | null = null;
  const callSoundObjects = new Map<CallSoundKind, Sound>();
  let callSoundLoad: Promise<void> | null = null;
  let callSoundLoadDone = false;
  let ringtoneTimer: ReturnType<typeof setInterval> | null = null;
  let ringbackTimer: ReturnType<typeof setInterval> | null = null;
  let callSoundPrevState: CallState = { ...initialCallState };
  let knownCallParticipantSessions = new Set<string>();
  let callSoundBaselineReady = false;
  let notificationLevelOverrides: Record<string, { level: NotificationLevel; confirmed: boolean }> = {};
  let attachmentUrlRows: Record<string, string> = {};
  const attachmentUrlRequests = new Map<string, Promise<string | null>>();
  const encryptedAttachmentCache = new Map<string, Uint8Array>();
  const encryptedAttachmentFailures = new Map<string, EncryptedAttachmentLoadCode>();
  const encryptedAttachmentRequests = new Map<
    string,
    Promise<EncryptedAttachmentLoadResult>
  >();
  let encryptedAttachmentCacheBytes = 0;
  let emojiList: WorkspaceEmoji[] = [];
  let emojiShortcodes: Record<string, string> = {};
  let emojiCatalogBase: string | null = null;
  let emojiCatalogFetchedAt = 0;
  let emojiCatalogLoading: Promise<void> | null = null;
  let emojiAccountsBase: string | null = null;
  let emojiAccountsFetchedAt = 0;
  let emojiAccountsLoading: Promise<void> | null = null;
  let emojiAccountsTimer: ReturnType<typeof setInterval> | null = null;
  let emojiAccountsGeneration = 0;
  let previewEndpointsBase: string | null = null;
  let previewEndpointsPromise: Promise<{ summaly: string; media: string } | null> | null = null;
  let previewEndpointsFailedAt = 0;
  const previewCache = new Map<string, LinkPreviewData>();
  const previewRequests = new Map<string, Promise<LinkPreviewData | null>>();
  let activePreviewFetches = 0;
  const previewQueue: (() => void)[] = [];
  const translationCache = new Map<string, string>();
  const translationRequests = new Map<string, Promise<string>>();
  let e2eeManager: E2eeManager | null = null;
  let e2eeAbort: AbortController | null = null;
  let e2eeStartSeq = 0;
  let e2eeUserId: string | null = null;
  const rememberedEncryptedChannels = new Set<string>();
  let toDeviceRows = new Map<string, Row>();
  let toDeviceBusy = false;
  let toDeviceAgain = false;
  let toDeviceRetryTimer: number | null = null;
  const linkedMessageCache = new Map<string, LinkedMessageCacheEntry>();
  const linkedFetchInFlight = new Set<string>();
  const linkedFetchAborts = new Map<string, AbortController>();
  const linkedMessageRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const linkedMessageAttempts = new Map<string, number>();
  const linkedLoadingSince = new Map<string, number>();
  const linkedStallTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const linkedChannelStreams = new Map<string, LinkedChannelStreamEntry>();
  const linkedChannelStarts = new Map<string, Promise<LinkedChannelStreamEntry>>();
  const linkedFetchQueue: LinkedFetchTask[] = [];
  const linkedLinkPlanCache = new Map<string, ChannelLinkPlan>();
  const linkedTargetCache = new Map<string, ChannelLinkTarget | null>();
  const linkedExcerptCache = new Map<string, string>();
  let channelLinkNonce = 0;

  const isCurrent = () => !disposed;

  function authorNameOf(message: Message): string {
    const embedded = message.display_data.author;
    if (embedded && embedded.id === message.user_id) {
      const name = embedded.display_name?.trim() || embedded.user_name?.trim();
      if (name) return name;
    }
    const user = users()[message.user_id];
    if (user) return displayNameOf(user);
    const currentMe = me();
    if (currentMe && currentMe.id === message.user_id) return displayNameOf(currentMe);
    return message.user_id.slice(0, 8);
  }

  function authorAvatarOf(message: Message): string | null {
    const embedded = message.display_data.author;
    if (embedded && embedded.id === message.user_id && embedded.avatar_url) {
      return embedded.avatar_url;
    }
    return users()[message.user_id]?.avatar_url ?? null;
  }

  function authorIsBotOf(message: Message): boolean {
    if (message.display_data.author?.is_bot) return true;
    return users()[message.user_id]?.is_bot ?? false;
  }

  function apiOrigin(): string | null {
    const current = auth();
    if (!current) return null;
    try {
      return new URL(trimBaseUrl(current.apiBaseUrl)).origin;
    } catch {
      return null;
    }
  }

  function parseChannelLinkHref(href: string): ChannelLinkTarget | null {
    const origin = apiOrigin();
    if (!origin) return null;
    const key = `${origin}\n${href}`;
    if (linkedTargetCache.has(key)) return linkedTargetCache.get(key) ?? null;
    let target: ChannelLinkTarget | null = null;
    try {
      target = parseChannelLinkTargetJson(Zoo.parseChannelLink(href, origin));
    } catch {
      target = null;
    }
    if (linkedTargetCache.size > 500) linkedTargetCache.clear();
    linkedTargetCache.set(key, target);
    return target;
  }

  function analyzeChannelLinks(content: string): ChannelLinkPlan {
    const origin = apiOrigin();
    if (!origin) return EMPTY_CHANNEL_LINK_PLAN;
    const key = `${origin}\n${content}`;
    const cached = linkedLinkPlanCache.get(key);
    if (cached) return cached;
    let plan = EMPTY_CHANNEL_LINK_PLAN;
    try {
      plan = parseChannelLinkPlanJson(Zoo.channelLinkPlan(content, origin));
    } catch {
      plan = EMPTY_CHANNEL_LINK_PLAN;
    }
    if (linkedLinkPlanCache.size > 200) linkedLinkPlanCache.clear();
    linkedLinkPlanCache.set(key, plan);
    return plan;
  }

  function channelLinkExcerpt(content: string): string {
    const cached = linkedExcerptCache.get(content);
    if (cached !== undefined) return cached;
    let excerpt = content;
    try {
      excerpt = Zoo.channelLinkExcerpt(content);
    } catch {
      excerpt = content;
    }
    if (linkedExcerptCache.size > 300) linkedExcerptCache.clear();
    linkedExcerptCache.set(content, excerpt);
    return excerpt;
  }

  function markLinkedLoading(key: string): number {
    let since = linkedLoadingSince.get(key);
    if (since === undefined) {
      since = Date.now();
      linkedLoadingSince.set(key, since);
      if (!linkedStallTimers.has(key)) {
        const delay = Math.max(0, LINK_LOAD_TIMEOUT_MS - (Date.now() - since));
        const timer = setTimeout(() => {
          linkedStallTimers.delete(key);
          if (!isCurrent()) return;
          linkedMessageVersion.update((value) => value + 1);
        }, delay);
        linkedStallTimers.set(key, timer);
      }
    }
    return since;
  }

  function clearLinkedLoading(key: string) {
    linkedLoadingSince.delete(key);
    const timer = linkedStallTimers.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      linkedStallTimers.delete(key);
    }
  }

  function linkedLoadingStalled(key: string): boolean {
    const since = markLinkedLoading(key);
    return Date.now() - since >= LINK_LOAD_TIMEOUT_MS;
  }

  function clearLinkedRetry(key: string) {
    const timer = linkedMessageRetryTimers.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      linkedMessageRetryTimers.delete(key);
    }
    linkedMessageAttempts.delete(key);
  }

  function stopLinkedChannelStream(channelId: string) {
    const entry = linkedChannelStreams.get(channelId);
    if (entry) {
      entry.closed = true;
      linkedChannelStreams.delete(channelId);
      entry.abort.abort();
    }
    linkedChannelStarts.delete(channelId);
  }

  function abortLinkedFetchesForChannel(channelId: string) {
    const prefix = `${channelId}\u0000`;
    for (const [key, controller] of [...linkedFetchAborts]) {
      if (key.startsWith(prefix)) controller.abort();
    }
    for (let index = linkedFetchQueue.length - 1; index >= 0; index -= 1) {
      if (linkedFetchQueue[index].channelId === channelId) linkedFetchQueue.splice(index, 1);
    }
    for (const [key, timer] of [...linkedMessageRetryTimers]) {
      if (!key.startsWith(prefix)) continue;
      clearTimeout(timer);
      linkedMessageRetryTimers.delete(key);
    }
    for (const key of [...linkedMessageAttempts.keys()]) {
      if (key.startsWith(prefix)) linkedMessageAttempts.delete(key);
    }
  }

  function forgetLinkedChannel(channelId: string) {
    const prefix = `${channelId}\u0000`;
    stopLinkedChannelStream(channelId);
    abortLinkedFetchesForChannel(channelId);
    for (const key of [...linkedMessageCache.keys()]) {
      if (key.startsWith(prefix)) linkedMessageCache.delete(key);
    }
    for (const key of [...linkedLoadingSince.keys()]) {
      if (key.startsWith(prefix)) clearLinkedLoading(key);
    }
  }

  function failLinkedChannel(channelId: string) {
    const prefix = `${channelId}\u0000`;
    stopLinkedChannelStream(channelId);
    abortLinkedFetchesForChannel(channelId);
    let changed = false;
    for (const [key, entry] of [...linkedMessageCache]) {
      if (!key.startsWith(prefix)) continue;
      if (entry.status !== "failed") {
        linkedMessageCache.set(key, { status: "failed" });
        changed = true;
      }
      clearLinkedLoading(key);
    }
    if (changed) linkedMessageVersion.update((value) => value + 1);
  }

  function clearChannelLinks() {
    channelLinkRequest.set(null);
    for (const channelId of [...linkedChannelStreams.keys()]) stopLinkedChannelStream(channelId);
    linkedChannelStreams.clear();
    linkedChannelStarts.clear();
    linkedMessageCache.clear();
    linkedMessageAttempts.clear();
    for (const timer of linkedMessageRetryTimers.values()) clearTimeout(timer);
    linkedMessageRetryTimers.clear();
    for (const timer of linkedStallTimers.values()) clearTimeout(timer);
    linkedStallTimers.clear();
    linkedLoadingSince.clear();
    for (const controller of linkedFetchAborts.values()) controller.abort();
    linkedFetchAborts.clear();
    linkedFetchInFlight.clear();
    linkedFetchQueue.length = 0;
    linkedLinkPlanCache.clear();
    linkedTargetCache.clear();
    linkedExcerptCache.clear();
    linkedMessageVersion.update((value) => value + 1);
  }

  function rememberLinkedCiphertext(channelId: string, row: Row): boolean {
    const ciphertext = row.ciphertext;
    if (ciphertext === null || ciphertext === undefined) return false;
    if (rememberedEncryptedChannels.has(channelId)) return false;
    rememberedEncryptedChannels.add(channelId);
    if (e2eeManager) {
      void e2eeManager.setEncryptionReady(channelId).catch(() => {});
    }
    return true;
  }

  function refreshLinkedMessagesInChannel(channelId: string) {
    const prefix = `${channelId}\u0000`;
    if (!linkedChannelStreams.has(channelId)) return;
    for (const [cacheKey, cached] of [...linkedMessageCache]) {
      if (!cacheKey.startsWith(prefix)) continue;
      if (cached.status === "loading" || cached.status === "failed") continue;
      const messageId = cacheKey.slice(prefix.length);
      queueLinkedTask({ key: cacheKey, channelId, messageId, preserve: true });
    }
  }

  function handleLinkedChannelBatch(channelId: string, batch: ShapeBatch) {
    if (!isCurrent()) return;
    const entry = linkedChannelStreams.get(channelId);
    if (!entry || entry.closed) return;
    entry.lastUsed = Date.now();
    if (batch.reset) {
      entry.keys.clear();
      entry.ids.clear();
      refreshLinkedMessagesInChannel(channelId);
      return;
    }
    let versionChanged = false;
    for (const change of batch.changes) {
      if (change.op === "delete") {
        const messageId = entry.keys.get(change.key);
        entry.keys.delete(change.key);
        if (!messageId) continue;
        entry.ids.delete(messageId);
        const cacheKey = channelLinkKey(channelId, messageId);
        const cached = linkedMessageCache.get(cacheKey);
        if (!cached || cached.status === "loading" || cached.status === "missing") continue;
        linkedMessageCache.set(cacheKey, { status: "missing" });
        clearLinkedLoading(cacheKey);
        clearLinkedRetry(cacheKey);
        versionChanged = true;
        continue;
      }
      if (!change.row) continue;
      if (rememberLinkedCiphertext(channelId, change.row)) versionChanged = true;
      const rowId = asString(change.row.id);
      const messageId = rowId ?? entry.keys.get(change.key) ?? null;
      if (!messageId) continue;
      const cacheKey = channelLinkKey(channelId, messageId);
      const cached = linkedMessageCache.get(cacheKey);
      if (!cached) continue;
      let seeded = entry.keys.has(change.key);
      if (!seeded) {
        const incoming = normalizeMessage(change.row);
        // Only a complete row tells us that the key belongs to this message; a partial update
        // after a subscription reset waits for the subset refresh instead.
        if (!incoming || incoming.id !== messageId) continue;
        entry.keys.set(change.key, messageId);
        entry.ids.set(messageId, change.key);
        entry.stream.seedRow(change.key, change.row);
        seeded = true;
      }
      if (!seeded || cached.status === "loading") continue;
      const deletedAt = change.row.deleted_at;
      if (deletedAt !== null && deletedAt !== undefined && deletedAt !== "") {
        if (cached.status !== "missing") {
          linkedMessageCache.set(cacheKey, { status: "missing" });
          clearLinkedLoading(cacheKey);
          clearLinkedRetry(cacheKey);
          versionChanged = true;
        }
        continue;
      }
      const message = normalizeMessage(change.row);
      if (message && message.id === messageId) {
        linkedMessageCache.set(cacheKey, { status: "found", message });
        clearLinkedLoading(cacheKey);
        clearLinkedRetry(cacheKey);
        versionChanged = true;
      } else if (cached.status !== "failed") {
        linkedMessageCache.set(cacheKey, { status: "failed" });
        clearLinkedLoading(cacheKey);
        clearLinkedRetry(cacheKey);
        versionChanged = true;
      }
    }
    entry.stream.retainRows((key) => entry.keys.has(key));
    if (versionChanged) linkedMessageVersion.update((value) => value + 1);
  }

  function linkedMessageLoad(
    channelId: string,
    messageId: string,
  ):
    | { status: "loading" }
    | { status: "missing" }
    | { status: "failed" }
    | { status: "found"; message: Message } {
    activeChannelId();
    messages();
    threadRoot();
    threadReplies();
    messagesUpToDate();
    if (activeChannelId() === channelId) {
      const row = messageRows.get(messageId);
      if (row) {
        return row.deleted_at ? { status: "missing" } : { status: "found", message: row };
      }
      if (!messagesUpToDate()) return { status: "loading" };
      return { status: "missing" };
    }
    linkedMessageVersion();
    const cached = linkedMessageCache.get(channelLinkKey(channelId, messageId));
    if (!cached || cached.status === "loading") return { status: "loading" };
    if (cached.status === "failed") return { status: "failed" };
    if (cached.status === "missing") return { status: "missing" };
    return { status: "found", message: cached.message };
  }

  async function ensureLinkedChannelStream(
    channelId: string,
    baseUrl: string,
  ): Promise<LinkedChannelStreamEntry> {
    const existing = linkedChannelStreams.get(channelId);
    if (existing) {
      if (existing.baseUrl === baseUrl) {
        await existing.ready;
        if (existing.closed) throw new LinkedChannelClosedError();
        existing.lastUsed = Date.now();
        return existing;
      }
      stopLinkedChannelStream(channelId);
    }
    const starting = linkedChannelStarts.get(channelId);
    if (starting) return starting;
    if (linkedChannelStreams.size >= 8) {
      let oldestId: string | null = null;
      let oldest = Infinity;
      for (const [id, item] of linkedChannelStreams) {
        if (id === channelId) continue;
        if (item.lastUsed < oldest) {
          oldest = item.lastUsed;
          oldestId = id;
        }
      }
      if (oldestId) stopLinkedChannelStream(oldestId);
    }
    const abort = new AbortController();
    const keys = new Map<string, string>();
    const ids = new Map<string, string>();
    const stream = new ShapeStream({
      url: `${baseUrl}/api/shapes/messages`,
      params: { channel_id: channelId },
      changesOnly: true,
      headers: headersForShape,
      signal: abort.signal,
      onBatch: (batch) => handleLinkedChannelBatch(channelId, batch),
      onFatalError: (failure) => {
        if (!isCurrent()) return;
        if (failure === "unauthorized") return;
        failLinkedChannel(channelId);
      },
      onUnauthorized: handleUnauthorized,
    });
    const entry: LinkedChannelStreamEntry = {
      stream,
      abort,
      baseUrl,
      keys,
      ids,
      ready: stream.waitReady(),
      closed: false,
      lastUsed: Date.now(),
    };
    linkedChannelStreams.set(channelId, entry);
    void stream.run();
    let startingPromise: Promise<LinkedChannelStreamEntry> | undefined;
    const pending = (async () => {
      try {
        await entry.ready;
        if (entry.closed) throw new LinkedChannelClosedError();
        return entry;
      } catch (error) {
        if (linkedChannelStreams.get(channelId) === entry) {
          stopLinkedChannelStream(channelId);
        }
        if (entry.closed) throw new LinkedChannelClosedError();
        throw error;
      } finally {
        if (startingPromise !== undefined && linkedChannelStarts.get(channelId) === startingPromise) {
          linkedChannelStarts.delete(channelId);
        }
      }
    })();
    startingPromise = pending;
    linkedChannelStarts.set(channelId, pending);
    return pending;
  }

  async function fetchLinkedMessageRow(task: LinkedFetchTask, controller: AbortController) {
    const base = auth();
    if (!base) return;
    const baseUrl = trimBaseUrl(base.apiBaseUrl);
    const key = task.key;
    try {
      const streamEntry = await ensureLinkedChannelStream(task.channelId, baseUrl);
      if (streamEntry.closed) throw new LinkedChannelClosedError();
      const stream = streamEntry.stream;
      const subsetParams = new URLSearchParams({
        channel_id: task.channelId,
        log: "changes_only",
        offset: stream.currentOffset(),
      });
      const handle = stream.currentHandle();
      if (handle) subsetParams.set("handle", handle);
      subsetParams.set("subset__where", "id = $1");
      subsetParams.set("subset__params", JSON.stringify({ "1": task.messageId }));
      subsetParams.set("subset__order_by", "id");
      subsetParams.set("subset__limit", "1");
      const response = await apiFetch(`/api/shapes/messages?${subsetParams.toString()}`, {
        signal: controller.signal,
      });
      const responseHandle = response.headers.get("electric-handle");
      const currentHandle = stream.currentHandle();
      if (responseHandle && currentHandle && responseHandle !== currentHandle) {
        throw new ApiError("Shape handle changed", 409);
      }
      const payload: unknown = await response.json();
      if (
        controller.signal.aborted ||
        !isCurrent() ||
        !auth() ||
        trimBaseUrl(auth()!.apiBaseUrl) !== baseUrl
      ) {
        return;
      }
      const envelope = parseJsonObject(payload);
      const entries: unknown[] = Array.isArray(payload)
        ? payload
        : envelope && Array.isArray(envelope.data)
          ? envelope.data
          : [];
      let found: Message | null = null;
      let foundKey: string | null = null;
      let foundRow: Row | null = null;
      for (const entry of entries) {
        const object = parseJsonObject(entry);
        if (!object) continue;
        const value = parseJsonObject(object.value) ?? object;
        const message = normalizeMessage(value);
        if (message && message.id === task.messageId) {
          found = message;
          foundKey = asString(object.key);
          foundRow = value;
          break;
        }
      }
      if (found && !found.deleted_at) {
        if (found.ciphertext !== null || found.epoch !== null) {
          if (!rememberedEncryptedChannels.has(found.channel_id)) {
            rememberedEncryptedChannels.add(found.channel_id);
            if (e2eeManager) {
              void e2eeManager.setEncryptionReady(found.channel_id).catch(() => {});
            }
          }
        }
        linkedMessageCache.set(key, { status: "found", message: found });
        if (foundKey && foundRow) {
          streamEntry.keys.set(foundKey, task.messageId);
          streamEntry.ids.set(task.messageId, foundKey);
          stream.seedRow(foundKey, foundRow);
        }
      } else {
        linkedMessageCache.set(key, { status: "missing" });
        const oldKey = streamEntry.ids.get(task.messageId);
        if (oldKey) {
          streamEntry.keys.delete(oldKey);
          streamEntry.ids.delete(task.messageId);
        }
      }
      stream.retainRows((rowKey) => streamEntry.keys.has(rowKey));
      trimLinkedMessageCache();
      linkedLoadingSince.delete(key);
      clearLinkedLoading(key);
      clearLinkedRetry(key);
      linkedMessageVersion.update((value) => value + 1);
    } catch (error) {
      if (controller.signal.aborted || !isCurrent()) return;
      if (error instanceof LinkedChannelClosedError) {
        if (linkedMessageCache.get(key)?.status === "loading") {
          linkedMessageCache.set(key, { status: "failed" });
          clearLinkedLoading(key);
          linkedMessageVersion.update((value) => value + 1);
        }
        return;
      }
      const current = auth();
      if (!current || trimBaseUrl(current.apiBaseUrl) !== baseUrl) return;
      const status =
        error instanceof ApiError
          ? error.status
          : typeof (error as { status?: unknown }).status === "number"
            ? (error as { status: number }).status
            : undefined;
      if (status === 409) {
        stopLinkedChannelStream(task.channelId);
      }
      const retryable =
        status === undefined ||
        status === 429 ||
        status === 409 ||
        (status >= 500 && status < 600);
      if (!retryable) {
        failLinkedChannel(task.channelId);
        return;
      }
      // 再試行できる失敗の間は読み込み中の枠（前に取得できた内容があればその内容）を保つ。
      // 10 秒たてば表示側で失敗に切り替わり、その後取得できれば内容に切り替わる。
      const attempt = linkedMessageAttempts.get(key) ?? 0;
      const delay = Math.min(30_000, 1_000 * 2 ** attempt);
      linkedMessageAttempts.set(key, attempt + 1);
      const previous = linkedMessageRetryTimers.get(key);
      if (previous !== undefined) clearTimeout(previous);
      const timer = setTimeout(() => {
        linkedMessageRetryTimers.delete(key);
        if (!isCurrent() || !auth()) return;
        const currentEntry = linkedMessageCache.get(key);
        if (!currentEntry) return;
        if (task.preserve) {
          if (currentEntry.status === "failed" || currentEntry.status === "loading") return;
        } else if (currentEntry.status !== "loading") {
          return;
        }
        queueLinkedTask(task);
      }, delay);
      linkedMessageRetryTimers.set(key, timer);
    }
  }

  function pumpLinkedMessageQueue() {
    while (linkedFetchInFlight.size < 8 && linkedFetchQueue.length > 0) {
      const task = linkedFetchQueue.shift()!;
      const cached = linkedMessageCache.get(task.key);
      if (task.preserve) {
        if (!cached || cached.status === "loading" || cached.status === "failed") continue;
      } else if (!cached || cached.status !== "loading") {
        continue;
      }
      if (linkedFetchInFlight.has(task.key)) continue;
      const controller = new AbortController();
      linkedFetchInFlight.add(task.key);
      linkedFetchAborts.set(task.key, controller);
      void fetchLinkedMessageRow(task, controller).finally(() => {
        linkedFetchInFlight.delete(task.key);
        if (linkedFetchAborts.get(task.key) === controller) linkedFetchAborts.delete(task.key);
        pumpLinkedMessageQueue();
      });
    }
  }

  function trimLinkedMessageCache() {
    while (linkedMessageCache.size > 256) {
      let removed = false;
      for (const [key, entry] of linkedMessageCache) {
        if (entry.status === "loading" || linkedFetchInFlight.has(key)) continue;
        linkedMessageCache.delete(key);
        removed = true;
        break;
      }
      if (!removed) break;
    }
  }

  function queueLinkedTask(task: LinkedFetchTask) {
    if (!isCurrent() || !auth()) return;
    if (linkedFetchInFlight.has(task.key)) return;
    if (linkedFetchQueue.some((queued) => queued.key === task.key)) return;
    linkedFetchQueue.push(task);
    pumpLinkedMessageQueue();
  }

  function queueLinkedMessage(channelId: string, messageId: string) {
    if (!isCurrent() || !auth()) return;
    const key = channelLinkKey(channelId, messageId);
    if (linkedMessageCache.get(key)?.status !== "loading") return;
    queueLinkedTask({ key, channelId, messageId });
  }

  function enqueueLinkedMessage(channelId: string, messageId: string) {
    if (!isCurrent() || !auth()) return;
    const key = channelLinkKey(channelId, messageId);
    if (linkedMessageCache.has(key)) return;
    linkedMessageCache.set(key, { status: "loading" });
    markLinkedLoading(key);
    linkedMessageVersion.update((value) => value + 1);
    queueLinkedMessage(channelId, messageId);
  }

  function ensureChannelLinkTargets(targets: ChannelLinkTarget[]) {
    if (!isCurrent() || !auth()) return;
    const visible = channels();
    channelsUpToDate();
    const active = activeChannelId();
    for (const target of targets) {
      const messageId = linkedMessageId(target);
      if (!messageId) continue;
      const channel = visible.find(
        (item) => item.id === target.channelId && !item.deleted_at,
      );
      if (!channel || active === channel.id) continue;
      const key = channelLinkKey(channel.id, messageId);
      if (linkedMessageCache.has(key)) continue;
      enqueueLinkedMessage(channel.id, messageId);
    }
  }

  function channelLinkInfo(target: ChannelLinkTarget): ChannelLinkInfo {
    const list = channels();
    const ready = channelsUpToDate();
    const encryptionStatus = e2eeStatus();
    const channel = list.find(
      (item) => item.id === target.channelId && !item.deleted_at,
    );
    const messageId = linkedMessageId(target);
    if (!channel) {
      return ready
        ? { status: "unavailable", subject: messageId ? "message" : "channel" }
        : { status: "loading" };
    }
    const encrypted = isChannelEncrypted(channel);
    if (!messageId) return { status: "channel", channel, encrypted };
    const load = linkedMessageLoad(channel.id, messageId);
    const loadingKey = channelLinkKey(channel.id, messageId);
    if (load.status === "loading") {
      if (linkedLoadingStalled(loadingKey)) return { status: "failed" };
      return { status: "loading" };
    }
    if (load.status === "failed") {
      clearLinkedLoading(loadingKey);
      return { status: "failed" };
    }
    if (load.status === "missing") {
      clearLinkedLoading(loadingKey);
      return { status: "unavailable", subject: "message" };
    }
    const message = load.message;
    const preview = linkedMessageView(
      message,
      encrypted,
      authorNameOf(message),
      authorAvatarOf(message),
      authorIsBotOf(message),
      channelLinkExcerpt,
    );
    // 暗号ストアを開いている間は、格下げされたチャンネルの平文を本文として出さない。
    if (preview.kind === "text" && encryptionStatus === "loading") {
      if (linkedLoadingStalled(loadingKey)) return { status: "failed" };
      return { status: "loading" };
    }
    clearLinkedLoading(loadingKey);
    return {
      status: "message",
      channel,
      encrypted,
      message: preview,
    };
  }

  function openThreadInternal(messageId: string) {
    threadRootId.set(messageId);
    rebuildMessages();
  }

  function consumeChannelLink(nonce: number) {
    if (disposed) return;
    if (channelLinkRequest()?.nonce !== nonce) return;
    channelLinkRequest.set(null);
  }

  function navigateToChannelLink(target: ChannelLinkTarget) {
    const channel = channels().find(
      (item) => item.id === target.channelId && !item.deleted_at,
    );
    if (!channel) {
      notice.set(t("channelLink.channelUnavailable"));
      return;
    }
    if (activeChannelId() !== channel.id) selectChannelInternal(channel.id);
    let threadId = target.threadId;
    if (!threadId && target.messageId) {
      const load = linkedMessageLoad(channel.id, target.messageId);
      if (load.status === "found" && load.message.parent_id) {
        threadId = load.message.parent_id;
      }
    }
    if (threadId) {
      openThreadInternal(threadId);
    } else if (threadRootId() !== null) {
      threadRootId.set(null);
      threadRoot.set(null);
      threadReplies.set([]);
      rebuildMessages();
    }
    channelLinkRequest.set({
      channelId: channel.id,
      messageId: linkedMessageId(target),
      threadId,
      nonce: ++channelLinkNonce,
    });
  }

  async function savePrefs() {
    try {
      await Storage.setItem(PREFS_KEY, JSON.stringify(loginPrefs()));
    } catch {
      // Preferences are a convenience; a storage failure must not stop login.
    }
  }

  async function saveAuth(next: StoredAuth | null) {
    try {
      if (next) {
        await secretStore().write(authStorageKey(), JSON.stringify(next));
      } else {
        await secretStore().remove(authStorageKey());
      }
    } catch {
      notice.set("Could not save the session");
    }
  }

  function cleanOidcSettings(settings: OidcSettings): OidcSettings {
    const redirect = settings.reauthRedirectUri?.trim() ?? "";
    return {
      apiBaseUrl: trimBaseUrl(settings.apiBaseUrl),
      issuer: trimBaseUrl(settings.issuer),
      clientId: settings.clientId.trim(),
      resource: settings.resource.trim(),
      scope: settings.scope.trim(),
      ...(redirect ? { reauthRedirectUri: redirect } : {}),
    };
  }

  function cancelPendingLogin() {
    loginAbort?.abort();
    loginAbort = null;
    deviceFlow.set(null);
    browserLoginUrl.set(null);
    loginBusy.set(false);
  }

  function loginErrorMessage(error: unknown): string | null {
    if (error instanceof BrowserAuthError) {
      switch (error.code) {
        case "cancelled":
          return null;
        case "denied":
          return t("login.rejected");
        case "timeout":
          return t("login.browserTimeout");
        case "open_failed":
          return t("login.browserOpenFailed");
        case "invalid_callback":
          return t("login.browserCallbackInvalid");
        default:
          return t("login.failed");
      }
    }
    if (error instanceof OidcTokenError) {
      if (error.code === "access_denied") return t("login.rejected");
      if (error.code === "invalid_grant") return t("login.expired");
      if (
        error.code === "missing_id_token" ||
        error.code === "invalid_id_token" ||
        error.code === "invalid_token_response"
      ) {
        return t("login.browserTokenInvalid");
      }
      return t("login.oauthFailed", { error: error.code });
    }
    return error instanceof Error && error.message ? error.message : t("login.failed");
  }

  async function ensureCallSoundsLoaded(): Promise<void> {
    if (disposed || callSoundLoadDone) return;
    if (callSoundLoad) return callSoundLoad;
    callSoundLoad = (async () => {
      try {
        const available = await Sound.available().catch(() => false);
        if (!available) {
          callSoundLoadDone = true;
          return;
        }
        for (const kind of CALL_SOUND_KINDS) {
          if (disposed) return;
          try {
            const sound = await Sound.load(callSoundWav(kind));
            if (disposed) {
              sound.dispose();
              return;
            }
            callSoundObjects.set(kind, sound);
          } catch {
            // A platform that cannot decode one sound still keeps the others.
          }
        }
        callSoundLoadDone = true;
      } finally {
        callSoundLoad = null;
      }
    })();
    return callSoundLoad;
  }

  function playCallSound(kind: CallSoundKind): void {
    if (!callSoundsEnabled() || disposed) return;
    const sound = callSoundObjects.get(kind);
    if (sound) {
      try {
        sound.play();
      } catch {
        // Sound failures must not affect the call.
      }
      return;
    }
    if (callSoundLoadDone) return;
    void ensureCallSoundsLoaded().then(() => {
      if (disposed || !callSoundsEnabled()) return;
      const loaded = callSoundObjects.get(kind);
      if (!loaded) return;
      try {
        loaded.play();
      } catch {
        // Sound failures must not affect the call.
      }
    });
  }

  function stopCallSound(kind: CallSoundKind): void {
    const sound = callSoundObjects.get(kind);
    if (!sound) return;
    try {
      sound.stop();
    } catch {
      // Already freed or unsupported.
    }
  }

  function stopRingtone(): void {
    if (ringtoneTimer !== null) {
      clearInterval(ringtoneTimer);
      ringtoneTimer = null;
    }
    stopCallSound("ring");
  }

  function stopRingback(): void {
    if (ringbackTimer !== null) {
      clearInterval(ringbackTimer);
      ringbackTimer = null;
    }
    stopCallSound("ringback");
  }

  function refreshCallInviteSounds(): void {
    if (disposed) return;
    const userId = me()?.id ?? null;
    const enabled = callSoundsEnabled();
    const invites = callInvites();
    const hasIncoming =
      enabled &&
      userId !== null &&
      invites.some((invite) => invite.invitee_id === userId);
    if (!hasIncoming) {
      stopRingtone();
    } else if (ringtoneTimer === null) {
      playCallSound("ring");
      ringtoneTimer = setInterval(() => {
        const currentUser = me()?.id ?? null;
        if (
          disposed ||
          !callSoundsEnabled() ||
          currentUser === null ||
          !callInvites().some((invite) => invite.invitee_id === currentUser)
        ) {
          stopRingtone();
          return;
        }
        playCallSound("ring");
      }, RINGTONE_INTERVAL_MS);
    }
    const state = callController.snapshot();
    const active = state.phase === "connecting" || state.phase === "connected";
    const hasOutgoing =
      enabled &&
      userId !== null &&
      active &&
      state.channelId !== null &&
      invites.some(
        (invite) =>
          invite.inviter_id === userId && invite.channel_id === state.channelId,
      );
    if (!hasOutgoing) {
      stopRingback();
    } else if (ringbackTimer === null) {
      playCallSound("ringback");
      ringbackTimer = setInterval(() => {
        const currentUser = me()?.id ?? null;
        const current = callController.snapshot();
        if (
          disposed ||
          !callSoundsEnabled() ||
          currentUser === null ||
          (current.phase !== "connecting" && current.phase !== "connected") ||
          current.channelId === null ||
          !callInvites().some(
            (invite) =>
              invite.inviter_id === currentUser &&
              invite.channel_id === current.channelId,
          )
        ) {
          stopRingback();
          return;
        }
        playCallSound("ringback");
      }, RINGBACK_INTERVAL_MS);
    }
  }

  function handleCallSoundState(prev: CallState, next: CallState): void {
    const sameSession =
      prev.sessionId !== null && prev.sessionId === next.sessionId;
    if (next.phase === "connected") {
      if (prev.phase !== "connected" || !sameSession) {
        knownCallParticipantSessions = new Set(
          next.participants.map((participant) => participant.session_id),
        );
        callSoundBaselineReady =
          next.sessionId !== null &&
          next.participants.some(
            (participant) => participant.session_id === next.sessionId,
          );
        playCallSound("join");
      } else {
        const self = next.sessionId;
        const hasSelf =
          self !== null &&
          next.participants.some((participant) => participant.session_id === self);
        if (!callSoundBaselineReady && hasSelf) {
          knownCallParticipantSessions = new Set(
            next.participants.map((participant) => participant.session_id),
          );
          callSoundBaselineReady = true;
        } else {
          const current = new Set(
            next.participants.map((participant) => participant.session_id),
          );
          let joined = false;
          let left = false;
          if (self) {
            for (const id of current) {
              if (
                shouldPlayRemoteJoin(
                  id,
                  self,
                  knownCallParticipantSessions,
                  new Set(),
                )
              ) {
                joined = true;
              }
            }
            for (const id of knownCallParticipantSessions) {
              if (shouldPlayRemoteLeave(id, self, current)) left = true;
            }
          }
          if (joined) playCallSound("join");
          if (left) playCallSound("leave");
          knownCallParticipantSessions = current;
        }
      }
    } else if (next.phase === "idle" || next.phase === "error") {
      knownCallParticipantSessions = new Set();
      callSoundBaselineReady = false;
    }
    if (
      sameSession &&
      prev.phase !== "idle" &&
      prev.phase !== "error" &&
      next.phase !== "idle" &&
      next.phase !== "error" &&
      prev.muted !== next.muted
    ) {
      playCallSound(next.muted ? "mute" : "unmute");
    }
  }

  function rebuildCallInvites() {
    const now = Date.now();
    for (const [id, row] of [...callInviteRows]) {
      if (row.status !== "pending" || callInviteExpiresAt(row) <= now) {
        callInviteRows.delete(id);
      }
    }
    const list = [...callInviteRows.values()].sort(
      (a, b) =>
        callInviteExpiresAt(a) - callInviteExpiresAt(b) || a.id.localeCompare(b.id),
    );
    callInvites.set(list);
    if (list.length > 0 && callInviteExpiryTimer === null) {
      callInviteExpiryTimer = setInterval(() => {
        if (!isCurrent()) {
          if (callInviteExpiryTimer !== null) {
            clearInterval(callInviteExpiryTimer);
            callInviteExpiryTimer = null;
          }
          return;
        }
        rebuildCallInvites();
      }, 1000);
    } else if (list.length === 0 && callInviteExpiryTimer !== null) {
      clearInterval(callInviteExpiryTimer);
      callInviteExpiryTimer = null;
    }
    refreshCallInviteSounds();
  }

  function stopSubscriptions() {
    stopNotificationWatch();
    messageGeneration += 1;
    markReadGeneration += 1;
    e2eeStartSeq += 1;
    if (messageAbort) {
      messageAbort.abort();
      messageAbort = null;
    }
    if (shapesAbort) {
      shapesAbort.abort();
      shapesAbort = null;
    }
    if (apubNotificationAbort) {
      apubNotificationAbort.abort();
      apubNotificationAbort = null;
    }
    if (apubNotificationMoreAbort) {
      apubNotificationMoreAbort.abort();
      apubNotificationMoreAbort = null;
    }
    apubNotificationRefreshTask = null;
    if (e2eeAbort) {
      e2eeAbort.abort();
      e2eeAbort = null;
    }
    if (toDeviceRetryTimer !== null) {
      clearTimeout(toDeviceRetryTimer);
      toDeviceRetryTimer = null;
    }
    e2eeManager = null;
    e2eeUserId = null;
    toDeviceRows = new Map();
    toDeviceBusy = false;
    toDeviceAgain = false;
    rememberedEncryptedChannels.clear();
    e2eeStatus.set("unavailable");
    e2eeError.set(null);
    e2eeDeviceId.set(null);
    decryptedMessages.set({});
    e2eeRevocationStatus.set(null);
    e2eeRevocationIntent.set(null);
    sasReauths.clear();
    sasEntries.set([]);
    if (sasExpireTimer !== null) {
      clearInterval(sasExpireTimer);
      sasExpireTimer = null;
    }
    if (callInviteExpiryTimer !== null) {
      clearInterval(callInviteExpiryTimer);
      callInviteExpiryTimer = null;
    }
    callInviteRows.clear();
    callInvites.set([]);
    stopRingtone();
    stopRingback();
    knownCallParticipantSessions = new Set();
    callSoundBaselineReady = false;
    callSoundPrevState = { ...initialCallState };
    clearEmojiAccounts();
    clearChannelLinks();
    channelRows.clear();
    userRows.clear();
    membershipRows = {};
    messageRows.clear();
    optimisticIds.clear();
    notificationRows.clear();
    readStateRows = {};
    pinnedPositions = {};
    notificationSettingRows.clear();
    notificationLevelOverrides = {};
    attachmentUrlRows = {};
    attachmentUrlRequests.clear();
    encryptedAttachmentCache.clear();
    encryptedAttachmentFailures.clear();
    encryptedAttachmentRequests.clear();
    encryptedAttachmentCacheBytes = 0;
    plainAttachmentViewer.set(null);
    encryptedAttachmentViewer.set(null);
    channels.set([]);
    users.set({});
    memberships.set({});
    messages.set([]);
    activeChannelId.set(null);
    threadRootId.set(null);
    threadRoot.set(null);
    threadReplies.set([]);
    notifications.set([]);
    apubNotifications.set([]);
    apubNotificationUnread.set(0);
    apubNotificationsNextCursor.set(null);
    apubNotificationsLoading.set(false);
    apubNotificationsLoadingMore.set(false);
    apubNotificationsError.set(null);
    apubSelfProfileVersion.set(0);
    readStates.set({});
    pinnedChannels.set({});
    themeTopics.set([]);
    notificationLevels.set({});
    notificationSettingsUpToDate.set(false);
    notificationKeywords.set([]);
    translationCache.clear();
    translationRequests.clear();
    attachmentUrls.set({});
    channelsUpToDate.set(false);
    channelUsersUpToDate.set(false);
    messagesUpToDate.set(false);
    recovering.set(false);
  }

  function clearSessionState() {
    me.set(null);
    stopSubscriptions();
  }

  function rebuildChannels() {
    const list = [...channelRows.values()].sort((a, b) => {
      return a.channel_name.localeCompare(b.channel_name) || a.id.localeCompare(b.id);
    });
    channels.set(list);
  }

  function rebuildMemberships() {
    memberships.set({ ...membershipRows });
  }

  function rebuildNotifications() {
    const list = [...notificationRows.values()].sort((a, b) => {
      return messageOrderLike(b.created_at) - messageOrderLike(a.created_at) || b.id.localeCompare(a.id);
    });
    notifications.set(list);
  }

  function notificationLevelOf(channelId: string): NotificationLevel {
    return notificationLevels()[channelId] ?? "mentions";
  }

  function syncNotificationOverridesWithShape() {
    const byChannel = new Map<string, NotificationLevel>();
    for (const row of notificationSettingRows.values()) {
      byChannel.set(row.channelId, row.level);
    }
    for (const [channelId, override] of Object.entries(notificationLevelOverrides)) {
      const fromShape = byChannel.get(channelId);
      if (fromShape === override.level) {
        delete notificationLevelOverrides[channelId];
      } else if (
        fromShape === undefined &&
        override.level === "mentions" &&
        notificationSettingsUpToDate()
      ) {
        delete notificationLevelOverrides[channelId];
      }
    }
  }

  function rebuildNotificationLevels() {
    const next: Record<string, NotificationLevel> = {};
    for (const row of notificationSettingRows.values()) {
      next[row.channelId] = row.level;
    }
    for (const [channelId, override] of Object.entries(notificationLevelOverrides)) {
      next[channelId] = override.level;
    }
    notificationLevels.set(next);
  }

  function normalizeNotificationPermission(value: unknown): NotificationPermission {
    return value === "default" ||
      value === "granted" ||
      value === "denied" ||
      value === "unavailable"
      ? value
      : "unavailable";
  }

  async function refreshNotificationPermissionInternal(): Promise<void> {
    try {
      const permission = normalizeNotificationPermission(
        await Notifications.permission(),
      );
      if (!isCurrent()) return;
      notificationPermission.set(permission);
      if (permission !== "granted" && shownDeviceNotifications.size > 0) {
        closeAllDeviceNotifications();
      }
    } catch {
      if (!isCurrent()) return;
      notificationPermission.set("unavailable");
      if (shownDeviceNotifications.size > 0) closeAllDeviceNotifications();
    }
  }

  async function requestNotificationPermissionInternal(): Promise<NotificationPermission> {
    let permission: NotificationPermission;
    try {
      permission = normalizeNotificationPermission(
        await Notifications.requestPermission(),
      );
    } catch {
      await refreshNotificationPermissionInternal();
      permission = notificationPermission();
      return permission;
    }
    if (!isCurrent()) return permission;
    notificationPermission.set(permission);
    return permission;
  }

  function webPushErrorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  async function webPushStatusInternal(): Promise<WebPushHostStatus> {
    if (!host.available()) {
      return { supported: false, permission: "unavailable", subscription: null };
    }
    try {
      return normalizeWebPushHostStatus(await host.call("push.status"));
    } catch {
      return { supported: false, permission: "unavailable", subscription: null };
    }
  }

  async function fetchWebPushConfigInternal(): Promise<WebPushConfigResult> {
    try {
      const response = await apiFetch("/api/push/config");
      const value: unknown = await response.json().catch(() => null);
      const publicKey = readWebPushPublicKey(value);
      if (publicKey === undefined) {
        return { ok: false, error: "Invalid push configuration" };
      }
      return { ok: true, publicKey };
    } catch (error) {
      return { ok: false, error: webPushErrorText(error) };
    }
  }

  async function subscribeWebPushInternal(publicKey: string): Promise<WebPushSubscribeResult> {
    if (!host.available()) {
      return { ok: false, error: "Push notifications are unavailable" };
    }
    try {
      const value = await host.call("push.subscribe", { key: publicKey });
      const subscription = normalizeWebPushSubscription(value);
      if (!subscription) {
        return { ok: false, error: "Invalid push subscription" };
      }
      return { ok: true, subscription };
    } catch (error) {
      return { ok: false, error: webPushErrorText(error) };
    }
  }

  async function registerWebPushSubscriptionInternal(
    subscription: WebPushSubscription,
  ): Promise<WebPushSaveResult> {
    try {
      await apiFetch("/api/push/subscriptions", {
        method: "POST",
        body: JSON.stringify({
          endpoint: subscription.endpoint,
          keys: subscription.keys,
        }),
      });
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        status: error instanceof ApiError ? error.status : 0,
        error: webPushErrorText(error),
      };
    }
  }

  async function unregisterWebPushSubscriptionInternal(
    identifier: string,
  ): Promise<WebPushDeleteResult> {
    try {
      await apiFetch("/api/push/subscriptions", {
        method: "DELETE",
        body: JSON.stringify({ endpoint: identifier }),
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, error: webPushErrorText(error) };
    }
  }

  async function unsubscribeWebPushInternal(
    timeout?: number,
  ): Promise<WebPushUnsubscribeResult> {
    if (!host.available()) {
      return { ok: false, endpoint: null, error: "Push notifications are unavailable" };
    }
    try {
      const value =
        timeout !== undefined
          ? await host.call("push.unsubscribe", undefined, { timeout })
          : await host.call("push.unsubscribe");
      const object = parseJsonObject(value);
      const endpoint = asString(object?.endpoint);
      return { ok: true, endpoint: endpoint ?? null };
    } catch (error) {
      return { ok: false, endpoint: null, error: webPushErrorText(error) };
    }
  }

  async function disableWebPushOnLogout(): Promise<void> {
    if (!host.available()) return;
    const removal = await unsubscribeWebPushInternal(2000);
    if (removal.endpoint) {
      try {
        await apiFetch("/api/push/subscriptions", {
          method: "DELETE",
          body: JSON.stringify({ endpoint: removal.endpoint }),
        });
      } catch {
        // The server endpoint expires with 410; the local subscription is gone.
      }
    }
  }

  function setDeviceBadge(count: number) {
    badgePending = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
    if (badgeInFlight) return;
    badgeInFlight = true;
    void (async () => {
      while (badgePending !== null) {
        const next = badgePending;
        badgePending = null;
        if (next === lastDeviceBadge) continue;
        try {
          await Notifications.setBadge(next);
          lastDeviceBadge = next;
        } catch {
          // The platform has no badge or the capability is unavailable.
        }
      }
      badgeInFlight = false;
    })();
  }

  function dismissDeviceNotification(notificationId: string) {
    const showId = shownDeviceNotifications.get(notificationId);
    if (showId === undefined) return;
    shownDeviceNotifications.delete(notificationId);
    try {
      void Notifications.close(showId).catch(() => {});
    } catch {
      // Already gone or notifications are unavailable.
    }
  }

  function closeAllDeviceNotifications() {
    shownDeviceNotifications.clear();
    try {
      void Notifications.closeAll().catch(() => {});
    } catch {
      // Notifications are unavailable.
    }
  }

  function reconcileShownDeviceNotifications() {
    for (const id of [...shownDeviceNotifications.keys()]) {
      const current = notificationRows.get(id);
      if (!current || current.is_read || current.in_app_only) {
        dismissDeviceNotification(id);
      }
    }
  }

  function deviceNotificationActorName(item: NotificationItem): string {
    const embedded = item.display_data.actor;
    const embeddedName =
      embedded?.display_name?.trim() || embedded?.user_name?.trim();
    if (embeddedName) return embeddedName;
    const actor = userRows.get(item.actor_id);
    if (actor) return displayNameOf(actor);
    const currentMe = me();
    if (currentMe && currentMe.id === item.actor_id) {
      return displayNameOf(currentMe);
    }
    return item.actor_id.slice(0, 8) || "?";
  }

  function deviceNotificationChannelInfo(item: NotificationItem): {
    channelName: string | null;
    isDm: boolean;
    encrypted: boolean;
  } {
    const channel = channelRows.get(item.channel_id);
    const embedded = item.display_data.channel;
    const isDm =
      channel?.is_dm === true ||
      embedded?.is_dm === true ||
      (channel !== undefined
        ? isDmName(channel.channel_name)
        : embedded?.channel_name !== undefined &&
          isDmName(embedded.channel_name));
    const rawName =
      channel !== undefined && !channel.is_dm
        ? channel.channel_name
        : embedded?.channel_name &&
            !isDmName(embedded.channel_name) &&
            !embedded.is_dm
          ? embedded.channel_name
          : null;
    return {
      channelName: isDm ? null : rawName,
      isDm,
      encrypted:
        channel !== undefined
          ? isChannelEncrypted(channel)
          : embedded?.encrypted === true,
    };
  }

  function showDeviceNotification(item: NotificationItem) {
    if (!deviceNotificationsEnabled()) return;
    const showId = deviceNotificationShowId(item);
    if (shownDeviceNotifications.has(item.id)) return;
    const channelInfo = deviceNotificationChannelInfo(item);
    const reactionEmoji = item.display_data.reactions?.[0]?.emoji ?? null;
    const content = buildDeviceNotification(item, {
      actorName: deviceNotificationActorName(item),
      channelName: channelInfo.channelName,
      isDm: channelInfo.isDm,
      reactionEmoji,
      reactionHidden: channelInfo.isDm || channelInfo.encrypted,
      translate: (key, params) => t(key, params),
    });
    if (!content) return;
    shownDeviceNotifications.set(item.id, showId);
    try {
      void Notifications.show({
        id: content.id,
        title: content.title,
        body: content.body !== "" ? content.body : undefined,
      })
        .then((shown) => {
          if (!isCurrent()) return;
          if (!shown) {
            if (shownDeviceNotifications.get(item.id) === showId) {
              shownDeviceNotifications.delete(item.id);
            }
            return;
          }
          if (shownDeviceNotifications.get(item.id) !== showId) {
            void Notifications.close(showId).catch(() => {});
            return;
          }
          const current = notificationRows.get(item.id);
          if (current && (current.is_read || current.in_app_only)) {
            dismissDeviceNotification(item.id);
          }
        })
        .catch(() => {
          if (shownDeviceNotifications.get(item.id) === showId) {
            shownDeviceNotifications.delete(item.id);
          }
        });
    } catch {
      shownDeviceNotifications.delete(item.id);
    }
  }

  function deviceNotificationContext() {
    return {
      enabled: deviceNotificationsEnabled(),
      permission: notificationPermission(),
      notificationsSynced,
      contextReady: dndChecked,
      dndUntil,
      now: Date.now(),
      meId: me()?.id ?? null,
      focusedChannelId: focusedNotificationChannelId,
      notificationLevel: notificationLevelOf,
      notificationSettingKnown: (channelId: string) =>
        [...notificationSettingRows.values()].some(
          (row) => row.channelId === channelId,
        ) || notificationLevelOverrides[channelId] !== undefined,
    };
  }

  function collectDeviceNotifications(batch: ShapeBatch): NotificationItem[] {
    if (batch.reset || !notificationsSynced) return [];
    const knownBefore = new Set(notificationRows.keys());
    const byKey = new Map<string, NotificationItem | null>();
    const order: string[] = [];
    for (const change of batch.changes) {
      if (change.op === "delete") {
        if (byKey.has(change.key)) {
          byKey.set(change.key, null);
        }
        continue;
      }
      if (!change.row) continue;
      const notification = normalizeNotification(change.row);
      if (!notification || knownBefore.has(notification.id)) continue;
      if (!byKey.has(change.key)) order.push(change.key);
      byKey.set(change.key, notification);
    }
    const context = deviceNotificationContext();
    const result: NotificationItem[] = [];
    for (const key of order) {
      const item = byKey.get(key);
      if (item && shouldShowDeviceNotification(item, context)) {
        result.push(item);
      }
    }
    return result;
  }

  function stopNotificationWatch() {
    dndGeneration += 1;
    if (dndTimer !== null) {
      clearInterval(dndTimer);
      dndTimer = null;
    }
    notificationsSynced = false;
    dndChecked = false;
    dndUntil = null;
    focusedNotificationChannelId = null;
  }

  async function refreshDndUntilInternal(generation = dndGeneration): Promise<void> {
    const current = auth();
    const currentMe = me();
    if (!current || !currentMe) return;
    try {
      const response = await apiFetch("/api/users/me/profile");
      const raw: unknown = await response.json();
      if (
        !isCurrent() ||
        generation !== dndGeneration ||
        !auth() ||
        me()?.id !== currentMe.id
      ) {
        return;
      }
      const object = parseJsonObject(raw);
      const value = asString(object?.dnd_until);
      dndUntil = value ? parseTimestamp(value)?.getTime() ?? null : null;
    } catch {
      if (!isCurrent() || generation !== dndGeneration) return;
    } finally {
      if (isCurrent() && generation === dndGeneration) dndChecked = true;
    }
  }

  function startNotificationWatch() {
    stopNotificationWatch();
    const generation = dndGeneration;
    dndTimer = setInterval(() => {
      void refreshDndUntilInternal(generation);
    }, DND_REFRESH_MS);
  }

  function handleDeviceNotificationPress(pressId: string) {
    let target = parseDeviceNotificationShowId(pressId);
    if (!target) {
      const row = notificationRows.get(pressId);
      if (row) {
        target = {
          notificationId: row.id,
          channelId: row.channel_id,
          messageId: row.message_id,
        };
      }
    }
    for (const [id, showId] of shownDeviceNotifications) {
      if (showId === pressId) {
        shownDeviceNotifications.delete(id);
        break;
      }
    }
    if (parseDeviceNotificationShowId(pressId)) {
      try {
        void Notifications.close(pressId).catch(() => {});
      } catch {
        // Already gone.
      }
    }
    if (!target) return;
    pendingNotificationPress = target;
    flushPendingNotificationPress();
  }

  function markNotificationReadFromDevice(id: string) {
    if (!id) return;
    if (notificationRows.has(id)) {
      void session.markNotificationsRead([id]);
      return;
    }
    if (!auth()) return;
    void apiFetch("/api/notifications/read", {
      method: "POST",
      body: JSON.stringify({ ids: [id] }),
    }).catch(() => {});
  }

  function handlePushNotificationClick(payload: unknown) {
    const destination = readWebPushClickDestination(payload);
    if (!destination) return;
    pendingNotificationPress = {
      notificationId: destination.notificationId ?? "",
      channelId: destination.target.channelId,
      messageId: destination.target.messageId ?? destination.target.threadId ?? null,
    };
    flushPendingNotificationPress();
  }

  function flushPendingNotificationPress() {
    const target = pendingNotificationPress;
    if (!target) return;
    if (phase() !== "ready" || !auth() || !me()) return;
    const channel = channels().find(
      (item) => item.id === target.channelId && !item.deleted_at,
    );
    if (!channel) {
      if (!channelsUpToDate()) return;
      pendingNotificationPress = null;
      markNotificationReadFromDevice(target.notificationId);
      notice.set(t("channelLink.channelUnavailable"));
      return;
    }
    pendingNotificationPress = null;
    markNotificationReadFromDevice(target.notificationId);
    navigateToChannelLink({
      channelId: target.channelId,
      messageId: target.messageId,
      threadId: null,
    });
  }

  function isChannelEncrypted(channel: Channel | undefined): boolean {
    if (!channel) return false;
    return (
      channel.encrypted ||
      channel.channel_name.startsWith("edm:") ||
      rememberedEncryptedChannels.has(channel.id)
    );
  }

  function isChannelEncryptedById(channelId: string): boolean {
    return isChannelEncrypted(channelRows.get(channelId));
  }

  function syncRememberedEncryptedChannels() {
    for (const channel of channelRows.values()) {
      if (channel.encrypted && !rememberedEncryptedChannels.has(channel.id)) {
        rememberedEncryptedChannels.add(channel.id);
        if (e2eeManager) {
          void e2eeManager.setEncryptionReady(channel.id).catch(() => {});
        }
      }
    }
  }

  function e2eeErrorMessage(error: unknown): { message: string; code?: string } {
    const object =
      error && typeof error === "object"
        ? (error as { code?: unknown; message?: unknown })
        : {};
    const code = asString(object.code) ?? undefined;
    let message = error instanceof Error ? error.message : String(error);
    if (code === "needs_unlock") message = t("e2ee.errors.locked");
    else if (code === "E2EE_STALE_EPOCH") message = t("e2ee.errors.staleEpoch");
    else if (code === "E2EE_STALE_REVISION") message = t("e2ee.errors.editConflict");
    else if (code === "E2EE_REAUTH_REQUIRED") message = t("e2ee.errors.reauthRequired");
    else if (code === "E2EE_SLOTS_REQUIRED") message = t("e2ee.errors.lastSlot");
    else if (
      code === "InvalidRecoveryKey" ||
      code === "invalid_recovery_key" ||
      code === "wrong_recovery_key"
    ) {
      message = t("e2ee.errors.invalidRecoveryKey");
    } else if (
      code === "KeySlotUnlock" ||
      code === "NoKeySlot" ||
      code === "SsssKeyMismatch"
    ) {
      message = t("e2ee.errors.wrongRecoveryKey");
    } else if (code === "not_set_up") {
      message = t("e2ee.errors.notSetUp");
    } else if (code === "E2EE_LIMIT_EXCEEDED") {
      message = t("e2ee.errors.limitExceeded");
    } else if (code === "E2EE_SSSS_CONFLICT") {
      message = t("e2ee.errors.ssssConflict");
    }
    if (!message && error instanceof Error && error.name === "BrowserAuthError") {
      message = error.message;
    }
    if (!message) message = t("common.error");
    return { message, code };
  }

  function encryptedMentionsFor(content: string, currentMe: User): Record<string, unknown> {
    const userNames: Record<string, string> = {};
    for (const user of Object.values(users())) {
      if (user.user_name) userNames[user.id] = user.user_name;
    }
    if (currentMe.user_name) userNames[currentMe.id] = currentMe.user_name;
    try {
      const parsed = parseJsonObject(
        JSON.parse(Zoo.encryptedMentions(content, JSON.stringify(userNames))),
      );
      if (parsed) return parsed;
    } catch {
      // Mentions are optional; send the encrypted body without them.
    }
    return { user_ids: [], channel: false, here: false };
  }

  function decryptVisibleMessages() {
    const manager = e2eeManager;
    const next: Record<string, DecryptedMessage> = {};
    for (const message of messageRows.values()) {
      if (message.deleted_at) continue;
      if (message.ciphertext === null && message.epoch === null) continue;
      if (!rememberedEncryptedChannels.has(message.channel_id)) {
        rememberedEncryptedChannels.add(message.channel_id);
        if (manager) {
          void manager.setEncryptionReady(message.channel_id).catch(() => {});
        }
      }
      if (message.ciphertext === null && message.epoch !== null) {
        next[message.id] = { status: "undecryptable", reason: "unencrypted" };
        continue;
      }
      if (!manager) {
        next[message.id] = { status: "undecryptable", reason: "locked" };
        continue;
      }
      try {
        const result = JSON.parse(
          manager.store.decryptMessage(
            JSON.stringify({
              channel_id: message.channel_id,
              message_id: message.id,
              parent_id: message.parent_id,
              user_id: message.user_id,
              message_kind: message.message_kind ?? "message",
              epoch: message.epoch,
              revision: message.revision,
              ciphertext: message.ciphertext,
            }),
          ),
        ) as DecryptedMessage;
        next[message.id] = result;
      } catch {
        next[message.id] = { status: "undecryptable", reason: "failed" };
      }
    }
    decryptedMessages.set(next);
  }

  function rebuildMessages() {
    const alive = [...messageRows.values()].filter((message) => !message.deleted_at);
    const roots = alive
      .filter((message) => !message.parent_id)
      .sort((a, b) => messageOrder(b) - messageOrder(a) || b.id.localeCompare(a.id));
    messages.set(roots);
    const rootId = threadRootId();
    if (!rootId) {
      threadRoot.set(null);
      threadReplies.set([]);
      ensureAttachmentUrls();
      decryptVisibleMessages();
      return;
    }
    const root = messageRows.get(rootId) ?? null;
    threadRoot.set(root && !root.deleted_at ? root : null);
    const replies = alive
      .filter((message) => message.parent_id === rootId)
      .sort((a, b) => messageOrder(b) - messageOrder(a) || b.id.localeCompare(a.id));
    threadReplies.set(replies);
    ensureAttachmentUrls();
    decryptVisibleMessages();
  }

  async function fetchAttachmentUrl(attachmentId: string): Promise<string | null> {
    try {
      const response = await apiFetch(
        `/api/attachments/${encodeURIComponent(attachmentId)}/url`,
      );
      const raw: unknown = await response.json();
      const envelope =
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : null;
      const data =
        envelope?.data && typeof envelope.data === "object" && !Array.isArray(envelope.data)
          ? (envelope.data as Record<string, unknown>)
          : envelope;
      const url = asString(data?.download_url);
      if (!url) throw new Error("Attachment URL response was invalid");
      if (!isCurrent()) return null;
      attachmentUrlRows = { ...attachmentUrlRows, [attachmentId]: url };
      attachmentUrls.set({ ...attachmentUrlRows });
      return url;
    } catch {
      return null;
    }
  }

  function requestAttachmentUrl(attachmentId: string): Promise<string | null> {
    const existing = attachmentUrlRequests.get(attachmentId);
    if (existing) return existing;
    let request: Promise<string | null>;
    request = fetchAttachmentUrl(attachmentId).finally(() => {
      if (attachmentUrlRequests.get(attachmentId) === request) {
        attachmentUrlRequests.delete(attachmentId);
      }
    });
    attachmentUrlRequests.set(attachmentId, request);
    return request;
  }

  function forgetAttachmentUrl(attachmentId: string, attemptedUrl: string) {
    if (attachmentUrlRows[attachmentId] !== attemptedUrl) return;
    const next = { ...attachmentUrlRows };
    delete next[attachmentId];
    attachmentUrlRows = next;
    attachmentUrls.set(next);
  }

  function ensureAttachmentUrls() {
    for (const message of messageRows.values()) {
      if (isChannelEncryptedById(message.channel_id)) continue;
      for (const attachment of message.display_data.attachments ?? []) {
        const id = attachment.id;
        if (!id || attachmentUrlRows[id] || attachmentUrlRequests.has(id)) continue;
        void requestAttachmentUrl(id);
      }
    }
  }

  async function loadPlainAttachmentBytes(
    attachmentId: string,
    maxBytes = MAX_PDF_PREVIEW_BYTES,
    signal?: AbortSignal,
  ): Promise<AttachmentBytesResult> {
    let attemptedUrl: string | null = null;
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener("abort", abort, { once: true });
    const timeout = setTimeout(abort, 15_000);
    try {
      const url =
        attachmentUrlRows[attachmentId] ??
        (await requestAttachmentUrl(attachmentId));
      if (!url) return { ok: false, code: "download" };
      attemptedUrl = url;
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) {
        forgetAttachmentUrl(attachmentId, url);
        return { ok: false, code: "download" };
      }
      const bytes = await readBoundedBytes(response, maxBytes);
      if (!bytes) return { ok: false, code: "too_large" };
      return { ok: true, bytes };
    } catch {
      if (attemptedUrl && !signal?.aborted) {
        forgetAttachmentUrl(attachmentId, attemptedUrl);
      }
      return { ok: false, code: "download" };
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
    }
  }

  function peekEncryptedAttachment(key: string): Uint8Array | null {
    const bytes = encryptedAttachmentCache.get(key);
    if (!bytes) return null;
    encryptedAttachmentCache.delete(key);
    encryptedAttachmentCache.set(key, bytes);
    return bytes;
  }

  function rememberEncryptedAttachment(key: string, bytes: Uint8Array) {
    const existing = encryptedAttachmentCache.get(key);
    if (existing) {
      encryptedAttachmentCacheBytes -= existing.byteLength;
      encryptedAttachmentCache.delete(key);
    }
    encryptedAttachmentCache.set(key, bytes);
    encryptedAttachmentCacheBytes += bytes.byteLength;
    while (
      encryptedAttachmentCache.size > MAX_ENCRYPTED_ATTACHMENT_CACHE_ENTRIES ||
      encryptedAttachmentCacheBytes > MAX_ENCRYPTED_ATTACHMENT_CACHE_BYTES
    ) {
      const oldest = encryptedAttachmentCache.keys().next().value;
      if (oldest === undefined) break;
      const evicted = encryptedAttachmentCache.get(oldest);
      encryptedAttachmentCache.delete(oldest);
      if (evicted) encryptedAttachmentCacheBytes -= evicted.byteLength;
    }
  }

  async function readBoundedBytes(
    response: Response,
    maxBytes: number,
  ): Promise<Uint8Array | null> {
    const header = response.headers.get("content-length");
    if (header !== null) {
      const length = Number(header);
      if (Number.isFinite(length) && length > maxBytes) return null;
    }
    const reader = response.body?.getReader();
    if (!reader) {
      const bytes = new Uint8Array(await response.arrayBuffer());
      return bytes.byteLength > maxBytes ? null : bytes;
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        if (!part.value) continue;
        total += part.value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(part.value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }

  async function readAttachmentImageSize(
    file: File,
    contentType: string,
  ): Promise<{ width: number; height: number } | null> {
    if (!isImagePreviewType(contentType)) return null;
    let url: string | null = null;
    try {
      url = URL.createObjectURL(file);
      const size = await Image.getSize(url);
      const width = Math.round(size.width);
      const height = Math.round(size.height);
      if (width > 0 && height > 0) return { width, height };
    } catch {
      // The image size is optional; leave it out when it cannot be read.
    } finally {
      if (url) URL.revokeObjectURL(url);
    }
    return null;
  }

  async function loadEncryptedAttachment(
    info: EncryptedAttachmentInfo,
    options: { retry?: boolean } = {},
  ): Promise<EncryptedAttachmentLoadResult> {
    const key = encryptedAttachmentCacheKey(info);
    const cached = peekEncryptedAttachment(key);
    if (cached) return { ok: true, bytes: cached };
    const view = receivedAttachmentView(info);
    if (view.blocked) return { ok: false, code: "blocked" };
    const recorded = encryptedAttachmentFailures.get(key);
    if (recorded && !options.retry) return { ok: false, code: recorded };
    if (options.retry) encryptedAttachmentFailures.delete(key);
    const manager = e2eeManager;
    if (!manager || e2eeStatus() !== "unlocked") {
      return { ok: false, code: "locked" };
    }
    if (info.size > MAX_ATTACHMENT_FILE_SIZE) {
      encryptedAttachmentFailures.set(key, "too_large");
      return { ok: false, code: "too_large" };
    }
    const existing = encryptedAttachmentRequests.get(key);
    if (existing) return existing;
    const task = (async (): Promise<EncryptedAttachmentLoadResult> => {
      const fail = (code: EncryptedAttachmentLoadCode): EncryptedAttachmentLoadResult => {
        encryptedAttachmentFailures.set(key, code);
        return { ok: false, code };
      };
      let ciphertext: Uint8Array | null = null;
      let attemptedUrl: string | null = null;
      try {
        const url =
          attachmentUrlRows[info.attachment_id] ??
          (await requestAttachmentUrl(info.attachment_id));
        if (!url) return fail("download");
        attemptedUrl = url;
        const response = await fetch(url);
        if (!response.ok) {
          forgetAttachmentUrl(info.attachment_id, url);
          return fail("download");
        }
        ciphertext = await readBoundedBytes(response, info.size);
      } catch {
        if (attemptedUrl) forgetAttachmentUrl(info.attachment_id, attemptedUrl);
        return fail("download");
      }
      if (!isCurrent() || e2eeManager !== manager) {
        return { ok: false, code: "locked" };
      }
      if (!ciphertext || ciphertext.byteLength !== info.size) {
        return fail("decrypt");
      }
      let plaintext: Uint8Array;
      try {
        plaintext = manager.decryptAttachment(info, ciphertext);
      } catch {
        return fail("decrypt");
      }
      if (plaintext.byteLength !== info.size) {
        return fail("decrypt");
      }
      if (!isCurrent() || e2eeManager !== manager) {
        return { ok: false, code: "locked" };
      }
      rememberEncryptedAttachment(key, plaintext);
      encryptedAttachmentFailures.delete(key);
      return { ok: true, bytes: plaintext };
    })();
    encryptedAttachmentRequests.set(key, task);
    try {
      return await task;
    } finally {
      if (encryptedAttachmentRequests.get(key) === task) {
        encryptedAttachmentRequests.delete(key);
      }
    }
  }

  function restoreUser(value: unknown): User | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const object = value as Record<string, unknown>;
    const id = asString(object.id);
    if (!id) return null;
    return {
      id,
      user_name: asString(object.user_name) ?? "",
      display_name: asString(object.display_name) ?? "",
      avatar_url: asString(object.avatar_url),
      is_bot: object.is_bot === true,
      is_guest: object.is_guest === true,
      is_deactivated: object.is_deactivated === true,
      is_admin: typeof object.is_admin === "boolean" ? object.is_admin : undefined,
    };
  }

  function restoreChannel(value: unknown): Channel | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const object = value as Record<string, unknown>;
    const id = asString(object.id);
    const name = asString(object.channel_name);
    if (!id || !name) return null;
    return {
      id,
      channel_name: name,
      description: asString(object.description),
      created_user_id: asString(object.created_user_id) ?? "",
      is_private: object.is_private === true,
      is_dm: object.is_dm === true,
      encrypted: object.encrypted === true,
      membership_epoch: Number(asString(object.membership_epoch) ?? "0") || 0,
      archive_at: asString(object.archive_at),
      deleted_at: asString(object.deleted_at),
      created_at: asString(object.created_at),
    };
  }

  function restoreMessage(value: unknown): Message | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const object = value as Record<string, unknown>;
    const id = asString(object.id);
    const channelId = asString(object.channel_id);
    const userId = asString(object.user_id);
    if (!id || !channelId || !userId) return null;
    return {
      id,
      channel_id: channelId,
      user_id: userId,
      content: asString(object.content) ?? "",
      card: asString(object.card),
      components: asString(object.components),
      app_blocks: asString(object.app_blocks),
      created_at: asString(object.created_at) ?? "",
      updated_at: asString(object.updated_at),
      deleted_at: asString(object.deleted_at),
      parent_id: asString(object.parent_id),
      message_kind: asString(object.message_kind),
      ciphertext: parseJsonObject(object.ciphertext),
      epoch:
        typeof object.epoch === "number"
          ? object.epoch
          : typeof object.epoch === "string" && object.epoch.trim() !== ""
            ? Number(object.epoch)
            : null,
      revision:
        typeof object.revision === "number"
          ? object.revision
          : typeof object.revision === "string" && object.revision.trim() !== ""
            ? Number(object.revision)
            : 0,
      forwarded_message_ids: Array.isArray(object.forwarded_message_ids)
        ? object.forwarded_message_ids.filter(
            (id): id is string => typeof id === "string" && id !== "",
          )
        : [],
      display_data:
        object.display_data && typeof object.display_data === "object"
          ? (object.display_data as Message["display_data"])
          : {},
    };
  }

  function restorePendingSend(value: unknown): PendingSend | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const object = value as Record<string, unknown>;
    const id = asString(object.id);
    const channelId = asString(object.channel_id);
    const key = asString(object.key);
    const text = asString(object.text);
    if (!id || !channelId || !key || !text) return null;
    const status: PendingSendStatus =
      object.status === "failed"
        ? "failed"
        : object.status === "unconfirmed"
          ? "unconfirmed"
          : "sending";
    const attachments = normalizeDisplayData({ attachments: object.attachments }).attachments ?? [];
    return {
      id,
      channel_id: channelId,
      thread_root_id: asString(object.thread_root_id),
      key,
      text,
      created_at: asString(object.created_at) ?? "",
      status,
      attachments,
    };
  }

  function restoreRecoveredSend(value: unknown): RecoveredSend | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const object = value as Record<string, unknown>;
    const id = asString(object.id);
    const text = asString(object.text);
    if (!id || text === null) return null;
    const attachmentIds = Array.isArray(object.attachment_ids)
      ? object.attachment_ids.filter(
          (id): id is string => typeof id === "string" && id !== "",
        )
      : [];
    const attachments = normalizeDisplayData({ attachments: object.attachments }).attachments ?? [];
    return {
      id,
      text,
      attachment_ids: attachmentIds,
      ...(attachments.length > 0 ? { attachments } : {}),
    };
  }

  function parseCache(raw: string | null): CacheData | null {
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const object = parsed as Record<string, unknown>;
      if (object.version !== CACHE_VERSION) return null;
      const userId = asString(object.userId);
      if (!userId) return null;
      const meValue = restoreUser(object.me);
      const channels: Channel[] = [];
      if (Array.isArray(object.channels)) {
        for (const entry of object.channels) {
          const channel = restoreChannel(entry);
          if (channel) channels.push(channel);
        }
      }
      const users: User[] = [];
      if (Array.isArray(object.users)) {
        for (const entry of object.users) {
          const user = restoreUser(entry);
          if (user) users.push(user);
        }
      }
      const memberships: Record<string, true> = {};
      if (object.memberships && typeof object.memberships === "object" && !Array.isArray(object.memberships)) {
        for (const [key, value] of Object.entries(object.memberships as Record<string, unknown>)) {
          if (value === true) memberships[key] = true;
        }
      }
      const messagesByChannel: Record<string, Message[]> = {};
      if (
        object.messagesByChannel &&
        typeof object.messagesByChannel === "object" &&
        !Array.isArray(object.messagesByChannel)
      ) {
        for (const [channelId, list] of Object.entries(
          object.messagesByChannel as Record<string, unknown>,
        )) {
          if (!Array.isArray(list)) continue;
          const messages: Message[] = [];
          for (const entry of list) {
            const message = restoreMessage(entry);
            if (message) messages.push(message);
          }
          messagesByChannel[channelId] = messages
            .sort((a, b) => messageOrder(b) - messageOrder(a))
            .slice(0, MAX_CACHED_MESSAGES);
        }
      }
      const pinnedRestored: Record<string, number> = {};
      if (object.pinned && typeof object.pinned === "object" && !Array.isArray(object.pinned)) {
        for (const [key, value] of Object.entries(object.pinned as Record<string, unknown>)) {
          if (typeof value === "number") pinnedRestored[key] = value;
        }
      }
      const draftsRestored: Record<string, string> = {};
      if (object.drafts && typeof object.drafts === "object" && !Array.isArray(object.drafts)) {
        for (const [key, value] of Object.entries(object.drafts as Record<string, unknown>)) {
          if (typeof value === "string" && value !== "") draftsRestored[key] = value;
        }
      }
      const pendingSendsRestored: PendingSend[] = [];
      if (Array.isArray(object.pendingSends)) {
        for (const entry of object.pendingSends) {
          const pending = restorePendingSend(entry);
          if (pending) pendingSendsRestored.push(pending);
        }
      }
      const recoveredSendsRestored: Record<string, RecoveredSend> = {};
      if (
        object.recoveredSends &&
        typeof object.recoveredSends === "object" &&
        !Array.isArray(object.recoveredSends)
      ) {
        for (const [key, value] of Object.entries(
          object.recoveredSends as Record<string, unknown>,
        )) {
          const recovered = restoreRecoveredSend(value);
          if (key && recovered) recoveredSendsRestored[key] = recovered;
        }
      }
      const notificationsRestored: NotificationItem[] = [];
      if (Array.isArray(object.notifications)) {
        for (const entry of object.notifications) {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
          const item = normalizeNotification(entry as Row);
          if (item) notificationsRestored.push(item);
        }
      }
      const readStatesRestored: ReadState[] = [];
      if (Array.isArray(object.readStates)) {
        for (const entry of object.readStates) {
          const state = normalizeReadState(entry);
          if (state) readStatesRestored.push(state);
        }
      }
      const themeTopicsRestored =
        Array.isArray(object.themeTopics)
          ? normalizeThemeTopics({ topics: object.themeTopics }) ?? []
          : [];
      return {
        version: CACHE_VERSION,
        userId,
        me: meValue,
        channels,
        users,
        memberships,
        messagesByChannel,
        activeChannelId: asString(object.activeChannelId),
        drafts: draftsRestored,
        pendingSends: pendingSendsRestored,
        recoveredSends: recoveredSendsRestored,
        notifications: notificationsRestored,
        readStates: readStatesRestored,
        pinned: pinnedRestored,
        themeTopics: themeTopicsRestored,
        savedAt: typeof object.savedAt === "number" ? object.savedAt : 0,
      };
    } catch {
      return null;
    }
  }

  function restoreCache(cache: CacheData) {
    cacheUserId = cache.userId;
    if (cache.me) me.set(cache.me);
    channelRows.clear();
    for (const channel of cache.channels) channelRows.set(channel.id, channel);
    rebuildChannels();
    userRows.clear();
    for (const user of cache.users) userRows.set(user.id, user);
    const record: Record<string, User> = {};
    for (const [id, user] of userRows) record[id] = user;
    users.set(record);
    membershipRows = { ...cache.memberships };
    rebuildMemberships();
    channelMessages.clear();
    for (const [channelId, messages] of Object.entries(cache.messagesByChannel)) {
      if (channelRows.has(channelId)) channelMessages.set(channelId, messages);
    }
    drafts.set({ ...cache.drafts });
    const restoredPending: Record<string, PendingSend> = {};
    for (const pending of cache.pendingSends ?? []) {
      if (isPersistableDraftKey(pending.key) && pending.channel_id === pending.key.split("#")[0]) {
        restoredPending[pending.id] = pending;
      }
    }
    pendingSends.set(restoredPending);
    const restoredRecovered: Record<string, RecoveredSend> = {};
    for (const [key, recovered] of Object.entries(cache.recoveredSends ?? {})) {
      if (isPersistableDraftKey(key)) restoredRecovered[key] = recovered;
    }
    recoveredSends.set(restoredRecovered);
    notificationRows.clear();
    for (const notification of cache.notifications ?? []) {
      notificationRows.set(notification.id, notification);
    }
    rebuildNotifications();
    readStateRows = {};
    for (const state of cache.readStates ?? []) {
      readStateRows[state.channel_id] = state;
    }
    readStates.set({ ...readStateRows });
    pinnedPositions = { ...(cache.pinned ?? {}) };
    pinnedChannels.set({ ...pinnedPositions });
    themeTopics.set([...(cache.themeTopics ?? [])]);
  }

  function clearCachedState(removeStorage: boolean) {
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    channelMessages.clear();
    cacheUserId = null;
    drafts.set({});
    pendingSends.set({});
    recoveredSends.set({});
    composerAttachmentCounts.clear();
    channelUsersVersion += 1;
    reconfirmPendingSends = false;
    closeAllDeviceNotifications();
    lastDeviceBadge = -1;
    setDeviceBadge(0);
    if (removeStorage) {
      try {
        void Storage.removeItem(CACHE_KEY);
      } catch {
        // Ignore storage failures during sign-out.
      }
    }
  }

  function captureActiveMessages() {
    const channelId = activeChannelId();
    if (!channelId) return;
    if (isChannelEncryptedById(channelId)) {
      channelMessages.delete(channelId);
      return;
    }
    const list = [...messageRows.values()]
      .filter((message) => !message.deleted_at && message.pending === undefined)
      .sort((a, b) => messageOrder(b) - messageOrder(a) || b.id.localeCompare(a.id))
      .slice(0, MAX_CACHED_MESSAGES);
    if (list.length > 0 || messagesUpToDate()) {
      channelMessages.delete(channelId);
      channelMessages.set(channelId, list);
    }
    const existing = channelMessages.get(channelId);
    if (existing) {
      channelMessages.delete(channelId);
      channelMessages.set(channelId, existing);
    }
    while (channelMessages.size > MAX_CACHED_CHANNELS) {
      const oldest = channelMessages.keys().next().value;
      if (oldest === undefined || oldest === channelId) break;
      channelMessages.delete(oldest);
    }
  }

  function loadMessagesFromCache(channelId: string) {
    if (isChannelEncryptedById(channelId)) return;
    const cached = channelMessages.get(channelId);
    if (!cached) return;
    const list = cached.slice(0, MAX_CACHED_MESSAGES);
    channelMessages.delete(channelId);
    channelMessages.set(channelId, list);
    for (const message of list) {
      if (message.channel_id === channelId) messageRows.set(message.id, message);
    }
    rebuildMessages();
  }

  function isPersistableDraftKey(key: string): boolean {
    const channelId = key.split("#")[0];
    const channel = channelRows.get(channelId);
    return (
      channel !== undefined &&
      !channel.is_dm &&
      !isChannelEncrypted(channel)
    );
  }

  function pendingMessageRow(pending: PendingSend, currentMe: User): Message {
    return {
      id: pending.id,
      user_id: currentMe.id,
      channel_id: pending.channel_id,
      content: pending.text,
      card: null,
      components: null,
      app_blocks: null,
      created_at: pending.created_at,
      updated_at: null,
      deleted_at: null,
      parent_id: pending.thread_root_id,
      message_kind: "message",
      ciphertext: null,
      epoch: null,
      revision: 0,
      forwarded_message_ids: [],
      display_data: {
        author: {
          id: currentMe.id,
          user_name: currentMe.user_name,
          display_name: displayNameOf(currentMe),
          avatar_url: currentMe.avatar_url,
        },
        attachments: pending.attachments.map((attachment) => ({ ...attachment })),
      },
      pending: pending.status,
    };
  }

  /** 送信待ちの行を、いま開いているチャンネルの一覧へ反映する。 */
  function syncPendingRows() {
    const active = activeChannelId();
    const map = pendingSends();
    for (const [id, row] of [...messageRows.entries()]) {
      if (row.pending !== undefined && !map[id]) {
        messageRows.delete(id);
        optimisticIds.delete(id);
      }
    }
    if (active) {
      const currentMe = me();
      if (currentMe) {
        for (const pending of Object.values(map)) {
          if (pending.channel_id !== active) continue;
          const existing = messageRows.get(pending.id);
          // Shape で本物の行が届いたら、そちらを優先する。
          if (existing && existing.pending === undefined) continue;
          messageRows.set(pending.id, pendingMessageRow(pending, currentMe));
          optimisticIds.add(pending.id);
        }
      }
    }
    rebuildMessages();
  }

  function removePendingRecord(id: string, deleteRow = true): boolean {
    const map = pendingSends();
    if (!(id in map)) return false;
    const next = { ...map };
    delete next[id];
    pendingSends.set(next);
    optimisticIds.delete(id);
    if (deleteRow) {
      const row = messageRows.get(id);
      if (row && row.pending !== undefined) messageRows.delete(id);
    }
    return true;
  }

  function updatePendingStatus(id: string, status: PendingSendStatus) {
    const map = pendingSends();
    const current = map[id];
    if (!current || current.status === status) return;
    pendingSends.set({ ...map, [id]: { ...current, status } });
  }

  function markPendingUnconfirmed(id: string) {
    const current = pendingSends()[id];
    if (!current || current.status === "failed") return;
    updatePendingStatus(id, "unconfirmed");
    syncPendingRows();
  }

  function pendingMemberNow(channelId: string): boolean {
    const currentMe = me();
    return (
      channelUsersUpToDate() &&
      currentMe !== null &&
      membershipRows[`${channelId}:${currentMe.id}`] === true
    );
  }

  async function confirmPendingSends(): Promise<void> {
    if (disposed || !isCurrent() || !auth()) return;
    const initialIds = Object.keys(pendingSends());
    if (initialIds.length === 0) return;
    if (confirmingPendingSends) {
      reconfirmPendingSends = true;
      return;
    }
    confirmingPendingSends = true;
    reconfirmPendingSends = false;
    let failed = false;
    try {
      for (let offset = 0; offset < initialIds.length; offset += 100) {
        if (!isCurrent() || !auth()) return;
        const chunk = initialIds
          .slice(offset, offset + 100)
          .filter((id) => pendingSends()[id] !== undefined);
        if (chunk.length === 0) continue;
        const version = channelUsersVersion;
        let raw: unknown;
        try {
          const response = await apiFetch("/api/messages/forwards/resolve", {
            method: "POST",
            body: JSON.stringify({ ids: chunk }),
          });
          raw = await response.json();
        } catch {
          failed = true;
          for (const id of chunk) markPendingUnconfirmed(id);
          continue;
        }
        if (!isCurrent() || !auth()) return;
        const items = parseJsonObject(parseJsonObject(parseJsonObject(raw)?.data)?.items);
        if (!items) {
          failed = true;
          for (const id of chunk) markPendingUnconfirmed(id);
          continue;
        }
        if (version !== channelUsersVersion) {
          reconfirmPendingSends = true;
          continue;
        }
        let changed = false;
        for (const id of chunk) {
          const pending = pendingSends()[id];
          if (!pending) continue;
          const item = parseJsonObject(items[id]);
          const status = item ? asString(item.status) : null;
          if (status === "ok" || status === "deleted") {
            removePendingRecord(id, true);
            changed = true;
          } else if (status === "unavailable") {
            if (pendingMemberNow(pending.channel_id)) {
              updatePendingStatus(id, "failed");
            } else {
              if (pending.status !== "failed") updatePendingStatus(id, "unconfirmed");
            }
            changed = true;
          } else {
            if (pending.status !== "failed") updatePendingStatus(id, "unconfirmed");
            changed = true;
          }
        }
        if (changed) {
          syncPendingRows();
          await persistCache();
        }
      }
    } finally {
      confirmingPendingSends = false;
      if (reconfirmPendingSends && isCurrent() && auth()) {
        reconfirmPendingSends = false;
        void confirmPendingSends();
      }
    }
    if (failed) {
      // 失敗した分は「送信中（確認できませんでした）」のまま残し、Check again で再試行できる。
      syncPendingRows();
      schedulePersist();
    }
  }

  async function persistCache(trimmed = false): Promise<void> {
    if (!isCurrent()) return;
    captureActiveMessages();
    const currentMe = me();
    if (!currentMe || !cacheUserId || !auth()) return;
    const savedDrafts: Record<string, string> = {};
    for (const [key, value] of Object.entries(drafts())) {
      if (value !== "" && isPersistableDraftKey(key)) savedDrafts[key] = value;
    }
    const savedPending: PendingSend[] = [];
    for (const pending of Object.values(pendingSends())) {
      if (pending.text === "" || !isPersistableDraftKey(pending.key)) continue;
      savedPending.push({
        ...pending,
        status: pending.status === "failed" ? "failed" : "sending",
        attachments: pending.attachments.map((attachment) => ({ ...attachment })),
      });
    }
    const savedRecovered: Record<string, RecoveredSend> = {};
    for (const [key, recovered] of Object.entries(recoveredSends())) {
      if (!isPersistableDraftKey(key)) continue;
      if (recovered.text === "" && (recovered.attachments?.length ?? 0) === 0) continue;
      savedRecovered[key] = {
        id: recovered.id,
        text: recovered.text,
        attachment_ids: [...recovered.attachment_ids],
        ...(recovered.attachments && recovered.attachments.length > 0
          ? { attachments: recovered.attachments.map((attachment) => ({ ...attachment })) }
          : {}),
      };
    }
    const entries = [...channelMessages.entries()].filter(([channelId]) =>
      channelRows.has(channelId),
    );
    const channelLimit = trimmed ? 8 : MAX_CACHED_CHANNELS;
    const messageLimit = trimmed ? 40 : MAX_CACHED_MESSAGES;
    const messagesByChannel: Record<string, Message[]> = {};
    for (const [channelId, list] of entries.slice(-channelLimit)) {
      messagesByChannel[channelId] = list.slice(0, messageLimit);
    }
    const data: CacheData = {
      version: CACHE_VERSION,
      userId: cacheUserId,
      me: currentMe,
      channels: [...channelRows.values()],
      users: [...userRows.values()],
      memberships: { ...membershipRows },
      messagesByChannel,
      activeChannelId: activeChannelId(),
      drafts: savedDrafts,
      pendingSends: savedPending,
      recoveredSends: savedRecovered,
      notifications: [...notificationRows.values()].slice(0, trimmed ? 20 : 80),
      readStates: Object.values(readStateRows),
      pinned: { ...pinnedPositions },
      themeTopics: [...themeTopics()],
      savedAt: Date.now(),
    };
    try {
      await Storage.setItem(CACHE_KEY, JSON.stringify(data));
    } catch {
      if (!trimmed) await persistCache(true);
    }
  }

  function schedulePersist() {
    if (disposed || persistTimer !== null) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      void persistCache();
    }, 300);
  }

  function headersForShape(): Promise<Record<string, string>> {
    return authHeaders();
  }

  async function authHeaders(): Promise<Record<string, string>> {
    const current = auth();
    if (!current) throw new Error("Not signed in");
    if (current.mode === "dev") {
      return { "X-Dev-User": current.devUserId };
    }
    try {
      const token = await ensureAccessToken();
      return { Authorization: `Bearer ${token}` };
    } catch {
      const refreshed = await refreshCurrentAuth();
      const next = auth();
      if (refreshed && next && next.mode === "oidc") {
        return { Authorization: `Bearer ${next.tokens.access_token}` };
      }
      await expireSession("Your session expired. Please sign in again.");
      throw new Error("Session expired");
    }
  }

  async function ensureAccessToken(): Promise<string> {
    const current = auth();
    if (!current || current.mode !== "oidc") throw new Error("Not signed in");
    const now = Math.floor(Date.now() / 1000);
    if (current.tokens.access_token && current.tokens.expires_at > now + 60) {
      return current.tokens.access_token;
    }
    if (!current.tokens.refresh_token) {
      throw new ApiError("Session expired", 401);
    }
    const refreshed = await refreshCurrentAuth();
    const next = auth();
    if (!refreshed || !next || next.mode !== "oidc") {
      throw new ApiError("Session expired", 401);
    }
    return next.tokens.access_token;
  }

  async function refreshCurrentAuth(): Promise<boolean> {
    const current = auth();
    if (!current || current.mode !== "oidc") return false;
    if (refreshPromise) return refreshPromise;
    const task = (async () => {
      try {
        let ep = discovery;
        if (!ep || discoveryIssuer !== current.issuer) {
          ep = await fetchDiscovery(current.issuer);
          discovery = ep;
          discoveryIssuer = current.issuer;
        }
        const result = await refreshAccessToken(current, ep);
        if (!isCurrent()) return false;
        auth.set(result.auth);
        discovery = result.discovery;
        discoveryIssuer = current.issuer;
        await saveAuth(result.auth);
        return true;
      } catch {
        return false;
      }
    })();
    refreshPromise = task;
    try {
      return await task;
    } finally {
      if (refreshPromise === task) refreshPromise = null;
    }
  }

  async function handleUnauthorized(): Promise<boolean> {
    const current = auth();
    if (!current) return false;
    if (current.mode === "dev") {
      await expireSession("Development server rejected the user");
      return false;
    }
    const refreshed = await refreshCurrentAuth();
    if (refreshed) return true;
    await expireSession("Your session expired. Please sign in again.");
    return false;
  }

  async function expireSession(message: string) {
    if (!isCurrent()) return;
    void callController.leave();
    stopSubscriptions();
    clearCachedState(true);
    me.set(null);
    auth.set(null);
    void nativePushController.setAccount(null);
    await saveAuth(null);
    cancelPendingLogin();
    phase.set("login");
    notice.set(message);
  }

  function parseApiError(status: number, body: string): ApiError {
    let message = body.trim() || `HTTP ${status}`;
    let code: string | undefined;
    let objectBody: Record<string, unknown> | undefined;
    try {
      const parsed: unknown = JSON.parse(body);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const object = parsed as Record<string, unknown>;
        objectBody = object;
        if (typeof object.error === "string" && object.error) message = object.error;
        else if (typeof object.message === "string" && object.message) message = object.message;
        if (typeof object.code === "string") code = object.code;
      }
    } catch {
      // Keep the body text.
    }
    return new ApiError(message, status, code, objectBody);
  }

  function encryptChannelErrorMessage(error: unknown): string {
    if (error instanceof ApiError) {
      if (error.code === "E2EE_CONVERSION_BLOCKED") {
        const raw = Array.isArray(error.body?.blockers) ? error.body!.blockers : [];
        const labels: Record<string, string> = {
          apps: t("e2ee.convert.blockers.apps"),
          webhooks: t("e2ee.convert.blockers.webhooks"),
          encrypted_dm: t("e2ee.convert.blockers.encrypted_dm"),
          channel_notes: t("e2ee.convert.blockers.channel_notes"),
        };
        const blockers = Object.keys(labels).filter((name) => raw.includes(name));
        if (blockers.length > 0) {
          return blockers.map((name) => labels[name]).join(" ");
        }
      }
      if (error.code === "E2EE_PUBLIC_FORBIDDEN") return t("e2ee.convert.errors.public");
      if (error.code === "E2EE_DISABLED") return t("e2ee.convert.errors.disabled");
      if (error.code === "E2EE_LIMIT_EXCEEDED") return t("e2ee.convert.errors.tooManyMembers");
      if (error.status === 403) return t("e2ee.convert.errors.forbidden");
      if (error.status === 404) return t("e2ee.convert.errors.notFound");
      if (error.status === 409) return t("e2ee.convert.errors.retry");
      if (error.status === 400 && /archiv/i.test(error.message)) {
        return t("e2ee.convert.errors.archived");
      }
      if (error.status === 400) return t("e2ee.convert.errors.retry");
      return t("e2ee.convert.errors.failed");
    }
    return error instanceof Error && error.message ? error.message : t("common.error");
  }

  async function apiFetch(
    path: string,
    init: RequestInit = {},
    retry = true,
  ): Promise<Response> {
    const current = auth();
    if (!current) throw new Error("Not signed in");
    const base = trimBaseUrl(current.apiBaseUrl);
    const headers: Record<string, string> = {
      Accept: "application/json",
      ...(init.headers as Record<string, string> | undefined),
    };
    if (init.body !== undefined && !headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }
    Object.assign(headers, await authHeaders());
    const response = await fetch(`${base}${path}`, {
      ...init,
      headers,
    });
    if (response.status === 401 && retry) {
      const refreshed = await handleUnauthorized();
      if (refreshed) return apiFetch(path, init, false);
    }
    if (response.status === 401) {
      await expireSession("Your session expired. Please sign in again.");
    }
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw parseApiError(response.status, body);
    }
    return response;
  }

  async function keywordRpc(
    method: "GetNotificationKeywords" | "UpdateNotificationKeyword",
    body: Uint8Array,
  ): Promise<NotificationKeyword[]> {
    const response = await apiFetch(
      `/api/rpc/zoo.keywords.v1.KeywordService/${method}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/proto",
          Accept: "application/proto",
          "Connect-Protocol-Version": "1",
        },
        body,
      },
    );
    return decodeNotificationKeywordsResponse(new Uint8Array(await response.arrayBuffer()));
  }

  async function updateNotificationKeywordsRpc(
    method: "GetNotificationKeywords" | "UpdateNotificationKeyword",
    body: Uint8Array,
  ): Promise<SendResult> {
    try {
      const keywords = await keywordRpc(method, body);
      if (!isCurrent()) return { ok: false, error: "Signed out" };
      notificationKeywords.set(keywords);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  function applyShapeBatch(
    kind:
      | "channels"
      | "users"
      | "channelUsers"
      | "notifications"
      | "userPinnedChannels"
      | "channelNotificationSettings"
      | "callInvites",
    batch: ShapeBatch,
    seen: Set<string>,
    prune: boolean,
    channelId?: string,
    generation?: number,
  ) {
    if (!isCurrent()) return;
    if (channelId !== undefined && generation !== messageGeneration) return;
    let changed = false;
    if (kind === "channels") {
      if (batch.reset) {
        channelRows.clear();
        seen.clear();
        changed = true;
      }
      for (const change of batch.changes) {
        changed = true;
        if (change.op === "delete") {
          channelRows.delete(change.key);
          seen.delete(change.key);
        } else if (change.row) {
          const channel = normalizeChannel(change.row);
          if (channel) {
            channelRows.set(channel.id, channel);
            seen.add(channel.id);
          } else {
            channelRows.delete(change.key);
            seen.delete(change.key);
          }
        }
      }
      if (prune) {
        for (const id of [...channelRows.keys()]) {
          if (!seen.has(id)) {
            channelRows.delete(id);
            changed = true;
          }
        }
      }
      if (changed) {
        rebuildChannels();
        syncRememberedEncryptedChannels();
      }
      if (batch.upToDate) {
        channelsUpToDate.set(true);
        recovering.set(false);
        flushPendingNotificationPress();
      }
    } else if (kind === "users") {
      if (batch.reset) {
        userRows.clear();
        seen.clear();
        changed = true;
      }
      for (const change of batch.changes) {
        changed = true;
        if (change.op === "delete") {
          userRows.delete(change.key);
          seen.delete(change.key);
        } else if (change.row) {
          const user = normalizeUser(change.row);
          if (user) {
            userRows.set(user.id, user);
            seen.add(user.id);
          }
        }
      }
      if (prune) {
        for (const id of [...userRows.keys()]) {
          if (!seen.has(id)) {
            userRows.delete(id);
            changed = true;
          }
        }
      }
      if (changed) {
        const record: Record<string, User> = {};
        for (const [id, user] of userRows) record[id] = user;
        users.set(record);
      }
      if (batch.upToDate) recovering.set(false);
    } else if (kind === "channelUsers") {
      if (batch.reset) {
        membershipRows = {};
        seen.clear();
        changed = true;
        channelUsersVersion += 1;
      }
      const next = { ...membershipRows };
      let membershipChanged = false;
      for (const change of batch.changes) {
        changed = true;
        const key = change.key;
        if (change.op === "delete") {
          delete next[key];
          seen.delete(key);
          membershipChanged = true;
          continue;
        }
        const row = change.row as Row | undefined;
        if (!row) continue;
        const channelIdValue = asString(row.channel_id);
        const userId = asString(row.user_id);
        if (channelIdValue && userId) {
          const mapKey = `${channelIdValue}:${userId}`;
          next[mapKey] = true;
          seen.add(mapKey);
          membershipChanged = true;
        }
      }
      if (prune) {
        for (const key of Object.keys(next)) {
          if (!seen.has(key)) {
            delete next[key];
            changed = true;
            membershipChanged = true;
          }
        }
      }
      if (changed) {
        membershipRows = next;
        rebuildMemberships();
      }
      if (membershipChanged) channelUsersVersion += 1;
      if (batch.upToDate) {
        if (!channelUsersUpToDate()) channelUsersVersion += 1;
        channelUsersUpToDate.set(true);
        recovering.set(false);
      }
      if (batch.upToDate || (membershipChanged && channelUsersUpToDate())) {
        void confirmPendingSends();
      }
    } else if (kind === "notifications") {
      const deviceNotificationsToShow = collectDeviceNotifications(batch);
      if (batch.reset) {
        notificationsSynced = false;
        notificationRows.clear();
        seen.clear();
        changed = true;
      }
      for (const change of batch.changes) {
        changed = true;
        if (change.op === "delete") {
          notificationRows.delete(change.key);
          seen.delete(change.key);
        } else if (change.row) {
          const notification = normalizeNotification(change.row);
          if (notification) {
            notificationRows.set(notification.id, notification);
            seen.add(notification.id);
          }
        }
      }
      if (prune) {
        for (const id of [...notificationRows.keys()]) {
          if (!seen.has(id)) {
            notificationRows.delete(id);
            changed = true;
          }
        }
      }
      if (changed) rebuildNotifications();
      if (batch.upToDate) {
        notificationsSynced = true;
        recovering.set(false);
      }
      reconcileShownDeviceNotifications();
      for (const item of deviceNotificationsToShow) {
        showDeviceNotification(item);
      }
      if (pendingNotificationPress && batch.upToDate) {
        flushPendingNotificationPress();
      }
    } else if (kind === "userPinnedChannels") {
      if (batch.reset) {
        pinnedPositions = {};
        seen.clear();
        changed = true;
      }
      for (const change of batch.changes) {
        changed = true;
        if (change.op === "delete") {
          delete pinnedPositions[change.key];
          seen.delete(change.key);
        } else if (change.row) {
          const channelId = asString(change.row.channel_id);
          const position =
            typeof change.row.position === "number"
              ? change.row.position
              : Number(asString(change.row.position) ?? "0");
          if (channelId) {
            pinnedPositions[channelId] = Number.isFinite(position) ? position : 0;
            seen.add(channelId);
          }
        }
      }
      if (prune) {
        for (const channelId of Object.keys(pinnedPositions)) {
          if (!seen.has(channelId)) {
            delete pinnedPositions[channelId];
            changed = true;
          }
        }
      }
      if (changed) pinnedChannels.set({ ...pinnedPositions });
    } else if (kind === "channelNotificationSettings") {
      if (batch.reset) {
        notificationSettingRows.clear();
        seen.clear();
        changed = true;
      }
      for (const change of batch.changes) {
        changed = true;
        if (change.op === "delete") {
          notificationSettingRows.delete(change.key);
          seen.delete(change.key);
        } else if (change.row) {
          const channelId = asString(change.row.channel_id);
          const level = normalizeNotificationLevel(change.row.notification_level);
          if (channelId && level) {
            notificationSettingRows.set(change.key, { channelId, level });
            seen.add(change.key);
          } else {
            notificationSettingRows.delete(change.key);
            seen.delete(change.key);
          }
        }
      }
      if (prune) {
        for (const key of [...notificationSettingRows.keys()]) {
          if (!seen.has(key)) {
            notificationSettingRows.delete(key);
            changed = true;
          }
        }
      }
      if (batch.upToDate) notificationSettingsUpToDate.set(true);
      syncNotificationOverridesWithShape();
      rebuildNotificationLevels();
    } else if (kind === "callInvites") {
      if (batch.reset) {
        callInviteRows.clear();
        seen.clear();
        changed = true;
      }
      for (const change of batch.changes) {
        changed = true;
        if (change.op === "delete") {
          callInviteRows.delete(change.key);
          seen.delete(change.key);
        } else if (change.row) {
          const invite = normalizeCallInvite(change.row);
          if (invite) {
            callInviteRows.set(invite.id, invite);
            seen.add(invite.id);
          } else {
            callInviteRows.delete(change.key);
            seen.delete(change.key);
          }
        }
      }
      if (prune) {
        for (const id of [...callInviteRows.keys()]) {
          if (!seen.has(id)) {
            callInviteRows.delete(id);
            changed = true;
          }
        }
      }
      rebuildCallInvites();
    }
    if (kind !== "callInvites" && (changed || batch.upToDate)) schedulePersist();
  }

  function spawnShape(
    kind:
      | "channels"
      | "users"
      | "channelUsers"
      | "notifications"
      | "userPinnedChannels"
      | "channelNotificationSettings"
      | "callInvites"
      | "messages",
    url: string,
    params: Record<string, string>,
    signalForStream: AbortSignal,
    channelId?: string,
    generation?: number,
  ) {
    const seen = new Set<string>();
    let pruned = false;
    const stream = new ShapeStream({
      url,
      params,
      headers: headersForShape,
      signal: signalForStream,
      onBatch: (batch) => {
        if (!isCurrent()) return;
        if (kind === "messages") {
          if (generation !== messageGeneration) return;
          if (batch.reset) {
            const preservedRows = [...messageRows.values()].filter(
              (message) => message.pending !== undefined || optimisticIds.has(message.id),
            );
            messageRows.clear();
            optimisticIds.clear();
            for (const message of preservedRows) {
              messageRows.set(message.id, message);
              optimisticIds.add(message.id);
            }
            seen.clear();
            pruned = false;
          }
          let changed = batch.reset;
          let pendingChanged = false;
          for (const change of batch.changes) {
            changed = true;
            if (change.op === "delete") {
              messageRows.delete(change.key);
              optimisticIds.delete(change.key);
              seen.delete(change.key);
              if (pendingSends()[change.key]) {
                removePendingRecord(change.key, false);
                pendingChanged = true;
              }
            } else if (change.row) {
              const message = normalizeMessage(change.row);
              if (message) {
                optimisticIds.delete(message.id);
                messageRows.set(message.id, message);
                seen.add(message.id);
                if (pendingSends()[message.id]) {
                  removePendingRecord(message.id, false);
                  pendingChanged = true;
                }
              }
            }
          }
          if (batch.upToDate && !pruned) {
            for (const id of [...messageRows.keys()]) {
              if (!seen.has(id) && !optimisticIds.has(id)) {
                messageRows.delete(id);
                changed = true;
              }
            }
            pruned = true;
          }
          if (changed) rebuildMessages();
          if (batch.upToDate) {
            messagesUpToDate.set(true);
            recovering.set(false);
            if (channelId && generation !== undefined) {
              maybeMarkRead(channelId, generation);
            }
          }
          if (changed || batch.upToDate || pendingChanged) schedulePersist();
        } else {
          if (batch.reset) {
            seen.clear();
            pruned = false;
          }
          const shouldPrune = batch.upToDate && !pruned;
          applyShapeBatch(kind, batch, seen, shouldPrune, channelId, generation);
          if (batch.upToDate) pruned = true;
          if (kind === "notifications" && (batch.changes.length > 0 || batch.reset)) {
            void refreshReadStates();
          }
        }
      },
      onRecoverableError: () => {
        if (!isCurrent()) return;
        recovering.set(true);
        if (kind === "channelUsers") {
          if (channelUsersUpToDate()) channelUsersVersion += 1;
          channelUsersUpToDate.set(false);
        }
      },
      onFatalError: (failure, message) => {
        if (!isCurrent()) return;
        if (failure === "unauthorized") return;
        notice.set(message);
      },
      onUnauthorized: handleUnauthorized,
    });
    void stream.run();
  }

  function applyEmojiCatalog(
    baseUrl: string,
    emojis: WorkspaceEmoji[],
    shortcodes: Record<string, string>,
    fetchedAt: number,
  ) {
    const map: Record<string, WorkspaceEmoji> = {};
    for (const emoji of emojis) {
      if (emoji.name && emoji.url) map[emoji.name] = emoji;
    }
    const custom = new Set<string>(Object.keys(map));
    for (const emoji of emojis) {
      for (const alias of emoji.aliases) {
        if (!alias) continue;
        custom.add(alias);
        if (!(alias in map)) map[alias] = emoji;
      }
    }
    emojiList = emojis;
    emojiShortcodes = shortcodes;
    emojiCatalogBase = baseUrl;
    emojiCatalogFetchedAt = fetchedAt;
    workspaceEmojiMap.set(map);
    try {
      Zoo.setEmojiCatalog(JSON.stringify(shortcodes), JSON.stringify([...custom]));
    } catch {
      // The parser still resolves built-in shortcodes if the module is unavailable.
    }
    emojiCatalogVersion.update((value) => value + 1);
  }

  function parseEmojiCache(raw: string | null): EmojiCacheData | null {
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const object = parsed as Record<string, unknown>;
      if (object.version !== 1) return null;
      const baseUrl = asString(object.baseUrl);
      if (!baseUrl) return null;
      const emojis: WorkspaceEmoji[] = [];
      if (Array.isArray(object.emojis)) {
        for (const entry of object.emojis) {
          const emoji = normalizeWorkspaceEmoji(entry);
          if (emoji && safeEmojiUrl(emoji.url)) emojis.push(emoji);
        }
      }
      const shortcodes: Record<string, string> = {};
      if (
        object.shortcodes &&
        typeof object.shortcodes === "object" &&
        !Array.isArray(object.shortcodes)
      ) {
        for (const [key, value] of Object.entries(
          object.shortcodes as Record<string, unknown>,
        )) {
          if (typeof value === "string" && value !== "") shortcodes[key] = value;
        }
      }
      return {
        version: 1,
        baseUrl,
        emojis,
        shortcodes,
        fetchedAt: typeof object.fetchedAt === "number" ? object.fetchedAt : 0,
      };
    } catch {
      return null;
    }
  }

  function safeEmojiUrl(url: string): string | null {
    if (url.startsWith("/") && !url.startsWith("//")) return url;
    return isSecureTransport(url) ? url : null;
  }

  function parseManagedEmojis(raw: unknown): WorkspaceEmoji[] | null {
    if (!Array.isArray(raw)) return null;
    const parsed: WorkspaceEmoji[] = [];
    for (const entry of raw) {
      const emoji = normalizeWorkspaceEmoji(entry);
      if (emoji && safeEmojiUrl(emoji.url)) parsed.push(emoji);
    }
    return parsed;
  }

  function applyManagedEmojiCatalog(emojis: WorkspaceEmoji[]) {
    const current = auth();
    if (!current) return;
    const base = trimBaseUrl(current.apiBaseUrl);
    const fetchedAt = Date.now();
    applyEmojiCatalog(base, emojis, emojiShortcodes, fetchedAt);
    const cache: EmojiCacheData = {
      version: 1,
      baseUrl: base,
      emojis,
      shortcodes: emojiShortcodes,
      fetchedAt,
    };
    void Storage.setItem(EMOJI_CACHE_KEY, JSON.stringify(cache)).catch(() => {});
  }

  function emojiOperationError(error: unknown) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      status: error instanceof ApiError ? error.status : undefined,
    };
  }

  function applyEmojiAccounts(base: string, accounts: AuthZAccount[], fetchedAt: number) {
    emojiAccountsBase = base;
    emojiAccountsFetchedAt = fetchedAt;
    try {
      Zoo.setAccountProfiles(JSON.stringify(accounts));
    } catch {
      // The parser keeps its previous directory if the native module is unavailable.
    }
    emojiAccountsVersion.update((value) => value + 1);
  }

  function clearEmojiAccounts() {
    emojiAccountsGeneration += 1;
    emojiAccountsLoading = null;
    emojiAccountsBase = null;
    emojiAccountsFetchedAt = 0;
    if (emojiAccountsTimer !== null) {
      clearInterval(emojiAccountsTimer);
      emojiAccountsTimer = null;
    }
    try {
      Zoo.setAccountProfiles("[]");
    } catch {
      // Ignore an unavailable native module.
    }
    emojiAccountsVersion.update((value) => value + 1);
  }

  async function loadEmojiAccounts(baseUrl: string) {
    if (disposed) return;
    const base = trimBaseUrl(baseUrl);
    if (
      emojiAccountsBase === base &&
      emojiAccountsFetchedAt > 0 &&
      Date.now() - emojiAccountsFetchedAt < EMOJI_ACCOUNTS_TTL
    ) {
      return;
    }
    if (emojiAccountsLoading && emojiAccountsBase === base) { return emojiAccountsLoading; }
    if (emojiAccountsBase !== base) {
      emojiAccountsBase = base;
      emojiAccountsFetchedAt = 0;
      try {
        Zoo.setAccountProfiles("[]");
      } catch {
        // Ignore an unavailable native module.
      }
      emojiAccountsVersion.update((value) => value + 1);
    }
    const generation = ++emojiAccountsGeneration;
    const task = (async () => {
      let accounts: AuthZAccount[] = [];
      try {
        const response = await apiFetch("/api/emoji-accounts");
        const raw: unknown = await response.json();
        const object = parseJsonObject(raw);
        if (object && Array.isArray(object.accounts)) {
          for (const entry of object.accounts) {
            const account = normalizeAuthZAccount(entry);
            if (account) accounts.push(account);
          }
        }
      } catch {
        accounts = [];
      }
      if (!isCurrent() || generation !== emojiAccountsGeneration) return;
      const currentBase = auth()?.apiBaseUrl;
      if (!currentBase || trimBaseUrl(currentBase) !== base) return;
      applyEmojiAccounts(base, accounts, Date.now());
    })();
    emojiAccountsLoading = task;
    try {
      await task;
    } finally {
      if (emojiAccountsLoading === task) emojiAccountsLoading = null;
    }
  }

  function startEmojiAccountsRefresh(baseUrl: string) {
    if (emojiAccountsTimer === null) {
      emojiAccountsTimer = setInterval(() => {
        const current = auth();
        if (current) void loadEmojiAccounts(trimBaseUrl(current.apiBaseUrl));
      }, EMOJI_ACCOUNTS_TTL);
    }
    void loadEmojiAccounts(baseUrl);
  }

  async function loadEmojiCatalogs(baseUrl: string) {
    if (disposed) return;
    const base = trimBaseUrl(baseUrl);
    if (emojiCatalogLoading) return emojiCatalogLoading;
    if (
      emojiCatalogBase === base &&
      emojiCatalogFetchedAt > 0 &&
      Date.now() - emojiCatalogFetchedAt < EMOJI_CACHE_TTL
    ) {
      return;
    }
    const task = (async () => {
      try {
        let cached: EmojiCacheData | null = null;
        try {
          cached = parseEmojiCache(await Storage.getItem(EMOJI_CACHE_KEY));
        } catch {
          // Ignore unreadable caches.
        }
        if (!isCurrent()) return;
        if (cached && cached.baseUrl === base) {
          if (emojiCatalogBase !== base) {
            applyEmojiCatalog(base, cached.emojis, cached.shortcodes, cached.fetchedAt);
          }
          if (Date.now() - cached.fetchedAt < EMOJI_CACHE_TTL) return;
        }
        if (emojiCatalogBase !== base) {
          applyEmojiCatalog(base, [], {}, 0);
        }
        const [emojisRaw, shortcodesRaw] = await Promise.all([
          apiFetch("/api/emojis")
            .then((response) => response.json())
            .catch(() => null),
          apiFetch("/api/emoji-shortcodes")
            .then((response) => response.json())
            .catch(() => null),
        ]);
        if (!isCurrent()) return;
        const currentBase = auth()?.apiBaseUrl;
        if (!currentBase || trimBaseUrl(currentBase) !== base) return;
        let updated = false;
        let nextList = emojiList;
        if (Array.isArray(emojisRaw)) {
          const parsed: WorkspaceEmoji[] = [];
          for (const entry of emojisRaw) {
            const emoji = normalizeWorkspaceEmoji(entry);
            if (emoji && safeEmojiUrl(emoji.url)) parsed.push(emoji);
          }
          nextList = parsed;
          updated = true;
        }
        let nextShortcodes = emojiShortcodes;
        if (
          shortcodesRaw &&
          typeof shortcodesRaw === "object" &&
          !Array.isArray(shortcodesRaw)
        ) {
          const object = shortcodesRaw as Record<string, unknown>;
          const source =
            object.shortcodes &&
            typeof object.shortcodes === "object" &&
            !Array.isArray(object.shortcodes)
              ? (object.shortcodes as Record<string, unknown>)
              : object;
          const parsed: Record<string, string> = {};
          for (const [key, value] of Object.entries(source)) {
            if (typeof value === "string" && value !== "") parsed[key] = value;
          }
          if (Object.keys(parsed).length > 0) {
            nextShortcodes = parsed;
            updated = true;
          }
        }
        if (!updated) return;
        const fetchedAt = Date.now();
        applyEmojiCatalog(base, nextList, nextShortcodes, fetchedAt);
        const cache: EmojiCacheData = {
          version: 1,
          baseUrl: base,
          emojis: nextList,
          shortcodes: nextShortcodes,
          fetchedAt,
        };
        try {
          await Storage.setItem(EMOJI_CACHE_KEY, JSON.stringify(cache));
        } catch {
          // The cache is best-effort.
        }
      } catch {
        // Offline or a transient failure: keep the last catalog.
      }
    })();
    emojiCatalogLoading = task;
    try {
      await task;
    } finally {
      if (emojiCatalogLoading === task) emojiCatalogLoading = null;
    }
  }

  async function readPreviewEndpoint(base: string, path: string): Promise<string> {
    try {
      const response = await fetch(`${base}${path}`, {
        headers: { Accept: "text/plain" },
      });
      if (!response.ok) return "";
      const text = (await response.text()).trim();
      if (!text || text.length > 4096) return "";
      const target = new URL(text, base);
      if (
        !isSecureTransport(target.href) ||
        target.username ||
        target.password ||
        target.search ||
        target.hash
      ) {
        return "";
      }
      return target.href;
    } catch {
      return "";
    }
  }

  async function loadPreviewEndpoints(
    base: string,
  ): Promise<{ summaly: string; media: string } | null> {
    if (previewEndpointsBase !== base) {
      previewEndpointsBase = base;
      previewEndpointsPromise = null;
      previewEndpointsFailedAt = 0;
      previewCache.clear();
      previewRequests.clear();
    }
    if (previewEndpointsPromise) return previewEndpointsPromise;
    if (previewEndpointsFailedAt > 0 && Date.now() - previewEndpointsFailedAt < 2000) {
      return null;
    }
    const task = (async () => {
      const [summaly, media] = await Promise.all([
        readPreviewEndpoint(base, "/summaly-endpoint"),
        readPreviewEndpoint(base, "/media-proxy-endpoint"),
      ]);
      if (!summaly) {
        previewEndpointsFailedAt = Date.now();
        return null;
      }
      previewEndpointsFailedAt = 0;
      return { summaly, media };
    })();
    previewEndpointsPromise = task.then((result) => {
      if (!result) previewEndpointsPromise = null;
      return result;
    });
    return previewEndpointsPromise;
  }

  function proxyLinkImage(media: string, raw: string | null): string | null {
    if (!media || !raw) return null;
    try {
      const source = new URL(raw);
      if (!/^https?:$/.test(source.protocol) || source.username || source.password) return null;
      const proxy = new URL(media);
      if (
        !isSecureTransport(proxy.href) ||
        proxy.username ||
        proxy.password
      ) {
        return null;
      }
      proxy.searchParams.set("url", source.href);
      proxy.searchParams.delete("preview");
      proxy.searchParams.delete("static");
      return proxy.href;
    } catch {
      return null;
    }
  }

  function schedulePreviewSlot<T>(task: () => Promise<T | null>): Promise<T | null> {
    return new Promise((resolve) => {
      const run = async () => {
        activePreviewFetches += 1;
        try {
          resolve(await task());
        } catch {
          resolve(null);
        } finally {
          activePreviewFetches -= 1;
          const next = previewQueue.shift();
          if (next) next();
        }
      };
      if (activePreviewFetches < 4) {
        void run();
      } else {
        previewQueue.push(() => void run());
      }
    });
  }

  async function fetchPreviewData(
    href: string,
    endpoints: { summaly: string; media: string },
  ): Promise<LinkPreviewData | null> {
    try {
      const target = new URL(endpoints.summaly);
      target.searchParams.set("url", href);
      const response = await fetch(target.href, {
        headers: { Accept: "application/json" },
      });
      if (!response.ok) return null;
      const text = await response.text();
      if (text.length > 65_536) return null;
      const raw: unknown = JSON.parse(text);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
      const object = raw as Record<string, unknown>;
      let host = "";
      try {
        host = new URL(href).hostname;
      } catch {
        // Keep an empty host.
      }
      const title = (
        typeof object.title === "string" && object.title.trim()
          ? object.title.trim()
          : host
      ).slice(0, 300);
      const description =
        typeof object.description === "string" ? object.description.slice(0, 1000) : "";
      const siteName = (
        typeof object.sitename === "string" && object.sitename.trim()
          ? object.sitename.trim()
          : host
      ).slice(0, 300);
      return {
        url: href,
        title,
        description,
        siteName,
        imageSrc: proxyLinkImage(
          endpoints.media,
          typeof object.thumbnail === "string" ? object.thumbnail : null,
        ),
        iconSrc: proxyLinkImage(
          endpoints.media,
          typeof object.icon === "string" ? object.icon : null,
        ),
      };
    } catch {
      return null;
    }
  }

  async function fetchLinkPreview(url: string): Promise<LinkPreviewData | null> {
    let href: string;
    try {
      const parsed = new URL(url);
      if (
        !/^https?:$/.test(parsed.protocol) ||
        parsed.username ||
        parsed.password ||
        parsed.href.length > 4096
      ) {
        return null;
      }
      href = parsed.href;
    } catch {
      return null;
    }
    const current = auth();
    if (!current) return null;
    const base = trimBaseUrl(current.apiBaseUrl);
    if (previewEndpointsBase !== null && previewEndpointsBase !== base) {
      previewCache.clear();
      previewRequests.clear();
      previewEndpointsPromise = null;
      previewEndpointsBase = null;
    }
    const cached = previewCache.get(href);
    if (cached) return cached;
    const pending = previewRequests.get(href);
    if (pending) return pending;
    const request = (async () => {
      const endpoints = await loadPreviewEndpoints(base);
      if (!endpoints) return null;
      const data = await schedulePreviewSlot(() => fetchPreviewData(href, endpoints));
      if (data) {
        previewCache.set(href, data);
        if (previewCache.size > 256) {
          const oldest = previewCache.keys().next().value;
          if (oldest !== undefined) previewCache.delete(oldest);
        }
      }
      return data;
    })().finally(() => {
      previewRequests.delete(href);
    });
    previewRequests.set(href, request);
    return request;
  }

  function startToDeviceShape(baseUrl: string, manager: E2eeManager, seq: number) {
    if (e2eeAbort) e2eeAbort.abort();
    const abort = new AbortController();
    e2eeAbort = abort;
    toDeviceRows = new Map();
    const stream = new ShapeStream({
      url: `${baseUrl}/api/shapes/e2ee_to_device`,
      params: { device_id: manager.deviceId },
      headers: headersForShape,
      signal: abort.signal,
      onBatch: (batch) => {
        if (seq !== e2eeStartSeq || !isCurrent()) return;
        if (batch.reset) toDeviceRows.clear();
        for (const change of batch.changes) {
          if (change.op === "delete") {
            toDeviceRows.delete(change.key);
          } else if (change.row) {
            toDeviceRows.set(change.key, change.row);
          }
        }
        if (toDeviceRows.size > 0) void runToDevice(seq);
      },
      onRecoverableError: (message) => {
        if (seq === e2eeStartSeq && isCurrent()) e2eeError.set(message);
      },
      onFatalError: (failure, message) => {
        if (seq !== e2eeStartSeq || !isCurrent() || failure === "unauthorized") return;
        e2eeError.set(message);
      },
      onUnauthorized: handleUnauthorized,
    });
    void stream.run();
  }

  async function runToDevice(seq: number) {
    const manager = e2eeManager;
    if (!manager || seq !== e2eeStartSeq || !isCurrent()) return;
    if (toDeviceBusy) {
      toDeviceAgain = true;
      return;
    }
    toDeviceBusy = true;
    try {
      while (
        toDeviceRows.size > 0 &&
        e2eeManager === manager &&
        seq === e2eeStartSeq &&
        !disposed
      ) {
        const rows = [...toDeviceRows.entries()].map(([key, row]) => ({
          ...row,
          id: asString(row.id) ?? key,
        }));
        const result = await manager.processToDeviceRows(rows);
        if (seq !== e2eeStartSeq || !isCurrent()) return;
        for (const id of result.processed) {
          toDeviceRows.delete(id);
          for (const [key, row] of [...toDeviceRows.entries()]) {
            if (asString(row.id) === id) toDeviceRows.delete(key);
          }
        }
        if (result.roomKeys > 0) decryptVisibleMessages();
        if (result.processed.length === 0) break;
      }
      if (seq === e2eeStartSeq) e2eeError.set(null);
    } catch (error) {
      if (seq === e2eeStartSeq && isCurrent()) {
        e2eeError.set(error instanceof Error ? error.message : String(error));
        if (toDeviceRetryTimer !== null) clearTimeout(toDeviceRetryTimer);
        toDeviceRetryTimer = setTimeout(() => {
          toDeviceRetryTimer = null;
          if (seq === e2eeStartSeq && isCurrent() && e2eeManager === manager) {
            void runToDevice(seq);
          }
        }, 5000);
      }
    } finally {
      toDeviceBusy = false;
      if (toDeviceAgain) {
        toDeviceAgain = false;
        if (seq === e2eeStartSeq) void runToDevice(seq);
      }
    }
  }

  async function deleteE2eeDevice(deviceId: string): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      await apiFetch(`/api/e2ee/devices/${encodeURIComponent(deviceId)}`, {
        method: "DELETE",
        signal: controller.signal,
      });
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return true;
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async function retryPendingE2eeDeletions(baseUrl: string, userId: string) {
    const list = await loadPendingE2eeDeletions();
    if (list.length === 0) return;
    const remaining: PendingE2eeDeletion[] = [];
    let changed = false;
    for (const item of list) {
      if (item.baseUrl === baseUrl && item.userId === userId) {
        if (await deleteE2eeDevice(item.deviceId)) changed = true;
        else remaining.push(item);
      } else {
        remaining.push(item);
      }
    }
    if (changed) await savePendingE2eeDeletions(remaining);
  }

  async function performReauth(): Promise<string | null> {
    const current = auth();
    if (!current) throw new Error("Not signed in");
    if (current.mode === "dev") return null;
    let ep = discovery;
    if (!ep || discoveryIssuer !== current.issuer) {
      ep = await fetchDiscovery(current.issuer);
      discovery = ep;
      discoveryIssuer = current.issuer;
    }
    return await reauthenticate(current, ep);
  }

  async function startE2ee() {
    const current = auth();
    const currentMe = me();
    const seq = ++e2eeStartSeq;
    e2eeManager = null;
    sasReauths.clear();
    sasEntries.set([]);
    if (sasExpireTimer !== null) {
      clearInterval(sasExpireTimer);
      sasExpireTimer = null;
    }
    if (e2eeAbort) {
      e2eeAbort.abort();
      e2eeAbort = null;
    }
    if (!current || !currentMe || !isCurrent()) return;
    const userId = currentMe.id;
    if (!isE2eeUserId(userId)) {
      e2eeStatus.set("unavailable");
      e2eeError.set(null);
      e2eeDeviceId.set(null);
      decryptedMessages.set({});
      return;
    }
    const base = trimBaseUrl(current.apiBaseUrl);
    void retryPendingE2eeDeletions(base, userId);
    e2eeStatus.set("loading");
    e2eeError.set(null);
    e2eeUserId = userId;
    try {
      const manager = await E2eeManager.open(
        {
          api: apiFetch,
          baseUrl: () => trimBaseUrl(auth()?.apiBaseUrl ?? ""),
          userId: () => userId,
          displayName: "Zoo NSH",
          reauth: performReauth,
          onBackupImported: () => {
            if (isCurrent() && seq === e2eeStartSeq) decryptVisibleMessages();
          },
          onSasChanged: () => {
            if (isCurrent() && seq === e2eeStartSeq) void refreshSas();
          },
        },
        base,
      );
      if (seq !== e2eeStartSeq || !isCurrent()) return;
      e2eeManager = manager;
      e2eeDeviceId.set(manager.deviceId);
      void refreshRevocationStatus();
      try {
        const stored = JSON.parse(manager.store.encryptedChannels());
        if (Array.isArray(stored)) {
          for (const id of stored) {
            if (typeof id === "string" && id !== "") {
              rememberedEncryptedChannels.add(id);
            }
          }
        }
      } catch {
        // Ignore a malformed remembered-channel list.
      }
      syncRememberedEncryptedChannels();
      try {
        await manager.start();
      } catch (error) {
        if (seq !== e2eeStartSeq || !isCurrent()) return;
        e2eeError.set(e2eeErrorMessage(error).message);
        if (!manager.store.isRegistered()) {
          e2eeStatus.set("error");
          decryptVisibleMessages();
          return;
        }
      }
      if (seq !== e2eeStartSeq || !isCurrent()) return;
      const status = await manager.checkStatus();
      if (seq !== e2eeStartSeq || !isCurrent()) return;
      e2eeStatus.set(status);
      if (manager.store.isRegistered()) startToDeviceShape(base, manager, seq);
      decryptVisibleMessages();
      void refreshSas();
      if (status === "unlocked") manager.requestBackupSync();
    } catch (error) {
      if (seq !== e2eeStartSeq || !isCurrent()) return;
      e2eeStatus.set("error");
      e2eeError.set(e2eeErrorMessage(error).message);
    }
  }

  async function refreshRevocationStatus() {
    const manager = e2eeManager;
    if (!manager) {
      e2eeRevocationStatus.set(null);
      e2eeRevocationIntent.set(null);
      return;
    }
    try {
      const [status, intent] = await Promise.all([
        manager.revocationStatus(),
        loadRevocationIntent(manager),
      ]);
      if (e2eeManager !== manager) return;
      e2eeRevocationStatus.set(status);
      e2eeRevocationIntent.set(intent);
    } catch {
      // A corrupt or unavailable revocation record is surfaced when the user opens devices.
    }
  }

  async function refreshEncryptionStatus() {
    const manager = e2eeManager;
    const current = auth();
    const currentMe = me();
    if (!manager || !current || !currentMe || !isCurrent()) {
      await startE2ee();
      return;
    }
    const seq = e2eeStartSeq;
    try {
      await manager.start();
      if (seq !== e2eeStartSeq || !isCurrent() || e2eeManager !== manager) return;
      e2eeError.set(null);
      if (!e2eeAbort) {
        startToDeviceShape(trimBaseUrl(current.apiBaseUrl), manager, seq);
      }
      const status = await manager.checkStatus();
      if (seq !== e2eeStartSeq || !isCurrent() || e2eeManager !== manager) return;
      e2eeStatus.set(status);
      void refreshRevocationStatus();
      decryptVisibleMessages();
      if (status === "unlocked") manager.requestBackupSync();
    } catch (error) {
      if (seq !== e2eeStartSeq || !isCurrent() || e2eeManager !== manager) return;
      e2eeStatus.set("error");
      e2eeError.set(e2eeErrorMessage(error).message);
    }
  }

  function updateSasExpireTimer() {
    const active = sasEntries().some(
      (entry) => entry.view.phase !== "done" && entry.view.phase !== "cancelled",
    );
    if (active && sasExpireTimer === null) {
      sasExpireTimer = setInterval(() => {
        void expireSas();
      }, 5000);
    } else if (!active && sasExpireTimer !== null) {
      clearInterval(sasExpireTimer);
      sasExpireTimer = null;
    }
  }

  function patchSasEntry(
    transactionId: string,
    patch: Partial<Omit<SasEntry, "view">>,
  ): void {
    const current = sasEntries();
    let changed = false;
    const next = current.map((entry) => {
      if (entry.view.transaction_id !== transactionId) return entry;
      changed = true;
      return { ...entry, ...patch };
    });
    if (changed) {
      sasEntries.set(next);
      updateSasExpireTimer();
    }
  }

  function upsertSasView(view: SasView): void {
    const current = sasEntries();
    const index = current.findIndex(
      (entry) => entry.view.transaction_id === view.transaction_id,
    );
    if (index >= 0) {
      const next = current.slice();
      next[index] = { ...current[index], view };
      sasEntries.set(next);
    } else {
      sasEntries.set(
        [
          ...current,
          { view, busy: false, save: "idle" as SasSaveState, error: null },
        ].sort((a, b) => a.view.started_at - b.view.started_at),
      );
    }
    updateSasExpireTimer();
  }

  function applySasUpdate(update: SasUpdate): void {
    upsertSasView(update.view);
    if (update.view.phase === "done") void saveSas(update.view.transaction_id);
  }

  function sasErrorMessage(error: unknown): { message: string; code: SasErrorCode } {
    const object =
      error && typeof error === "object"
        ? (error as { code?: unknown; message?: unknown; name?: unknown })
        : {};
    const code = asString(object.code) ?? undefined;
    if (code === "SasNeedsUnlock" || code === "needs_unlock") {
      return {
        message: t("e2ee.sas.needsUnlock", { section: t("settings.security") }),
        code: "needsUnlock",
      };
    }
    if (code === "sendFailed") {
      return { message: t("e2ee.sas.sendFailed"), code: "sendFailed" };
    }
    if (error instanceof Error && error.name === "BrowserAuthError") {
      return { message: error.message, code: "failed" };
    }
    return { message: t("e2ee.sas.failed"), code: "failed" };
  }

  async function refreshSas(): Promise<void> {
    const manager = e2eeManager;
    if (!manager) {
      sasEntries.set([]);
      return;
    }
    try {
      const views = await manager.sasList();
      if (e2eeManager !== manager || !isCurrent()) return;
      const previous = new Map(sasEntries().map((entry) => [entry.view.transaction_id, entry]));
      const next: SasEntry[] = views
        .map((view) => {
          const prev = previous.get(view.transaction_id);
          return {
            view,
            busy: prev?.busy ?? false,
            save: prev?.save ?? "idle",
            error: prev?.error ?? null,
          };
        })
        .sort((a, b) => a.view.started_at - b.view.started_at);
      sasEntries.set(next);
      updateSasExpireTimer();
      for (const entry of next) {
        if (entry.view.phase === "done" && entry.save === "idle") {
          void saveSas(entry.view.transaction_id);
        }
      }
    } catch {
      // 一時的に読めなくても、次の変化で読み直す。
    }
  }

  async function saveSas(transactionId: string): Promise<void> {
    const entry = sasEntries().find((item) => item.view.transaction_id === transactionId);
    if (
      !entry ||
      entry.view.phase !== "done" ||
      entry.save === "saving" ||
      entry.save === "saved"
    ) {
      return;
    }
    const tokenPromise = sasReauths.get(transactionId);
    if (!tokenPromise) {
      if (entry.save === "idle") patchSasEntry(transactionId, { save: "login" });
      return;
    }
    patchSasEntry(transactionId, { save: "saving", error: null });
    try {
      const token = await tokenPromise;
      const manager = e2eeManager;
      if (!manager) throw new Error("not ready");
      const keysQuery = await manager.queryKeys([entry.view.their_user_id]);
      const masterKeys = parseJsonObject(keysQuery.master_keys);
      const masterKey = parseJsonObject(masterKeys?.[entry.view.their_user_id]);
      if (!masterKey) throw new Error("No master key");
      await manager.sasSign(transactionId, masterKey, token);
      sasReauths.delete(transactionId);
      patchSasEntry(transactionId, { save: "saved", error: null });
    } catch (error) {
      sasReauths.delete(transactionId);
      const code =
        error && typeof error === "object"
          ? asString((error as { code?: unknown }).code)
          : null;
      const name = error instanceof Error ? error.name : "";
      if (code === "E2EE_REAUTH_REQUIRED" || name === "BrowserAuthError") {
        patchSasEntry(transactionId, { save: "reauth" });
      } else {
        patchSasEntry(transactionId, { save: "failed" });
      }
    }
  }

  function startSasReauth(transactionId: string): void {
    const promise = performReauth();
    promise.catch(() => undefined);
    sasReauths.set(transactionId, promise);
  }

  async function performSasAction(
    transactionId: string,
    action: (manager: E2eeManager) => Promise<SasUpdate>,
  ): Promise<SendResult & { code?: string }> {
    const manager = e2eeManager;
    if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
    const entry = sasEntries().find((item) => item.view.transaction_id === transactionId);
    if (!entry) return { ok: false, error: t("e2ee.sas.failed") };
    if (entry.busy) return { ok: false, error: "" };
    patchSasEntry(transactionId, { busy: true, error: null });
    try {
      const update = await action(manager);
      patchSasEntry(transactionId, { busy: false });
      applySasUpdate(update);
      return { ok: true };
    } catch (error) {
      const failure = sasErrorMessage(error);
      patchSasEntry(transactionId, { busy: false, error: failure.code });
      return { ok: false, error: failure.message, code: failure.code };
    }
  }

  async function expireSas(): Promise<void> {
    const manager = e2eeManager;
    if (!manager) return;
    try {
      const updates = await manager.sasExpire();
      if (e2eeManager !== manager || !isCurrent()) return;
      for (const update of updates) applySasUpdate(update);
      if (updates.length > 0) await refreshSas();
    } catch {
      // 次の確認でやり直す。
    }
  }

  function startGlobalShapes(baseUrl: string) {
    const abort = new AbortController();
    shapesAbort = abort;
    channelsUpToDate.set(false);
    channelUsersUpToDate.set(false);
    channelUsersVersion += 1;
    startNotificationWatch();
    void loadEmojiCatalogs(baseUrl);
    startEmojiAccountsRefresh(baseUrl);
    spawnShape("channels", `${baseUrl}/api/shapes/channels`, {}, abort.signal);
    spawnShape("users", `${baseUrl}/api/shapes/users`, {}, abort.signal);
    spawnShape("channelUsers", `${baseUrl}/api/shapes/channel_users`, {}, abort.signal);
    spawnShape(
      "notifications",
      `${baseUrl}/api/shapes/notifications`,
      { include_in_app_only: "true" },
      abort.signal,
    );
    spawnShape(
      "userPinnedChannels",
      `${baseUrl}/api/shapes/user_pinned_channels`,
      {},
      abort.signal,
    );
    spawnShape(
      "channelNotificationSettings",
      `${baseUrl}/api/shapes/channel_notification_settings`,
      {},
      abort.signal,
    );
    spawnShape(
      "callInvites",
      `${baseUrl}/api/shapes/call_invites`,
      {},
      abort.signal,
    );
  }

  async function refreshReadStates() {
    if (!isCurrent() || !auth() || !me()) return;
    try {
      const response = await apiFetch("/api/channel-read-states?details=1");
      const raw: unknown = await response.json();
      if (!Array.isArray(raw) || !isCurrent()) return;
      const next: Record<string, ReadState> = {};
      for (const entry of raw) {
        const state = normalizeReadState(entry);
        if (state) next[state.channel_id] = state;
      }
      readStateRows = next;
      readStates.set({ ...readStateRows });
      schedulePersist();
    } catch {
      // Offline: keep the cached unread state.
    }
  }

  async function refreshThemeTopics(): Promise<void> {
    if (!isCurrent() || !auth() || !me()) return;
    try {
      const response = await apiFetch("/api/workspace/theme-topics");
      const topics = normalizeThemeTopics(await response.json());
      if (!topics || !isCurrent()) return;
      themeTopics.set(topics);
      schedulePersist();
    } catch {
      // Offline: keep the cached theme topics.
    }
  }

  function maybeMarkRead(channelId: string, generation: number) {
    if (markReadGeneration === generation) return;
    const current = auth();
    const currentMe = me();
    if (!current || !currentMe) return;
    const latest = [...messageRows.values()]
      .filter(
        (message) =>
          message.channel_id === channelId &&
          !message.deleted_at &&
          !message.parent_id &&
          message.pending === undefined,
      )
      .sort((a, b) => messageOrder(b) - messageOrder(a))[0];
    if (!latest) return;
    if (memberships()[`${channelId}:${currentMe.id}`] !== true) return;
    markReadGeneration = generation;
    void apiFetch(`/api/channels/${encodeURIComponent(channelId)}/read-state`, {
      method: "POST",
      body: JSON.stringify({ message_id: latest.id }),
    }).catch(() => {
      // Read-state updates are best-effort.
    });
  }

  function clearLinkedLoadingForChannel(channelId: string) {
    const prefix = `${channelId}\u0000`;
    for (const key of [...linkedLoadingSince.keys()]) {
      if (key.startsWith(prefix)) clearLinkedLoading(key);
    }
  }

  function selectChannelInternal(channelId: string | null) {
    nativePushController.setOpenThread(channelId);
    if (activeChannelId() === channelId) return;
    const previous = activeChannelId();
    if (previous) clearLinkedLoadingForChannel(previous);
    // 開いたチャンネルは通常の messages Shape が行を持つ。リンク用の別購読と取得結果は閉じる。
    if (channelId) forgetLinkedChannel(channelId);
    captureActiveMessages();
    messageGeneration += 1;
    markReadGeneration = messageGeneration;
    if (messageAbort) {
      messageAbort.abort();
      messageAbort = null;
    }
    messageRows.clear();
    optimisticIds.clear();
    messages.set([]);
    threadRootId.set(null);
    threadRoot.set(null);
    threadReplies.set([]);
    messagesUpToDate.set(false);
    activeChannelId.set(channelId);
    if (channelId) {
      loadMessagesFromCache(channelId);
      syncPendingRows();
      if (
        !confirmingPendingSends &&
        Object.values(pendingSends()).some((pending) => pending.channel_id === channelId)
      ) {
        void confirmPendingSends();
      }
    }
    if (!channelId) {
      schedulePersist();
      return;
    }
    const current = auth();
    if (!current) {
      schedulePersist();
      return;
    }
    const generation = messageGeneration;
    const abort = new AbortController();
    messageAbort = abort;
    markReadGeneration = generation - 1;
    spawnShape(
      "messages",
      `${trimBaseUrl(current.apiBaseUrl)}/api/shapes/messages`,
      { channel_id: channelId },
      abort.signal,
      channelId,
      generation,
    );
    schedulePersist();
  }

  async function verifyCachedMe(next: StoredAuth) {
    try {
      const response = await apiFetch("/api/users/me");
      const raw: unknown = await response.json();
      const row: Row =
        raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Row) : {};
      const user = normalizeUser(row);
      if (!user) throw new Error("Server returned an invalid user");
      if (!isCurrent()) return;
      if (cacheUserId && user.id !== cacheUserId) {
        stopSubscriptions();
        clearCachedState(true);
        await connectWithAuth(next);
        return;
      }
      me.set(user);
      userRows.set(user.id, user);
      const record: Record<string, User> = {};
      for (const [id, value] of userRows) record[id] = value;
      users.set(record);
      recovering.set(false);
      syncNativePushAccount();
      void refreshReadStates();
      void refreshThemeTopics();
      schedulePersist();
    } catch {
      // Offline or a transient failure: keep showing the cached data while the
      // shape streams keep retrying in the background.
      if (isCurrent() && auth() && phase() === "ready") recovering.set(true);
    }
  }

  async function connectWithAuth(next: StoredAuth) {
    if (!isCurrent()) return;
    cancelPendingLogin();
    sipController.disconnect();
    void callController.leave();
    stopSubscriptions();
    clearCachedState(true);
    auth.set(next);
    phase.set("connecting");
    notice.set(null);
    try {
      const response = await apiFetch("/api/users/me");
      const raw: unknown = await response.json();
      const row: Row =
        raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Row) : {};
      const user = normalizeUser(row);
      if (!user) throw new Error("Server returned an invalid user");
      if (!isCurrent()) return;
      me.set(user);
      cacheUserId = user.id;
      userRows.set(user.id, user);
      const record: Record<string, User> = {};
      for (const [id, value] of userRows) record[id] = value;
      users.set(record);
      phase.set("ready");
      syncNativePushAccount();
      startGlobalShapes(trimBaseUrl(next.apiBaseUrl));
      void startE2ee();
      void refreshReadStates();
      void refreshThemeTopics();
      schedulePersist();
      flushPendingNotificationPress();
    } catch (error) {
      if (!isCurrent()) return;
      if (auth()) {
        const message = error instanceof Error ? error.message : String(error);
        phase.set("failed");
        notice.set(message);
      }
    }
  }

  async function startOidcAuthorizationFlow(settings: OidcSettings) {
    const abort = new AbortController();
    loginAbort = abort;
    deviceFlow.set(null);
    browserLoginUrl.set(null);
    loginBusy.set(true);
    notice.set(null);
    try {
      discovery = await fetchDiscovery(settings.issuer);
      discoveryIssuer = settings.issuer;
      if (abort.signal.aborted || !isCurrent()) return;
      const redirectUri = settings.reauthRedirectUri?.trim() || defaultAuthRedirectUri();
      const request = await createAuthorizationRequest(
        settings,
        discovery,
        redirectUri,
        "login",
      );
      if (abort.signal.aborted || !isCurrent()) return;
      browserLoginUrl.set(request.url);
      const code = await waitForAuthorizationCode(request, { signal: abort.signal });
      if (abort.signal.aborted || !isCurrent()) return;
      const exchanged = await exchangeAuthorizationCode(settings, discovery, request, code);
      if (abort.signal.aborted || !isCurrent()) return;
      const stored: OidcStoredAuth = {
        mode: "oidc",
        ...settings,
        tokens: exchanged.tokens,
      };
      if (loginAbort === abort) loginAbort = null;
      browserLoginUrl.set(null);
      loginBusy.set(false);
      await saveAuth(stored);
      await savePrefs();
      await connectWithAuth(stored);
    } catch (error) {
      if (!isCurrent() || abort.signal.aborted) return;
      deviceFlow.set(null);
      browserLoginUrl.set(null);
      loginBusy.set(false);
      if (loginAbort === abort) loginAbort = null;
      const message = loginErrorMessage(error);
      if (message !== null) notice.set(message);
    }
  }

  async function startOidcDeviceFlow(settings: OidcSettings) {
    const abort = new AbortController();
    loginAbort = abort;
    deviceFlow.set(null);
    browserLoginUrl.set(null);
    loginBusy.set(true);
    notice.set(null);
    try {
      discovery = await fetchDiscovery(settings.issuer);
      discoveryIssuer = settings.issuer;
      if (abort.signal.aborted || !isCurrent()) return;
      const authorization: DeviceAuthorization = await startDeviceAuthorization(
        settings,
        discovery,
      );
      if (abort.signal.aborted || !isCurrent()) return;
      deviceFlow.set({
        userCode: authorization.userCode,
        verificationUri: authorization.verificationUri,
        verificationUriComplete: authorization.verificationUriComplete,
      });
      const deadline = Date.now() + authorization.expiresIn * 1000;
      let interval = Math.max(0, authorization.interval) * 1000;
      while (!abort.signal.aborted && isCurrent()) {
        await sleep(interval, abort.signal);
        if (abort.signal.aborted || !isCurrent()) return;
        if (Date.now() >= deadline) {
          throw new Error("EXPIRED");
        }
        const form = new URLSearchParams();
        form.set("grant_type", "urn:ietf:params:oauth:grant-type:device_code");
        form.set("device_code", authorization.deviceCode);
        let result;
        try {
          result = await tokenRequest(discovery, settings, form);
        } catch (error) {
          // Transient network errors should not end a pending authorization.
          if (abort.signal.aborted || !isCurrent()) return;
          if (Date.now() >= deadline) throw error;
          continue;
        }
        if (abort.signal.aborted || !isCurrent()) return;
        if (result.ok) {
          const stored: OidcStoredAuth = {
            mode: "oidc",
            ...settings,
            tokens: tokensFromResponse(result.tokens),
          };
          if (loginAbort === abort) loginAbort = null;
          deviceFlow.set(null);
          loginBusy.set(false);
          await saveAuth(stored);
          await savePrefs();
          await connectWithAuth(stored);
          return;
        }
        if (result.error === "authorization_pending") continue;
        if (result.error === "slow_down") {
          interval += 5000;
          continue;
        }
        if (result.error === "access_denied") throw new Error("DENIED");
        if (result.error === "expired_token") throw new Error("EXPIRED");
        throw new Error(
          `${result.error}${result.description ? `: ${result.description}` : ""}`,
        );
      }
    } catch (error) {
      if (!isCurrent() || abort.signal.aborted) return;
      deviceFlow.set(null);
      browserLoginUrl.set(null);
      loginBusy.set(false);
      if (loginAbort === abort) loginAbort = null;
      const raw = error instanceof Error ? error.message : String(error);
      if (raw === "DENIED") notice.set("DENIED");
      else if (raw === "EXPIRED") notice.set("EXPIRED");
      else notice.set(raw);
    }
  }

  function actionError(error: unknown): ApiResultInfo {
    if (error instanceof ApiError) {
      const body = error.body;
      const connected =
        body && typeof body.connected === "boolean" ? body.connected : undefined;
      return {
        ok: false,
        error: error.message,
        status: error.status,
        code: error.code,
        connected,
      };
    }
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  function unwrapApiData(raw: unknown): unknown {
    if (raw && typeof raw === "object" && !Array.isArray(raw) && "data" in raw) {
      return (raw as Record<string, unknown>).data;
    }
    return raw;
  }

  function rememberCurrentUser(user: User) {
    if (!isCurrent()) return;
    me.set(user);
    userRows.set(user.id, user);
    const record: Record<string, User> = {};
    for (const [id, value] of userRows) record[id] = value;
    users.set(record);
    schedulePersist();
  }

  async function refreshMeInternal(): Promise<User | null> {
    try {
      const response = await apiFetch("/api/users/me");
      const raw: unknown = await response.json();
      const row: Row =
        raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Row) : {};
      const user = normalizeUser(row);
      if (!user || !isCurrent()) return null;
      rememberCurrentUser(user);
      return user;
    } catch {
      return null;
    }
  }

  async function listChannelNotesRequest(
    channelId: string,
    options?: { limit?: number; after?: string },
  ): Promise<NoteListResult> {
    try {
      const params = new URLSearchParams();
      if (options?.limit !== undefined) params.set("limit", String(options.limit));
      if (options?.after !== undefined) params.set("after", options.after);
      const query = params.toString();
      const response = await apiFetch(
        `/api/channels/${encodeURIComponent(channelId)}/notes${query ? `?${query}` : ""}`,
      );
      const data = unwrapApiData(await response.json());
      if (!Array.isArray(data)) throw new Error("Invalid notes response");
      const notes: ChannelNoteSummary[] = [];
      for (const entry of data) {
        const note = normalizeChannelNoteSummary(entry);
        if (note) notes.push(note);
      }
      return { ok: true, notes };
    } catch (error) {
      return actionError(error) as NoteListResult;
    }
  }

  async function openSipSessionStream(
    sessionId: string,
    onEvent: (eventType: string, data: Record<string, unknown>) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const response = await apiFetch(
      `/api/phone/sessions/${encodeURIComponent(sessionId)}/stream`,
      {
        method: "POST",
        headers: { Accept: "text/event-stream" },
        signal,
      },
    );
    const reader = response.body?.getReader();
    const decoder = new TextDecoder();
    const parser = new SseParser();
    const emit = (events: SipSseEvent[]) => {
      for (const event of events) onEvent(event.eventType, event.data);
    };
    if (reader) {
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          if (!part.value) continue;
          emit(parser.push(decoder.decode(part.value, { stream: true })));
          if (signal.aborted) break;
        }
        emit(parser.push(decoder.decode()));
        emit(parser.flush());
      } finally {
        reader.releaseLock();
      }
    } else {
      const text = await response.text();
      emit(parser.push(text));
      emit(parser.flush());
    }
  }

  async function openCallSessionStream(
    channelId: string,
    sessionId: string,
    handlers: {
      onOpen(): void;
      onEvent(eventType: string, data: Record<string, unknown>): void;
    },
    video: boolean,
    sfu: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    const response = await apiFetch(
      `/api/channels/${encodeURIComponent(channelId)}/call/stream?session_id=${encodeURIComponent(sessionId)}${sfu ? "&sfu=1" : ""}${video ? "&video=1" : ""}`,
      {
        headers: { Accept: "text/event-stream" },
        signal,
      },
    );
    handlers.onOpen();
    const reader = response.body?.getReader();
    const decoder = new TextDecoder();
    const parser = new SseParser();
    const emit = (events: SipSseEvent[]) => {
      for (const event of events) handlers.onEvent(event.eventType, event.data);
    };
    if (reader) {
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          if (!part.value) continue;
          emit(parser.push(decoder.decode(part.value, { stream: true })));
          if (signal.aborted) break;
        }
        emit(parser.push(decoder.decode()));
        emit(parser.flush());
      } finally {
        reader.releaseLock();
      }
    } else {
      const text = await response.text();
      emit(parser.push(text));
      emit(parser.flush());
    }
  }

  const callApi: CallApi = {
    openStream: openCallSessionStream,
    signal: async (channelId, body, signal) => {
      await apiFetch(`/api/channels/${encodeURIComponent(channelId)}/call/signal`, {
        method: "POST",
        body: JSON.stringify(body),
        signal,
      });
    },
    state: async (channelId, body) => {
      await apiFetch(`/api/channels/${encodeURIComponent(channelId)}/call/state`, {
        method: "POST",
        body: JSON.stringify(body),
      });
    },
    heartbeat: async (channelId, sessionId) => {
      await apiFetch(`/api/channels/${encodeURIComponent(channelId)}/call/heartbeat`, {
        method: "POST",
        body: JSON.stringify({ session_id: sessionId }),
      });
    },
    leave: async (channelId, sessionId) => {
      await apiFetch(`/api/channels/${encodeURIComponent(channelId)}/call/leave`, {
        method: "POST",
        body: JSON.stringify({ session_id: sessionId }),
      });
    },
    joinSfu: async (channelId, sessionId, fallback) => {
      const response = await apiFetch(
        `/api/channels/${encodeURIComponent(channelId)}/call/sfu/join`,
        {
          method: "POST",
          body: JSON.stringify({
            session_id: sessionId,
            cloudflare_only: true,
            ...(fallback ? { fallback: true } : {}),
          }),
        },
      );
      const joined = unwrapApiData(await response.json());
      if (!isSfuJoinResponse(joined)) {
        throw new Error("Invalid SFU join response");
      }
      return joined as SfuJoinResponse;
    },
    sfuPublish: async (channelId, sessionId, offer: SfuSessionDescription) => {
      const response = await apiFetch(
        `/api/channels/${encodeURIComponent(channelId)}/call/sfu/cf/publish`,
        {
          method: "POST",
          body: JSON.stringify({ session_id: sessionId, offer }),
        },
      );
      const parsed = parseSfuTracksResponse(unwrapApiData(await response.json()));
      if (!parsed) throw new Error("Invalid SFU publish response");
      return parsed as SfuTracksResponse;
    },
    sfuPull: async (channelId, sessionId, trackIds: string[]) => {
      const response = await apiFetch(
        `/api/channels/${encodeURIComponent(channelId)}/call/sfu/cf/pull`,
        {
          method: "POST",
          body: JSON.stringify({ session_id: sessionId, track_ids: trackIds }),
        },
      );
      const parsed = parseSfuTracksResponse(unwrapApiData(await response.json()));
      if (!parsed) throw new Error("Invalid SFU pull response");
      return parsed as SfuTracksResponse;
    },
    sfuAnswer: async (
      channelId,
      sessionId,
      answer: SfuSessionDescription,
    ) => {
      await apiFetch(
        `/api/channels/${encodeURIComponent(channelId)}/call/sfu/cf/answer`,
        {
          method: "POST",
          body: JSON.stringify({ session_id: sessionId, answer }),
        },
      );
    },
  };
  const sipApi: SipApi = {
    connect: async (lineId, signal) => {
      const response = await apiFetch(
        `/api/sip/lines/${encodeURIComponent(lineId)}/connect`,
        { method: "POST", signal },
      );
      const connection = normalizePhoneConnection(
        unwrapApiData(await response.json()),
      );
      if (!connection) throw new Error("Invalid SIP connection");
      return connection;
    },
    authorize: async (lineId, signal) => {
      const response = await apiFetch(
        `/api/sip/lines/${encodeURIComponent(lineId)}/authorize`,
        { method: "POST", signal },
      );
      const data = parseJsonObject(unwrapApiData(await response.json()));
      const revision = asString(data?.revision);
      if (!revision) throw new Error("Invalid SIP authorization");
      return revision;
    },
    command: async (sessionId, body, signal) => {
      await apiFetch(
        `/api/phone/sessions/${encodeURIComponent(sessionId)}/command`,
        { method: "POST", body: JSON.stringify(body), signal },
      );
    },
    openStream: openSipSessionStream,
  };
  const sipController = new SipController(
    sipApi,
    createWebRtcSipDriver(sipApi, rtcEngine),
  );
  sipController.subscribe(() => {
    if (!disposed) sipState.set(sipController.snapshot());
  });
  const callController = new CallController(callApi, callMediaEngine, {
    newSessionId: newId,
    denoiseBaseUrl: () => {
      const current = auth();
      if (!current) return null;
      try {
        return new URL("/denoise/dfn/", current.apiBaseUrl).href;
      } catch {
        return null;
      }
    },
  });
  let savedAudioSelection = "";
  callController.subscribe(() => {
    if (disposed) return;
    const next = callController.snapshot();
    callState.set(next);
    const selection = `${next.audioInputId}\u0000${next.audioOutputId}`;
    if (selection !== savedAudioSelection) {
      savedAudioSelection = selection;
      void Storage.setItem(
        CALL_AUDIO_DEVICES_STORAGE_KEY,
        JSON.stringify({
          inputId: next.audioInputId,
          outputId: next.audioOutputId,
        }),
      ).catch(() => {});
    }
    handleCallSoundState(callSoundPrevState, next);
    callSoundPrevState = next;
    refreshCallInviteSounds();
  });

  let nativePushPrefsCache: {
    enabled: Record<string, boolean>;
    tests: Record<string, { id: string; received: boolean }>;
  } | null = null;
  let nativePushPrefsWrite: Promise<void> = Promise.resolve();
  async function readNativePushPrefs() {
    if (nativePushPrefsCache) return nativePushPrefsCache;
    const enabled: Record<string, boolean> = {};
    const tests: Record<string, { id: string; received: boolean }> = {};
    try {
      const raw = await Storage.getItem(NATIVE_PUSH_PREFS_KEY);
      const parsed = raw ? parseJsonObject(JSON.parse(raw)) : null;
      if (parsed) {
        const rawEnabled = parseJsonObject(parsed.enabled);
        if (rawEnabled) {
          for (const [key, value] of Object.entries(rawEnabled)) {
            if (value === true) enabled[key] = true;
          }
        }
        const rawTests = parseJsonObject(parsed.tests);
        if (rawTests) {
          for (const [key, value] of Object.entries(rawTests)) {
            const entry = parseJsonObject(value);
            const id = asString(entry?.id);
            if (id) tests[key] = { id, received: entry?.received === true };
          }
        }
      }
    } catch {
      // Unreadable preferences behave as a fresh install.
    }
    nativePushPrefsCache = { enabled, tests };
    return nativePushPrefsCache;
  }
  async function updateNativePushPrefs(
    update: (current: {
      enabled: Record<string, boolean>;
      tests: Record<string, { id: string; received: boolean }>;
    }) => {
      enabled: Record<string, boolean>;
      tests: Record<string, { id: string; received: boolean }>;
    },
  ): Promise<void> {
    const next = update(await readNativePushPrefs());
    nativePushPrefsCache = next;
    const write = nativePushPrefsWrite.then(async () => {
      try {
        await Storage.setItem(NATIVE_PUSH_PREFS_KEY, JSON.stringify(next));
      } catch {
        // Preferences are best-effort; registration state still lives in the secret store.
      }
    });
    nativePushPrefsWrite = write.catch(() => {});
    await write;
  }

  async function fetchApnsConfigInternal(signal?: AbortSignal) {
    const response = await apiFetch("/api/push/apns/config", { signal });
    const config = normalizeApnsConfig(await response.json());
    if (!config) throw new Error("Invalid APNs configuration");
    return config;
  }
  async function subscribeApnsInternal(
    body: {
      device_token: string;
      environment: "sandbox" | "production";
      kind: "alert";
      revocation_secret: string;
      created_at: number;
    },
    signal?: AbortSignal,
  ) {
    const response = await apiFetch("/api/push/apns/subscriptions", {
      method: "POST",
      body: JSON.stringify(body),
      signal,
    });
    const object = parseJsonObject(await response.json());
    const id = asString(object?.id);
    if (!id) throw new Error("Invalid APNs registration response");
    return { id };
  }
  async function revokeApnsInternal(
    server: string,
    body: { id: string; revocation_secret: string },
  ): Promise<void> {
    const response = await fetch(
      `${server.replace(/\/+$/, "")}/api/push/apns/revoke`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(body),
      },
    );
    if (!response.ok) {
      throw new Error(`APNs revoke failed (${response.status})`);
    }
  }
  async function sendApnsTestInternal(body: {
    id: string;
    revocation_secret: string;
    test_id: string;
  }): Promise<boolean> {
    const response = await apiFetch("/api/push/apns/test", {
      method: "POST",
      body: JSON.stringify(body),
    });
    const object = parseJsonObject(await response.json());
    return object?.ok === true;
  }

  const nativePushController = new NativePushController({
    push: {
      available: () => Push.available(),
      register: () => Push.register(),
      token: () => Push.token(),
      onToken: (listener) => Push.on("token", listener),
      onPress: (listener) => Push.on("press", listener),
      onNotification: (listener) => Push.on("notification", listener),
      onBackground: (listener) => Push.on("background", listener),
      setForegroundPresentation: (presentation, thread) =>
        Push.setForegroundPresentation(presentation, thread),
    },
    api: {
      getConfig: fetchApnsConfigInternal,
      subscribe: subscribeApnsInternal,
      revoke: revokeApnsInternal,
      sendTest: sendApnsTestInternal,
    },
    secrets: {
      read: (key) => secretStore().read(key),
      write: (key, value) => secretStore().write(key, value),
      remove: (key) => secretStore().remove(key),
    },
    preferences: {
      isEnabled: async (key) => (await readNativePushPrefs()).enabled[key] === true,
      setEnabled: async (key, value) => {
        await updateNativePushPrefs((current) => {
          const enabled = { ...current.enabled };
          if (value) enabled[key] = true;
          else delete enabled[key];
          return { ...current, enabled };
        });
      },
      testAttempt: async (key) => (await readNativePushPrefs()).tests[key] ?? null,
      saveTestAttempt: async (key, attempt) => {
        await updateNativePushPrefs((current) => {
          const tests = { ...current.tests };
          if (attempt) tests[key] = attempt;
          else delete tests[key];
          return { ...current, tests };
        });
      },
    },
    notifications: {
      permission: async () =>
        normalizeNotificationPermission(await Notifications.permission()),
      requestPermission: async () =>
        normalizeNotificationPermission(
          await Notifications.requestPermission(),
        ),
    },
    account: () => {
      const current = auth();
      const currentMe = me();
      if (!current || !currentMe) return null;
      return { server: trimBaseUrl(current.apiBaseUrl), userId: currentMe.id };
    },
    development: appInfo().development,
    now: () => Date.now(),
    newSecret: randomSecretHex,
    registrationId: apnsRegistrationId,
    newTestId: () => newId(),
    onState: (state) => {
      if (!disposed) nativePushState.set(state);
    },
    onMessageNotice: handleNativePushNotice,
    onBackground: () => "noData",
  });
  void nativePushController.initialize();

  function syncNativePushAccount() {
    const current = auth();
    const currentMe = me();
    void nativePushController.setAccount(
      current && currentMe
        ? { server: trimBaseUrl(current.apiBaseUrl), userId: currentMe.id }
        : null,
    );
  }

  function handleNativePushNotice(notice: PushNotice) {
    if (notice.kind !== "message" || !notice.channel_id) return;
    pendingNotificationPress = {
      notificationId: notice.notification_id ?? "",
      channelId: notice.channel_id,
      messageId: notice.message_id ?? null,
    };
    flushPendingNotificationPress();
  }

  const session: Session = {
    phase,
    notice,
    auth,
    me,
    users,
    channels,
    memberships,
    messages,
    activeChannelId,
    threadRootId,
    threadRoot,
    threadReplies,
    notifications,
    apubNotifications,
    apubNotificationUnread,
    apubNotificationsNextCursor,
    apubNotificationsLoading,
    apubNotificationsLoadingMore,
    apubNotificationsError,
    apubSelfProfileVersion,
    readStates,
    pinnedChannels,
    themeTopics,
    notificationLevels,
    notificationSettingsUpToDate,
    notificationKeywords,
    translationEnabled,
    emojiCatalogVersion,
    emojiAccountsVersion,
    e2eeStatus,
    e2eeError,
    e2eeDeviceId,
    decryptedMessages,
    e2eeRevocationStatus,
    e2eeRevocationIntent,
    sasEntries,
    workspaceEmojiCatalog: workspaceEmojiMap,
    attachmentUrls,
    plainAttachmentViewer,
    encryptedAttachmentViewer,
    channelsUpToDate,
    channelUsersUpToDate,
    messagesUpToDate,
    recovering,
    deviceFlow,
    browserLoginUrl,
    loginPrefs,
    loginBusy,
    drafts,
    notificationPermission,
    deviceNotificationsEnabled,
    pendingSends,
    recoveredSends,
    sipState,
    rtcMediaAvailable,
    callMediaAvailable,
    callState,
    callInvites,
    callSoundsEnabled,
    nativePushState,

    boot() {
      void (async () => {
        let prefsRaw: string | null = null;
        let authRaw: string | null = null;
        let cacheRaw: string | null = null;
        let translationRaw: string | null = null;
        let notificationsRaw: string | null = null;
        let callSoundsRaw: string | null = null;
        let callAudioRaw: string | null = null;
        let callDevicesRaw: string | null = null;
        try {
          prefsRaw = await Storage.getItem(PREFS_KEY);
          authRaw = await secretStore().read(authStorageKey());
          cacheRaw = await Storage.getItem(CACHE_KEY);
          translationRaw = await Storage.getItem(TRANSLATION_KEY);
          notificationsRaw = await Storage.getItem(DEVICE_NOTIFICATIONS_KEY);
          callSoundsRaw = await Storage.getItem(CALL_SOUNDS_KEY);
          callAudioRaw = await Storage.getItem(CALL_AUDIO_PROCESSING_STORAGE_KEY);
          callDevicesRaw = await Storage.getItem(CALL_AUDIO_DEVICES_STORAGE_KEY);
        } catch {
          // Treat unreadable storage as a signed-out state.
        }
        if (!isCurrent()) return;
        translationEnabled.set(translationRaw === "true");
        deviceNotificationsEnabled.set(notificationsRaw !== "false");
        callSoundsEnabled.set(parseCallSoundsEnabled(callSoundsRaw));
        let callDevicesValue: unknown = null;
        try {
          callDevicesValue = callDevicesRaw ? JSON.parse(callDevicesRaw) : null;
        } catch {
          callDevicesValue = null;
        }
        const callDevicesObject = parseJsonObject(callDevicesValue);
        callController.setAudioSelection(
          asString(callDevicesObject?.inputId) ?? "",
          asString(callDevicesObject?.outputId) ?? "",
        );
        let callAudioValue: unknown = null;
        try {
          callAudioValue = callAudioRaw ? JSON.parse(callAudioRaw) : null;
        } catch {
          callAudioValue = null;
        }
        callController.setAudioProcessing(normalizeMeshAudioProcessing(callAudioValue));
        await refreshNotificationPermissionInternal();
        if (!isCurrent()) return;
        loginPrefs.set(parsePrefs(prefsRaw));
        const stored = parseStoredAuth(authRaw);
        if (!stored) {
          phase.set("login");
          return;
        }
        if (callSoundsEnabled()) void ensureCallSoundsLoaded();
        const cached = parseCache(cacheRaw);
        if (cached && cached.me) {
          restoreCache(cached);
          auth.set(stored);
          cacheUserId = cached.userId;
          deviceFlow.set(null);
          browserLoginUrl.set(null);
          loginBusy.set(false);
          phase.set("ready");
          recovering.set(true);
          syncNativePushAccount();
          startGlobalShapes(trimBaseUrl(stored.apiBaseUrl));
          void startE2ee();
          if (cached.activeChannelId && channelRows.has(cached.activeChannelId)) {
            selectChannelInternal(cached.activeChannelId);
          }
          flushPendingNotificationPress();
          if (Object.keys(pendingSends()).length > 0 && !confirmingPendingSends) {
            void confirmPendingSends();
          }
          void verifyCachedMe(stored);
          return;
        }
        await connectWithAuth(stored);
      })();
    },

    retryStored() {
      const current = auth();
      if (current) {
        void connectWithAuth(current);
      } else {
        phase.set("login");
      }
    },

    async beginDevLogin(settings: DevSettings) {
      const clean: DevSettings = {
        apiBaseUrl: trimBaseUrl(settings.apiBaseUrl),
        devUserId: settings.devUserId.trim(),
      };
      const validation = validateDevSettings(clean);
      if (validation) {
        notice.set(validation);
        return;
      }
      cancelPendingLogin();
      loginPrefs.update((prefs) => ({ ...prefs, mode: "dev", dev: clean }));
      void savePrefs();
      const stored: StoredAuth = { mode: "dev", ...clean };
      await saveAuth(stored);
      await connectWithAuth(stored);
    },

    async beginOidcLogin(settings: OidcSettings) {
      const validation = validateOidcSettings(settings);
      if (validation) {
        notice.set(validation);
        return;
      }
      cancelPendingLogin();
      const clean = cleanOidcSettings(settings);
      loginPrefs.update((prefs) => ({ ...prefs, mode: "oidc", oidc: clean }));
      void savePrefs();
      await startOidcAuthorizationFlow(clean);
    },

    async beginOidcDeviceLogin(settings: OidcSettings) {
      const validation = validateOidcSettings(settings);
      if (validation) {
        notice.set(validation);
        return;
      }
      cancelPendingLogin();
      const clean = cleanOidcSettings(settings);
      loginPrefs.update((prefs) => ({ ...prefs, mode: "oidc", oidc: clean }));
      void savePrefs();
      await startOidcDeviceFlow(clean);
    },

    async openOidcLoginPage() {
      const url = browserLoginUrl();
      if (!url) return;
      try {
        const result = await openUrl(url);
        if (!result.opened) notice.set(t("login.browserOpenFailed"));
      } catch {
        notice.set(t("login.browserOpenFailed"));
      }
    },

    async openDeviceVerification() {
      const flow = deviceFlow();
      if (!flow) return;
      try {
        await openUrl(flow.verificationUriComplete ?? flow.verificationUri);
      } catch (error) {
        notice.set(error instanceof Error ? error.message : String(error));
      }
    },

    cancelLogin() {
      cancelPendingLogin();
    },

    async logout() {
      cancelPendingLogin();
      pendingNotificationPress = null;
      const manager = e2eeManager;
      const current = auth();
      const currentMe = me();
      if (manager && current && currentMe) {
        const base = trimBaseUrl(current.apiBaseUrl);
        const userId = currentMe.id;
        const deleted = await deleteE2eeDevice(manager.deviceId);
        if (!deleted) {
          const list = await loadPendingE2eeDeletions();
          const next = list.filter(
            (item) =>
              !(item.baseUrl === base && item.userId === userId && item.deviceId === manager.deviceId),
          );
          next.push({ baseUrl: base, userId, deviceId: manager.deviceId });
          await savePendingE2eeDeletions(next);
        }
        await manager.clearStorage();
      }
      await disableWebPushOnLogout();
      sipController.disconnect();
      void callController.leave();
      stopSubscriptions();
      clearCachedState(true);
      me.set(null);
      auth.set(null);
      nativePushController.setOpenThread(null);
      await nativePushController.setAccount(null);
      discovery = null;
      discoveryIssuer = null;
      await saveAuth(null);
      notice.set(null);
      phase.set("login");
    },

    clearNotice() {
      notice.set(null);
    },

    refreshNotificationPermission() {
      return refreshNotificationPermissionInternal();
    },

    refreshDndUntil() {
      return refreshDndUntilInternal();
    },

    requestNotificationPermission() {
      return requestNotificationPermissionInternal();
    },

    webPushStatus() {
      return webPushStatusInternal();
    },

    fetchWebPushConfig() {
      return fetchWebPushConfigInternal();
    },

    subscribeWebPush(publicKey) {
      return subscribeWebPushInternal(publicKey);
    },

    registerWebPushSubscription(subscription) {
      return registerWebPushSubscriptionInternal(subscription);
    },

    unregisterWebPushSubscription(identifier) {
      return unregisterWebPushSubscriptionInternal(identifier);
    },

    unsubscribeWebPush() {
      return unsubscribeWebPushInternal();
    },

    setNativePushEnabled(enabled) {
      return nativePushController.setEnabled(enabled);
    },

    sendNativePushTest() {
      return nativePushController.sendTest();
    },

    refreshNativePush() {
      return nativePushController.refresh();
    },

    async setDeviceNotificationsEnabled(enabled) {
      if (!enabled) {
        deviceNotificationsEnabled.set(false);
        try {
          await Storage.setItem(DEVICE_NOTIFICATIONS_KEY, "false");
        } catch {
          // Keep the in-memory preference for this run.
        }
        closeAllDeviceNotifications();
        return { ok: true };
      }
      let permission: NotificationPermission;
      try {
        permission = normalizeNotificationPermission(
          await Notifications.requestPermission(),
        );
      } catch {
        await refreshNotificationPermissionInternal();
        permission = notificationPermission();
      }
      notificationPermission.set(permission);
      if (permission !== "granted") {
        const message =
          permission === "denied" || permission === "default"
            ? t("notifications.device.blocked")
            : t("notifications.device.unavailable");
        return { ok: false, error: message };
      }
      deviceNotificationsEnabled.set(true);
      try {
        await Storage.setItem(DEVICE_NOTIFICATIONS_KEY, "true");
      } catch {
        // Keep the in-memory preference for this run.
      }
      return { ok: true };
    },

    setDeviceNotificationFocus(channelId) {
      focusedNotificationChannelId = channelId;
    },

    syncNotificationBadge(count) {
      setDeviceBadge(count);
    },

    updatePrefs(update) {
      loginPrefs.update(update);
      void savePrefs();
    },

    selectChannel: selectChannelInternal,

    async uploadAttachment(channelId, file) {
      if (isChannelEncryptedById(channelId)) {
        const message = t("e2ee.errors.plaintextAttachment");
        notice.set(message);
        return { ok: false, error: message };
      }
      const contentType = file.type.trim() || "application/octet-stream";
      try {
        const presignResponse = await apiFetch("/api/attachments/presign", {
          method: "POST",
          body: JSON.stringify({
            channel_id: channelId,
            file_name: file.name,
            file_size: file.size,
            content_type: contentType,
          }),
        });
        const raw: unknown = await presignResponse.json();
        const envelope =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : null;
        const data =
          envelope?.data && typeof envelope.data === "object" && !Array.isArray(envelope.data)
            ? (envelope.data as Record<string, unknown>)
            : envelope;
        const attachmentId = asString(data?.attachment_id);
        const uploadUrl = asString(data?.upload_url);
        if (!attachmentId || !uploadUrl) {
          throw new Error("Invalid presign response");
        }
        const response = await fetch(uploadUrl, {
          method: "PUT",
          headers: { "Content-Type": contentType },
          body: file,
        });
        if (!response.ok) {
          const detail = await response.text().catch(() => "");
          throw new Error(`Upload failed: HTTP ${response.status}${detail ? ` ${detail}` : ""}`);
        }
        const attachment: AttachmentDisplay = {
          id: attachmentId,
          file_name: file.name,
          file_size: file.size,
          content_type: contentType,
        };
        return { ok: true, attachment };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        notice.set(message);
        return { ok: false, error: message };
      }
    },

    async uploadEncryptedAttachment(channelId, file) {
      if (!isChannelEncryptedById(channelId)) {
        const message = t("e2ee.errors.encryptedAttachmentOnly");
        notice.set(message);
        return { ok: false, error: message };
      }
      const manager = e2eeManager;
      if (!manager || e2eeStatus() !== "unlocked") {
        const status = e2eeStatus();
        const key =
          status === "locked"
            ? "e2ee.errors.locked"
            : status === "needs_setup"
              ? "e2ee.errors.needsSetup"
              : "e2ee.errors.notReady";
        const message = t(key);
        notice.set(message);
        return { ok: false, error: message };
      }
      if (file.size <= 0) {
        const message = t("chat.attachmentEmpty");
        notice.set(message);
        return { ok: false, error: message };
      }
      if (file.size > MAX_ATTACHMENT_FILE_SIZE) {
        const message = t("chat.attachmentTooLarge", { name: file.name });
        notice.set(message);
        return { ok: false, error: message };
      }
      if (isBlockedAttachment({ name: file.name, type: file.type })) {
        const message = t("chat.attachmentUnsupported");
        notice.set(message);
        return { ok: false, error: message };
      }
      const contentType = resolveAttachmentContentType({ name: file.name, type: file.type });
      if (!contentType) {
        const message = t("chat.attachmentUnsupported");
        notice.set(message);
        return { ok: false, error: message };
      }
      try {
        const name = attachmentFileName(file, contentType);
        const plaintext = new Uint8Array(await file.arrayBuffer());
        const dimensions = await readAttachmentImageSize(file, contentType);
        const encrypted = manager.encryptAttachment(plaintext);
        const ciphertext = encrypted.ciphertext;
        const presignResponse = await apiFetch("/api/attachments/presign", {
          method: "POST",
          body: JSON.stringify({
            channel_id: channelId,
            file_name: ENCRYPTED_ATTACHMENT_FILE_NAME,
            file_size: ciphertext.byteLength,
            content_type: ENCRYPTED_ATTACHMENT_CONTENT_TYPE,
          }),
        });
        const raw: unknown = await presignResponse.json();
        const envelope =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : null;
        const data =
          envelope?.data && typeof envelope.data === "object" && !Array.isArray(envelope.data)
            ? (envelope.data as Record<string, unknown>)
            : envelope;
        const attachmentId = asString(data?.attachment_id);
        const uploadUrl = asString(data?.upload_url);
        if (!attachmentId || !uploadUrl) {
          throw new Error("Invalid presign response");
        }
        const response = await fetch(uploadUrl, {
          method: "PUT",
          headers: { "Content-Type": ENCRYPTED_ATTACHMENT_CONTENT_TYPE },
          body: ciphertext,
        });
        if (!response.ok) {
          const detail = await response.text().catch(() => "");
          throw new Error(`Upload failed: HTTP ${response.status}${detail ? ` ${detail}` : ""}`);
        }
        const attachment: EncryptedAttachmentInfo = {
          attachment_id: attachmentId,
          name,
          mimetype: contentType,
          size: plaintext.byteLength,
          ...(dimensions ? { width: dimensions.width, height: dimensions.height } : {}),
          file: encrypted.file,
        };
        return { ok: true, attachment };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        notice.set(message);
        return { ok: false, error: message };
      }
    },

    attachmentUrl(attachmentId) {
      return attachmentUrls()[attachmentId] ?? null;
    },

    loadAttachmentBytes(attachmentId, maxBytes, signal) {
      return loadPlainAttachmentBytes(
        attachmentId,
        maxBytes ?? MAX_PDF_PREVIEW_BYTES,
        signal,
      );
    },

    openPlainAttachment(attachment) {
      plainAttachmentViewer.set(attachment);
    },

    closePlainAttachment() {
      plainAttachmentViewer.set(null);
    },

    async openAttachment(attachmentId) {
      const url =
        attachmentUrlRows[attachmentId] ?? (await requestAttachmentUrl(attachmentId));
      if (!url) {
        notice.set("Could not get the attachment URL");
        return;
      }
      try {
        await openUrl(url);
      } catch (error) {
        notice.set(error instanceof Error ? error.message : String(error));
      }
    },

    encryptedAttachmentBytes(info) {
      return peekEncryptedAttachment(encryptedAttachmentCacheKey(info));
    },

    encryptedAttachmentFailure(info) {
      return encryptedAttachmentFailures.get(encryptedAttachmentCacheKey(info)) ?? null;
    },

    loadEncryptedAttachment(info, options) {
      return loadEncryptedAttachment(info, options);
    },

    openEncryptedAttachment(info) {
      encryptedAttachmentViewer.set(info);
    },

    closeEncryptedAttachment() {
      encryptedAttachmentViewer.set(null);
    },

    async editMessage(id, content) {
      const currentMe = me();
      const previous = messageRows.get(id);
      if (!currentMe || !previous) return { ok: false, error: "Message not found" };
      if (previous.user_id !== currentMe.id) {
        return { ok: false, error: "You can only edit your own messages" };
      }
      const text = content.trim();
      if (!text) return { ok: false, error: "" };
      const channel = channelRows.get(previous.channel_id);
      const encryptedRow =
        (previous.ciphertext !== null && previous.epoch !== null) ||
        previous.optimistic_text !== undefined;
      if (!encryptedRow && isChannelEncrypted(channel)) {
        const message = t("e2ee.errors.legacyEditForbidden");
        notice.set(message);
        return { ok: false, error: message };
      }
      if (encryptedRow) {
        const manager = e2eeManager;
        if (!manager || e2eeStatus() !== "unlocked") {
          const status = e2eeStatus();
          const key =
            status === "locked"
              ? "e2ee.errors.locked"
              : status === "needs_setup"
                ? "e2ee.errors.needsSetup"
                : "e2ee.errors.notReady";
          const message = t(key);
          notice.set(message);
          return { ok: false, error: message };
        }
        const originalAttachments =
          previous.optimistic_attachments ??
          decryptedMessages()[id]?.attachments ??
          [];
        const optimistic: Message = {
          ...previous,
          optimistic_text: text,
          updated_at: new Date().toISOString(),
        };
        messageRows.set(id, optimistic);
        rebuildMessages();
        schedulePersist();
        try {
          const result = await manager.editEncryptedMessage({
            channelId: previous.channel_id,
            messageId: id,
            parentId: previous.parent_id,
            revision: previous.revision + 1,
            body: text,
            kind: previous.message_kind ?? "message",
            shapeEpoch: channel?.membership_epoch ?? null,
            mentions: encryptedMentionsFor(text, currentMe),
            attachments: originalAttachments,
          });
          const current = messageRows.get(id);
          if (current && current.optimistic_text === text) {
            const { optimistic_text: _optimistic, ...base } = current;
            messageRows.set(id, {
              ...base,
              ciphertext: result.ciphertext,
              epoch: result.epoch,
              revision: previous.revision + 1,
              updated_at: new Date().toISOString(),
            });
            rebuildMessages();
            schedulePersist();
          }
          return { ok: true };
        } catch (error) {
          const current = messageRows.get(id);
          if (current && current.optimistic_text === text) {
            const { optimistic_text: _optimistic, ...restored } = current;
            messageRows.set(id, { ...restored, updated_at: previous.updated_at });
            rebuildMessages();
            schedulePersist();
          }
          const failure = e2eeErrorMessage(error);
          notice.set(failure.message);
          return { ok: false, error: failure.message };
        }
      }
      const optimistic: Message = {
        ...previous,
        content: text,
        updated_at: new Date().toISOString(),
      };
      messageRows.set(id, optimistic);
      rebuildMessages();
      schedulePersist();
      try {
        await apiFetch(`/api/messages/${encodeURIComponent(id)}`, {
          method: "PATCH",
          body: JSON.stringify({ content: text }),
        });
        return { ok: true };
      } catch (error) {
        const current = messageRows.get(id);
        if (current && current.content === text) {
          messageRows.set(id, previous);
          rebuildMessages();
          schedulePersist();
        }
        const message = error instanceof Error ? error.message : String(error);
        notice.set(message);
        return { ok: false, error: message };
      }
    },

    async deleteMessage(id) {
      const currentMe = me();
      const previous = messageRows.get(id);
      if (!currentMe || !previous) return { ok: false, error: "Message not found" };
      if (previous.user_id !== currentMe.id) {
        return { ok: false, error: "You can only delete your own messages" };
      }
      messageRows.set(id, { ...previous, deleted_at: new Date().toISOString() });
      rebuildMessages();
      schedulePersist();
      try {
        await apiFetch(`/api/messages/${encodeURIComponent(id)}`, { method: "DELETE" });
        return { ok: true };
      } catch (error) {
        const current = messageRows.get(id);
        if (current && current.deleted_at) {
          messageRows.set(id, previous);
          rebuildMessages();
          schedulePersist();
        }
        const message = error instanceof Error ? error.message : String(error);
        notice.set(message);
        return { ok: false, error: message };
      }
    },

    async toggleReaction(messageId, emoji) {
      const currentMe = me();
      const previous = messageRows.get(messageId);
      if (!currentMe || !previous || !emoji) {
        return { ok: false, error: "Message not found" };
      }
      const reactions = previous.display_data.reactions ?? [];
      const existing = reactions.find(
        (reaction) => reaction.user_id === currentMe.id && reaction.emoji === emoji,
      );
      const reactionId = newId();
      const nextReactions = existing
        ? reactions.filter(
            (reaction) =>
              !(reaction.user_id === currentMe.id && reaction.emoji === emoji),
          )
        : [
            ...reactions,
            {
              id: reactionId,
              message_id: messageId,
              user_id: currentMe.id,
              emoji,
              created_at: new Date().toISOString(),
              user_name: currentMe.user_name,
              display_name: displayNameOf(currentMe),
            },
          ];
      const optimistic: Message = {
        ...previous,
        display_data: { ...previous.display_data, reactions: nextReactions },
      };
      messageRows.set(messageId, optimistic);
      rebuildMessages();
      schedulePersist();
      try {
        if (existing) {
          await apiFetch(
            `/api/messages/${encodeURIComponent(messageId)}/reactions?emoji=${encodeURIComponent(emoji)}`,
            { method: "DELETE" },
          );
        } else {
          await apiFetch(`/api/messages/${encodeURIComponent(messageId)}/reactions`, {
            method: "POST",
            body: JSON.stringify({ id: reactionId, emoji }),
          });
        }
        return { ok: true };
      } catch (error) {
        const current = messageRows.get(messageId);
        if (current && current.display_data.reactions === nextReactions) {
          messageRows.set(messageId, previous);
          rebuildMessages();
          schedulePersist();
        }
        const message = error instanceof Error ? error.message : String(error);
        notice.set(message);
        return { ok: false, error: message };
      }
    },

    refreshApubNotifications() {
      if (apubNotificationRefreshTask) return apubNotificationRefreshTask;
      const controller = new AbortController();
      apubNotificationAbort = controller;
      apubNotificationsLoading.set(true);
      apubNotificationsError.set(null);
      const run = async (): Promise<void> => {
        try {
          const response = await apiFetch("/api/activitypub/notifications", {
            signal: controller.signal,
          });
          const raw: unknown = await response.json();
          const object = parseJsonObject(raw);
          if (!object || !Array.isArray(object.items)) {
            throw new Error("Invalid notifications response");
          }
          const pageItems = object.items
            .map(normalizeApubNotification)
            .filter((item): item is ApubNotification => item !== null);
          const rawUnread = object.unread_count;
          const unreadCount =
            typeof rawUnread === "number"
              ? Math.max(0, rawUnread)
              : Math.max(0, Number(asString(rawUnread) ?? "0") || 0);
          const nextCursor = asString(object.next_cursor);
          if (!isCurrent() || controller.signal.aborted) return;
          const previous = apubNotifications();
          const previousCursor = apubNotificationsNextCursor();
          const headIds = new Set(pageItems.map((item) => item.id));
          const retained = previous.filter((item) => !headIds.has(item.id));
          const items = nextCursor
            ? [...pageItems, ...retained].sort(
                (a, b) =>
                  notificationTimestamp(b.created_at) -
                    notificationTimestamp(a.created_at) ||
                  b.id.localeCompare(a.id),
              )
            : pageItems;
          const mergedCursor = !nextCursor
            ? null
            : previous.length === 0
              ? nextCursor
              : previousCursor !== null
                ? previousCursor
                : retained.length > 0
                  ? null
                  : nextCursor;
          apubNotifications.set(items);
          apubNotificationUnread.set(unreadCount);
          apubNotificationsNextCursor.set(mergedCursor);
          apubNotificationsError.set(null);
        } catch {
          if (!controller.signal.aborted && isCurrent()) {
            apubNotificationsError.set(t("notifications.apub.error"));
          }
        } finally {
          if (apubNotificationAbort === controller) {
            apubNotificationAbort = null;
            apubNotificationRefreshTask = null;
            if (isCurrent()) apubNotificationsLoading.set(false);
          }
        }
      };
      const task = run();
      apubNotificationRefreshTask = task;
      return task;
    },

    async loadMoreApubNotifications() {
      if (apubNotificationsLoadingMore()) return;
      const cursor = apubNotificationsNextCursor();
      if (!cursor) return;
      if (apubNotificationMoreAbort) apubNotificationMoreAbort.abort();
      const controller = new AbortController();
      apubNotificationMoreAbort = controller;
      apubNotificationsLoadingMore.set(true);
      apubNotificationsError.set(null);
      try {
        const response = await apiFetch(
          `/api/activitypub/notifications?before=${encodeURIComponent(cursor)}`,
          { signal: controller.signal },
        );
        const raw: unknown = await response.json();
        const object = parseJsonObject(raw);
        if (!object || !Array.isArray(object.items)) {
          throw new Error("Invalid notifications response");
        }
        const pageItems = object.items
          .map(normalizeApubNotification)
          .filter((item): item is ApubNotification => item !== null);
        const nextCursor = asString(object.next_cursor);
        if (!isCurrent() || controller.signal.aborted) return;
        const current = apubNotifications();
        const ids = new Set(current.map((item) => item.id));
        apubNotifications.set(
          [...current, ...pageItems.filter((item) => !ids.has(item.id))].sort(
            (a, b) =>
              notificationTimestamp(b.created_at) -
                notificationTimestamp(a.created_at) ||
              b.id.localeCompare(a.id),
          ),
        );
        apubNotificationsNextCursor.set(nextCursor);
      } catch {
        if (!controller.signal.aborted && isCurrent()) {
          apubNotificationsError.set(t("notifications.apub.error"));
        }
      } finally {
        if (apubNotificationMoreAbort === controller) {
          apubNotificationMoreAbort = null;
          apubNotificationsLoadingMore.set(false);
        }
      }
    },

    async markApubNotificationsRead(ids) {
      const all = ids === undefined;
      const unique = all
        ? apubNotifications()
            .filter((item) => !item.is_read)
            .map((item) => item.id)
        : [...new Set(ids)];
      if (!all && unique.length === 0) return { ok: true };
      if (
        all &&
        apubNotificationUnread() === 0 &&
        apubNotifications().every((item) => item.is_read)
      ) {
        return { ok: true };
      }
      const previousItems = apubNotifications();
      const previousUnread = apubNotificationUnread();
      const selected = new Set(unique);
      const changedUnread: string[] = [];
      const updated = previousItems.map((item) => {
        if (!item.is_read && (all || selected.has(item.id))) {
          changedUnread.push(item.id);
          return { ...item, is_read: true };
        }
        return item;
      });
      apubNotifications.set(updated);
      apubNotificationUnread.set(
        all ? 0 : Math.max(0, previousUnread - changedUnread.length),
      );
      try {
        await apiFetch("/api/activitypub/notifications/read", {
          method: "POST",
          body: JSON.stringify(all ? {} : { ids: unique }),
        });
        return { ok: true };
      } catch (error) {
        const rollback = new Set(
          all
            ? previousItems
                .filter((item) => !item.is_read)
                .map((item) => item.id)
            : changedUnread,
        );
        apubNotifications.set(
          apubNotifications().map((item) =>
            rollback.has(item.id) && item.is_read
              ? { ...item, is_read: false }
              : item,
          ),
        );
        apubNotificationUnread.set(previousUnread);
        const message = error instanceof Error ? error.message : String(error);
        notice.set(message);
        return { ok: false, error: message };
      }
    },

    async respondApubFollowRequest(actorId, activityId, accept) {
      try {
        await apiFetch("/api/activitypub/follows/respond", {
          method: "POST",
          body: JSON.stringify({
            actor: actorId,
            activity_id: activityId,
            accept,
          }),
        });
        let marked = 0;
        apubNotifications.set(
          apubNotifications().map((item) => {
            if (
              item.kind === "follow_request" &&
              item.actor_id === actorId &&
              item.activity_id === activityId
            ) {
              if (!item.is_read) marked += 1;
              return { ...item, pending: false, is_read: true };
            }
            return item;
          }),
        );
        if (marked > 0) {
          apubNotificationUnread.update((count) => Math.max(0, count - marked));
        }
        void session.refreshApubNotifications();
        return { ok: true };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async markNotificationsRead(ids) {
      const unique = [...new Set(ids)];
      if (unique.length === 0) return { ok: true };
      const previous: NotificationItem[] = [];
      for (const id of unique) {
        const item = notificationRows.get(id);
        if (item && !item.is_read) {
          previous.push(item);
          notificationRows.set(id, { ...item, is_read: true });
          dismissDeviceNotification(id);
        }
      }
      if (previous.length === 0) return { ok: true };
      rebuildNotifications();
      schedulePersist();
      try {
        await apiFetch("/api/notifications/read", {
          method: "POST",
          body: JSON.stringify({ ids: unique }),
        });
        return { ok: true };
      } catch (error) {
        for (const item of previous) {
          const current = notificationRows.get(item.id);
          if (current && current.is_read) notificationRows.set(item.id, item);
        }
        rebuildNotifications();
        schedulePersist();
        const message = error instanceof Error ? error.message : String(error);
        notice.set(message);
        return { ok: false, error: message };
      }
    },

    refreshReadStates() {
      return refreshReadStates();
    },

    unreadState(channelId) {
      return readStates()[channelId] ?? null;
    },

    async listThreads(options = {}) {
      try {
        const params = new URLSearchParams();
        if (options.channelId) params.set("channel_id", options.channelId);
        if (options.before) params.set("before", options.before);
        if (options.limit) params.set("limit", String(options.limit));
        const query = params.toString();
        const response = await apiFetch(`/api/threads${query ? `?${query}` : ""}`, {
          signal: options.signal,
        });
        const page = normalizeThreadList(await response.json());
        if (!page) throw new Error("Invalid threads response");
        return { ok: true, page };
      } catch (error) {
        return actionError(error) as ThreadListResult;
      }
    },

    async search(kind, query, cursor) {
      const trimmed = query.trim();
      if (!trimmed) return { ok: true, page: { items: [], next_cursor: null, searched_until: null } };
      try {
        const params = new URLSearchParams();
        params.set("type", kind);
        params.set("q", trimmed);
        if (cursor) params.set("cursor", cursor);
        const response = await apiFetch(`/api/search?${params.toString()}`);
        const raw: unknown = await response.json();
        const object =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : {};
        const items = Array.isArray(object.items)
          ? object.items
              .map(normalizeSearchItem)
              .filter((item): item is NonNullable<typeof item> => item !== null)
          : [];
        return {
          ok: true,
          page: {
            items,
            next_cursor: asString(object.next_cursor),
            searched_until: asString(object.searched_until),
          },
        };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    openThread: openThreadInternal,

    closeThread() {
      threadRootId.set(null);
      threadRoot.set(null);
      threadReplies.set([]);
    },

    async sendMessage(content, parentId, attachments, encryptedAttachments) {
      const active = activeChannelId();
      const currentMe = me();
      if (!active || !currentMe) return { ok: false, error: "No channel selected" };
      const channel = channelRows.get(active);
      const encryptedChannel = isChannelEncrypted(channel);
      const text = content.trim();
      const uploaded = (attachments ?? []).filter(
        (attachment): attachment is AttachmentDisplay & { id: string } =>
          typeof attachment.id === "string" && attachment.id !== "",
      );
      const encryptedUploaded = (encryptedAttachments ?? []).filter(
        (attachment) => typeof attachment.attachment_id === "string" && attachment.attachment_id !== "",
      );
      if (encryptedChannel && uploaded.length > 0) {
        const message = t("e2ee.errors.plaintextAttachment");
        notice.set(message);
        return { ok: false, error: message };
      }
      if (!encryptedChannel && encryptedUploaded.length > 0) {
        const message = t("e2ee.errors.encryptedAttachmentOnly");
        notice.set(message);
        return { ok: false, error: message };
      }
      if (encryptedUploaded.length > MAX_ATTACHMENTS_PER_MESSAGE) {
        const message = t("chat.attachmentTooMany");
        notice.set(message);
        return { ok: false, error: message };
      }
      if (encryptedChannel && (!e2eeManager || e2eeStatus() !== "unlocked")) {
        const status = e2eeStatus();
        const key =
          status === "unavailable"
            ? "chat.encryptedUnsupported"
            : status === "loading"
              ? "e2ee.loading"
              : status === "needs_setup"
                ? "e2ee.errors.needsSetup"
                : status === "locked"
                  ? "e2ee.errors.locked"
                  : "e2ee.errors.notReady";
        const message = t(key);
        notice.set(message);
        return { ok: false, error: message };
      }
      if (!text && uploaded.length === 0 && encryptedUploaded.length === 0) {
        return { ok: false, error: "" };
      }
      const key = draftKey(active, parentId ?? null);
      const createdAt = new Date().toISOString();
      const uploadedIds = uploaded.map((attachment) => attachment.id);
      const recovered = !encryptedChannel ? recoveredSends()[key] : undefined;
      const reusesRecovered =
        recovered !== undefined &&
        recovered.text === text &&
        recovered.attachment_ids.length === uploadedIds.length &&
        recovered.attachment_ids.every((id, index) => id === uploadedIds[index]);
      const id = reusesRecovered ? recovered.id : newId();
      const pendingAttachments = uploaded.map((attachment) => ({ ...attachment }));

      const optimistic: Message = {
        id,
        user_id: currentMe.id,
        channel_id: active,
        content: encryptedChannel ? "" : text,
        card: null,
        components: null,
        app_blocks: null,
        forwarded_message_ids: [],
        ...(encryptedChannel ? { optimistic_text: text } : {}),
        ...(encryptedChannel && encryptedUploaded.length > 0
          ? {
              optimistic_attachments: encryptedUploaded.map((attachment) => ({
                ...attachment,
                file: { ...attachment.file },
              })),
            }
          : {}),
        created_at: createdAt,
        updated_at: null,
        deleted_at: null,
        parent_id: parentId ?? null,
        message_kind: "message",
        ciphertext: null,
        epoch: null,
        revision: 0,
        display_data: {
          author: {
            id: currentMe.id,
            user_name: currentMe.user_name,
            display_name: displayNameOf(currentMe),
            avatar_url: currentMe.avatar_url,
          },
          attachments: encryptedChannel
            ? []
            : pendingAttachments.map((attachment) => ({ ...attachment })),
        },
        pending: "sending",
      };

      if (encryptedChannel) {
        optimisticIds.add(id);
        messageRows.set(id, optimistic);
        rebuildMessages();
        schedulePersist();
        try {
          const manager = e2eeManager;
          if (!manager) throw new Error(t("e2ee.errors.notReady"));
          await manager.sendEncryptedMessage({
            channelId: active,
            messageId: id,
            parentId: parentId ?? null,
            body: text,
            kind: "message",
            shapeEpoch: channel?.membership_epoch ?? null,
            mentions: encryptedMentionsFor(text, currentMe),
            attachments: encryptedUploaded,
          });
          if (optimisticIds.has(id)) {
            optimisticIds.delete(id);
            const row = messageRows.get(id);
            if (row && row.pending !== undefined) {
              const { pending: _pending, ...sent } = row;
              messageRows.set(id, sent);
              rebuildMessages();
              schedulePersist();
            }
          }
          return { ok: true };
        } catch (error) {
          if (optimisticIds.has(id)) {
            optimisticIds.delete(id);
            messageRows.delete(id);
            rebuildMessages();
            schedulePersist();
          }
          const failure = e2eeErrorMessage(error);
          const code = error && typeof error === "object" ? asString((error as { code?: unknown }).code) : null;
          const message =
            code !== null && code !== undefined
              ? failure.message
              : error instanceof Error
                ? error.message
                : String(error);
          notice.set(message);
          return { ok: false, error: message };
        }
      }

      // 平文チャンネル: 下書きをすぐ消し、送信 ID ごとの送信待ちとして端末へ残してから要求する。
      const pending: PendingSend = {
        id,
        channel_id: active,
        thread_root_id: parentId ?? null,
        key,
        text,
        created_at: createdAt,
        status: "sending",
        attachments: pendingAttachments,
      };
      const nextDrafts = { ...drafts() };
      delete nextDrafts[key];
      drafts.set(nextDrafts);
      const currentRecovered = recoveredSends();
      if (key in currentRecovered) {
        const nextRecovered = { ...currentRecovered };
        delete nextRecovered[key];
        recoveredSends.set(nextRecovered);
      }
      pendingSends.set({ ...pendingSends(), [id]: pending });
      optimisticIds.add(id);
      messageRows.set(id, pendingMessageRow(pending, currentMe));
      rebuildMessages();
      // 要求を始める前に、送信待ちを端末へ書き終える。
      await persistCache();
      try {
        await apiFetch("/api/messages", {
          method: "POST",
          body: JSON.stringify({
            id,
            channel_id: active,
            content: text,
            ...(parentId ? { parent_id: parentId } : {}),
            ...(uploaded.length > 0 ? { attachment_ids: uploadedIds } : {}),
          }),
        });
        const existing = pendingSends()[id];
        const row = messageRows.get(id);
        if (existing) removePendingRecord(id, false);
        if (optimisticIds.has(id)) optimisticIds.delete(id);
        if (row && row.pending !== undefined) {
          const { pending: _pending, ...sent } = row;
          messageRows.set(id, sent);
          rebuildMessages();
        }
        await persistCache();
        return { ok: true, draftManaged: true };
      } catch (error) {
        const knownHttp = error instanceof ApiError;
        const message = error instanceof Error ? error.message : String(error);
        notice.set(message);
        if (knownHttp) {
          removePendingRecord(id, true);
          let restoredDraft = false;
          if (
            (drafts()[key] ?? "") === "" &&
            (composerAttachmentCounts.get(key) ?? 0) === 0
          ) {
            restoredDraft = true;
            if (text !== "") drafts.set({ ...drafts(), [key]: text });
            recoveredSends.set({
              ...recoveredSends(),
              [key]: {
                id,
                text,
                attachment_ids: uploadedIds,
                ...(pendingAttachments.length > 0
                  ? { attachments: pendingAttachments.map((attachment) => ({ ...attachment })) }
                  : {}),
              },
            });
          }
          syncPendingRows();
          await persistCache();
          return { ok: false, error: message, draftManaged: true, restoredDraft };
        }
        // 応答を確かめられない。送信待ちを残し、元の ID で届いたかを照合する。
        markPendingUnconfirmed(id);
        void confirmPendingSends();
        await persistCache();
        return { ok: false, error: message, draftManaged: true, pending: true };
      }
    },

    async createChannel(name, description, isPrivate, encrypted) {
      const trimmed = name.trim();
      if (!trimmed) return { ok: false, error: "" };
      const wantsEncrypted = encrypted === true && isPrivate;
      try {
        const response = await apiFetch("/api/channels", {
          method: "POST",
          body: JSON.stringify({
            channel_name: trimmed,
            description: description.trim() ? description.trim() : null,
            is_private: isPrivate,
            ...(wantsEncrypted ? { encrypted: true } : {}),
          }),
        });
        const raw: unknown = await response.json();
        const envelope =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : null;
        const data =
          envelope?.data && typeof envelope.data === "object" && !Array.isArray(envelope.data)
            ? (envelope.data as Record<string, unknown>)
            : envelope;
        const id = asString(data?.id);
        if (!id) throw new Error("Server returned an invalid channel");
        const currentMe = me();
        const channel: Channel = {
          id,
          channel_name: asString(data?.channel_name) ?? trimmed,
          description: asString(data?.description) ?? (description.trim() || null),
          created_user_id: asString(data?.created_user_id) ?? currentMe?.id ?? "",
          is_private: data?.is_private === undefined ? isPrivate : data.is_private === true,
          is_dm: false,
          encrypted: data?.encrypted === true || wantsEncrypted,
          membership_epoch: Number(asString(data?.membership_epoch) ?? "0") || 0,
          archive_at: null,
          deleted_at: null,
          created_at: null,
        };
        channelRows.set(id, channel);
        if (wantsEncrypted && data?.encrypted !== true) {
          rememberedEncryptedChannels.add(id);
          if (e2eeManager) void e2eeManager.setEncryptionReady(id).catch(() => {});
          notice.set(t("e2ee.errors.downgraded"));
        }
        rebuildChannels();
        if (currentMe) {
          membershipRows = { ...membershipRows, [`${id}:${currentMe.id}`]: true };
          rebuildMemberships();
        }
        selectChannelInternal(id);
        schedulePersist();
        if (!(wantsEncrypted && data?.encrypted !== true)) notice.set(null);
        return { ok: true, channelId: id };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        notice.set(message);
        return { ok: false, error: message };
      }
    },

    async createDm(targetUserIds, encrypted) {
      if (targetUserIds.length === 0) return { ok: false, error: "" };
      const wantsEncrypted = encrypted === true;
      try {
        const response = await apiFetch("/api/dms", {
          method: "POST",
          body: JSON.stringify({ target_user_ids: targetUserIds, encrypted: wantsEncrypted }),
        });
        const raw: unknown = await response.json();
        const envelope =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : null;
        const data =
          envelope?.data && typeof envelope.data === "object" && !Array.isArray(envelope.data)
            ? (envelope.data as Record<string, unknown>)
            : envelope;
        const id = asString(data?.id);
        if (!id) throw new Error("Server returned an invalid DM");
        const currentMe = me();
        const channel: Channel = {
          id,
          channel_name: asString(data?.channel_name) ?? `dm:group:${id}`,
          description: asString(data?.description),
          created_user_id: asString(data?.created_user_id) ?? currentMe?.id ?? "",
          is_private: true,
          is_dm: true,
          encrypted: data?.encrypted === true || wantsEncrypted,
          membership_epoch: Number(asString(data?.membership_epoch) ?? "0") || 0,
          archive_at: null,
          deleted_at: null,
          created_at: null,
        };
        channelRows.set(id, channel);
        if (wantsEncrypted && data?.encrypted !== true) {
          rememberedEncryptedChannels.add(id);
          if (e2eeManager) void e2eeManager.setEncryptionReady(id).catch(() => {});
          notice.set(t("e2ee.errors.downgraded"));
        }
        rebuildChannels();
        const nextMemberships = { ...membershipRows };
        if (currentMe) nextMemberships[`${id}:${currentMe.id}`] = true;
        for (const target of targetUserIds) nextMemberships[`${id}:${target}`] = true;
        membershipRows = nextMemberships;
        rebuildMemberships();
        selectChannelInternal(id);
        schedulePersist();
        if (!(wantsEncrypted && data?.encrypted !== true)) notice.set(null);
        return { ok: true, channelId: id };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        notice.set(message);
        return { ok: false, error: message };
      }
    },

    async encryptChannel(channelId) {
      const existing = channelRows.get(channelId);
      if (!existing) {
        const message = t("e2ee.convert.errors.notFound");
        return { ok: false, error: message };
      }
      try {
        const response = await apiFetch(`/api/channels/${encodeURIComponent(channelId)}/encrypt`, {
          method: "POST",
        });
        const raw: unknown = await response.json().catch(() => null);
        const envelope = parseJsonObject(raw);
        const data = parseJsonObject(envelope?.data) ?? envelope;
        if (!data || data.encrypted !== true) {
          const message = t("e2ee.errors.downgraded");
          notice.set(message);
          return { ok: false, error: message, code: "downgraded" };
        }
        rememberedEncryptedChannels.add(channelId);
        const current = channelRows.get(channelId) ?? existing;
        const nextEpoch = Number(asString(data.membership_epoch) ?? "");
        channelRows.set(channelId, {
          ...current,
          channel_name: asString(data.channel_name) ?? current.channel_name,
          encrypted: true,
          membership_epoch: Number.isFinite(nextEpoch) ? nextEpoch : current.membership_epoch,
        });
        if (e2eeManager) void e2eeManager.setEncryptionReady(channelId).catch(() => {});
        rebuildChannels();
        decryptVisibleMessages();
        schedulePersist();
        notice.set(t("e2ee.convert.success"));
        return { ok: true };
      } catch (error) {
        const message = encryptChannelErrorMessage(error);
        const code = error instanceof ApiError ? error.code : undefined;
        notice.set(message);
        return { ok: false, error: message, code };
      }
    },

    async fetchHomeTimeline(timeline, before, author, signal) {
      try {
        const params = new URLSearchParams();
        params.set("timeline", timeline);
        if (before) params.set("before", before);
        if (author) params.set("author", author);
        const response = await apiFetch(`/api/home?${params.toString()}`, {
          signal,
        });
        const raw: unknown = await response.json();
        const posts = Array.isArray(raw)
          ? raw
              .map(normalizeHomePost)
              .filter((post): post is HomePost => post !== null)
          : [];
        return { ok: true, posts };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async fetchApubStatus(signal) {
      try {
        const response = await apiFetch("/api/activitypub/status", { signal });
        const status = normalizeApubStatus(await response.json());
        if (!status) throw new Error("Invalid federation status response");
        return { ok: true, status };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async fetchApubFollows(signal) {
      try {
        const response = await apiFetch("/api/activitypub/follows", { signal });
        const raw: unknown = await response.json();
        if (!Array.isArray(raw)) throw new Error("Invalid follows response");
        const follows = raw
          .map(normalizeApubFollow)
          .filter((follow): follow is ApubFollow => follow !== null);
        return { ok: true, follows };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async searchApubUsers(query, signal) {
      try {
        const response = await apiFetch(
          `/api/activitypub/search?q=${encodeURIComponent(query)}`,
          { signal },
        );
        const raw: unknown = await response.json();
        if (!Array.isArray(raw)) throw new Error("Invalid user search response");
        const users = raw
          .map(normalizeApubSearchUser)
          .filter((user): user is ApubSearchUser => user !== null);
        return { ok: true, users };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async fetchApubAccount(actor, signal) {
      try {
        const response = await apiFetch(
          `/api/activitypub/accounts?actor=${encodeURIComponent(actor)}`,
          { signal },
        );
        const account = normalizeApubAccount(await response.json());
        if (!account) throw new Error("Invalid account response");
        return { ok: true, account };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async fetchApubProfile(signal) {
      try {
        const response = await apiFetch("/api/activitypub/profile", { signal });
        const profile = normalizeApubProfile(await response.json());
        if (!profile) throw new Error("Invalid profile response");
        return { ok: true, profile };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async updateApubProfile(displayName, summary) {
      try {
        const response = await apiFetch("/api/activitypub/profile", {
          method: "PUT",
          body: JSON.stringify({ display_name: displayName, summary }),
        });
        const profile = normalizeApubProfile(await response.json());
        if (!profile) throw new Error("Invalid profile response");
        apubSelfProfileVersion.update((version) => version + 1);
        return { ok: true, profile };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async fetchEmojiService(signal) {
      try {
        const response = await apiFetch("/api/emoji-service", { signal });
        const object = parseJsonObject(await response.json());
        if (!object || !("url" in object)) {
          throw new Error("Invalid emoji service response");
        }
        const url = asString(object.url);
        return { ok: true, url: url && url.trim() !== "" ? url : null };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async listManagedEmojis(signal) {
      try {
        const response = await apiFetch("/api/emojis", { signal });
        const emojis = parseManagedEmojis(await response.json());
        if (!emojis) throw new Error("Invalid emoji response");
        if (isCurrent()) applyManagedEmojiCatalog(emojis);
        return { ok: true, emojis };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async uploadManagedEmoji(input) {
      try {
        const response = await apiFetch("/api/emojis/upload", {
          method: "POST",
          body: JSON.stringify({
            name: input.name,
            previous_name: input.previousName ?? null,
            category: input.category,
            aliases: input.aliases,
            content_type: input.contentType,
            data: input.data,
          }),
        });
        const emoji = normalizeWorkspaceEmoji(await response.json());
        if (!emoji || !safeEmojiUrl(emoji.url)) {
          throw new Error("Invalid emoji response");
        }
        return { ok: true, emoji };
      } catch (error) {
        return emojiOperationError(error);
      }
    },

    async saveManagedEmoji(input) {
      try {
        const response = await apiFetch("/api/emojis", {
          method: "POST",
          body: JSON.stringify({
            name: input.name,
            previous_name: input.previousName ?? null,
            category: input.category,
            aliases: input.aliases,
            url: input.url,
          }),
        });
        const emoji = normalizeWorkspaceEmoji(await response.json());
        if (!emoji || !safeEmojiUrl(emoji.url)) {
          throw new Error("Invalid emoji response");
        }
        return { ok: true, emoji };
      } catch (error) {
        return emojiOperationError(error);
      }
    },

    async deleteManagedEmoji(name) {
      try {
        await apiFetch(`/api/emojis/${encodeURIComponent(name)}`, {
          method: "DELETE",
        });
        return { ok: true };
      } catch (error) {
        return emojiOperationError(error);
      }
    },

    async syncManagedEmojis() {
      try {
        await apiFetch("/api/emojis/sync", { method: "POST" });
        return { ok: true };
      } catch (error) {
        return emojiOperationError(error);
      }
    },

    async listWorkspaceAdmins(signal) {
      try {
        const response = await apiFetch("/api/users/admins", { signal });
        const admins = normalizeAdminUsers(await response.json());
        if (!admins) throw new Error("Invalid administrator list");
        return { ok: true, admins };
      } catch (error) {
        return actionError(error) as AdminUsersResult;
      }
    },

    async setWorkspaceAdmin(userId, isAdmin) {
      try {
        await apiFetch(`/api/users/${encodeURIComponent(userId)}/admin`, {
          method: "PATCH",
          body: JSON.stringify({ is_admin: isAdmin }),
        });
        if (me()?.id === userId) await refreshMeInternal();
        return { ok: true };
      } catch (error) {
        return actionError(error);
      }
    },

    async getDefaultChannels(signal) {
      try {
        const response = await apiFetch("/api/workspace/default-channels", { signal });
        const settings = normalizeDefaultChannelSettings(await response.json());
        if (!settings) throw new Error("Invalid default channels response");
        return { ok: true, settings };
      } catch (error) {
        return actionError(error) as DefaultChannelsResult;
      }
    },

    async updateDefaultChannels(channelIds) {
      try {
        const response = await apiFetch("/api/workspace/default-channels", {
          method: "PATCH",
          body: JSON.stringify({ channel_ids: channelIds }),
        });
        const settings = normalizeDefaultChannelSettings(await response.json());
        if (!settings) throw new Error("Invalid default channels response");
        return { ok: true, settings };
      } catch (error) {
        return actionError(error) as DefaultChannelsResult;
      }
    },

    async getThemeTopics(signal) {
      try {
        const response = await apiFetch("/api/workspace/theme-topics", { signal });
        const topics = normalizeThemeTopics(await response.json());
        if (!topics) throw new Error("Invalid theme topics response");
        themeTopics.set(topics);
        return { ok: true, topics };
      } catch (error) {
        return actionError(error) as ThemeTopicsResult;
      }
    },

    refreshThemeTopics() {
      return refreshThemeTopics();
    },

    async updateThemeTopics(topics) {
      try {
        const response = await apiFetch("/api/workspace/theme-topics", {
          method: "PATCH",
          body: JSON.stringify({ topics }),
        });
        const updated = normalizeThemeTopics(await response.json());
        if (!updated) throw new Error("Invalid theme topics response");
        themeTopics.set(updated);
        schedulePersist();
        return { ok: true, topics: updated };
      } catch (error) {
        return actionError(error) as ThemeTopicsResult;
      }
    },

    async getHomeSettings(signal) {
      try {
        const response = await apiFetch("/api/home/settings", { signal });
        const settings = normalizeHomeSettings(await response.json());
        if (!settings) throw new Error("Invalid home settings response");
        return { ok: true, settings };
      } catch (error) {
        return actionError(error) as HomeSettingsResult;
      }
    },

    async updateHomeSettings(pattern) {
      try {
        await apiFetch("/api/home/settings", {
          method: "PUT",
          body: JSON.stringify({ ltl_channel_pattern: pattern }),
        });
        return { ok: true };
      } catch (error) {
        return actionError(error);
      }
    },

    async getAppPostingSettings(signal) {
      try {
        const response = await apiFetch("/api/workspace/app-settings", { signal });
        const settings = normalizeAppPostingSettings(await response.json());
        if (!settings) throw new Error("Invalid app settings response");
        return { ok: true, settings };
      } catch (error) {
        return actionError(error) as AppPostingSettingsResult;
      }
    },

    async updateAppPostingSettings(enabled) {
      try {
        const response = await apiFetch("/api/workspace/app-settings", {
          method: "PATCH",
          body: JSON.stringify({ unjoined_posts_enabled: enabled }),
        });
        const settings = normalizeAppPostingSettings(await response.json());
        if (!settings) throw new Error("Invalid app settings response");
        return { ok: true, settings };
      } catch (error) {
        return actionError(error) as AppPostingSettingsResult;
      }
    },

    async fetchIntegrationStatuses(signal) {
      try {
        const response = await apiFetch("/api/integrations/status", { signal });
        const integrations = normalizeIntegrationStatuses(await response.json());
        if (!integrations) throw new Error("Invalid integration status response");
        return { ok: true, integrations };
      } catch (error) {
        return actionError(error) as IntegrationStatusResult;
      }
    },

    async listSlackImports(signal) {
      try {
        const response = await apiFetch("/api/admin/slack-imports", { signal });
        const imports = normalizeSlackImportList(await response.json());
        if (!imports) throw new Error("Invalid Slack import list");
        return { ok: true, imports };
      } catch (error) {
        return actionError(error) as SlackImportsResult;
      }
    },

    async getSlackImport(id, signal) {
      try {
        const response = await apiFetch(
          `/api/admin/slack-imports/${encodeURIComponent(id)}`,
          { signal },
        );
        const job = normalizeSlackImport(await response.json());
        if (!job) throw new Error("Invalid Slack import response");
        return { ok: true, job };
      } catch (error) {
        return actionError(error) as SlackImportResult;
      }
    },

    async uploadSlackImport(file, options) {
      const signal = options?.signal;
      try {
        const createdResponse = await apiFetch("/api/admin/slack-imports", {
          method: "POST",
          body: JSON.stringify({ file_name: file.name, file_size: file.size }),
          signal,
        });
        const created = normalizeSlackImportCreateResponse(await createdResponse.json());
        if (!created) throw new Error("Invalid Slack import response");
        options?.onCreated?.(created.import);
        options?.onProgress?.(null);
        const uploadResponse = await fetch(created.upload_url, {
          method: "PUT",
          headers: created.upload_headers,
          body: file,
          signal,
        });
        if (!uploadResponse.ok) {
          throw new Error(`Upload failed: HTTP ${uploadResponse.status}`);
        }
        options?.onProgress?.(1);
        const uploadedResponse = await apiFetch(
          `/api/admin/slack-imports/${encodeURIComponent(created.import.id)}/uploaded`,
          { method: "POST", signal },
        );
        const job = normalizeSlackImport(await uploadedResponse.json());
        if (!job) throw new Error("Invalid Slack import response");
        return { ok: true, job };
      } catch (error) {
        return actionError(error) as SlackImportResult;
      }
    },

    async startSlackImport(id, mappings) {
      try {
        const response = await apiFetch(
          `/api/admin/slack-imports/${encodeURIComponent(id)}/start`,
          { method: "POST", body: JSON.stringify({ mappings }) },
        );
        const job = normalizeSlackImport(await response.json());
        if (!job) throw new Error("Invalid Slack import response");
        return { ok: true, job };
      } catch (error) {
        return actionError(error) as SlackImportResult;
      }
    },

    async cancelSlackImport(id) {
      try {
        const response = await apiFetch(
          `/api/admin/slack-imports/${encodeURIComponent(id)}`,
          { method: "DELETE" },
        );
        const job = normalizeSlackImport(await response.json());
        if (!job) throw new Error("Invalid Slack import response");
        return { ok: true, job };
      } catch (error) {
        return actionError(error) as SlackImportResult;
      }
    },

    async fetchSlackImportFiles(id) {
      try {
        const response = await apiFetch(
          `/api/admin/slack-imports/${encodeURIComponent(id)}/fetch-files`,
          { method: "POST" },
        );
        const job = normalizeSlackImport(await response.json());
        if (!job) throw new Error("Invalid Slack import response");
        return { ok: true, job };
      } catch (error) {
        return actionError(error) as SlackImportResult;
      }
    },

    async listApps(signal) {
      try {
        const response = await apiFetch("/api/apps", { signal });
        const apps = normalizeAppList(await response.json());
        if (!apps) throw new Error("Invalid app list");
        return { ok: true, apps };
      } catch (error) {
        return actionError(error) as AppListResult;
      }
    },

    async getAppDetail(id, signal) {
      try {
        const response = await apiFetch(`/api/apps/${encodeURIComponent(id)}`, {
          signal,
        });
        const app = normalizeAppDetail(await response.json());
        if (!app) throw new Error("Invalid app detail");
        return { ok: true, app };
      } catch (error) {
        return actionError(error) as AppDetailResult;
      }
    },

    async runAppAction(id, action, body) {
      try {
        await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/actions/${encodeURIComponent(action)}`,
          {
            method: "POST",
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          },
        );
        return { ok: true };
      } catch (error) {
        return actionError(error);
      }
    },

    async createApp(name, description) {
      try {
        const response = await apiFetch("/api/apps", {
          method: "POST",
          body: JSON.stringify({
            name,
            description,
            manifest: NEW_APP_MANIFEST,
          }),
        });
        const object = parseJsonObject(await response.json());
        const id = asString(object?.id);
        if (!id) throw new Error("Invalid app creation response");
        return { ok: true, id };
      } catch (error) {
        return actionError(error) as AppCreateResult;
      }
    },

    async updateApp(id, body) {
      try {
        const response = await apiFetch(`/api/apps/${encodeURIComponent(id)}`, {
          method: "PATCH",
          body: JSON.stringify(body),
        });
        const object = parseJsonObject(await response.json());
        return {
          ok: true,
          updatedAt: asString(object?.updated_at) ?? undefined,
        };
      } catch (error) {
        return actionError(error) as AppUpdateResult;
      }
    },

    async fetchAppEventCatalog(signal) {
      try {
        const response = await apiFetch("/api/apps/events", { signal });
        const catalog = normalizeEventCatalog(await response.json());
        if (!catalog) throw new Error("Invalid event catalog");
        return { ok: true, catalog };
      } catch (error) {
        return actionError(error) as AppEventCatalogResult;
      }
    },

    async listAppCredentials(id, signal) {
      try {
        const response = await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/records/credentials`,
          { signal },
        );
        const credentials = normalizeAppCredentials(await response.json());
        if (!credentials) throw new Error("Invalid credential list");
        return { ok: true, credentials };
      } catch (error) {
        return actionError(error) as AppCredentialsResult;
      }
    },

    async issueAppToken(id) {
      try {
        const response = await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/actions/token`,
          { method: "POST" },
        );
        const raw: unknown = await response.json();
        const text = JSON.stringify(raw, null, 2);
        if (!text) throw new Error("Invalid token response");
        return { ok: true, token: text };
      } catch (error) {
        return actionError(error) as AppTokenResult;
      }
    },

    async fetchAppSigningSecret(id) {
      try {
        const response = await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/actions/connection`,
          { method: "POST" },
        );
        const object = parseJsonObject(await response.json());
        const secret = asString(object?.signing_secret);
        if (!secret) throw new Error("Invalid signing secret response");
        return { ok: true, secret };
      } catch (error) {
        return actionError(error) as AppSecretResult;
      }
    },

    async rotateAppSigningSecret(id) {
      try {
        const response = await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/actions/rotate-signing-secret`,
          { method: "POST" },
        );
        const object = parseJsonObject(await response.json());
        const secret = asString(object?.signing_secret);
        if (!secret) throw new Error("Invalid signing secret response");
        return { ok: true, secret };
      } catch (error) {
        return actionError(error) as AppSecretResult;
      }
    },

    async revokeAppCredential(id, credentialId) {
      try {
        await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/credentials/${encodeURIComponent(credentialId)}`,
          { method: "DELETE" },
        );
        return { ok: true };
      } catch (error) {
        return actionError(error);
      }
    },

    async listAppDeliveries(id, signal) {
      try {
        const response = await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/deliveries`,
          { signal },
        );
        const deliveries = normalizeAppDeliveries(await response.json());
        if (!deliveries) throw new Error("Invalid delivery list");
        return { ok: true, deliveries };
      } catch (error) {
        return actionError(error) as AppDeliveriesResult;
      }
    },

    async retryAppDelivery(id, deliveryId) {
      try {
        await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/deliveries/${encodeURIComponent(deliveryId)}/retry`,
          { method: "POST" },
        );
        return { ok: true };
      } catch (error) {
        return actionError(error);
      }
    },

    async listAppCollaborators(id, signal) {
      try {
        const response = await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/collaborators`,
          { signal },
        );
        const collaborators = normalizeAppCollaborators(await response.json());
        if (!collaborators) throw new Error("Invalid collaborator list");
        return { ok: true, collaborators };
      } catch (error) {
        return actionError(error) as AppCollaboratorsResult;
      }
    },

    async addAppCollaborator(id, userId) {
      try {
        await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/collaborators/${encodeURIComponent(userId)}`,
          { method: "PUT" },
        );
        return { ok: true };
      } catch (error) {
        return actionError(error);
      }
    },

    async removeAppCollaborator(id, userId) {
      try {
        await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/collaborators/${encodeURIComponent(userId)}`,
          { method: "DELETE" },
        );
        return { ok: true };
      } catch (error) {
        return actionError(error);
      }
    },

    async listAppVersions(id, signal) {
      try {
        const response = await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/records/versions`,
          { signal },
        );
        const versions = normalizeAppVersions(await response.json());
        if (!versions) throw new Error("Invalid version list");
        return { ok: true, versions };
      } catch (error) {
        return actionError(error) as AppVersionsResult;
      }
    },

    async listAppAudit(id, signal) {
      try {
        const response = await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/records/audit`,
          { signal },
        );
        const entries = normalizeAppAuditEntries(await response.json());
        if (!entries) throw new Error("Invalid audit log");
        return { ok: true, entries };
      } catch (error) {
        return actionError(error) as AppAuditResult;
      }
    },

    async listAppPostAudit(id, options, signal) {
      try {
        const params = new URLSearchParams({ category: "posts" });
        if (options?.beforeAt !== undefined && options.beforeId !== undefined) {
          params.set("before_at", options.beforeAt);
          params.set("before_id", options.beforeId);
        }
        const response = await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/records/audit?${params.toString()}`,
          { signal },
        );
        const entries = normalizeAppAuditEntries(await response.json());
        if (!entries) throw new Error("Invalid post audit log");
        return { ok: true, entries };
      } catch (error) {
        return actionError(error) as AppAuditResult;
      }
    },

    async listAppWebhooks(id, signal) {
      try {
        const response = await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/webhooks`,
          { signal },
        );
        const webhooks = normalizeAppWebhooks(await response.json());
        if (!webhooks) throw new Error("Invalid webhook list");
        return { ok: true, webhooks };
      } catch (error) {
        return actionError(error) as AppWebhooksResult;
      }
    },

    async createChannelWebhook(channelId, name, appId) {
      try {
        const response = await apiFetch(
          `/api/channels/${encodeURIComponent(channelId)}/webhooks`,
          {
            method: "POST",
            body: JSON.stringify({ name, app_id: appId }),
          },
        );
        const webhook = normalizeChannelWebhook(unwrapApiData(await response.json()));
        if (!webhook) throw new Error("Invalid webhook response");
        return { ok: true, webhook };
      } catch (error) {
        return actionError(error) as AppWebhookResult;
      }
    },

    async deleteChannelWebhook(channelId, webhookId) {
      try {
        await apiFetch(
          `/api/channels/${encodeURIComponent(channelId)}/webhooks/${encodeURIComponent(webhookId)}`,
          { method: "DELETE" },
        );
        return { ok: true };
      } catch (error) {
        return actionError(error);
      }
    },

    async rotateChannelWebhook(channelId, webhookId) {
      try {
        const response = await apiFetch(
          `/api/channels/${encodeURIComponent(channelId)}/webhooks/${encodeURIComponent(webhookId)}/rotate-secret`,
          { method: "POST" },
        );
        const webhook = normalizeChannelWebhook(unwrapApiData(await response.json()));
        if (!webhook) throw new Error("Invalid webhook response");
        return { ok: true, webhook };
      } catch (error) {
        return actionError(error) as AppWebhookResult;
      }
    },

    async setChannelWebhookApp(channelId, webhookId, appId) {
      try {
        const response = await apiFetch(
          `/api/channels/${encodeURIComponent(channelId)}/webhooks/${encodeURIComponent(webhookId)}/app`,
          {
            method: "POST",
            body: JSON.stringify({ app_id: appId }),
          },
        );
        const webhook = normalizeChannelWebhook(unwrapApiData(await response.json()));
        if (!webhook) throw new Error("Invalid webhook response");
        return { ok: true, webhook };
      } catch (error) {
        return actionError(error) as AppWebhookResult;
      }
    },

    async verifyAppEndpoint(id) {
      try {
        const response = await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/actions/verify-endpoint`,
          { method: "POST" },
        );
        const object = parseJsonObject(await response.json());
        return {
          ok: true,
          verifiedAt: asString(object?.verified_at) ?? undefined,
        };
      } catch (error) {
        return actionError(error) as AppEndpointVerifyResult;
      }
    },

    async revokeAppAuthorization(id) {
      try {
        await apiFetch(
          `/api/apps/${encodeURIComponent(id)}/authorization`,
          { method: "DELETE" },
        );
        return { ok: true };
      } catch (error) {
        return actionError(error);
      }
    },

    async fetchSipDirectory(signal) {
      try {
        const response = await apiFetch("/api/sip/lines", { signal });
        const directory = normalizeSipDirectory(await response.json());
        if (!directory) throw new Error("Invalid SIP directory");
        if (isCurrent()) {
          const connected = sipController.snapshot().lineId;
          if (connected) {
            const line = directory.lines.find((entry) => entry.id === connected);
            if (!line || !line.can_connect) sipController.disconnect();
          }
        }
        return { ok: true, directory };
      } catch (error) {
        return actionError(error) as SipDirectoryResult;
      }
    },

    async saveSipLine(id, input) {
      try {
        const response = await apiFetch(
          id ? `/api/sip/lines/${encodeURIComponent(id)}` : "/api/sip/lines",
          { method: "POST", body: JSON.stringify(input) },
        );
        const data = parseJsonObject(unwrapApiData(await response.json()));
        const savedId = id ?? asString(data?.id) ?? undefined;
        if (id && sipController.snapshot().lineId === id) {
          sipController.disconnect();
        }
        return { ok: true, id: savedId };
      } catch (error) {
        return actionError(error) as SipSaveResult;
      }
    },

    async deleteSipLine(id) {
      try {
        await apiFetch(`/api/sip/lines/${encodeURIComponent(id)}`, {
          method: "DELETE",
        });
        if (sipController.snapshot().lineId === id) {
          sipController.disconnect();
        }
        return { ok: true };
      } catch (error) {
        return actionError(error);
      }
    },

    sipConnect(lineId) {
      return sipController.connect(lineId);
    },

    sipDisconnect() {
      sipController.disconnect();
    },

    sipDial(number) {
      return sipController.dial(number);
    },

    sipAnswer() {
      return sipController.answer();
    },

    sipHangup() {
      return sipController.hangup();
    },

    sipToggleMute() {
      sipController.toggleMute();
    },

    sipDtmf(tone) {
      return sipController.dtmf(tone);
    },

    attachRtcWebView(post) {
      return rtcEngine instanceof WebViewRtcMediaEngine
        ? rtcEngine.attach(post)
        : () => {};
    },

    handleRtcPageMessage(data) {
      if (rtcEngine instanceof WebViewRtcMediaEngine) {
        rtcEngine.handleMessage(data);
      }
    },

    rtcPageFailed() {
      if (rtcEngine instanceof WebViewRtcMediaEngine) {
        rtcEngine.pageFailed();
      }
    },

    joinCall(channelId) {
      return callController.join(channelId);
    },

    leaveCall() {
      const phase = callController.snapshot().phase;
      if (phase === "connected" || phase === "connecting") {
        playCallSound("leave");
      }
      return callController.leave();
    },

    toggleCallMute() {
      return callController.toggleMute();
    },

    toggleCallCamera() {
      return callController.toggleCamera();
    },

    switchCallCamera() {
      callController.switchCamera();
    },

    setCallAudioProcessing(processing) {
      callController.setAudioProcessing(processing);
      void Storage.setItem(
        CALL_AUDIO_PROCESSING_STORAGE_KEY,
        JSON.stringify(callController.snapshot().audioProcessing),
      ).catch(() => {});
    },

    retryCallAudioProcessing() {
      callController.retryAudioProcessing();
    },

    refreshCallAudioDevices() {
      callController.listAudioDevices();
    },

    setCallMicrophone(deviceId) {
      callController.setMicrophone(deviceId);
    },

    setCallSpeaker(deviceId) {
      callController.setSpeaker(deviceId);
    },

    toggleCallScreenShare() {
      return callController.toggleScreenShare();
    },

    setCallVideoQuality(quality) {
      callController.setVideoQuality(quality);
    },

    toggleCallRemoteVideoPause() {
      callController.toggleRemoteVideoPause();
    },

    clearCallError() {
      callController.clearError();
    },

    async acceptCallInvite(inviteId) {
      try {
        const response = await apiFetch(
          `/api/call-invites/${encodeURIComponent(inviteId)}/accept`,
          { method: "POST" },
        );
        const data = parseJsonObject(await response.json());
        const channelId = asString(data?.channel_id);
        if (!channelId) return { ok: false, error: "failed" as const };
        callInviteRows.delete(inviteId);
        rebuildCallInvites();
        return { ok: true, channelId };
      } catch (error) {
        const status = error instanceof ApiError ? error.status : 0;
        if (status === 404 || status === 409) {
          callInviteRows.delete(inviteId);
          rebuildCallInvites();
          return { ok: false, error: "ended" as const };
        }
        return { ok: false, error: "failed" as const };
      }
    },

    async declineCallInvite(inviteId) {
      try {
        await apiFetch(`/api/call-invites/${encodeURIComponent(inviteId)}/decline`, {
          method: "POST",
        });
        callInviteRows.delete(inviteId);
        rebuildCallInvites();
      } catch (error) {
        const status = error instanceof ApiError ? error.status : 0;
        if (status === 404 || status === 409) {
          callInviteRows.delete(inviteId);
          rebuildCallInvites();
          return;
        }
        throw error;
      }
    },

    async cancelCallInvite(inviteId) {
      try {
        await apiFetch(`/api/call-invites/${encodeURIComponent(inviteId)}/cancel`, {
          method: "POST",
        });
        callInviteRows.delete(inviteId);
        rebuildCallInvites();
      } catch (error) {
        const status = error instanceof ApiError ? error.status : 0;
        if (status === 404 || status === 409) {
          callInviteRows.delete(inviteId);
          rebuildCallInvites();
          return;
        }
        throw error;
      }
    },

    async inviteToCall(channelId, userIds) {
      try {
        const response = await apiFetch(
          `/api/channels/${encodeURIComponent(channelId)}/call/invites`,
          {
            method: "POST",
            body: JSON.stringify({ user_ids: userIds }),
          },
        );
        const data = parseJsonObject(await response.json());
        const currentMe = me();
        const rawInvites = Array.isArray(data?.invites) ? data.invites : [];
        const now = Date.now();
        const created = new Date(now).toISOString();
        const expires = new Date(now + 30_000).toISOString();
        if (currentMe) {
          for (const raw of rawInvites) {
            const entry = parseJsonObject(raw);
            const id = asString(entry?.id);
            const inviteeId = asString(entry?.invitee_id);
            if (!id || !inviteeId) continue;
            callInviteRows.set(id, {
              id,
              channel_id: channelId,
              inviter_id: currentMe.id,
              invitee_id: inviteeId,
              status: "pending",
              created_at: created,
              expires_at: expires,
            });
          }
        }
        rebuildCallInvites();
        return true;
      } catch {
        return false;
      }
    },

    async setCallSoundsEnabled(enabled) {
      callSoundsEnabled.set(enabled);
      try {
        await Storage.setItem(CALL_SOUNDS_KEY, callSoundsStorageValue(enabled));
      } catch {
        // Keep the preference for this run when storage is unavailable.
      }
      if (enabled) {
        void ensureCallSoundsLoaded();
      } else {
        stopRingtone();
        stopRingback();
        for (const sound of callSoundObjects.values()) {
          try {
            sound.stop();
          } catch {
            // Already freed.
          }
        }
      }
      refreshCallInviteSounds();
    },

    attachCallMediaWebView(post) {
      return callMediaEngine instanceof WebViewMeshMediaEngine
        ? callMediaEngine.attach(post)
        : () => {};
    },

    handleCallMediaMessage(data) {
      if (callMediaEngine instanceof WebViewMeshMediaEngine) {
        callMediaEngine.handleMessage(data);
      }
    },

    callMediaPageFailed() {
      if (callMediaEngine instanceof WebViewMeshMediaEngine) {
        callMediaEngine.pageFailed();
      }
    },

    async followApubActor(actor) {
      try {
        await apiFetch("/api/activitypub/follows", {
          method: "POST",
          body: JSON.stringify({ actor }),
        });
        return { ok: true };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async unfollowApubActor(actor) {
      try {
        await apiFetch("/api/activitypub/follows", {
          method: "DELETE",
          body: JSON.stringify({ actor }),
        });
        return { ok: true };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async fetchHomeEntries(entries, timeline) {
      try {
        const response = await apiFetch("/api/home/entries", {
          method: "POST",
          body: JSON.stringify({ entries, timeline }),
        });
        const raw: unknown = await response.json();
        const posts = Array.isArray(raw)
          ? raw
              .map(normalizeHomePost)
              .filter((post): post is HomePost => post !== null)
          : [];
        return { ok: true, posts };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    openHomeLive(onRefresh) {
      const client = new HomeLiveClient({
        url() {
          const current = auth();
          if (!current) throw new Error("Not signed in");
          return homeLiveWebSocketUrl(current.apiBaseUrl);
        },
        headers: () => authHeaders(),
        onRefresh,
      });
      client.start();
      return { stop: () => client.stop() };
    },

    async fetchHomeThread(id) {
      try {
        const response = await apiFetch(`/api/home/${encodeURIComponent(id)}/thread`);
        const raw: unknown = await response.json();
        const posts = Array.isArray(raw)
          ? raw
              .map(normalizeHomePost)
              .filter((post): post is HomePost => post !== null)
          : [];
        return { ok: true, posts };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async uploadHomeImage(file) {
      const contentType = file.type.trim() || "application/octet-stream";
      const allowed = ["image/png", "image/jpeg", "image/gif", "image/webp"];
      if (!allowed.includes(contentType) || file.size <= 0 || file.size > 8 * 1024 * 1024) {
        const message = t("home.imageInvalid");
        notice.set(message);
        return { ok: false, error: message };
      }
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const data = bytesToBase64(bytes);
        const response = await apiFetch("/api/home/images", {
          method: "POST",
          body: JSON.stringify({ name: file.name, content_type: contentType, data }),
        });
        const raw: unknown = await response.json();
        const envelope = parseJsonObject(raw);
        const payload = parseJsonObject(envelope?.data) ?? envelope;
        const id = asString(payload?.id);
        if (!id) throw new Error("Invalid image response");
        const width = Number(asString(payload?.width) ?? "0");
        const height = Number(asString(payload?.height) ?? "0");
        return {
          ok: true,
          image: {
            id,
            width: Number.isFinite(width) ? width : 0,
            height: Number.isFinite(height) ? height : 0,
            blurhash: asString(payload?.blurhash) ?? "",
          },
        };
      } catch {
        const message = t("home.imageUploadFailed");
        notice.set(message);
        return { ok: false, error: message };
      }
    },

    async discardHomeImage(id) {
      try {
        await apiFetch(`/api/home/images/${encodeURIComponent(id)}`, { method: "DELETE" });
      } catch {
        // 下書きの破棄はベストエフォート。参照されない画像はサーバーが片付ける。
      }
    },

    async createHomePost(content, visibility, apub, inReplyTo, quotePostId, images) {
      const text = content.trim();
      const media = images ?? [];
      if (!text && media.length === 0) return { ok: false, error: "" };
      try {
        const response = await apiFetch("/api/home", {
          method: "POST",
          body: JSON.stringify({
            content: text,
            visibility,
            apub,
            ...(inReplyTo ? { in_reply_to: inReplyTo } : {}),
            ...(quotePostId ? { quote_post_id: quotePostId } : {}),
            ...(media.length > 0
              ? {
                  image_ids: media.map((item) => item.image_id),
                  image_descriptions: Object.fromEntries(
                    media
                      .filter((item) => (item.description ?? "").trim() !== "")
                      .map((item) => [item.image_id, (item.description ?? "").trim()]),
                  ),
                  sensitive_image_ids: media
                    .filter((item) => item.sensitive === true)
                    .map((item) => item.image_id),
                }
              : {}),
          }),
        });
        const raw: unknown = await response.json();
        const object =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : {};
        return { ok: true, id: asString(object.id) ?? undefined };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async editHomePost(id, content) {
      const text = content.trim();
      if (!text) return { ok: false, error: "" };
      try {
        await apiFetch(`/api/home/${encodeURIComponent(id)}`, {
          method: "PATCH",
          body: JSON.stringify({ content: text }),
        });
        return { ok: true };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        notice.set(message);
        return { ok: false, error: message };
      }
    },

    async deleteHomePost(id) {
      try {
        await apiFetch(`/api/home/${encodeURIComponent(id)}`, { method: "DELETE" });
        return { ok: true };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async setHomeReaction(postId, reaction, remove, emojiId) {
      try {
        await apiFetch("/api/activitypub/reactions", {
          method: remove ? "DELETE" : "POST",
          body: JSON.stringify({
            post_id: postId,
            reaction,
            ...(emojiId ? { emoji_id: emojiId } : {}),
          }),
        });
        notice.set(null);
        return { ok: true };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        notice.set(message);
        return { ok: false, error: message };
      }
    },

    async toggleHomeRepost(postId, reposted) {
      try {
        await apiFetch("/api/activitypub/reposts", {
          method: reposted ? "DELETE" : "POST",
          body: JSON.stringify({ post_id: postId }),
        });
        notice.set(null);
        return { ok: true };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        notice.set(message);
        return { ok: false, error: message };
      }
    },

    async togglePin(channelId) {
      try {
        const pinsResponse = await apiFetch("/api/channel-pins");
        const raw: unknown = await pinsResponse.json();
        const object =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : {};
        const data =
          object.data && typeof object.data === "object" && !Array.isArray(object.data)
            ? (object.data as Record<string, unknown>)
            : object;
        const version = typeof data.version === "number" ? data.version : 0;
        const pins = Array.isArray(data.pins) ? data.pins : [];
        const pinned = pins.some((entry) => {
          const pin = entry as Record<string, unknown>;
          return asString(pin.channel_id) === channelId;
        });
        if (pinned) {
          await apiFetch(
            `/api/channel-pins/${encodeURIComponent(channelId)}?expected_version=${version}`,
            { method: "DELETE" },
          );
          const next = { ...pinnedPositions };
          delete next[channelId];
          pinnedPositions = next;
        } else {
          await apiFetch("/api/channel-pins", {
            method: "POST",
            body: JSON.stringify({ channel_id: channelId, expected_version: version }),
          });
          const max = Math.max(-1, ...Object.values(pinnedPositions));
          pinnedPositions = { ...pinnedPositions, [channelId]: max + 1 };
        }
        pinnedChannels.set({ ...pinnedPositions });
        schedulePersist();
        notice.set(null);
        return { ok: true };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        notice.set(message);
        return { ok: false, error: message };
      }
    },

    notificationLevel(channelId) {
      return notificationLevelOf(channelId);
    },

    async setNotificationLevel(channelId, level) {
      const currentMe = me();
      if (!currentMe) return { ok: false, error: "Not signed in" };
      if (!channelRows.has(channelId)) {
        return { ok: false, error: "Channel not found" };
      }
      if (membershipRows[`${channelId}:${currentMe.id}`] !== true) {
        const text = t("notifications.notMember");
        notice.set(text);
        return { ok: false, error: text };
      }
      const previousOverride = notificationLevelOverrides[channelId];
      notificationLevelOverrides = {
        ...notificationLevelOverrides,
        [channelId]: { level, confirmed: false },
      };
      rebuildNotificationLevels();
      try {
        const response = await apiFetch(
          `/api/channels/${encodeURIComponent(channelId)}/notification-settings`,
          {
            method: "PATCH",
            body: JSON.stringify({ level }),
          },
        );
        const raw: unknown = await response.json().catch(() => null);
        const object =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : {};
        const data =
          object.data && typeof object.data === "object" && !Array.isArray(object.data)
            ? (object.data as Record<string, unknown>)
            : object;
        const saved = normalizeNotificationLevel(data.level) ?? level;
        notificationLevelOverrides = {
          ...notificationLevelOverrides,
          [channelId]: { level: saved, confirmed: true },
        };
        syncNotificationOverridesWithShape();
        rebuildNotificationLevels();
        notice.set(null);
        return { ok: true };
      } catch (error) {
        if (previousOverride) {
          notificationLevelOverrides = {
            ...notificationLevelOverrides,
            [channelId]: previousOverride,
          };
        } else {
          const next = { ...notificationLevelOverrides };
          delete next[channelId];
          notificationLevelOverrides = next;
        }
        rebuildNotificationLevels();
        const message = error instanceof Error ? error.message : String(error);
        notice.set(`${t("notifications.levelError")} ${message}`);
        return { ok: false, error: message };
      }
    },

    loadNotificationKeywords() {
      return updateNotificationKeywordsRpc(
        "GetNotificationKeywords",
        encodeGetNotificationKeywordsRequest(),
      );
    },

    addNotificationKeyword(keyword, inAppOnly) {
      return updateNotificationKeywordsRpc(
        "UpdateNotificationKeyword",
        encodeAddNotificationKeyword({ keyword, in_app_only: inAppOnly }),
      );
    },

    removeNotificationKeyword(keyword) {
      return updateNotificationKeywordsRpc(
        "UpdateNotificationKeyword",
        encodeRemoveNotificationKeyword(keyword),
      );
    },

    setNotificationKeywordDelivery(keyword, inAppOnly) {
      return updateNotificationKeywordsRpc(
        "UpdateNotificationKeyword",
        encodeSetNotificationKeywordDelivery({ keyword, in_app_only: inAppOnly }),
      );
    },

    workspaceEmoji(name) {
      return workspaceEmojiMap()[name] ?? null;
    },

    resolveUrl(url) {
      if (/^\/(?!\/)/.test(url)) {
        const current = auth();
        return current ? `${trimBaseUrl(current.apiBaseUrl)}${url}` : url;
      }
      return url;
    },

    loadLinkPreview(url) {
      return fetchLinkPreview(url);
    },

    refreshMe() {
      return refreshMeInternal();
    },

    async listChannelNotes(channelId, options) {
      return listChannelNotesRequest(channelId, options);
    },

    async getChannelNote(channelId, noteId) {
      try {
        const response = await apiFetch(
          `/api/channels/${encodeURIComponent(channelId)}/notes/${encodeURIComponent(noteId)}`,
        );
        const note = normalizeChannelNote(unwrapApiData(await response.json()));
        if (!note) throw new Error("Invalid note response");
        return { ok: true, note };
      } catch (error) {
        return actionError(error) as NoteResult;
      }
    },

    async createChannelNote(channelId, title, content) {
      try {
        const response = await apiFetch(
          `/api/channels/${encodeURIComponent(channelId)}/notes`,
          {
            method: "POST",
            body: JSON.stringify({ title: trimRustWhitespace(title), content }),
          },
        );
        const note = normalizeChannelNote(unwrapApiData(await response.json()));
        if (!note) throw new Error("Invalid note response");
        return { ok: true, note };
      } catch (error) {
        return actionError(error) as NoteResult;
      }
    },

    async updateChannelNote(channelId, noteId, title, content, version) {
      try {
        const response = await apiFetch(
          `/api/channels/${encodeURIComponent(channelId)}/notes/${encodeURIComponent(noteId)}`,
          {
            method: "PATCH",
            body: JSON.stringify({
              title: trimRustWhitespace(title),
              content,
              version,
            }),
          },
        );
        const note = normalizeChannelNote(unwrapApiData(await response.json()));
        if (!note) throw new Error("Invalid note response");
        return { ok: true, note };
      } catch (error) {
        return actionError(error) as NoteResult;
      }
    },

    async deleteChannelNote(channelId, noteId, version) {
      try {
        await apiFetch(
          `/api/channels/${encodeURIComponent(channelId)}/notes/${encodeURIComponent(noteId)}`,
          {
            method: "DELETE",
            body: JSON.stringify({ version, permanent: true }),
          },
        );
        return { ok: true };
      } catch (error) {
        return actionError(error);
      }
    },

    async reorderChannelNotes(channelId, expectedNoteIds, noteIds) {
      try {
        await apiFetch(
          `/api/channels/${encodeURIComponent(channelId)}/notes/order`,
          {
            method: "PATCH",
            body: JSON.stringify({
              expected_note_ids: expectedNoteIds,
              note_ids: noteIds,
            }),
          },
        );
        return { ok: true };
      } catch (error) {
        return actionError(error);
      }
    },

    async startZeeeOAuth(channelId) {
      try {
        const response = await apiFetch(
          `/api/channels/${encodeURIComponent(channelId)}/zeee-oauth`,
          { method: "POST" },
        );
        const data = parseJsonObject(unwrapApiData(await response.json()));
        const authorizeUrl = asString(data?.authorize_url);
        if (!authorizeUrl || !/^https?:\/\//i.test(authorizeUrl)) {
          throw new Error("Invalid Zeee authorization response");
        }
        return { ok: true, authorizeUrl };
      } catch (error) {
        return actionError(error) as ZeeeOAuthResult;
      }
    },

    async disconnectZeee() {
      let viewer: User;
      try {
        const response = await apiFetch("/api/users/me");
        const row = parseJsonObject(unwrapApiData(await response.json()));
        const user = row ? normalizeUser(row) : null;
        if (!user) throw new Error("Invalid user response");
        viewer = user;
        rememberCurrentUser(viewer);
      } catch (error) {
        return actionError(error) as ZeeeDisconnectResult;
      }
      if (viewer.zeee_connected !== true) {
        return {
          ok: true,
          revocationConfirmed: false,
          alreadyDisconnected: true,
        };
      }
      const path = viewer.zeee_revision
        ? `/api/zeee/oauth?expected_revision=${encodeURIComponent(viewer.zeee_revision)}`
        : "/api/zeee/oauth";
      let result: ZeeeDisconnectResult;
      try {
        const response = await apiFetch(path, { method: "DELETE" });
        const data = parseJsonObject(unwrapApiData(await response.json())) ?? {};
        result = {
          ok: true,
          revocationConfirmed: data.revocation_confirmed === true,
          alreadyDisconnected: data.already_disconnected === true,
        };
      } catch (error) {
        if (
          !(error instanceof ApiError) ||
          error.status === 408 ||
          error.status >= 500
        ) {
          return {
            ok: true,
            revocationConfirmed: false,
            statusUnknown: true,
          };
        }
        return actionError(error) as ZeeeDisconnectResult;
      }
      const refreshed = await refreshMeInternal();
      if (!refreshed) return { ...result, statusUnknown: true };
      if (refreshed.zeee_connected === true) return { ...result, reconnected: true };
      return result;
    },

    async listZeeeNotes(channelId, query, cursor, signal) {
      try {
        const params = new URLSearchParams({ query });
        if (cursor) params.set("cursor", cursor);
        const response = await apiFetch(
          `/api/channels/${encodeURIComponent(channelId)}/zeee-notes?${params.toString()}`,
          signal ? { signal } : {},
        );
        const catalogue = normalizeZeeeCatalogue(unwrapApiData(await response.json()));
        if (!catalogue) throw new Error("Invalid Zeee catalogue");
        return { ok: true, catalogue };
      } catch (error) {
        return actionError(error) as ZeeeCatalogueResult;
      }
    },

    async importZeeeNote(channelId, pageId) {
      try {
        const response = await apiFetch(
          `/api/channels/${encodeURIComponent(channelId)}/zeee-notes`,
          {
            method: "POST",
            body: JSON.stringify({ page_id: pageId }),
          },
        );
        const note = normalizeChannelNote(unwrapApiData(await response.json()));
        if (!note || note.channel_id !== channelId || note.zeee?.page_id !== pageId) {
          throw new Error("Invalid Zeee import response");
        }
        return { ok: true, note };
      } catch (error) {
        return actionError(error) as NoteResult;
      }
    },

    async unlinkZeeeNote(channelId, noteId, version) {
      try {
        const response = await apiFetch(
          `/api/channels/${encodeURIComponent(channelId)}/notes/${encodeURIComponent(noteId)}/zeee`,
          {
            method: "DELETE",
            body: JSON.stringify({ version }),
          },
        );
        const note = normalizeChannelNote(unwrapApiData(await response.json()));
        if (!note) throw new Error("Invalid note response");
        return { ok: true, note };
      } catch (error) {
        return actionError(error) as NoteResult;
      }
    },

    setTranslationEnabled(value) {
      translationEnabled.set(value);
      try {
        if (value) void Storage.setItem(TRANSLATION_KEY, "true");
        else void Storage.removeItem(TRANSLATION_KEY);
      } catch {
        // The lab preference is best-effort.
      }
    },

    async translateMessage(messageId, version, target) {
      const key = `${messageId}\u0000${version ?? ""}\u0000${target}`;
      const cached = translationCache.get(key);
      if (cached !== undefined) return { ok: true, text: cached };
      const pending = translationRequests.get(key);
      if (pending) {
        try {
          return { ok: true, text: await pending };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }
      const request = apiFetch("/api/translate", {
        method: "POST",
        body: JSON.stringify({ message_id: messageId, target_lang: target }),
      }).then(async (response) => {
        const raw: unknown = await response.json();
        const object =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : {};
        const data =
          object.data && typeof object.data === "object" && !Array.isArray(object.data)
            ? (object.data as Record<string, unknown>)
            : object;
        const text = asString(data.translated_text);
        if (!text) throw new Error("Invalid translation response");
        translationCache.set(key, text);
        while (translationCache.size > TRANSLATION_CACHE_LIMIT) {
          const oldest = translationCache.keys().next().value;
          if (oldest === undefined) break;
          translationCache.delete(oldest);
        }
        return text;
      });
      translationRequests.set(key, request);
      try {
        const text = await request;
        return { ok: true, text };
      } catch (error) {
        if (error instanceof ApiError) {
          return { ok: false, error: error.message, status: error.status, code: error.code };
        }
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      } finally {
        if (translationRequests.get(key) === request) translationRequests.delete(key);
      }
    },

    async translateDraft(channelId, text, target, form) {
      try {
        const response = await apiFetch("/api/translate", {
          method: "POST",
          body: JSON.stringify({
            channel_id: channelId,
            text,
            target_lang: target,
            ...(target === "ja" && form ? { form } : {}),
          }),
        });
        const raw: unknown = await response.json();
        const object =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : {};
        const data =
          object.data && typeof object.data === "object" && !Array.isArray(object.data)
            ? (object.data as Record<string, unknown>)
            : object;
        const translated = asString(data.translated_text);
        if (!translated) throw new Error("Invalid translation response");
        return { ok: true, text: translated };
      } catch (error) {
        if (error instanceof ApiError) {
          return {
            ok: false,
            error: error.message,
            status: error.status,
            code: error.code,
          };
        }
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async prepareEncryptionSetup() {
      const manager = e2eeManager;
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      try {
        const setup = await manager.prepareSetup();
        return { ok: true, recoveryKey: setup.recoveryKey };
      } catch (error) {
        const failure = e2eeErrorMessage(error);
        return { ok: false, error: failure.message, code: failure.code };
      }
    },

    async completeEncryptionSetup() {
      const manager = e2eeManager;
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      try {
        await manager.completeSetup();
        if (e2eeManager === manager) {
          e2eeStatus.set("unlocked");
          e2eeError.set(null);
          decryptVisibleMessages();
          manager.requestBackupSync();
        }
        return { ok: true };
      } catch (error) {
        const failure = e2eeErrorMessage(error);
        if (e2eeManager === manager && failure.code !== "E2EE_SSSS_CONFLICT") {
          e2eeError.set(failure.message);
          void refreshEncryptionStatus();
        }
        notice.set(failure.message);
        return { ok: false, error: failure.message, code: failure.code };
      }
    },

    async beginEncryptionReset() {
      const manager = e2eeManager;
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      try {
        const reset = await manager.beginReset();
        return { ok: true, recoveryKey: reset.recoveryKey };
      } catch (error) {
        const failure = e2eeErrorMessage(error);
        return { ok: false, error: failure.message, code: failure.code };
      }
    },

    async listEncryptionDevices() {
      const manager = e2eeManager;
      const currentMe = me();
      if (!manager || !currentMe) return { ok: false, error: t("e2ee.errors.notReady") };
      try {
        const rows = await manager.listDevices();
        const keysQuery = await manager.queryKeys([currentMe.id]);
        const selfSigningMap = parseJsonObject(keysQuery.self_signing_keys);
        const selfSigningKey = parseJsonObject(selfSigningMap?.[currentMe.id]);
        const keyValues = parseJsonObject(selfSigningKey?.keys);
        const selfSigning =
          keyValues && typeof keyValues.ed25519 === "string" ? keyValues.ed25519 : null;
        const signatures = Array.isArray(keysQuery.signatures) ? keysQuery.signatures : [];
        const devices: E2eeDevice[] = [];
        for (const entry of rows) {
          const row = parseJsonObject(entry);
          if (!row) continue;
          const deviceId = asString(row.device_id);
          if (!deviceId) continue;
          const created = asString(row.created_at) ?? "";
          const signed =
            selfSigning !== null &&
            signatures.some((signature) => {
              const item = parseJsonObject(signature);
              return (
                item !== null &&
                asString(item.signer_user_id) === currentMe.id &&
                asString(item.target_user_id) === currentMe.id &&
                asString(item.target_key_id) === deviceId &&
                asString(item.signer_key_id) === `ed25519:${selfSigning}`
              );
            });
          devices.push({
            device_id: deviceId,
            display_name: asString(row.display_name),
            created_at: created,
            last_seen_at: asString(row.last_seen_at),
            current: deviceId === manager.deviceId,
            signed,
          });
        }
        devices.sort((a, b) => b.created_at.localeCompare(a.created_at) || a.device_id.localeCompare(b.device_id));
        return { ok: true, devices };
      } catch (error) {
        const failure = e2eeErrorMessage(error);
        return { ok: false, error: failure.message };
      }
    },

    async renameEncryptionDevice(deviceId, displayName) {
      const manager = e2eeManager;
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      const name = displayName.trim();
      if (!name) return { ok: false, error: t("e2ee.devices.nameRequired") };
      try {
        await manager.renameDevice(deviceId, name);
        return { ok: true };
      } catch (error) {
        const failure = e2eeErrorMessage(error);
        notice.set(failure.message);
        return { ok: false, error: failure.message };
      }
    },

    async deleteEncryptionDevice(deviceId) {
      const manager = e2eeManager;
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      if (deviceId === manager.deviceId) {
        return { ok: false, error: t("e2ee.devices.cannotDeleteCurrent") };
      }
      try {
        await manager.deleteDevice(deviceId);
        return { ok: true };
      } catch (error) {
        const failure = e2eeErrorMessage(error);
        notice.set(failure.message);
        return { ok: false, error: failure.message };
      }
    },

    async listEncryptionKeySlots() {
      const manager = e2eeManager;
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      try {
        const slots = await manager.listKeySlots();
        return { ok: true, slots };
      } catch (error) {
        const failure = e2eeErrorMessage(error);
        return { ok: false, error: failure.message };
      }
    },

    async prepareEncryptionRecoverySlot(recoveryKey) {
      const manager = e2eeManager;
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      const key = recoveryKey.trim();
      if (!key) return { ok: false, error: t("e2ee.errors.invalidRecoveryKey") };
      try {
        const prepared = await manager.prepareRecoverySlot(key);
        return {
          ok: true,
          recoveryKey: prepared.recoveryKey,
          keyId: prepared.keyId,
          slot: prepared.slot,
        };
      } catch (error) {
        const failure = e2eeErrorMessage(error);
        return { ok: false, error: failure.message, code: failure.code };
      }
    },

    async saveEncryptionRecoverySlot(keyId, slot) {
      const manager = e2eeManager;
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      try {
        await manager.saveRecoverySlot(keyId, slot);
        return { ok: true };
      } catch (error) {
        const failure = e2eeErrorMessage(error);
        if (failure.code !== "E2EE_SSSS_CONFLICT") notice.set(failure.message);
        return { ok: false, error: failure.message, code: failure.code };
      }
    },

    async deleteEncryptionKeySlot(slotId) {
      const manager = e2eeManager;
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      try {
        await manager.deleteKeySlot(slotId);
        return { ok: true };
      } catch (error) {
        const failure = e2eeErrorMessage(error);
        notice.set(failure.message);
        return { ok: false, error: failure.message, code: failure.code };
      }
    },

    async requestEncryptionVerification(userId) {
      const manager = e2eeManager;
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      try {
        const update = await manager.sasRequest(userId);
        upsertSasView(update.view);
        if (update.view.phase === "done") void saveSas(update.view.transaction_id);
        return { ok: true, transactionId: update.view.transaction_id };
      } catch (error) {
        const failure = sasErrorMessage(error);
        notice.set(failure.message);
        return { ok: false, error: failure.message, code: failure.code };
      }
    },

    async acceptEncryptionVerification(transactionId) {
      return await performSasAction(transactionId, (manager) =>
        manager.sasAccept(transactionId),
      );
    },

    async startEncryptionVerificationSas(transactionId) {
      return await performSasAction(transactionId, (manager) =>
        manager.sasStartSas(transactionId),
      );
    },

    async confirmEncryptionVerification(transactionId) {
      const manager = e2eeManager;
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      startSasReauth(transactionId);
      const result = await performSasAction(transactionId, (m) =>
        m.sasConfirm(transactionId),
      );
      if (!result.ok) sasReauths.delete(transactionId);
      return result;
    },

    async mismatchEncryptionVerification(transactionId) {
      return await performSasAction(transactionId, (manager) =>
        manager.sasMismatch(transactionId),
      );
    },

    async cancelEncryptionVerification(transactionId) {
      const result = await performSasAction(transactionId, (manager) =>
        manager.sasCancel(transactionId),
      );
      sasReauths.delete(transactionId);
      return result;
    },

    async confirmEncryptionVerificationQr(transactionId) {
      const manager = e2eeManager;
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      startSasReauth(transactionId);
      const result = await performSasAction(transactionId, (m) =>
        m.sasConfirmQr(transactionId),
      );
      if (!result.ok) sasReauths.delete(transactionId);
      return result;
    },

    async scanEncryptionVerificationQr(transactionId, imageBytes) {
      const manager = e2eeManager;
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      const entry = sasEntries().find((item) => item.view.transaction_id === transactionId);
      if (!entry || entry.busy) return { ok: false, error: "" };
      patchSasEntry(transactionId, { busy: true, error: null });
      try {
        const result = await manager.sasScanQr(transactionId, imageBytes);
        patchSasEntry(transactionId, { busy: false });
        if (result.status === "noQr") {
          return { ok: false, status: "noQr", error: t("e2ee.qr.noQrImage") };
        }
        if (result.status === "retry") {
          return { ok: false, status: "retry", error: t("e2ee.qr.otherCode") };
        }
        if (result.update) applySasUpdate(result.update);
        return { ok: true, status: "accepted" };
      } catch (error) {
        const failure = sasErrorMessage(error);
        patchSasEntry(transactionId, { busy: false, error: failure.code });
        return {
          ok: false,
          status: "accepted",
          error: failure.message,
          code: failure.code,
        };
      }
    },

    async retrySaveEncryptionVerification(transactionId) {
      const manager = e2eeManager;
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      sasReauths.delete(transactionId);
      startSasReauth(transactionId);
      await saveSas(transactionId);
      return { ok: true };
    },

    async dismissEncryptionVerification(transactionId) {
      const manager = e2eeManager;
      const entry = sasEntries().find((item) => item.view.transaction_id === transactionId);
      if (
        manager &&
        entry &&
        entry.view.phase !== "done" &&
        entry.view.phase !== "cancelled"
      ) {
        try {
          await manager.sasCancel(transactionId);
        } catch {
          // 閉じるのを止めない。
        }
      }
      try {
        manager?.sasForget(transactionId);
      } catch {
        // すでにない。
      }
      sasReauths.delete(transactionId);
      sasEntries.set(
        sasEntries().filter((item) => item.view.transaction_id !== transactionId),
      );
      updateSasExpireTimer();
    },

    async unlockEncryption(recoveryKey) {
      const manager = e2eeManager;
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      const trimmed = recoveryKey.trim();
      if (!trimmed) {
        return { ok: false, error: t("e2ee.errors.invalidRecoveryKey") };
      }
      try {
        await manager.unlockWithRecoveryKey(trimmed);
        if (e2eeManager === manager) {
          e2eeStatus.set("unlocked");
          e2eeError.set(null);
          decryptVisibleMessages();
          manager.requestBackupSync();
        }
        return { ok: true };
      } catch (error) {
        const failure = e2eeErrorMessage(error);
        if (e2eeManager === manager) {
          e2eeError.set(failure.message);
          void refreshEncryptionStatus();
        }
        notice.set(failure.message);
        return { ok: false, error: failure.message, code: failure.code };
      }
    },

    refreshRevocationStatus,

    async startEncryptionRevocation(scope, recoveryKey, deviceIds, replacing) {
      const manager = e2eeManager;
      const current = auth();
      const currentMe = me();
      if (!manager || !current || !currentMe) {
        return { ok: false, error: t("e2ee.errors.notReady") };
      }
      const key = recoveryKey.trim();
      if (!key) return { ok: false, error: t("e2ee.errors.invalidRecoveryKey") };
      try {
        const secretStorage = await validateRevocationRecoveryKey(manager, key);
        const uniqueDevices = [...new Set(deviceIds)].filter(
          (id) => id !== "" && id !== manager.deviceId,
        );
        await manager.saveRevocationIntent({ scope, deleted_devices: uniqueDevices });
        e2eeRevocationIntent.set({ scope, deleted_devices: uniqueDevices });
        await deleteDevicesForRevocation(manager, uniqueDevices);
        const summary = await beginRevocation(manager, currentMe.id, {
          scope,
          recoveryKey: key,
          secretStorage,
          deletedDevices: uniqueDevices,
          replacing: replacing ?? null,
        });
        e2eeRevocationStatus.set(summary);
        e2eeRevocationIntent.set(null);
        e2eeError.set(null);
        const newKey = scope === "full" ? newRevocationRecoveryKey(manager) : undefined;
        return { ok: true, summary, recoveryKey: newKey };
      } catch (error) {
        const failure = revocationErrorMessage(error, t);
        const code = error && typeof error === "object" ? asString((error as { code?: unknown }).code) ?? undefined : undefined;
        notice.set(failure);
        return { ok: false, error: failure, code };
      }
    },

    newEncryptionRevocationRecoveryKey() {
      const manager = e2eeManager;
      if (!manager) return null;
      try {
        return newRevocationRecoveryKey(manager);
      } catch {
        return null;
      }
    },

    async resumeEncryptionRevocation(recoveryKey) {
      const manager = e2eeManager;
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      const key = recoveryKey.trim();
      if (!key) return { ok: false, error: t("e2ee.errors.invalidRecoveryKey") };
      try {
        const summary = await resumeRevocation(manager, key);
        e2eeRevocationStatus.set(summary);
        e2eeError.set(null);
        return { ok: true, summary };
      } catch (error) {
        const failure = revocationErrorMessage(error, t);
        const code = error && typeof error === "object" ? asString((error as { code?: unknown }).code) ?? undefined : undefined;
        return { ok: false, error: failure, code };
      }
    },

    async continueEncryptionRevocation() {
      const manager = e2eeManager;
      const currentMe = me();
      if (!manager || !currentMe) return { ok: false, error: t("e2ee.errors.notReady") };
      try {
        const summary = await continueRevocation(manager, currentMe.id, (next) => {
          e2eeRevocationStatus.set(next);
        });
        e2eeRevocationStatus.set(null);
        e2eeRevocationIntent.set(null);
        e2eeError.set(null);
        if (e2eeManager === manager) {
          e2eeStatus.set("unlocked");
          manager.requestBackupSync();
        }
        return { ok: true, summary };
      } catch (error) {
        const failure = revocationErrorMessage(error, t);
        const code = error && typeof error === "object" ? asString((error as { code?: unknown }).code) ?? undefined : undefined;
        notice.set(failure);
        await refreshRevocationStatus();
        return { ok: false, error: failure, code };
      }
    },

    async abandonEncryptionRevocation() {
      const manager = e2eeManager;
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      try {
        await abandonRevocation(manager);
        e2eeRevocationStatus.set(null);
        e2eeRevocationIntent.set(null);
        return { ok: true };
      } catch (error) {
        const failure = revocationErrorMessage(error, t);
        return { ok: false, error: failure };
      }
    },

    refreshEncryptionStatus,

    decryptedMessage(id) {
      return decryptedMessages()[id] ?? null;
    },

    channelLinkRequest,
    parseChannelLinkHref,
    analyzeChannelLinks,
    channelLinkExcerpt,
    channelLinkInfo,
    ensureChannelLinkTargets,
    navigateToChannelLink,
    consumeChannelLink,

    isChannelEncrypted,

    async joinChannel(channelId) {
      try {
        await apiFetch(`/api/channels/${encodeURIComponent(channelId)}/join`, {
          method: "POST",
        });
        notice.set(null);
        return { ok: true };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        notice.set(message);
        return { ok: false, error: message };
      }
    },

    async markChannelRead(channelId, messageId) {
      try {
        await apiFetch(`/api/channels/${encodeURIComponent(channelId)}/read-state`, {
          method: "POST",
          body: JSON.stringify({ message_id: messageId }),
        });
        const existing = readStateRows[channelId] ?? {
          channel_id: channelId,
          has_unread: false,
          last_read_at: null,
          unread_count: null,
          unread_count_truncated: false,
          first_unread_at: null,
        };
        readStateRows = {
          ...readStateRows,
          [channelId]: {
            ...existing,
            has_unread: false,
            unread_count: 0,
            unread_count_truncated: false,
            first_unread_at: null,
          },
        };
        readStates.set({ ...readStateRows });
        schedulePersist();
      } catch {
        // Read-state updates are best-effort.
      }
    },

    getDraft(key) {
      return drafts()[key] ?? "";
    },

    setDraft(key, value) {
      const current = drafts();
      if ((current[key] ?? "") === value) return;
      const next = { ...current };
      if (value === "") delete next[key];
      else next[key] = value;
      drafts.set(next);
      // 本文を変えたら（空にしたときも）、戻した送信の元 ID は使わない。
      const recovered = recoveredSends();
      if (key in recovered) {
        const nextRecovered = { ...recovered };
        delete nextRecovered[key];
        recoveredSends.set(nextRecovered);
      }
      schedulePersist();
    },

    clearDraft(key) {
      const current = drafts();
      const recovered = recoveredSends();
      if (!(key in current) && !(key in recovered)) return;
      if (key in current) {
        const next = { ...current };
        delete next[key];
        drafts.set(next);
      }
      if (key in recovered) {
        const nextRecovered = { ...recovered };
        delete nextRecovered[key];
        recoveredSends.set(nextRecovered);
      }
      schedulePersist();
    },

    setComposerAttachmentCount(key, count) {
      if (count <= 0) composerAttachmentCounts.delete(key);
      else composerAttachmentCounts.set(key, count);
    },

    recheckPendingSends() {
      void confirmPendingSends();
    },

    async recoverPendingSend(id) {
      const pending = pendingSends()[id];
      if (!pending || pending.status !== "failed") return { ok: false, error: "" };
      const key = pending.key;
      const draftText = drafts()[key] ?? "";
      if (draftText !== "" || (composerAttachmentCounts.get(key) ?? 0) > 0) {
        const message = t("chat.sendDraftFirst");
        notice.set(message);
        return { ok: false, error: message };
      }
      removePendingRecord(id, true);
      if (pending.text !== "") drafts.set({ ...drafts(), [key]: pending.text });
      recoveredSends.set({
        ...recoveredSends(),
        [key]: {
          id: pending.id,
          text: pending.text,
          attachment_ids: pending.attachments
            .map((attachment) => attachment.id)
            .filter((attachmentId): attachmentId is string => typeof attachmentId === "string" && attachmentId !== ""),
          ...(pending.attachments.length > 0
            ? { attachments: pending.attachments.map((attachment) => ({ ...attachment })) }
            : {}),
        },
      });
      syncPendingRows();
      await persistCache();
      return { ok: true, draftManaged: true };
    },

    isMember(channelId, userId) {
      const id = userId ?? me()?.id;
      if (!id) return false;
      return memberships()[`${channelId}:${id}`] === true;
    },

    joinedChannels() {
      const currentMe = me();
      if (!currentMe) return [];
      const memberKeys = memberships();
      const pinned = pinnedChannels();
      return channels()
        .filter(
          (channel) => channel.is_dm || memberKeys[`${channel.id}:${currentMe.id}`] === true,
        )
        .sort((a, b) => {
          const pa = pinned[a.id];
          const pb = pinned[b.id];
          if (pa !== undefined && pb !== undefined) return pa - pb;
          if (pa !== undefined) return -1;
          if (pb !== undefined) return 1;
          return a.channel_name.localeCompare(b.channel_name) || a.id.localeCompare(b.id);
        });
    },

    publicChannels() {
      const currentMe = me();
      if (!currentMe) return [];
      const memberKeys = memberships();
      return channels().filter(
        (channel) =>
          !channel.is_dm &&
          !channel.is_private &&
          memberKeys[`${channel.id}:${currentMe.id}`] !== true,
      );
    },

    authorName: authorNameOf,
    authorAvatar: authorAvatarOf,

    channelTitle(channel) {
      if (!channel.is_dm) return channel.channel_name;
      const ids = parseOneToOneDmIds(channel.channel_name);
      if (ids) {
        const currentMe = me();
        const peer = ids.find((id) => id !== currentMe?.id) ?? ids[0];
        const user = users()[peer];
        if (currentMe && peer === currentMe.id) {
          return t("chat.selfDm", { name: displayNameOf(currentMe) });
        }
        return user ? displayNameOf(user) : t("chat.directMessage");
      }
      if (channel.channel_name.startsWith("dm:group:")) return t("chat.groupDm");
      return t("chat.directMessage");
    },

    channelDescription(channel) {
      return channel.description?.trim() || "";
    },

    dispose() {
      if (persistTimer !== null) {
        clearTimeout(persistTimer);
        persistTimer = null;
      }
      if (auth() && cacheUserId) void persistCache();
      disposed = true;
      notificationPressDispose?.();
      notificationPressDispose = null;
      pushClickDispose?.();
      pushClickDispose = null;
      pendingNotificationPress = null;
      loginAbort?.abort();
      loginAbort = null;
      sipController.disconnect();
      rtcEngine.dispose();
      callController.dispose();
      stopRingtone();
      stopRingback();
      for (const sound of callSoundObjects.values()) {
        try {
          sound.stop();
          sound.dispose();
        } catch {
          // Already freed.
        }
      }
      callSoundObjects.clear();
      nativePushController.dispose();
      stopSubscriptions();
    },
  };

  try {
    const dispose = Notifications.on("press", (press) => {
      handleDeviceNotificationPress(press.id);
    });
    if (typeof dispose === "function") notificationPressDispose = dispose;
  } catch {
    // The platform shows no notifications or the capability is unavailable.
  }

  try {
    const dispose = host.on("push.click", (payload) => {
      if (!disposed) handlePushNotificationClick(payload);
    });
    if (typeof dispose === "function") pushClickDispose = dispose;
  } catch {
    // Web push clicks only arrive when the host bridges the browser service worker.
  }

  return session;
}
