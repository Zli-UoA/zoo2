import { signal, Storage, type NotificationPermission, type Signal } from "nsh";
import { type E2eeKeySlot, type E2eeStatus, type RevocationScope, type RevocationSummary, type SasScanResult, type SasView } from "../e2ee";
import { type RevocationIntent } from "../revocation";
import { DEFAULTS, trimBaseUrl, type DevSettings, type OidcSettings, type StoredAuth } from "../auth";
import { ShapeStream } from "../electric";
import { type ChannelLinkInfo, type ChannelLinkPlan, type ChannelLinkTarget } from "../channelLinks";
import { type WebPushConfigResult, type WebPushDeleteResult, type WebPushHostStatus, type WebPushSaveResult, type WebPushSubscribeResult, type WebPushSubscription, type WebPushUnsubscribeResult } from "../webPush";
import { type SipDirectory, type SipLineInput, type SipState } from "../sip";
import { type CallInvite, type CallState } from "../call";
import type { TranslationForm, TranslationTarget } from "../translation";
import { type MeshAudioProcessing } from "../meshMedia";
import { type AppAction, type AppAuditEntry, type AppCollaborator, type AppCredential, type AppDelivery, type AppDetail, type AppSummary, type AppVersion, type AppWebhooks, type ChannelWebhook, type EventCatalog } from "../apps";
import { type AdminUsers, type AppPostingSettings, type DefaultChannelSettings, type HomeSettings, type IntegrationStatus, type SlackChannelMapping, type SlackImport, type ThemeTopic } from "../admin";
import { type NativePushState } from "../nativePush";
import { asString, type ApubAccount, type ApubFollow, type ApubNotification, type ApubProfile, type ApubSearchUser, type ApubStatus, type AttachmentDisplay, type Channel, type ChannelNote, type ChannelNoteSummary, type DecryptedMessage, type EmojiSaveInput, type EmojiUploadInput, type EncryptedAttachmentInfo, type HomeImageInput, type HomeImageUploaded, type HomePost, type LinkPreviewData, type Message, type NotificationItem, type NotificationKeyword, type NotificationLevel, type PendingSend, type ReadState, type RecoveredSend, type Row, type SearchKind, type SearchPage, type ThreadListPage, type User, type ZeeeCatalogue, type WorkspaceEmoji } from "../types";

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
  /** 送信開始後にセッションが切り替わったため、下書き復元などを中止した。 */
  sessionChanged?: boolean;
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

export const PREFS_KEY = "zoo.nsh.login";
export const CACHE_KEY = "zoo.nsh.cache.v2";
/** 以前の全ユーザー共通キャッシュ。同じ開発ユーザー・接続のときだけ移行用に読む。 */
export const LEGACY_CACHE_KEY = "zoo.nsh.cache.v1";

/** 接続先と認証設定を識別する。ユーザー ID と組み合わせて保存先を分ける。 */
export function cacheAuthScope(auth: StoredAuth): string {
  if (auth.mode === "dev") {
    return `dev:${trimBaseUrl(auth.apiBaseUrl)}:${auth.devUserId}`;
  }
  return `oidc:${trimBaseUrl(auth.apiBaseUrl)}:${trimBaseUrl(auth.issuer)}:${auth.clientId}:${auth.resource.trim()}`;
}

export function knownAuthUserId(auth: StoredAuth): string | null {
  if (auth.mode === "dev") return auth.devUserId;
  return auth.userId ?? null;
}

export function cacheStorageKey(auth: StoredAuth, userId: string): string {
  return `${CACHE_KEY}:${encodeURIComponent(cacheAuthScope(auth))}:${encodeURIComponent(userId)}`;
}
export const EMOJI_CACHE_KEY = "zoo.nsh.emojis.v1";
export const TRANSLATION_KEY = "zoo.nsh.labs.translation";
export const DEVICE_NOTIFICATIONS_KEY = "zoo.nsh.notifications.enabled";
export const NATIVE_PUSH_PREFS_KEY = "zoo.nsh.nativePush.preferences";
export const PENDING_E2EE_DELETIONS_KEY = "zoo.nsh.e2ee.pending_deletions";
export const REAUTH_CACHE_KEY = "zoo.nsh.reauth.cache";
export const DND_REFRESH_MS = 5 * 60 * 1000;

export interface PendingE2eeDeletion {
  baseUrl: string;
  userId: string;
  deviceId: string;
}

export async function loadPendingE2eeDeletions(): Promise<PendingE2eeDeletion[]> {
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

export async function savePendingE2eeDeletions(list: PendingE2eeDeletion[]): Promise<void> {
  try {
    if (list.length === 0) await Storage.removeItem(PENDING_E2EE_DELETIONS_KEY);
    else await Storage.setItem(PENDING_E2EE_DELETIONS_KEY, JSON.stringify(list));
  } catch {
    // Best-effort; the server-side device is deleted again on the next explicit logout.
  }
}
export const TRANSLATION_CACHE_LIMIT = 200;
export const EMOJI_CACHE_TTL = 24 * 60 * 60 * 1000;
export const EMOJI_ACCOUNTS_TTL = 60 * 1000;
export const CACHE_VERSION = 1;
export const MAX_CACHED_CHANNELS = 20;
export const MAX_CACHED_MESSAGES = 150;
export const MAX_CACHED_PARENT_MESSAGES = 50;
export const MAX_CACHED_REPLY_MESSAGES = 100;

/** オフライン用の控えでも、親投稿の枠を返信と分けて残す。 */
export function selectCachedMessages(messages: Message[]): Message[] {
  const newest = (a: Message, b: Message) =>
    messageOrder(b) - messageOrder(a) || b.id.localeCompare(a.id);
  const parents = messages
    .filter((message) => !message.parent_id)
    .sort(newest)
    .slice(0, MAX_CACHED_PARENT_MESSAGES);
  const replies = messages
    .filter((message) => message.parent_id)
    .sort(newest)
    .slice(0, MAX_CACHED_REPLY_MESSAGES);
  return [...parents, ...replies];
}

export interface EmojiCacheData {
  version: 1;
  baseUrl: string;
  emojis: WorkspaceEmoji[];
  shortcodes: Record<string, string>;
  fetchedAt: number;
}

export interface CacheData {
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

export function defaultPrefs(): LoginPrefs {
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

export function parsePrefs(raw: string | null): LoginPrefs {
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

export function newId(): string {
  const maybeCrypto = crypto as { randomUUID?: () => string };
  if (typeof maybeCrypto.randomUUID === "function") return maybeCrypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((value) => value.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function notificationTime(value: string): number {
  if (!value) return 0;
  const normalized = value.includes(" ") && !value.includes("T") ? value.replace(" ", "T") : value;
  const time = Date.parse(/[zZ]|[+-]\d\d(?::?\d\d)?$/.test(normalized) ? normalized : `${normalized}Z`);
  return Number.isNaN(time) ? 0 : time;
}

export function messageOrderLike(value: string): number {
  return notificationTime(value);
}

export function messageOrder(message: Message): number {
  const raw = message.created_at;
  if (!raw) return 0;
  const normalized = raw.includes(" ") && !raw.includes("T") ? raw.replace(" ", "T") : raw;
  const time = Date.parse(/[zZ]|[+-]\d\d(?::?\d\d)?$/.test(normalized) ? normalized : `${normalized}Z`);
  return Number.isNaN(time) ? 0 : time;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly body?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export class LinkedChannelClosedError extends Error {}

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
  messagesHasOlder: Signal<boolean>;
  messagesLoadingOlder: Signal<boolean>;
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
  loadOlderMessages(): Promise<void>;
  openThread(messageId: string): void;
  reconnectShapes(): void;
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
  ): Promise<{ ok: boolean; attachment?: AttachmentDisplay; error?: string; sessionChanged?: boolean }>;
  uploadEncryptedAttachment(
    channelId: string,
    file: File,
  ): Promise<{ ok: boolean; attachment?: EncryptedAttachmentInfo; error?: string; sessionChanged?: boolean }>;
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
  removeRecoveredAttachment(key: string, attachmentId: string): void;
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

export type LinkedMessageCacheEntry =
  | { status: "loading" }
  | { status: "found"; message: Message }
  | { status: "missing" }
  | { status: "failed" };

export interface LinkedChannelStreamEntry {
  stream: ShapeStream;
  abort: AbortController;
  baseUrl: string;
  keys: Map<string, string>;
  ids: Map<string, string>;
  ready: Promise<void>;
  closed: boolean;
  lastUsed: number;
}

export interface LinkedFetchTask {
  key: string;
  channelId: string;
  messageId: string;
  preserve?: boolean;
}
