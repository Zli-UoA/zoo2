import { useTranslation } from "react-i18next";
import { useLiveQuery } from "@tanstack/react-db";
import { cn } from "cn";
import { FolderIcon, HashIcon, PlusIcon, SearchIcon } from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";

import { useThreadIndex, type ThreadSummary } from "../../hooks/useThreadIndex";
import { useUnread } from "../../hooks/useUnread";
import { useChannelLeaveDates } from "../../hooks/useChannelLeaveDates";
import { useCurrentUser } from "../../hooks/useCurrentUser";
import { usePinnedChannels } from "../../hooks/usePinnedChannels";
import { useThemeTopics } from "../../hooks/useThemeTopics";
import { useUsers } from "../../hooks/useRealtime";
import { collectionDemand, useInitialNetworkSync } from "../../hooks/useInitialNetworkSync";
import { useCollections } from "../../lib/electric/collections-context";
import {
  buildChannelSnapshotRows,
  mirrorChannelSnapshot,
  readChannelSnapshotRows,
  readChannelSnapshotTopics,
  writeChannelSnapshotTopics,
} from "../../lib/offline/channelSnapshot";
import type { ChannelRow } from "../../lib/electric/types";
import type { ChannelUserWriteMetadata } from "../../lib/electric/writes";
import { readStorageValue, writeStorageValue } from "../../lib/storage";
import { nowIso } from "../../lib/time";
import { SyncStatus } from "../SyncStatus";
import { useShell } from "../layout/shell-context";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { CollapsibleSection } from "../ui/collapsible-section";
import { Skeleton } from "../ui/skeleton";
import { sidebarItemSizeClassName } from "../ui/sidebar-row-styles";
import { ChannelBrowserDialog } from "./ChannelBrowserDialog";
import { filterJoinedChannels } from "./channelSearch";
import { CreateChannelDialog } from "./CreateChannelDialog";
import { CreateDmDialog } from "./CreateDmDialog";
import { DmSection } from "./DmSection";
import { withCurrentUser } from "./dm";
import { useOpenSelfDm } from "./useOpenSelfDm";
import { ChannelThreadItems } from "./ChannelThreadItems";
import { ChannelListItem } from "./ChannelListItem";
import { PinnedSection } from "./PinnedSection";
import { SnapshotChannelList } from "./SnapshotChannelList";
import { themeTopicFolders, themeTopicFolderStorageKey } from "./themeTopicFolders";

const SKELETON_ROWS = [0, 1, 2, 3, 4];

/**
 * 通常チャンネルの 1 行と、そのスレッド一覧。`active` / `unread` だけを
 * 行ごとの変化として受け取るため、チャンネル切替時も前後の 2 行以外は
 * 再描画しない（全行のメニュー・スレッド判定を繰り返さない）。
 */
const SidebarChannelRow = memo(function SidebarChannelRow({
  channel,
  active,
  unread,
  threads,
  onObserveThread,
  onOpen,
  threadRootId,
}: {
  channel: ChannelRow;
  active: boolean;
  unread: boolean;
  threads: ThreadSummary[];
  onObserveThread?: (thread: ThreadSummary) => void;
  onOpen: () => void;
  threadRootId: string | null;
}) {
  return (
    <div>
      <ChannelListItem channel={channel} active={active} unread={unread} onOpen={onOpen} />
      <ChannelThreadItems
        channel={channel}
        threads={threads}
        onObserveThread={onObserveThread}
        selectedThreadId={active ? threadRootId : null}
        onOpen={onOpen}
      />
    </div>
  );
});

/** 左サイドバー。参加中のチャンネル一覧・作成・検索の入口を出す。 */
export function ChannelSidebar({
  id,
  channels,
  loading,
  error,
  className,
  widthPx,
  snapCollapsing = false,
  initialSyncLoading = false,
}: {
  id?: string;
  channels: ChannelRow[];
  loading: boolean;
  error: boolean;
  className?: string;
  /** デスクトップ幅（`md` 以上）での可変幅（px）。未指定時は既定の `md:w-72` を使う。 */
  widthPx?: number;
  /** ドラッグ中に折りたたみスナップ閾値を下回っているときの視覚ヒント。 */
  snapCollapsing?: boolean;
  /** `channels` の初回ネットワーク同期中か。控えのミラーは同期が両方終わってから行う。 */
  initialSyncLoading?: boolean;
}) {
  const { t } = useTranslation();
  const shell = useShell();
  const { channelUsers, config, namespace } = useCollections();
  const usersQuery = useUsers();
  const { currentUserId, isLoading: currentUserLoading, me: myProfile } = useCurrentUser();
  const pins = usePinnedChannels();
  const topics = useThemeTopics()?.topics;
  const { unreadChannelIds } = useUnread();
  const [createOpen, setCreateOpen] = useState(false);
  const [browserOpen, setBrowserOpen] = useState(false);
  const [dmOpen, setDmOpen] = useState(false);
  const threadIndex = useThreadIndex(currentUserId);
  const dmUsers = useMemo(
    () => withCurrentUser(usersQuery.data ?? [], myProfile),
    [usersQuery.data, myProfile],
  );
  // 行コンポーネントの memo が効くよう、最新の `showChat` を参照する安定した関数にする。
  const showChatRef = useRef(shell.showChat);
  showChatRef.current = shell.showChat;
  const selfDm = useOpenSelfDm();
  const handleOpen = useCallback(() => showChatRef.current(), []);

  // 一覧の各チャンネルについて現在ユーザーの参加状態を出す。`channel_user` の
  // 購読は `getCollections()` が 1 本だけ持つため、ここで直接 live query を張っても
  // 購読は増えない（`hooks/useRealtime.ts` に一覧用フックが無いための利用）。
  const membershipsQuery = useLiveQuery((q) => q.from({ channelUsers }));
  const joinedChannelIds = useMemo(() => {
    const joined = new Set<string>();
    for (const membership of membershipsQuery.data ?? []) {
      if (membership.user_id === currentUserId) {
        joined.add(membership.channel_id);
      }
    }
    return joined;
  }, [membershipsQuery.data, currentUserId]);
  // メンバー数。同期済みの `channel_user` から数える（「チャンネルを探す」の並び替え用）。
  const memberCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const membership of membershipsQuery.data ?? []) {
      counts.set(membership.channel_id, (counts.get(membership.channel_id) ?? 0) + 1);
    }
    return counts;
  }, [membershipsQuery.data]);
  const leaveDates = useChannelLeaveDates(currentUserId, joinedChannelIds);
  const channelsLoading =
    loading || membershipsQuery.isLoading || (currentUserLoading && !currentUserId);
  // 通信断 (isSyncError) は同期の補助表示に留め、保存済みの一覧は隠さない。
  // 一覧をエラーに置き換えるのは取得失敗 (isLoadingError / isCrashed) だけ。
  const sidebarError = error || membershipsQuery.isLoadingError || membershipsQuery.isCrashed;
  const regularChannels = useMemo(() => channels.filter((channel) => !channel.is_dm), [channels]);
  const sidebarChannels = useMemo(
    () => filterJoinedChannels(regularChannels, joinedChannelIds),
    [regularChannels, joinedChannelIds],
  );
  // 読み込み中は前回の控えをそのまま出し、起動シェルから一覧が消えないようにする。
  // 表示専用で、未読・権限・書き込みには使わない。
  const placeholderRows = useMemo(
    () => (currentUserId ? readChannelSnapshotRows(currentUserId) : []),
    [currentUserId],
  );
  // 同期前の控え一覧も同期後と同じフォルダに分ける。テーマ一覧がまだ
  // 届いていない間は、前回控えたテーマ一覧を使う（空配列の応答はそちらを優先する）。
  const effectiveTopics = useMemo(
    () =>
      topics ??
      (currentUserId ? readChannelSnapshotTopics(config.apiBaseUrl, currentUserId) : null),
    [topics, currentUserId, config.apiBaseUrl],
  );
  useEffect(() => {
    if (currentUserId && topics)
      writeChannelSnapshotTopics(config.apiBaseUrl, currentUserId, topics);
  }, [config.apiBaseUrl, currentUserId, topics]);
  // 起動シェルの控えは、channels と channel_user の初回ネットワーク同期が
  // 両方終わってからだけ差分を反映する。保存済みの不完全な行で控えを消さない。
  const membershipsDemand = useMemo(
    () => collectionDemand(namespace || "default", "channelUsers"),
    [namespace],
  );
  const membershipsNetworkSynced = useInitialNetworkSync(channelUsers, membershipsDemand);
  // 一覧は参加状態がそろえば出す。ピン留めは前回の確定状態を控えから先に出し、
  // 取得中はピン節だけを隠すため、通常の一覧表示を遅らせない。
  // ただし参加行がまだ無く初回同期が終わっていない間は、空表示を確定せず
  // 前回の控えを維持する（`networkTimeoutMs: 0` で `isLoading` が先に落ちるため）。
  // この条件は通常チャンネルの表示だけに使う。DM 節には従来の `channelsLoading` を渡す。
  const sidebarLoading =
    channelsLoading ||
    (!sidebarError &&
      sidebarChannels.length === 0 &&
      placeholderRows.length > 0 &&
      (initialSyncLoading || !membershipsNetworkSynced));
  const snapshotRows = useMemo(
    () => buildChannelSnapshotRows(channels, joinedChannelIds),
    [channels, joinedChannelIds],
  );
  const snapshotSignature = useMemo(
    () =>
      `${currentUserId ?? ""}|${snapshotRows
        .map(
          (row) =>
            `${row.channel_id}:${row.channel_name}:${row.is_nsfw ? "1" : "0"}:${
              row.is_private ? "1" : "0"
            }:${row.encrypted ? "1" : "0"}`,
        )
        .join("|")}`,
    [currentUserId, snapshotRows],
  );
  const mirroredSnapshotRef = useRef<string | null>(null);
  useEffect(() => {
    if (
      initialSyncLoading ||
      membershipsQuery.isLoading ||
      !membershipsNetworkSynced ||
      sidebarError ||
      !currentUserId ||
      mirroredSnapshotRef.current === snapshotSignature
    ) {
      return;
    }
    mirroredSnapshotRef.current = snapshotSignature;
    void mirrorChannelSnapshot(currentUserId, snapshotRows);
  }, [
    currentUserId,
    initialSyncLoading,
    membershipsNetworkSynced,
    membershipsQuery.isLoading,
    sidebarError,
    snapshotRows,
    snapshotSignature,
  ]);
  const entries = useMemo(
    () => themeTopicFolders(sidebarChannels, effectiveTopics ?? []),
    [sidebarChannels, effectiveTopics],
  );
  const folderIdPrefix = useId();
  const getChannelFolder = (channelId: string) => {
    const index = entries.findIndex(
      (entry) => "topic" in entry && entry.channels.some((channel) => channel.id === channelId),
    );
    return index === -1 ? null : document.getElementById(`${folderIdPrefix}-${index}`);
  };
  const joinChannel = useCallback(
    async (channelId: string) => {
      if (!currentUserId) {
        return;
      }
      // 失敗は呼び出し側（検索ダイアログ）が受けて表示する。
      const transaction = channelUsers.insert(
        {
          user_id: currentUserId,
          channel_id: channelId,
          joined_at: nowIso(),
        },
        { metadata: { action: "join" } satisfies ChannelUserWriteMetadata },
      );
      await transaction.when("settled");
    },
    [channelUsers, currentUserId],
  );
  const dmChannels = useMemo(
    () =>
      channels.filter(
        (channel) => channel.is_dm && !channel.deleted_at && joinedChannelIds.has(channel.id),
      ),
    [channels, joinedChannelIds],
  );
  const restoreFolderFocus = useCallback((row: HTMLDivElement | null) => {
    if (!row) return;
    return () => {
      if (!row.contains(document.activeElement)) return;
      const heading = row.closest("section")?.querySelector<HTMLButtonElement>("h2 button");
      // 行を削除する処理が終わるまで待ち、フォーカスが別の操作に移っていたらそのままにする。
      queueMicrotask(() => {
        if (!row.isConnected && heading?.isConnected && document.activeElement === document.body) {
          heading.focus();
        }
      });
    };
  }, []);
  const renderChannel = (
    channel: ChannelRow,
    folderPosition?: { first: boolean; last: boolean },
  ) => (
    <div
      key={channel.id}
      ref={folderPosition ? restoreFolderFocus : undefined}
      className={folderPosition ? "relative pl-6" : undefined}
    >
      <SidebarChannelRow
        channel={channel}
        active={shell.selectedChannelId === channel.id}
        unread={unreadChannelIds.has(channel.id)}
        threads={threadIndex.threads}
        onObserveThread={threadIndex.observeThread}
        onOpen={handleOpen}
        threadRootId={shell.threadRootId}
      />
      {folderPosition && (
        <div
          aria-hidden="true"
          data-slot="theme-topic-connector"
          className={cn(
            "pointer-events-none absolute top-0 left-4 w-3 before:absolute before:left-0 before:top-0 before:border-l before:border-border",
            folderPosition.first && "before:-top-2.5 md:before:-top-2",
            folderPosition.last
              ? cn(sidebarItemSizeClassName, "before:bottom-1/2")
              : "-bottom-0.5 before:bottom-0",
          )}
        >
          <div
            className={cn(
              "absolute inset-x-0 top-0 after:absolute after:inset-x-0 after:top-1/2 after:border-t after:border-border",
              sidebarItemSizeClassName,
            )}
          />
        </div>
      )}
    </div>
  );

  return (
    <aside
      id={id}
      data-onboarding="channels"
      data-snap-collapsing={snapCollapsing ? "true" : undefined}
      aria-label={t("channels.title")}
      style={
        widthPx !== undefined ? ({ "--sidebar-width": `${widthPx}px` } as CSSProperties) : undefined
      }
      className={cn(
        "min-w-0 flex-1 flex-col border-r bg-sidebar text-sidebar-foreground md:flex-none",
        widthPx !== undefined ? "md:w-(--sidebar-width)" : "md:w-72",
        snapCollapsing && "border-r-warning-strong bg-muted",
        className,
      )}
    >
      <ScrollArea className="min-h-0 flex-1 py-1">
        <PinnedSection
          channels={channels}
          memberships={membershipsQuery.data ?? []}
          users={dmUsers}
          joinedChannelIds={joinedChannelIds}
          currentUserId={currentUserId}
          activeChannelId={shell.selectedChannelId}
          unreadChannelIds={unreadChannelIds}
          threads={threadIndex.threads}
          onObserveThread={threadIndex.observeThread}
          threadRootId={shell.threadRootId}
          getChannelFolder={getChannelFolder}
          onOpen={handleOpen}
          loading={channelsLoading || pins.loading}
        />
        <CollapsibleSection
          title={t("channels.title")}
          icon={<HashIcon />}
          actions={
            <div className="flex items-center gap-0.5">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={t("channels.browseTitle")}
                title={t("channels.browseTitle")}
                onClick={() => setBrowserOpen(true)}
                disabled={channelsLoading || regularChannels.length === 0}
              >
                <SearchIcon />
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={t("channels.createTitle")}
                onClick={() => setCreateOpen(true)}
              >
                <PlusIcon />
              </Button>
            </div>
          }
        >
          <div className="flex flex-col gap-0.5 px-2 pb-2">
            {sidebarLoading ? (
              placeholderRows.length > 0 ? (
                <SnapshotChannelList
                  rows={placeholderRows}
                  topics={effectiveTopics}
                  activeChannelId={shell.selectedChannelId}
                  unreadChannelIds={unreadChannelIds}
                  userId={currentUserId}
                  apiBaseUrl={config.apiBaseUrl}
                  onOpen={handleOpen}
                  renderThreads={(row) => (
                    <ChannelThreadItems
                      channel={{ id: row.channel_id } as ChannelRow}
                      threads={threadIndex.threads}
                      onObserveThread={threadIndex.observeThread}
                      selectedThreadId={
                        shell.selectedChannelId === row.channel_id ? shell.threadRootId : null
                      }
                      onOpen={handleOpen}
                    />
                  )}
                />
              ) : (
                SKELETON_ROWS.map((row) => (
                  <Skeleton key={row} className="h-9 w-full rounded-md md:h-8" />
                ))
              )
            ) : sidebarError ? (
              <p className="px-2 py-1 text-xs text-destructive">{t("channels.loadError")}</p>
            ) : regularChannels.length === 0 ? (
              <div className="flex flex-col items-start gap-2 px-2 py-2">
                <p className="text-sm text-muted-foreground">{t("channels.empty")}</p>
                <Button variant="outline" size="sm" onClick={() => setCreateOpen(true)}>
                  <PlusIcon />
                  {t("channels.createAction")}
                </Button>
              </div>
            ) : sidebarChannels.length === 0 ? (
              <div className="flex flex-col items-start gap-2 px-2 py-2">
                <p className="text-sm text-muted-foreground">{t("channels.noJoined")}</p>
                <Button variant="outline" size="sm" onClick={() => setBrowserOpen(true)}>
                  <SearchIcon />
                  {t("channels.browseTitle")}
                </Button>
              </div>
            ) : (
              entries.map((entry, index) => {
                if ("channel" in entry) return renderChannel(entry.channel);
                const unread = entry.channels.some((channel) => unreadChannelIds.has(channel.id));
                const folderKey = themeTopicFolderStorageKey(
                  config.apiBaseUrl,
                  currentUserId,
                  entry.topic.prefix,
                );
                return (
                  <CollapsibleSection
                    key={folderKey}
                    id={`${folderIdPrefix}-${index}`}
                    title={entry.topic.name}
                    triggerVariant="item"
                    unread={unread}
                    defaultOpen={() =>
                      !currentUserId || readStorageValue(folderKey) !== "collapsed"
                    }
                    onOpenChange={(open) => {
                      if (currentUserId)
                        writeStorageValue(folderKey, open ? "expanded" : "collapsed");
                    }}
                    icon={<FolderIcon />}
                    ariaLabel={
                      unread
                        ? `${entry.topic.name} · ${t("notifications.unreadStatus")}`
                        : undefined
                    }
                  >
                    {(open) => {
                      const visibleChannels = open
                        ? entry.channels
                        : entry.channels.filter(
                            (channel) =>
                              unreadChannelIds.has(channel.id) ||
                              channel.id === shell.selectedChannelId,
                          );
                      return (
                        <div className="flex flex-col gap-0.5">
                          {visibleChannels.map((channel, index) =>
                            renderChannel(channel, {
                              first: index === 0,
                              last: index === visibleChannels.length - 1,
                            }),
                          )}
                        </div>
                      );
                    }}
                  </CollapsibleSection>
                );
              })
            )}
            {threadIndex.isError ? (
              <p className="p-2 text-xs text-destructive">{t("threads.indexError")}</p>
            ) : null}
            {threadIndex.hasMore || threadIndex.isError ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={threadIndex.isLoading}
                onClick={threadIndex.loadMore}
              >
                {t(threadIndex.isError ? "threads.retry" : "threads.more")}
              </Button>
            ) : null}
          </div>
        </CollapsibleSection>
        <DmSection
          channels={dmChannels}
          memberships={membershipsQuery.data ?? []}
          users={dmUsers}
          currentUserId={currentUserId}
          loading={channelsLoading || usersQuery.isLoading}
          error={error || membershipsQuery.isLoadingError || membershipsQuery.isCrashed}
          usersError={usersQuery.isLoadingError || usersQuery.isCrashed}
          activeChannelId={shell.selectedChannelId}
          unreadChannelIds={unreadChannelIds}
          onCreate={() => setDmOpen(true)}
          onOpen={handleOpen}
          onOpenSelf={selfDm.open}
          selfPending={selfDm.pending}
          selfFailed={selfDm.failed}
          onReload={() => window.location.reload()}
        />
      </ScrollArea>

      {/* 接続状態の表示は開発時の確認用。本番ビルドでは出さない。 */}
      {import.meta.env.DEV ? (
        <div className="border-t px-3 py-2">
          <SyncStatus />
        </div>
      ) : null}

      <CreateChannelDialog open={createOpen} onOpenChange={setCreateOpen} />
      <CreateDmDialog open={dmOpen} onOpenChange={setDmOpen} />
      <ChannelBrowserDialog
        open={browserOpen}
        onOpenChange={setBrowserOpen}
        channels={regularChannels}
        joinedChannelIds={joinedChannelIds}
        onJoinChannel={joinChannel}
        memberCounts={memberCounts}
        leaveDates={leaveDates}
      />
    </aside>
  );
}
