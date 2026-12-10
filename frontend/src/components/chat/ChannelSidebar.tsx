import { useTranslation } from "react-i18next";
import { useLiveQuery } from "@tanstack/react-db";
import { cn } from "cn";
import { FolderIcon, HashIcon, PlusIcon, SearchIcon } from "lucide-react";
import { useCallback, useId, useMemo, useState } from "react";

import { useThreadIndex } from "../../hooks/useThreadIndex";
import { useUnread } from "../../hooks/useUnread";
import { useChannelLeaveDates } from "../../hooks/useChannelLeaveDates";
import { useCurrentUser } from "../../hooks/useCurrentUser";
import { usePinnedChannels } from "../../hooks/usePinnedChannels";
import { useThemeTopics } from "../../hooks/useThemeTopics";
import { useUsers } from "../../hooks/useRealtime";
import { useCollections } from "../../lib/electric/collections-context";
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
import { ChannelThreadItems } from "./ChannelThreadItems";
import { ChannelListItem } from "./ChannelListItem";
import { PinnedSection } from "./PinnedSection";
import { themeTopicFolders, themeTopicFolderStorageKey } from "./themeTopicFolders";

const SKELETON_ROWS = [0, 1, 2, 3, 4];

/** 左サイドバー。参加中のチャンネル一覧・作成・検索の入口を出す。 */
export function ChannelSidebar({
  channels,
  loading,
  error,
  className,
}: {
  channels: ChannelRow[];
  loading: boolean;
  error: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  const shell = useShell();
  const { channelUsers, config } = useCollections();
  const usersQuery = useUsers();
  const { currentUserId, isLoading: currentUserLoading } = useCurrentUser();
  const pins = usePinnedChannels();
  const topics = useThemeTopics()?.topics;
  const { unreadChannelIds } = useUnread();
  const [createOpen, setCreateOpen] = useState(false);
  const [browserOpen, setBrowserOpen] = useState(false);
  const [dmOpen, setDmOpen] = useState(false);
  const threadIndex = useThreadIndex(currentUserId);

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
  // 参加状態とピン留めがそろってから一覧を出し、ピン留めの後挿入で行が動くのを防ぐ。
  const sidebarLoading = channelsLoading || pins.loading;
  // 通信断 (isSyncError) は同期の補助表示に留め、保存済みの一覧は隠さない。
  // 一覧をエラーに置き換えるのは取得失敗 (isLoadingError / isCrashed) だけ。
  const sidebarError = error || membershipsQuery.isLoadingError || membershipsQuery.isCrashed;
  const regularChannels = useMemo(() => channels.filter((channel) => !channel.is_dm), [channels]);
  const sidebarChannels = useMemo(
    () => filterJoinedChannels(regularChannels, joinedChannelIds),
    [regularChannels, joinedChannelIds],
  );
  const entries = useMemo(
    () => themeTopicFolders(sidebarChannels, topics ?? []),
    [sidebarChannels, topics],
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
      <ChannelListItem
        channel={channel}
        active={shell.selectedChannelId === channel.id}
        unread={unreadChannelIds.has(channel.id)}
        onOpen={() => shell.showChat()}
      />
      <ChannelThreadItems
        channel={channel}
        threads={threadIndex.threads}
        onObserveThread={threadIndex.observeThread}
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
      data-onboarding="channels"
      aria-label={t("channels.title")}
      className={cn(
        "min-w-0 flex-1 flex-col border-r bg-sidebar text-sidebar-foreground md:w-72 md:flex-none",
        className,
      )}
    >
      <ScrollArea className="min-h-0 flex-1 py-1">
        <PinnedSection
          channels={channels}
          memberships={membershipsQuery.data ?? []}
          users={usersQuery.data ?? []}
          joinedChannelIds={joinedChannelIds}
          currentUserId={currentUserId}
          activeChannelId={shell.selectedChannelId}
          unreadChannelIds={unreadChannelIds}
          threads={threadIndex.threads}
          onObserveThread={threadIndex.observeThread}
          getChannelFolder={getChannelFolder}
          onOpen={() => shell.showChat()}
          loading={sidebarLoading}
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
              SKELETON_ROWS.map((row) => (
                <Skeleton key={row} className="h-9 w-full rounded-md md:h-8" />
              ))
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
          users={usersQuery.data ?? []}
          currentUserId={currentUserId}
          loading={sidebarLoading || usersQuery.isLoading}
          error={error || membershipsQuery.isLoadingError || membershipsQuery.isCrashed}
          usersError={usersQuery.isLoadingError || usersQuery.isCrashed}
          activeChannelId={shell.selectedChannelId}
          unreadChannelIds={unreadChannelIds}
          onCreate={() => setDmOpen(true)}
          onOpen={() => shell.showChat()}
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
