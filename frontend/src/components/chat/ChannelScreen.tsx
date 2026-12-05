import { useRouter } from "@tanstack/react-router";
import { Tabs } from "@base-ui/react/tabs";
import { useTranslation } from "react-i18next";
import { ArchiveIcon, ArrowLeftIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { useCurrentUser } from "../../hooks/useCurrentUser";
import { getAuthSessionGeneration, subscribeAuthSessionEnded } from "../../lib/auth";
import {
  isNotesCreateBlocked,
  setNotesCreateBlocked as setNotesCreateBlockedInStore,
  subscribeNotesCreateBlocked,
} from "../../lib/notesCreateGuard";
import {
  useActiveChannels,
  useAllUsers,
  useChannelAccess,
  useUsers,
} from "../../hooks/useRealtime";
import { useLocale } from "../i18n/LocaleProvider";
import { useShell } from "../layout/shell-context";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { ChannelHeader } from "./ChannelHeader";
import { formatDmDisplayName, isGroupDm, resolveDmDisplayName } from "./dm";
import { withoutDeactivatedMembers } from "./memberCandidates";
import {
  channelLinkTargetFromHref,
  requestMessageJump,
  sameChannelLinkTarget,
  subscribeChannelLinkReveal,
} from "./messages/messageLink";
import { MessagePane } from "./messages/MessagePane";
import { ChannelNotesScreen } from "./notes/ChannelNotesScreen";
import { PaneHeader } from "../layout/PaneHeader";

const LOADING_ROWS = [0, 1, 2, 3];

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
  targetThreadId,
}: {
  channelId: string;
  targetMessageId?: string;
  targetThreadId?: string;
}) {
  const router = useRouter({ warn: false });
  const { t } = useTranslation();
  const shell = useShell();
  const { locale } = useLocale();
  const { currentUserId, isLoading: currentUserLoading } = useCurrentUser();
  const channelsQuery = useActiveChannels();
  const usersQuery = useUsers();
  const channels = channelsQuery.data ?? [];
  const channel = useMemo(
    () => channels.find((candidate) => candidate.id === channelId) ?? null,
    [channels, channelId],
  );
  // 権限判定（閲覧可否・参加状態・保留中）は `useChannelAccess` に集約する。
  const access = useChannelAccess(channel);
  // 参加中・DM では共有ユーザーで足りる。未参加の公開チャンネルだけ人数判定に全件を使う。
  // 参加状態が確定する前は判定しない（loading 中に全件購読が始まらないようにする）。
  const needsAllUsers =
    !!channel && !access.isSyncing && !channel.is_dm && !channel.is_private && !access.isMember;
  const allUsersQuery = useAllUsers(needsAllUsers);
  const countUsers = needsAllUsers ? (allUsersQuery.data ?? []) : (usersQuery.data ?? []);
  const notesAvailable = !!channel && !channel.is_dm && !channel.encrypted && access.canRead;
  // ノートの書き込みは参加者かつ非アーカイブ。メッセージの posting_policy は適用しない。
  const canWriteNotes = !!channel && access.isMember && !access.isArchived;
  const [tabScope, setTabScope] = useState({ channelId, notesAvailable });
  const [tabState, setTabState] = useState<"messages" | "notes">("messages");
  const [notesDirtyState, setNotesDirtyState] = useState({ channelId, value: false });
  const [notesBusyState, setNotesBusyState] = useState({ channelId, value: false });
  // 作成結果の確認義務は、ノート画面がタブ切り替えやルート移動で取り外されても
  // 失わない。認証セッション・アカウント・チャンネルの組ごとに保持し、別のスコープへは
  // 引き継がない。下書きや本文は持たない。
  const notesCreateAccountId = currentUserId ?? "";
  const [notesCreateAuthGeneration, setNotesCreateAuthGeneration] =
    useState(getAuthSessionGeneration);
  const notesCreateBlocked = useSyncExternalStore(
    subscribeNotesCreateBlocked,
    () => isNotesCreateBlocked(notesCreateAccountId, channelId),
    () => false,
  );
  const setNotesCreateBlocked = useCallback(
    (blocked: boolean, verificationRevision?: number) => {
      setNotesCreateBlockedInStore(
        notesCreateAccountId,
        channelId,
        blocked,
        notesCreateAuthGeneration,
        verificationRevision,
      );
    },
    [channelId, notesCreateAccountId, notesCreateAuthGeneration],
  );
  // 認証セッション終了後に古い子から届く解除通知を、新しいセッションの義務へ
  // 適用しないよう、画面が観測した世代を更新する。
  useEffect(() => {
    return subscribeAuthSessionEnded((reason) => {
      if (reason === "logout" || reason === "reset") {
        setNotesCreateAuthGeneration(getAuthSessionGeneration());
      }
    });
  }, []);
  const scopeMatches =
    tabScope.channelId === channelId && tabScope.notesAvailable === notesAvailable;
  // チャンネルや閲覧可否が変わった描画では、移動前のタブを即座に破棄する。
  // こうしておくと移動先でノート画面が一瞬マウントされず、元のチャンネルへ戻ったときも
  // 以前のノート選択が復活しない。
  if (!scopeMatches) {
    setTabScope({ channelId, notesAvailable });
    if (tabState !== "messages") setTabState("messages");
    if (notesDirtyState.value) setNotesDirtyState({ channelId, value: false });
    if (notesBusyState.value) setNotesBusyState({ channelId, value: false });
  }
  const tab: "messages" | "notes" = scopeMatches && notesAvailable ? tabState : "messages";
  // ノート画面の状態は、応答が遅れて届いても別チャンネルへ漏らさない。
  const notesDirty =
    tab === "notes" && notesDirtyState.channelId === channelId && notesDirtyState.value;
  const notesBusy =
    tab === "notes" && notesBusyState.channelId === channelId && notesBusyState.value;
  const setNotesDirty = useCallback(
    (value: boolean) => setNotesDirtyState({ channelId, value }),
    [channelId],
  );
  const setNotesBusy = useCallback(
    (value: boolean) => setNotesBusyState({ channelId, value }),
    [channelId],
  );
  const setTab = useCallback((next: "messages" | "notes") => setTabState(next), []);
  // ノートの破棄を承認してメッセージへ戻った後、対象への再スクロールを一度だけ送る。
  const pendingRevealJump = useRef<string | null>(null);
  // 受理済みの移動先を、非表示から戻る最初のコミットで MessageList へ渡す。
  // 拒否・保存中の要求では更新しない。
  const [revealJumpMessageId, setRevealJumpMessageId] = useState<string | undefined>(undefined);
  const pendingRevealFocus = useRef<HTMLElement | null>(null);
  const messagesTabRef = useRef<HTMLButtonElement | null>(null);
  const notesPanelRef = useRef<HTMLDivElement | null>(null);
  const previousTarget = useRef({ message: targetMessageId, thread: targetThreadId });
  const showMessages = useCallback((): boolean => {
    if (notesBusy) return false;
    if (tab === "notes" && notesDirty && !window.confirm(t("notes.leaveUnsaved"))) {
      return false;
    }
    setNotesDirty(false);
    setTab("messages");
    return true;
  }, [notesBusy, notesDirty, setNotesDirty, setTab, t, tab]);
  // URL が変わらない同じメッセージ・スレッドリンクの通常左クリックでは、ルーターも blocker も動かない。
  // ノート表示中だけ、タブ移動と同じ確認・保存中ガードを通してメッセージへ戻す。
  // メッセージへの再スクロールは、破棄を承認した後にだけ送る（拒否した移動の対象へ後から飛ばさない）。
  useEffect(() => {
    return subscribeChannelLinkReveal((request) => {
      if (request.channelId !== channelId) return;
      const current = channelLinkTargetFromHref(
        router?.state.location.href,
        window.location.origin,
      );
      if (!current || !sameChannelLinkTarget(current, request)) return;
      if (tab !== "notes") return;
      const focused = document.activeElement;
      const focusSource =
        focused instanceof HTMLElement && notesPanelRef.current?.contains(focused) ? focused : null;
      if (!showMessages()) return;
      pendingRevealFocus.current = focusSource;
      const messageId = request.search.message ?? null;
      pendingRevealJump.current = messageId;
      setRevealJumpMessageId(messageId ?? undefined);
    });
  }, [channelId, router, showMessages, tab]);
  useEffect(() => {
    if (tab !== "messages") return;
    const messageId = pendingRevealJump.current;
    pendingRevealJump.current = null;
    setRevealJumpMessageId(undefined);
    // 非表示中の要求は購読側が消費しない。タブ切り替えが反映された後のここで送る。
    if (messageId) requestMessageJump(messageId);
    const previousFocus = pendingRevealFocus.current;
    pendingRevealFocus.current = null;
    // 消えたノート内リンクのフォーカスだけを戻す。スレッド等が既に移した
    // フォーカスや、画面外に残るリンクのフォーカスは奪わない。
    if (
      previousFocus &&
      (document.activeElement === document.body ||
        document.activeElement === previousFocus ||
        !document.activeElement?.isConnected)
    ) {
      messagesTabRef.current?.focus();
    }
  }, [tab]);
  // 同じチャンネル内で新しいメッセージやスレッドを開くルート移動が受理されたら、隠れた
  // メッセージペインのままにせずメッセージタブへ移る。ルートの承認（useBlocker）より
  // 前に発火する requestMessageJump は見ないので、拒否されたときはノートと下書きを保つ。
  useEffect(() => {
    const previous = previousTarget.current;
    previousTarget.current = { message: targetMessageId, thread: targetThreadId };
    if (!targetMessageId && !targetThreadId) {
      // 同じチャンネルのまま `?message=` / `?thread=` を外す移動も、子の notes が
      // 破棄確認を通したうえで受理されたもの。前の対象があったときだけ、下書きと
      // 保存中ガードを残したままノートを表示し続けない。
      if (!previous.message && !previous.thread) return;
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && notesPanelRef.current?.contains(focused)) {
        pendingRevealFocus.current = focused;
      }
      setNotesDirty(false);
      setNotesBusy(false);
      setTab("messages");
      return;
    }
    if (previous.message === targetMessageId && previous.thread === targetThreadId) return;
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && notesPanelRef.current?.contains(focused)) {
      pendingRevealFocus.current = focused;
    }
    setNotesDirty(false);
    setNotesBusy(false);
    setTab("messages");
  }, [setNotesBusy, setNotesDirty, setTab, targetMessageId, targetThreadId]);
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
    };
  }, [access.members, channel, currentUserId, locale, t, usersQuery.data]);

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
      {(() => {
        const messagesContent = access.isMembershipPending ? (
          <div className="flex flex-1 items-center justify-center">
            <p className="text-sm text-muted-foreground">{t("common.loading")}</p>
          </div>
        ) : access.canRead ? (
          <>
            {access.isArchived ? (
              <div className="flex items-start gap-2 border-b bg-muted/40 px-4 py-2 text-xs text-muted-foreground">
                <ArchiveIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                <span>{t("moderation.archivedReadOnly")}</span>
              </div>
            ) : null}
            <div className="min-h-0 flex-1">
              <MessagePane
                targetMessageId={targetMessageId}
                revealJumpMessageId={revealJumpMessageId}
                key={channelId}
                channelId={channelId}
                isMember={access.isMember}
                isActive={tab === "messages"}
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
              />
            </div>
          </>
        ) : (
          <div className="flex flex-1 items-center justify-center p-6">
            <p className="max-w-sm text-center text-sm text-muted-foreground">
              {t("channels.privateMessages")}
            </p>
          </div>
        );

        // ノート利用可否が変わっても同じ祖先の下に MessagePane を維持し、読書位置を失わない。
        // タブを出さない画面（DM・暗号化・閲覧不可）では role="tabpanel" や tabIndex=0 を外す。
        return (
          <Tabs.Root
            value={tab}
            onValueChange={(next) => {
              if (next === "messages") showMessages();
              else if (next === "notes") setTab("notes");
            }}
            className="flex min-h-0 flex-1 flex-col"
          >
            {notesAvailable ? (
              <Tabs.List
                activateOnFocus={false}
                aria-label={t("notes.tabs")}
                className="flex shrink-0 items-center gap-1 border-b px-2 py-1"
              >
                <Tabs.Tab
                  ref={messagesTabRef}
                  value="messages"
                  className="rounded px-3 py-1.5 text-sm hover:bg-muted aria-selected:bg-muted aria-selected:font-medium"
                  disabled={notesBusy}
                >
                  {t("notes.messagesTab")}
                </Tabs.Tab>
                <Tabs.Tab
                  value="notes"
                  className="rounded px-3 py-1.5 text-sm hover:bg-muted aria-selected:bg-muted aria-selected:font-medium"
                >
                  {t("notes.title")}
                </Tabs.Tab>
              </Tabs.List>
            ) : null}
            <Tabs.Panel
              value="messages"
              keepMounted
              className="flex min-h-0 flex-1 flex-col"
              render={(props) => {
                if (notesAvailable) return <div {...props} />;
                const {
                  role: _role,
                  tabIndex: _tabIndex,
                  "aria-labelledby": _ariaLabelledBy,
                  ...rest
                } = props;
                return <div {...rest} />;
              }}
            >
              {messagesContent}
            </Tabs.Panel>
            {notesAvailable ? (
              <Tabs.Panel
                ref={notesPanelRef}
                value="notes"
                className="flex min-h-0 flex-1 flex-col"
              >
                {tab === "notes" ? (
                  <ChannelNotesScreen
                    key={`${currentUserId ?? ""}:${channel.id}`}
                    channelId={channel.id}
                    currentUserId={currentUserId}
                    canRead={access.canRead}
                    canWrite={canWriteNotes}
                    isMember={access.isMember}
                    isArchived={access.isArchived}
                    initialCreateBlocked={notesCreateBlocked}
                    onCreateBlockedChange={setNotesCreateBlocked}
                    onDirtyChange={setNotesDirty}
                    onBusyChange={setNotesBusy}
                  />
                ) : null}
              </Tabs.Panel>
            ) : null}
          </Tabs.Root>
        );
      })()}
    </div>
  );
}
