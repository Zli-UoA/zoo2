import { useTranslation } from "react-i18next";
import { useLiveQuery } from "@tanstack/react-db";
import { cn } from "cn";
import { HashIcon, PlusIcon, SearchIcon } from "lucide-react";
import { useCallback, useMemo, useState } from "react";

import { useThreadIndex } from "../../hooks/useThreadIndex";
import { useUnread } from "../../hooks/useUnread";
import { useChannelLeaveDates } from "../../hooks/useChannelLeaveDates";
import { useCurrentUser } from "../../hooks/useCurrentUser";
import { usePinnedChannels } from "../../hooks/usePinnedChannels";
import { useUsers } from "../../hooks/useRealtime";
import { useCollections } from "../../lib/electric/collections-context";
import type { ChannelRow } from "../../lib/electric/types";
import type { ChannelUserWriteMetadata } from "../../lib/electric/writes";
import { nowIso } from "../../lib/time";
import { SyncStatus } from "../SyncStatus";
import { useShell } from "../layout/shell-context";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { CollapsibleSection } from "../ui/collapsible-section";
import { Skeleton } from "../ui/skeleton";
import { ChannelBrowserDialog } from "./ChannelBrowserDialog";
import { filterJoinedChannels } from "./channelSearch";
import { CreateChannelDialog } from "./CreateChannelDialog";
import { CreateDmDialog } from "./CreateDmDialog";
import { DmSection } from "./DmSection";
import { ChannelThreadItems } from "./ChannelThreadItems";
import { ChannelListItem } from "./ChannelListItem";
import { ChannelPinMenu } from "./ChannelPinMenu";
import { PinnedSection } from "./PinnedSection";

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
  const { channelUsers } = useCollections();
  const usersQuery = useUsers();
  const { currentUserId, isLoading: currentUserLoading } = useCurrentUser();
  const pins = usePinnedChannels();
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
              sidebarChannels.map((channel) => {
                const isUnread = unreadChannelIds.has(channel.id);
                const isActive = shell.selectedChannelId === channel.id;
                return (
                  <div key={channel.id}>
                    <ChannelListItem
                      channel={channel}
                      active={isActive}
                      unread={isUnread}
                      onOpen={() => shell.showChat()}
                      actions={
                        <ChannelPinMenu channelId={channel.id} itemLabel={channel.channel_name} />
                      }
                    />
                    {!channel.is_dm ? (
                      <ChannelThreadItems
                        channel={channel}
                        threads={threadIndex.threads}
                        onObserveThread={threadIndex.observeThread}
                      />
                    ) : null}
                  </div>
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
