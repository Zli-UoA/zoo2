import { useRouter } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { ArchiveIcon, ArrowLeftIcon } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from "react";

import { getCurrentUserStore } from "../../lib/currentUser";
import { useCurrentUser } from "../../hooks/useCurrentUser";
import { useEncryptedDisplay } from "../../hooks/useEncryptedDisplay";
import {
  useActiveChannels,
  useAllUsers,
  useChannelAccess,
  useUsers,
} from "../../hooks/useRealtime";
import { createChannelNotesApi } from "../../lib/api/channelNotes";
import { createApiClient, createConfiguredApiClient } from "../../lib/api/client";
import { useOptionalCollections } from "../../lib/electric/collections-context";
import { useLocale } from "../i18n/LocaleProvider";
import { useShell } from "../layout/shell-context";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { ChannelHeader } from "./ChannelHeader";
import { formatDmDisplayName, isGroupDm, resolveDmDisplayName } from "./dm";
import { withoutDeactivatedMembers } from "./memberCandidates";
import { MessagePane, type PaneCiphertextState } from "./messages/MessagePane";
import { rowsHaveCiphertext } from "../../lib/e2ee/encryptionGuard";
import { ChannelNotesScreen } from "./notes/ChannelNotesScreen";
import { stripNotesSearch, type ChannelNotesTab } from "./notes/channelSearch";
import { deriveNotesCapabilities, isNotesSupportedChannel } from "./notes/noteAccess";
import { PaneHeader } from "../layout/PaneHeader";
import { useCallScreenSlot } from "../call/call-screen-context";
import { CallChannelLayout } from "../call/CallPane";

const LOADING_ROWS = [0, 1, 2, 3];

/**
 * `MessagePane` が既に同期しているチャンネルのメッセージ集合に暗号文が含まれるかを監視する。
 * `CollectionsProvider` の外（単体テスト等）や `channelId === null` の場合は同期を始めず `false` を返す。
 */
function useOptionalChannelHasCiphertext(channelId: string | null): boolean {
  const collections = useOptionalCollections();
  const collection =
    channelId && typeof collections?.messages === "function"
      ? collections.messages(channelId)
      : null;
  useEffect(() => {
    if (!channelId) return;
    return collections?.retainChannel?.(channelId);
  }, [collections, channelId]);
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (!collection) return () => {};
      const handle = collection.subscribeChanges(onChange, { includeInitialState: false });
      return () => handle.unsubscribe();
    },
    [collection],
  );
  return useSyncExternalStore(
    subscribe,
    () => rowsHaveCiphertext(collection?.values()),
    () => false,
  );
}

function ChannelLoading() {
  return (
    <>
      <PaneHeader>
        <Skeleton className="size-8 rounded-lg" />
        <div className="flex flex-1 flex-col gap-1.5">
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-3 w-24" />
        </div>
      </PaneHeader>
      <div className="flex flex-1 flex-col gap-3 p-4">
        {LOADING_ROWS.map((row) => (
          <Skeleton key={row} className="h-14 w-full rounded-lg" />
        ))}
      </div>
    </>
  );
}

/** チャンネルルート。ヘッダとメッセージ（非公開は参加者だけ）を出す。 */
export function ChannelScreen({
  channelId,
  targetMessageId,
  notesTab,
  noteId,
}: {
  channelId: string;
  targetMessageId?: string;
  notesTab?: ChannelNotesTab;
  noteId?: string;
}) {
  const { t } = useTranslation();
  const shell = useShell();
  // 通話中のチャンネルでは、本文の横（既定ではチャットを格納して全幅）に通話の画面を出す。
  // メッセージ・スレッド・ノートを指定して開いたとき（通知・検索・リンク）は、チャットを開く
  const chatTarget =
    [targetMessageId, shell.threadRootId, notesTab, noteId].filter(Boolean).join(":") || undefined;
  const callScreen = useCallScreenSlot(channelId, chatTarget);
  const { locale } = useLocale();
  const { currentUserId, isLoading: currentUserLoading, me } = useCurrentUser();
  // Storybook と RouterProvider の外のテストでも描画できるよう、警告を出さずに任意で扱う。
  const router = useRouter({ warn: false });
  const collections = useOptionalCollections();
  const config = collections?.config ?? null;
  const apiBaseUrl = config?.apiBaseUrl ?? "";
  const notesApi = useMemo(
    () =>
      createChannelNotesApi(
        config ? createConfiguredApiClient(config) : createApiClient(),
        config ? getCurrentUserStore(config).markZeeeDisconnected : undefined,
      ),
    [config],
  );
  const channelsQuery = useActiveChannels();
  const usersQuery = useUsers();
  const channels = channelsQuery.data ?? [];
  const channel = useMemo(
    () => channels.find((candidate) => candidate.id === channelId) ?? null,
    [channels, channelId],
  );
  // 権限判定（閲覧可否・参加状態・保留中）は `useChannelAccess` に集約する。
  const access = useChannelAccess(channel);
  const showMainBody = !access.isMembershipPending && access.canRead;
  const [paneCiphertext, setPaneCiphertext] = useState<{
    channelId: string;
    hasCiphertext: boolean;
    checking: boolean;
    failed: boolean;
  } | null>(null);
  const [paneCiphertextRetryNonce, setPaneCiphertextRetryNonce] = useState(0);
  const handlePaneCiphertextChange = useCallback(
    (next: PaneCiphertextState) => {
      setPaneCiphertext((prev) =>
        prev?.channelId === channelId &&
        prev.hasCiphertext === next.hasCiphertext &&
        prev.checking === next.checking &&
        prev.failed === next.failed
          ? prev
          : {
              channelId,
              hasCiphertext: next.hasCiphertext,
              checking: next.checking,
              failed: next.failed,
            },
      );
    },
    [channelId],
  );
  const channelHasCiphertext = useOptionalChannelHasCiphertext(
    showMainBody && channel && !channel.is_dm ? channel.id : null,
  );
  const shouldInspectPaneCiphertext =
    showMainBody && !!channel && !channel.is_dm && channel.encrypted !== true;
  const paneStateForChannel =
    shouldInspectPaneCiphertext && paneCiphertext?.channelId === channelId ? paneCiphertext : null;
  const paneHasCiphertext = paneStateForChannel?.hasCiphertext === true;
  const paneCiphertextChecking =
    shouldInspectPaneCiphertext &&
    !channelHasCiphertext &&
    !paneHasCiphertext &&
    (paneStateForChannel === null || paneStateForChannel.checking);
  const paneCiphertextFailed =
    shouldInspectPaneCiphertext &&
    !channelHasCiphertext &&
    !paneHasCiphertext &&
    paneStateForChannel?.failed === true;
  // 暗号化済み・格下げ検知・確認中のチャンネルには平文ノートを送信させない。
  const { treatAsEncrypted, checkingEncryption, encryptionCheckFailed, retryEncryptionCheck } =
    useEncryptedDisplay({
      channelId: channel && !channel.is_dm ? channel.id : null,
      channelName: channel?.channel_name,
      encrypted: channel?.encrypted === true,
      hasCiphertext: channelHasCiphertext || paneHasCiphertext,
      holdWhileOpening: true,
    });
  const notesEncryptionChecking =
    !treatAsEncrypted && (checkingEncryption || paneCiphertextChecking);
  const notesEncryptionCheckFailed =
    !treatAsEncrypted && (encryptionCheckFailed || paneCiphertextFailed);
  const handleRetryNotesEncryptionCheck = useCallback(() => {
    if (encryptionCheckFailed) retryEncryptionCheck();
    if (paneCiphertextFailed) {
      setPaneCiphertext({
        channelId,
        hasCiphertext: false,
        checking: true,
        failed: false,
      });
      setPaneCiphertextRetryNonce((nonce) => nonce + 1);
    }
  }, [channelId, encryptionCheckFailed, paneCiphertextFailed, retryEncryptionCheck]);
  const isChannelEligibleIgnoringCheck = isNotesSupportedChannel(channel, {
    treatAsEncrypted,
    checkingEncryption: false,
  });
  const notesCapabilities = deriveNotesCapabilities({
    channel,
    canRead: access.canRead,
    isMember: access.isMember,
    isArchived: access.isArchived,
    treatAsEncrypted,
    checkingEncryption: notesEncryptionChecking,
  });
  const notesSupported = notesCapabilities.supported;
  const hasNotesTabParam = notesTab === "active";
  const canMountNotesNow = !access.isMembershipPending && notesCapabilities.canViewActive;
  const [retainedNotesChannelId, setRetainedNotesChannelId] = useState<string | null>(() =>
    canMountNotesNow && hasNotesTabParam ? channelId : null,
  );
  const nextRetainedNotesChannelId =
    canMountNotesNow && hasNotesTabParam
      ? channelId
      : !hasNotesTabParam || !isChannelEligibleIgnoringCheck
        ? null
        : retainedNotesChannelId === channelId
          ? retainedNotesChannelId
          : null;
  if (nextRetainedNotesChannelId !== retainedNotesChannelId) {
    setRetainedNotesChannelId(nextRetainedNotesChannelId);
  }
  const effectiveRetainedNotesChannelId = nextRetainedNotesChannelId;
  // 既に開いていたノート画面は暗号化確認中（別タブからのロック引き継ぎ等）だけアンマウントせず保持し、
  // 未保存の下書きを守りつつ ChannelNotesScreen 側で API 呼び出しと操作を停止する。
  const keepNotesMounted =
    isChannelEligibleIgnoringCheck &&
    hasNotesTabParam &&
    (canMountNotesNow || effectiveRetainedNotesChannelId === channelId);
  const isNotesActive = keepNotesMounted;
  const isWaitingNotesEncryptionCheck =
    hasNotesTabParam &&
    !keepNotesMounted &&
    isChannelEligibleIgnoringCheck &&
    notesEncryptionChecking &&
    (showMainBody || access.isMembershipPending);
  // チャンネルを移るたびに暗号化の確認が走るため、確認中もタブを出したままにして、
  // 「チャット / ノート」が消えたり現れたりしないようにする。確認中にノートを選んでも、
  // ノート本体は確認が済むまで載せない（isWaitingNotesEncryptionCheck の読み込み表示）。
  // 確認に失敗したときは、チャット欄の再試行を案内するためタブを隠す。
  const canShowNotesTab =
    isChannelEligibleIgnoringCheck &&
    (((notesSupported || (notesEncryptionChecking && !notesEncryptionCheckFailed)) &&
      showMainBody) ||
      keepNotesMounted ||
      (isWaitingNotesEncryptionCheck && !notesEncryptionCheckFailed));
  const isNotesTabSelected = isNotesActive || isWaitingNotesEncryptionCheck;
  const isChatHidden = isNotesTabSelected;

  const tabIdPrefix = useId();
  const chatTabId = `${tabIdPrefix}-chat-tab`;
  const notesTabId = `${tabIdPrefix}-notes-tab`;
  const chatPanelId = `${tabIdPrefix}-chat-panel`;
  const notesPanelId = `${tabIdPrefix}-notes-panel`;
  const chatTabRef = useRef<HTMLButtonElement | null>(null);
  const notesTabRef = useRef<HTMLButtonElement | null>(null);
  const notesDirtyRef = useRef(false);
  const pendingChannelTabFocusRef = useRef<"chat" | null>(null);

  const handleNotesDirtyChange = useCallback((dirty: boolean) => {
    notesDirtyRef.current = dirty;
  }, []);

  const handleNotesNavigationCancel = useCallback(() => {
    pendingChannelTabFocusRef.current = null;
  }, []);

  useEffect(() => {
    if (!isNotesActive) {
      notesDirtyRef.current = false;
      if (pendingChannelTabFocusRef.current === "chat") {
        pendingChannelTabFocusRef.current = null;
        chatTabRef.current?.focus();
      }
    }
  }, [isNotesActive]);

  useEffect(() => {
    notesDirtyRef.current = false;
    pendingChannelTabFocusRef.current = null;
  }, [channelId]);

  // 参加中・DM では共有ユーザーで足りる。未参加の公開チャンネルだけ人数判定に全件を使う。
  // 参加状態が確定する前は判定しない（loading 中に全件購読が始まらないようにする）。
  const needsAllUsers =
    !!channel && !access.isSyncing && !channel.is_dm && !channel.is_private && !access.isMember;
  const allUsersQuery = useAllUsers(needsAllUsers);
  const countUsers = needsAllUsers ? (allUsersQuery.data ?? []) : (usersQuery.data ?? []);
  const dm = useMemo(() => {
    if (!channel?.is_dm) {
      return null;
    }
    const resolved = resolveDmDisplayName({
      channelName: channel.channel_name,
      members: access.members,
      users: usersQuery.data ?? [],
      currentUserId,
      locale,
    });
    return {
      title: formatDmDisplayName(resolved, t),
      group: isGroupDm(channel.channel_name),
      self: resolved.self === true,
    };
  }, [access.members, channel, currentUserId, locale, t, usersQuery.data]);

  // ノートを使えないチャンネル（DM・暗号化）では、ノートの検索条件を即座に落とす。
  // 暗号化状態の確認中（暗号ストア確認・保存済みメッセージ確認・再試行待ち）は結果が出るまで URL を消さない。
  useEffect(() => {
    if (channel === null || notesSupported || notesEncryptionChecking) return;
    if (notesTab === undefined && noteId === undefined) return;
    void router?.navigate({
      to: "/channels/$channelId",
      params: { channelId },
      search: (prev) => stripNotesSearch(prev),
      state: (prev) => prev,
      replace: true,
    });
  }, [channel, channelId, noteId, notesEncryptionChecking, notesSupported, notesTab, router]);

  const navigateToChat = () => {
    void router?.navigate({
      to: "/channels/$channelId",
      params: { channelId },
      search: (prev) => stripNotesSearch(prev),
      state: (prev) => ({ ...prev, zooThreadParent: undefined }),
    });
  };

  const navigateToNotes = () => {
    void router?.navigate({
      to: "/channels/$channelId",
      params: { channelId },
      search: (prev) => ({
        ...prev,
        notes: "active" as const,
        note: undefined,
      }),
      state: (prev) => ({ ...prev, zooThreadParent: undefined }),
    });
  };

  const handleChannelTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    let target: "chat" | "notes" | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      target = isNotesTabSelected ? "chat" : "notes";
    } else if (event.key === "Home") {
      target = "chat";
    } else if (event.key === "End") {
      target = "notes";
    }
    if (!target) return;
    event.preventDefault();
    if (target === "chat") {
      if (isNotesTabSelected) {
        if (isNotesActive && notesDirtyRef.current) {
          pendingChannelTabFocusRef.current = "chat";
        } else {
          pendingChannelTabFocusRef.current = null;
          chatTabRef.current?.focus();
        }
        navigateToChat();
      } else {
        pendingChannelTabFocusRef.current = null;
        chatTabRef.current?.focus();
      }
    } else {
      pendingChannelTabFocusRef.current = null;
      notesTabRef.current?.focus();
      if (!isNotesTabSelected) navigateToNotes();
    }
  };

  if (!channel) {
    // 初回取得の失敗は、同期待ちが残っていても先に表示する。
    // isInitialSyncLoading は「キャッシュに無い行を存在しないと断定しない」ためのガードで、
    // 取得失敗のエラー表示を抑えるものではない。
    if (
      !channelsQuery.isInitialSyncLoading ||
      channelsQuery.isLoadingError ||
      channelsQuery.isCrashed
    ) {
      return (
        <div className="flex h-full items-center justify-center p-6">
          <div className="flex max-w-sm flex-col items-center gap-3 text-center">
            <p
              className={
                channelsQuery.isLoadingError || channelsQuery.isCrashed
                  ? "text-sm text-destructive"
                  : "text-sm text-muted-foreground"
              }
            >
              {channelsQuery.isLoadingError || channelsQuery.isCrashed
                ? t("channels.loadError")
                : t("channels.notFound")}
            </p>
            <Button variant="outline" size="sm" onClick={shell.showSidebar}>
              <ArrowLeftIcon />
              {t("channels.back")}
            </Button>
          </div>
        </div>
      );
    }
    return (
      <div className="flex h-full min-h-0 flex-col">
        <ChannelLoading />
      </div>
    );
  }

  return (
    <CallChannelLayout
      chatOpen={callScreen.chatOpen}
      call={
        callScreen.shown ? (
          <div ref={callScreen.ref} className="flex min-h-0 min-w-0 flex-1" />
        ) : null
      }
      chat={
        <div className="flex h-full min-h-0 flex-col">
          <ChannelHeader
            // チャンネルごとに作り直し、開いていた確認の画面（暗号化への切り替えなど）を移動先に持ち越さない。
            key={channel.id}
            channel={channel}
            title={dm?.title}
            subtitle={
              dm
                ? dm.group
                  ? access.isLoading
                    ? "…"
                    : t("dms.memberCount", { count: access.members.length })
                  : dm.self
                    ? t("dms.selfNotesHint")
                    : t("dms.direct")
                : undefined
            }
            memberCount={
              channel.is_dm
                ? undefined
                : access.canRead
                  ? access.isLoading
                    ? null
                    : withoutDeactivatedMembers(access.members, countUsers).length
                  : undefined
            }
          />
          <div className="flex min-h-0 flex-1 flex-col">
            {showMainBody && access.isArchived ? (
              <div className="flex items-start gap-2 border-b bg-muted/40 px-4 py-2 text-xs text-muted-foreground">
                <ArchiveIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                <span>{t("moderation.archivedReadOnly")}</span>
              </div>
            ) : null}
            {canShowNotesTab ? (
              <div
                role="tablist"
                aria-label={t("notes.channelTabsLabel")}
                className="flex gap-1 border-b border-border px-4 py-2"
                onKeyDown={handleChannelTabKeyDown}
              >
                <Button
                  ref={chatTabRef}
                  id={chatTabId}
                  role="tab"
                  aria-selected={!isNotesTabSelected}
                  aria-controls={chatPanelId}
                  tabIndex={!isNotesTabSelected ? 0 : -1}
                  variant={!isNotesTabSelected ? "secondary" : "ghost"}
                  size="sm"
                  onClick={() => {
                    pendingChannelTabFocusRef.current = null;
                    navigateToChat();
                  }}
                >
                  {t("notes.chatTab")}
                </Button>
                <Button
                  ref={notesTabRef}
                  id={notesTabId}
                  role="tab"
                  aria-selected={isNotesTabSelected}
                  aria-controls={notesPanelId}
                  tabIndex={isNotesTabSelected ? 0 : -1}
                  variant={isNotesTabSelected ? "secondary" : "ghost"}
                  size="sm"
                  onClick={() => {
                    pendingChannelTabFocusRef.current = null;
                    navigateToNotes();
                  }}
                >
                  {t("notes.tab")}
                </Button>
              </div>
            ) : null}
            {/* タブを切り替えてもスクロール位置と入力中の文面を保つため、外さずに隠す。 */}
            <div
              id={chatPanelId}
              role={canShowNotesTab ? "tabpanel" : undefined}
              aria-labelledby={canShowNotesTab ? chatTabId : undefined}
              hidden={isChatHidden}
              className={isChatHidden ? "hidden" : "flex min-h-0 flex-1 flex-col"}
              aria-hidden={isChatHidden || undefined}
            >
              {access.isMembershipPending ? (
                <div className="flex flex-1 items-center justify-center">
                  <p className="text-sm text-muted-foreground">{t("common.loading")}</p>
                </div>
              ) : showMainBody ? (
                <div className="min-h-0 flex-1">
                  <MessagePane
                    targetMessageId={targetMessageId}
                    key={channelId}
                    channelId={channelId}
                    isMember={access.isMember}
                    canModerate={!channel.is_dm && access.canManageChannel}
                    readOnly={access.isArchived}
                    // 閲覧はできるまま、書き込みだけを止める（投稿権限は管理者・作成者のみ）。
                    // 現在のユーザー（管理者か）が確定するまでは止めない。
                    postingForbidden={
                      !currentUserLoading &&
                      channel.posting_policy === "managers" &&
                      !access.canManageChannel
                    }
                    encrypted={channel.encrypted === true}
                    membershipEpoch={channel.membership_epoch ?? null}
                    channelName={channel.channel_name}
                    users={usersQuery.data}
                    usersLoading={usersQuery.isLoading}
                    members={access.members}
                    channels={channels}
                    isChannelsInitialSyncLoading={channelsQuery.isInitialSyncLoading}
                    // 通話の画面でチャットを格納している間は、隠れたまま移動や入力をしない
                    isActive={!isChatHidden && callScreen.chatOpen}
                    ciphertextCheckNonce={paneCiphertextRetryNonce}
                    onCiphertextStateChange={channel.is_dm ? undefined : handlePaneCiphertextChange}
                    onRetryNotesEncryptionCheck={
                      !isChatHidden && isChannelEligibleIgnoringCheck && notesEncryptionCheckFailed
                        ? handleRetryNotesEncryptionCheck
                        : undefined
                    }
                  />
                </div>
              ) : (
                <div className="flex flex-1 items-center justify-center p-6">
                  <p className="max-w-sm text-center text-sm text-muted-foreground">
                    {t("channels.privateMessages")}
                  </p>
                </div>
              )}
            </div>
            {/* 確認に失敗したときはタブ列を隠すため、パネルの外で再試行とチャットへの戻り先を出す。 */}
            {isWaitingNotesEncryptionCheck && notesEncryptionCheckFailed ? (
              <div
                role="alert"
                className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center"
              >
                <p className="max-w-sm text-sm text-muted-foreground">
                  {t("e2ee.errors.loadFailed")}
                </p>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={handleRetryNotesEncryptionCheck}
                  >
                    {t("notes.retry")}
                  </Button>
                  <Button type="button" variant="ghost" size="sm" onClick={navigateToChat}>
                    {t("notes.chatTab")}
                  </Button>
                </div>
              </div>
            ) : null}
            {canShowNotesTab ? (
              <div
                id={notesPanelId}
                role="tabpanel"
                aria-labelledby={notesTabId}
                hidden={!isNotesTabSelected}
                className={isNotesTabSelected ? "flex min-h-0 flex-1 flex-col" : "hidden"}
                aria-hidden={!isNotesTabSelected || undefined}
              >
                {/* 選択中のタブが指すパネルに、暗号化の確認が済むまでの読み込み中を出す。 */}
                {isWaitingNotesEncryptionCheck && !notesEncryptionCheckFailed ? (
                  <div className="flex flex-1 items-center justify-center">
                    <p className="text-sm text-muted-foreground">{t("common.loading")}</p>
                  </div>
                ) : null}
                {isNotesActive && notesEncryptionCheckFailed ? (
                  <div
                    role="alert"
                    className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/40 px-4 py-2 text-xs text-muted-foreground"
                  >
                    <span>{t("e2ee.errors.loadFailed")}</span>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={handleRetryNotesEncryptionCheck}
                    >
                      {t("notes.retry")}
                    </Button>
                  </div>
                ) : null}
                {isNotesActive && notesTab ? (
                  <div className="min-h-0 flex-1">
                    <ChannelNotesScreen
                      channelName={channel?.channel_name}
                      zeeeEnabled={me?.zeee_enabled === true}
                      isPublicChannel={channel?.is_private === false}
                      key={channelId}
                      channelId={channelId}
                      userId={currentUserId ?? ""}
                      apiBaseUrl={apiBaseUrl}
                      api={notesApi}
                      selectedNoteId={noteId}
                      canRead={access.canRead}
                      isMember={access.isMember}
                      isMembershipSyncing={access.isSyncing || access.isMembershipPending}
                      isEncryptionChecking={notesEncryptionChecking}
                      isArchived={access.isArchived}
                      onNavigateNote={async (nextNoteId, options) => {
                        pendingChannelTabFocusRef.current = null;
                        await router?.navigate({
                          to: "/channels/$channelId",
                          params: { channelId },
                          replace: options?.replace,
                          search: (prev) => ({
                            ...prev,
                            notes: "active" as const,
                            note: nextNoteId,
                          }),
                          state: (prev) =>
                            options?.replace ? prev : { ...prev, zooThreadParent: undefined },
                        });
                      }}
                      onDirtyChange={handleNotesDirtyChange}
                      onNavigationCancel={handleNotesNavigationCancel}
                    />
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      }
    />
  );
}
