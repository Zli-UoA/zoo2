import { Notifications, Sound, WebView, appInfo, host, signal, Storage, type NotificationPermission } from "nsh";
import { hasNativeWebViewSurface, isWeb } from "../capabilities";
import { Push } from "nsh-extra";
import { type E2eeStatus, type RevocationSummary } from "../e2ee";
import { isSfuJoinResponse, parseSfuTracksResponse, type SfuJoinResponse, type SfuSessionDescription, type SfuTracksResponse } from "../sfu";
import { type RevocationIntent } from "../revocation";
import { trimBaseUrl, type StoredAuth } from "../auth";
import { SipController, createWebRtcSipDriver, initialSipState, normalizePhoneConnection, type SipApi, type SipState } from "../sip";
import { BrowserRtcMediaEngine, WebViewRtcMediaEngine, type RtcMediaEngine } from "../rtcMedia";
import { CallController, initialCallState, type CallApi, type CallInvite, type CallState } from "../call";
import { CALL_AUDIO_DEVICES_STORAGE_KEY, WebViewMeshMediaEngine, type MeshMediaEngine } from "../meshMedia";
import { BrowserMeshMediaEngine } from "../meshBrowserEngine";
import { type CallSoundKind } from "../callSounds";
import { type ThemeTopic } from "../admin";
import { secretStore } from "../secureStore";
import { NativePushController, apnsEnvironment, apnsRegistrationId, randomSecretHex, type NativePushState } from "../nativePush";
import { asString, parseJsonObject, type ApubNotification, type AttachmentDisplay, type Channel, type DecryptedMessage, type EncryptedAttachmentInfo, type LinkPreviewData, type Message, type NotificationItem, type NotificationKeyword, type NotificationLevel, type PendingSend, type ReadState, type RecoveredSend, type User, type WorkspaceEmoji } from "../types";
import { REAUTH_CACHE_KEY, defaultPrefs, newId } from "./contract";
import { createAdminApi } from "./adminApi";
import { createAppsApi } from "./appsApi";
import { createSipApiMethods } from "./sipApiMethods";
import { createCallMethods } from "./callMethods";
import { createHomeApi } from "./homeApi";
import { createNotesApi } from "./notesApi";
import { createTranslationApi } from "./translationApi";
import { createE2eeApi } from "./e2eeApi";
import { createLinkRuntime } from "./linkRuntime";
import { createIdentityRuntime } from "./identityRuntime";
import { createNetworkRuntime } from "./networkRuntime";
import { createChannelsRuntime } from "./channelsRuntime";
import { createAuthMethods } from "./authMethods";
import { createDeviceNotificationMethods } from "./deviceNotificationMethods";
import { createAttachmentMethods } from "./attachmentMethods";
import { createMessageMethods } from "./messageMethods";
import { createApubNotificationMethods } from "./apubNotificationMethods";
import { createApubApiMethods } from "./apubApiMethods";
import { createPinMethods } from "./pinMethods";
import { createChannelMethods } from "./channelMethods";
import { createShapeRuntime } from "./shapeRuntime";
import { createE2eeRuntime } from "./e2eeRuntime";
import { createNativePushRuntime } from "./nativePushRuntime";
import { createStreamsRuntime } from "./streamsRuntime";
import { createAuthFlowRuntime } from "./authFlowRuntime";
import { createCallSoundRuntime } from "./callSoundRuntime";
import { createMessagesAndAttachments } from "./messagesAndAttachments";
import { createNotificationsRuntime } from "./notificationsRuntime";
import { createCacheRuntime } from "./cacheRuntime";
import { createPreviewRuntime } from "./previewRuntime";
import { createEmojiRuntime } from "./emojiRuntime";
import { createApiHelpers } from "./apiHelpers";
import { createLoginAndPrefs } from "./loginAndPrefs";
import { createSessionMutableState } from "./state";
import { reconnectShapeStreams } from "../electric";
import type { DeviceFlowState, EncryptedAttachmentLoadCode, EncryptedAttachmentLoadResult, LoginPrefs, Phase, SasEntry, Session } from "./contract";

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
  const workspaceEmojiMap = signal<Record<string, WorkspaceEmoji>>({});
  const attachmentUrls = signal<Record<string, string>>({});
  const plainAttachmentViewer = signal<AttachmentDisplay | null>(null);
  const encryptedAttachmentViewer = signal<EncryptedAttachmentInfo | null>(null);
  const channelsUpToDate = signal(false);
  const channelUsersUpToDate = signal(false);
  const messagesUpToDate = signal(false);
  const messagesHasOlder = signal(false);
  const messagesLoadingOlder = signal(false);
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
  const sessionState = createSessionMutableState(initialCallState);
  if (hasNativeWebViewSurface) {
    void WebView.available()
      .then((available) => {
        if (!sessionState.disposed) rtcMediaAvailable.set(available);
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

  const shownDeviceNotifications = new Map<string, string>();
  const composerAttachmentCounts = new Map<string, number>();

  const channelRows = new Map<string, Channel>();
  const userRows = new Map<string, User>();
  const messageRows = new Map<string, Message>();
  const optimisticIds = new Set<string>();
  const channelMessages = new Map<string, Message[]>();
  const notificationRows = new Map<string, NotificationItem>();
  const notificationSettingRows = new Map<string, { channelId: string; level: NotificationLevel }>();
  const callInviteRows = new Map<string, CallInvite>();
  const callSoundObjects = new Map<CallSoundKind, Sound>();
  const attachmentUrlRequests = new Map<string, Promise<string | null>>();
  const encryptedAttachmentCache = new Map<string, Uint8Array>();
  const encryptedAttachmentFailures = new Map<string, EncryptedAttachmentLoadCode>();
  const encryptedAttachmentRequests = new Map<
    string,
    Promise<EncryptedAttachmentLoadResult>
  >();
  const previewCache = new Map<string, LinkPreviewData>();
  const previewRequests = new Map<string, Promise<LinkPreviewData | null>>();
  const previewQueue: (() => void)[] = [];
  const translationCache = new Map<string, string>();
  const translationRequests = new Map<string, Promise<string>>();
  const rememberedEncryptedChannels = new Set<string>();

  const isCurrent = () => !sessionState.disposed;

  /** 送信待ちの行を、いま開いているチャンネルの一覧へ反映する。 */

  const {
    cancelPendingLogin,
    loginErrorMessage,
    savePrefs,
    saveAuth,
    claimRefreshToken,
    releaseRefreshTokenClaim,
    recoverRefreshAuth,
    cleanOidcSettings,
  } = createLoginAndPrefs({
      browserLoginUrl,
      deviceFlow,
      loginBusy,
      loginPrefs,
      notice,
      sessionState
  });

  const {
    authorNameOf,
    authorAvatarOf,
    authorIsBotOf,
    apiOrigin,
  } = createIdentityRuntime({
      auth,
      me,
      users,
  });

  const {
    headersForShape,
    authHeaders,
    ensureAccessToken,
    refreshCurrentAuth,
    interruptAuthRefresh,
    handleUnauthorized,
    expireSession,
    parseApiError,
    encryptChannelErrorMessage,
    apiFetch,
    keywordRpc,
    updateNotificationKeywordsRpc,
  } = createNetworkRuntime({
      auth,
      getCallController: callControllerRef,
      cancelPendingLogin,
      claimRefreshToken,
      releaseRefreshTokenClaim,
      disconnectSip: disconnectSipRef,
      getClearCachedState: clearCachedStateRef,
      getPersistCache: persistCacheRef,
      getPreserveReauthInputs: preserveReauthInputsRef,
      getRestoreReauthInputs: () => restoreReauthInputsRef,
      getMergeReauthCache: () => mergeReauthCacheRef,
      removeCacheStorage: removeCacheStorageRef,
      getNativePushController: nativePushControllerRef,
      getStopSubscriptions: stopSubscriptionsRef,
      isCurrent,
      me,
      notice,
      notificationKeywords,
      phase,
      saveAuth,
      setReauthCacheKey: setReauthCacheKeyRef,
      sessionState,
  });

  const {
    openSipSessionStream,
    openCallSessionStream,
  } = createStreamsRuntime({
      apiFetch,
      channels
  });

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
    if (!sessionState.disposed) sipState.set(sipController.snapshot());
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

  const {
    readPreviewEndpoint,
    loadPreviewEndpoints,
    proxyLinkImage,
    schedulePreviewSlot,
    fetchPreviewData,
    fetchLinkPreview,
  } = createPreviewRuntime({
      auth,
      previewCache,
      previewQueue,
      previewRequests,
      sessionState
  });

  const {
    applyEmojiCatalog,
    parseEmojiCache,
    safeEmojiUrl,
    parseManagedEmojis,
    applyManagedEmojiCatalog,
    emojiOperationError,
    applyEmojiAccounts,
    clearEmojiAccounts,
    loadEmojiAccounts,
    startEmojiAccountsRefresh,
    loadEmojiCatalogs,
  } = createEmojiRuntime({
      apiFetch,
      auth,
      emojiAccountsVersion,
      emojiCatalogVersion,
      isCurrent,
      sessionState,
      workspaceEmojiMap
  });

  const {
    isChannelEncrypted,
    isChannelEncryptedById,
    syncRememberedEncryptedChannels,
    e2eeErrorMessage,
    encryptedMentionsFor,
    decryptVisibleMessages,
    rebuildMessages,
    fetchAttachmentUrl,
    requestAttachmentUrl,
    forgetAttachmentUrl,
    ensureAttachmentUrls,
    loadPlainAttachmentBytes,
    peekEncryptedAttachment,
    rememberEncryptedAttachment,
    readBoundedBytes,
    readAttachmentImageSize,
    loadEncryptedAttachment,
  } = createMessagesAndAttachments({
      apiFetch,
      attachmentUrlRequests,
      attachmentUrls,
      channelRows,
      decryptedMessages,
      e2eeStatus,
      encryptedAttachmentCache,
      encryptedAttachmentFailures,
      encryptedAttachmentRequests,
      isCurrent,
      messageRows,
      messages,
      rememberedEncryptedChannels,
      sessionState,
      threadReplies,
      threadRoot,
      threadRootId,
      users
  });

  const linkRuntime = createLinkRuntime({
    notice,
    auth,
    channels,
    messages,
    activeChannelId,
    threadRootId,
    threadRoot,
    threadReplies,
    e2eeStatus,
    channelsUpToDate,
    messagesUpToDate,
    messageRows,
    rememberedEncryptedChannels,
    isCurrent,
    apiOrigin,
    authorNameOf,
    authorAvatarOf,
    authorIsBotOf,
    isChannelEncrypted,
    fetchActiveMessageRow: (channelId, messageId, signal) =>
      fetchActiveMessageRowRef()(channelId, messageId, signal),
    loadThreadMessages: (channelId, messageId) =>
      loadThreadMessagesRef()(channelId, messageId),
    rebuildMessages,
    headersForShape,
    handleUnauthorized,
    apiFetch,
    selectChannelInternal: selectChannelInternalRef,
    markEncryptionReady: (channelId) => {
      const currentManager = sessionState.e2eeManager;
      if (currentManager) {
        void currentManager.setEncryptionReady(channelId).catch(() => {});
      }
    },
    sessionState,
  });
  const {
    parseChannelLinkHref,
    analyzeChannelLinks,
    channelLinkExcerpt,
    markLinkedLoading,
    clearLinkedLoading,
    linkedLoadingStalled,
    clearLinkedRetry,
    stopLinkedChannelStream,
    abortLinkedFetchesForChannel,
    forgetLinkedChannel,
    failLinkedChannel,
    clearChannelLinks,
    rememberLinkedCiphertext,
    refreshLinkedMessagesInChannel,
    handleLinkedChannelBatch,
    linkedMessageLoad,
    ensureLinkedChannelStream,
    fetchLinkedMessageRow,
    pumpLinkedMessageQueue,
    trimLinkedMessageCache,
    queueLinkedTask,
    queueLinkedMessage,
    enqueueLinkedMessage,
    ensureChannelLinkTargets,
    channelLinkInfo,
    openThreadInternal,
    updateActiveLinkedMessage,
    consumeChannelLink,
    navigateToChannelLink,
    channelLinkRequest,
    linkedMessageVersion,
    linkedMessageCache,
    linkedFetchInFlight,
    linkedFetchAborts,
    linkedMessageRetryTimers,
    linkedMessageAttempts,
    linkedLoadingSince,
    linkedStallTimers,
    linkedChannelStreams,
    linkedChannelStarts,
    linkedFetchQueue,
    linkedLinkPlanCache,
    linkedTargetCache,
    linkedExcerptCache,
    channelLinkNonce,
  } = linkRuntime;

  const {
    ensureCallSoundsLoaded,
    playCallSound,
    stopCallSound,
    stopRingtone,
    stopRingback,
    refreshCallInviteSounds,
    handleCallSoundState,
    rebuildCallInvites,
  } = createCallSoundRuntime({
      callController,
      callInviteRows,
      callInvites,
      callSoundObjects,
      callSoundsEnabled,
      isCurrent,
      me,
      sessionState
  });

  const {
    stopSubscriptions,
    clearSessionState,
    rebuildChannels,
    rebuildMemberships,
    rebuildNotifications,
    notificationLevelOf,
    syncNotificationOverridesWithShape,
    rebuildNotificationLevels,
    normalizeNotificationPermission,
    refreshNotificationPermissionInternal,
    requestNotificationPermissionInternal,
    webPushErrorText,
    webPushStatusInternal,
    fetchWebPushConfigInternal,
    subscribeWebPushInternal,
    registerWebPushSubscriptionInternal,
    unregisterWebPushSubscriptionInternal,
    unsubscribeWebPushInternal,
    disableWebPushOnLogout,
    setDeviceBadge,
    dismissDeviceNotification,
    closeAllDeviceNotifications,
    reconcileShownDeviceNotifications,
    deviceNotificationActorName,
    deviceNotificationChannelInfo,
    showDeviceNotification,
    deviceNotificationContext,
    collectDeviceNotifications,
    stopNotificationWatch,
    refreshDndUntilInternal,
    startNotificationWatch,
    handleDeviceNotificationPress,
    markNotificationReadFromDevice,
    handlePushNotificationClick,
    flushPendingNotificationPress,
  } = createNotificationsRuntime({
      activeChannelId,
      apiFetch,
      apubNotificationUnread,
      apubNotifications,
      apubNotificationsError,
      apubNotificationsLoading,
      apubNotificationsLoadingMore,
      apubNotificationsNextCursor,
      apubSelfProfileVersion,
      attachmentUrlRequests,
      attachmentUrls,
      auth,
      callInviteRows,
      callInvites,
      channelRows,
      channelUsersUpToDate,
      channels,
      channelsUpToDate,
      clearChannelLinks,
      clearEmojiAccounts,
      decryptedMessages,
      deviceNotificationsEnabled,
      e2eeDeviceId,
      e2eeError,
      e2eeRevocationIntent,
      e2eeRevocationStatus,
      e2eeStatus,
      encryptedAttachmentCache,
      encryptedAttachmentFailures,
      encryptedAttachmentRequests,
      encryptedAttachmentViewer,
      isChannelEncrypted,
      isCurrent,
      me,
      memberships,
      messageRows,
      messages,
      messagesUpToDate,
      messagesHasOlder,
      messagesLoadingOlder,
      navigateToChannelLink,
      notice,
      notificationKeywords,
      notificationLevels,
      notificationPermission,
      notificationRows,
      notificationSettingRows,
      notificationSettingsUpToDate,
      notifications,
      optimisticIds,
      phase,
      pinnedChannels,
      plainAttachmentViewer,
      readStates,
      recovering,
      rememberedEncryptedChannels,
      sasEntries,
      sasReauths,
      sessionState,
      shownDeviceNotifications,
      stopRingback,
      stopRingtone,
      themeTopics,
      threadReplies,
      threadRoot,
      threadRootId,
      translationCache,
      translationRequests,
      userRows,
      users,
      getSession: currentSession,
  });

  const {
    readNativePushPrefs,
    updateNativePushPrefs,
    fetchApnsConfigInternal,
    subscribeApnsInternal,
    revokeApnsInternal,
    sendApnsTestInternal,
    syncNativePushAccount,
    handleNativePushNotice,
  } = createNativePushRuntime({
      apiFetch,
      auth,
      flushPendingNotificationPress,
      me,
      getNativePushController: () => nativePushController,
      notice,
      sessionState
  });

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
      if (!sessionState.disposed) nativePushState.set(state);
    },
    onMessageNotice: handleNativePushNotice,
    onBackground: () => "noData",
  });
  void nativePushController.initialize();

  const {
    restoreUser,
    restoreChannel,
    restoreMessage,
    restorePendingSend,
    restoreRecoveredSend,
    parseCache,
    restoreCache,
    clearCachedState,
    captureActiveMessages,
    loadMessagesFromCache,
    isPersistableDraftKey,
    pendingMessageRow,
    syncPendingRows,
    removePendingRecord,
    updatePendingStatus,
    markPendingUnconfirmed,
    pendingMemberNow,
    confirmPendingSends,
    persistCache,
    schedulePersist,
    preserveReauthInputs,
    restoreReauthInputs,
    mergeReauthCache,
  } = createCacheRuntime({
      activeChannelId,
      apiFetch,
      auth,
      channelMessages,
      channelRows,
      channelUsersUpToDate,
      channels,
      closeAllDeviceNotifications,
      composerAttachmentCounts,
      drafts,
      isChannelEncrypted,
      isChannelEncryptedById,
      isCurrent,
      me,
      memberships,
      messageRows,
      messages,
      messagesUpToDate,
      notificationRows,
      notifications,
      optimisticIds,
      pendingSends,
      pinnedChannels,
      readStates,
      rebuildChannels,
      rebuildMemberships,
      rebuildMessages,
      rebuildNotifications,
      recoveredSends,
      sessionState,
      setDeviceBadge,
      themeTopics,
      userRows,
      users
  });

  const {
    actionError,
    unwrapApiData,
    rememberCurrentUser,
    refreshMeInternal,
    listChannelNotesRequest,
  } = createApiHelpers({
      apiFetch,
      channels,
      isCurrent,
      me,
      schedulePersist,
      userRows,
      users
  });

  const {
    startGlobalShapes,
    refreshReadStates,
    refreshThemeTopics,
    maybeMarkRead,
    clearLinkedLoadingForChannel,
    selectChannelInternal,
  } = createChannelsRuntime({
      activeChannelId,
      apiFetch,
      auth,
      callInvites,
      captureActiveMessages,
      channelUsersUpToDate,
      channels,
      channelsUpToDate,
      clearLinkedLoading,
      confirmPendingSends,
      forgetLinkedChannel,
      getSpawnShape: spawnShapeRef,
      isCurrent,
      loadEmojiCatalogs,
      loadMessagesFromCache,
      me,
      memberships,
      messageRows,
      messages,
      messagesUpToDate,
      messagesHasOlder,
      messagesLoadingOlder,
      nativePushController,
      notifications,
      optimisticIds,
      pendingSends,
      readStates,
      schedulePersist,
      sessionState,
      startEmojiAccountsRefresh,
      startNotificationWatch,
      syncPendingRows,
      themeTopics,
      threadReplies,
      threadRoot,
      threadRootId,
      users,
      linkedLoadingSince,
  });

  const {
    applyShapeBatch,
    spawnShape,
    loadThreadMessages,
    loadOlderMessages,
    fetchActiveMessageRow,
  } = createShapeRuntime({
      apiFetch,
      callInviteRows,
      callInvites,
      channelRows,
      channelUsersUpToDate,
      channels,
      channelsUpToDate,
      collectDeviceNotifications,
      confirmPendingSends,
      flushPendingNotificationPress,
      handleUnauthorized,
      headersForShape,
      isCurrent,
      maybeMarkRead,
      messageRows,
      messages,
      messagesUpToDate,
      messagesHasOlder,
      messagesLoadingOlder,
      notice,
      notificationRows,
      notifyActiveMessageChanged: updateActiveLinkedMessage,
      notificationSettingRows,
      notificationSettingsUpToDate,
      notifications,
      optimisticIds,
      pendingSends,
      pinnedChannels,
      rebuildCallInvites,
      rebuildChannels,
      rebuildMemberships,
      rebuildMessages,
      rebuildNotificationLevels,
      rebuildNotifications,
      reconcileShownDeviceNotifications,
      recovering,
      refreshReadStates,
      removePendingRecord,
      schedulePersist,
      sessionState,
      showDeviceNotification,
      syncNotificationOverridesWithShape,
      syncRememberedEncryptedChannels,
      threadRootId,
      userRows,
      users
  });

  const {
    startToDeviceShape,
    runToDevice,
    deleteE2eeDevice,
    retryPendingE2eeDeletions,
    performReauth,
    startE2ee,
    refreshRevocationStatus,
    refreshEncryptionStatus,
    updateSasExpireTimer,
    patchSasEntry,
    upsertSasView,
    applySasUpdate,
    sasErrorMessage,
    refreshSas,
    saveSas,
    startSasReauth,
    performSasAction,
    expireSas,
  } = createE2eeRuntime({
      apiFetch,
      auth,
      decryptVisibleMessages,
      decryptedMessages,
      e2eeDeviceId,
      e2eeError,
      e2eeErrorMessage,
      e2eeRevocationIntent,
      e2eeRevocationStatus,
      e2eeStatus,
      handleUnauthorized,
      headersForShape,
      isCurrent,
      me,
      rememberedEncryptedChannels,
      sasEntries,
      sasReauths,
      sessionState,
      syncRememberedEncryptedChannels
  });


  const {
    verifyCachedMe,
    connectWithAuth,
    startOidcAuthorizationFlow,
    startOidcDeviceFlow,
  } = createAuthFlowRuntime({
      apiFetch,
      auth,
      browserLoginUrl,
      callController,
      cancelPendingLogin,
      clearCachedState,
      confirmPendingSends,
      deviceFlow,
      flushPendingNotificationPress,
      isCurrent,
      loginBusy,
      loginErrorMessage,
      me,
      notice,
      parseCache,
      pendingSends,
      phase,
      recovering,
      refreshReadStates,
      refreshThemeTopics,
      restoreCache,
      restoreReauthInputs: restoreReauthInputsRef,
      saveAuth,
      savePrefs,
      schedulePersist,
      selectChannelInternal,
      sessionState,
      sipController,
      startE2ee,
      startGlobalShapes,
      stopSubscriptions,
      syncNativePushAccount,
      userRows,
      users
  });

  callController.subscribe(() => {
    if (sessionState.disposed) return;
    const next = callController.snapshot();
    callState.set(next);
    const selection = `${next.audioInputId}\u0000${next.audioOutputId}`;
    if (selection !== sessionState.savedAudioSelection) {
      sessionState.savedAudioSelection = selection;
      void Storage.setItem(
        CALL_AUDIO_DEVICES_STORAGE_KEY,
        JSON.stringify({
          inputId: next.audioInputId,
          outputId: next.audioOutputId,
        }),
      ).catch(() => {});
    }
    handleCallSoundState(sessionState.callSoundPrevState, next);
    sessionState.callSoundPrevState = next;
    refreshCallInviteSounds();
  });

  function callControllerRef(): CallController {
    return callController;
  }

  function clearCachedStateRef(): (removeStorage: boolean) => void {
    return clearCachedState;
  }

  function persistCacheRef(): () => Promise<void> {
    return () => persistCache();
  }

  function preserveReauthInputsRef(): (cacheKey: string | null) => boolean {
    return preserveReauthInputs;
  }

  function restoreReauthInputsRef(cacheKey: string | null): boolean {
    return restoreReauthInputs(cacheKey);
  }

  async function mergeReauthCacheRef(cacheKey: string | null): Promise<void> {
    await mergeReauthCache(cacheKey);
  }

  function disconnectSipRef(): void {
    sipController.disconnect();
  }

  async function removeCacheStorageRef(cacheKey: string | null): Promise<void> {
    if (!cacheKey) return;
    try {
      await Storage.removeItem(cacheKey);
    } catch {
      // キャッシュを削除できなくてもログアウト・ログイン画面への遷移は続ける。
    }
  }

  async function setReauthCacheKeyRef(key: string | null): Promise<void> {
    sessionState.reauthCacheKey = key;
    try {
      if (key) {
        await Storage.setItem(REAUTH_CACHE_KEY, key);
      } else {
        await Storage.removeItem(REAUTH_CACHE_KEY);
      }
    } catch {
      // 印を保存できなくても、この起動中は sessionState で照合する。
    }
  }

  function nativePushControllerRef(): NativePushController {
    return nativePushController;
  }

  function stopSubscriptionsRef(): () => void {
    return stopSubscriptions;
  }

  function selectChannelInternalRef(channelId: string | null): void {
    selectChannelInternal(channelId);
  }

  function spawnShapeRef(): typeof spawnShape {
    return spawnShape;
  }

  function loadThreadMessagesRef(): typeof loadThreadMessages {
    return loadThreadMessages;
  }

  function fetchActiveMessageRowRef(): typeof fetchActiveMessageRow {
    return fetchActiveMessageRow;
  }

  function currentSession(): Session {
    return session;
  }

  const session: Session = {

    ...createAuthMethods({
      auth,
      browserLoginUrl,
      callController,
      callSoundsEnabled,
      cancelPendingLogin,
      channelRows,
      cleanOidcSettings,
      clearCachedState,
      confirmPendingSends,
      connectWithAuth,
      deleteE2eeDevice,
      deviceFlow,
      deviceNotificationsEnabled,
      disableWebPushOnLogout,
      ensureCallSoundsLoaded,
      flushPendingNotificationPress,
      isCurrent,
      loginBusy,
      loginPrefs,
      me,
      nativePushController,
      notice,
      parseCache,
      pendingSends,
      phase,
      recovering,
      refreshNotificationPermissionInternal,
      recoverRefreshAuth,
      restoreCache,
      restoreReauthInputs: restoreReauthInputsRef,
      saveAuth,
      savePrefs,
      selectChannelInternal,
      sessionState,
      sipController,
      startE2ee,
      startGlobalShapes,
      startOidcAuthorizationFlow,
      startOidcDeviceFlow,
      stopSubscriptions,
      syncNativePushAccount,
      translationEnabled,
      verifyCachedMe,
    }),
    ...createDeviceNotificationMethods({
      closeAllDeviceNotifications,
      deviceNotificationsEnabled,
      fetchWebPushConfigInternal,
      loginPrefs,
      nativePushController,
      normalizeNotificationPermission,
      notice,
      notificationPermission,
      notifications,
      refreshDndUntilInternal,
      refreshNotificationPermissionInternal,
      registerWebPushSubscriptionInternal,
      requestNotificationPermissionInternal,
      savePrefs,
      sessionState,
      setDeviceBadge,
      subscribeWebPushInternal,
      unregisterWebPushSubscriptionInternal,
      unsubscribeWebPushInternal,
      webPushStatusInternal,
    }),
    ...createAttachmentMethods({
      apiFetch,
      auth,
      attachmentUrls,
      e2eeStatus,
      encryptedAttachmentFailures,
      encryptedAttachmentViewer,
      isChannelEncryptedById,
      loadPlainAttachmentBytes,
      notice,
      peekEncryptedAttachment,
      plainAttachmentViewer,
      readAttachmentImageSize,
      requestAttachmentUrl,
      sessionState,
      loadEncryptedAttachment,
    }),
    ...createMessageMethods({
      activeChannelId,
      apiFetch,
      auth,
      channelRows,
      channels,
      composerAttachmentCounts,
      confirmPendingSends,
      decryptVisibleMessages,
      decryptedMessages,
      drafts,
      e2eeErrorMessage,
      e2eeStatus,
      encryptChannelErrorMessage,
      encryptedMentionsFor,
      isChannelEncrypted,
      markPendingUnconfirmed,
      me,
      messageRows,
      messages,
      notice,
      optimisticIds,
      pendingMessageRow,
      pendingSends,
      persistCache,
      rebuildChannels,
      rebuildMemberships,
      rebuildMessages,
      recoveredSends,
      rememberedEncryptedChannels,
      removePendingRecord,
      schedulePersist,
      selectChannelInternal,
      sessionState,
      syncPendingRows,
      updatePendingStatus,
    }),
    ...createApubNotificationMethods({
      actionError,
      apiFetch,
      apubNotificationUnread,
      apubNotifications,
      apubNotificationsError,
      apubNotificationsLoading,
      apubNotificationsLoadingMore,
      apubNotificationsNextCursor,
      dismissDeviceNotification,
      getSession: currentSession,
      isCurrent,
      notice,
      notificationRows,
      notifications,
      readStates,
      rebuildNotifications,
      schedulePersist,
      sessionState,
      threadReplies,
      threadRoot,
      threadRootId,
      refreshReadStates,
    }),
    ...createApubApiMethods({
      apiFetch,
      applyManagedEmojiCatalog,
      apubSelfProfileVersion,
      emojiOperationError,
      isCurrent,
      parseManagedEmojis,
      safeEmojiUrl,
      users,
    }),
    ...createPinMethods({
      apiFetch,
      auth,
      channelRows,
      channels,
      fetchLinkPreview,
      me,
      notice,
      notificationLevelOf,
      notifications,
      pinnedChannels,
      rebuildNotificationLevels,
      refreshMeInternal,
      schedulePersist,
      sessionState,
      syncNotificationOverridesWithShape,
      updateNotificationKeywordsRpc,
      workspaceEmojiMap,
    }),
    ...createChannelMethods({
      apiFetch,
      auth,
      callController,
      callSoundObjects,
      channels,
      composerAttachmentCounts,
      confirmPendingSends,
      drafts,
      me,
      memberships,
      nativePushController,
      notice,
      pendingSends,
      persistCache,
      pinnedChannels,
      readStates,
      recoveredSends,
      removePendingRecord,
      rtcEngine,
      schedulePersist,
      sessionState,
      sipController,
      stopRingback,
      stopRingtone,
      stopSubscriptions,
      syncPendingRows,
      users,
    }),
    phase,
    notice,
    auth,
    me,
    users,
    channels,
    memberships,
    messages,
    messagesHasOlder,
    messagesLoadingOlder,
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

    ...createAdminApi({
      actionError,
      apiFetch,
      channels,
      me,
      refreshMeInternal,
      refreshThemeTopics,
      schedulePersist,
      themeTopics,
      users,
    }),
    ...createAppsApi({
      actionError,
      apiFetch,
      channels,
      unwrapApiData,
    }),
    ...createSipApiMethods({
      actionError,
      apiFetch,
      isCurrent,
      sipController,
      unwrapApiData,
    }),
    ...createCallMethods({
      apiFetch,
      callController,
      callInviteRows,
      callMediaEngine,
      callSoundObjects,
      callSoundsEnabled,
      channels,
      ensureCallSoundsLoaded,
      me,
      phase,
      playCallSound,
      rebuildCallInvites,
      refreshCallInviteSounds,
      rtcEngine,
      stopRingback,
      stopRingtone,
    }),
    ...createHomeApi({
      apiFetch,
      auth,
      authHeaders,
      notice,
    }),
    ...createNotesApi({
      actionError,
      apiFetch,
      channels,
      listChannelNotesRequest,
      me,
      refreshMeInternal,
      rememberCurrentUser,
      unwrapApiData,
      users,
    }),
    ...createTranslationApi({
      apiFetch,
      translationCache,
      translationEnabled,
      translationRequests,
    }),
    ...createE2eeApi({
      applySasUpdate,
      auth,
      decryptVisibleMessages,
      decryptedMessages,
      e2eeError,
      e2eeErrorMessage,
      getE2eeManager: () => sessionState.e2eeManager,
      e2eeRevocationIntent,
      e2eeRevocationStatus,
      e2eeStatus,
      isChannelEncrypted,
      me,
      notice,
      patchSasEntry,
      performSasAction,
      phase,
      refreshEncryptionStatus,
      refreshRevocationStatus,
      sasEntries,
      sasErrorMessage,
      sasReauths,
      saveSas,
      startSasReauth,
      updateSasExpireTimer,
      upsertSasView,
    }),
    refreshRevocationStatus,
    refreshEncryptionStatus,
    channelLinkRequest,
    parseChannelLinkHref,
    analyzeChannelLinks,
    channelLinkExcerpt,
    channelLinkInfo,
    ensureChannelLinkTargets,
    navigateToChannelLink,
    consumeChannelLink,
    isChannelEncrypted,

    selectChannel: selectChannelInternal,
    loadOlderMessages,

    openThread: openThreadInternal,
    reconnectShapes: () => {
      reconnectShapeStreams();
      interruptAuthRefresh();
    },

    authorName: authorNameOf,
    authorAvatar: authorAvatarOf,

  };

  try {
    const dispose = Notifications.on("press", (press) => {
      handleDeviceNotificationPress(press.id);
    });
    if (typeof dispose === "function") sessionState.notificationPressDispose = dispose;
  } catch {
    // The platform shows no notifications or the capability is unavailable.
  }

  try {
    const dispose = host.on("push.click", (payload) => {
      if (!sessionState.disposed) handlePushNotificationClick(payload);
    });
    if (typeof dispose === "function") sessionState.pushClickDispose = dispose;
  } catch {
    // Web push clicks only arrive when the host bridges the browser service worker.
  }

  return session;
}
