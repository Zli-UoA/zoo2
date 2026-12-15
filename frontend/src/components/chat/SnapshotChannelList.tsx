import { useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { FolderIcon, HashIcon, LockIcon, LockKeyholeIcon } from "lucide-react";

import type { ThemeTopic } from "../../hooks/useThemeTopics";
import type { ChannelSnapshotRow } from "../../lib/offline/channelSnapshot";
import { readStorageValue, writeStorageValue } from "../../lib/storage";
import { CollapsibleSection } from "../ui/collapsible-section";
import { sidebarItemClassName, sidebarItemSizeClassName } from "../ui/sidebar-row-styles";
import { themeTopicFolderStorageKey, themeTopicFolders } from "./themeTopicFolders";

/**
 * 同期前の控えチャンネル一覧。同期後の通常一覧と同じフォルダ分け・
 * 行の見た目にそろえる（表示専用で、権限・未読・書き込みには使わない）。
 */
export function SnapshotChannelList({
  rows,
  topics,
  activeChannelId,
  unreadChannelIds,
  userId,
  apiBaseUrl,
  onOpen,
  renderThreads,
}: {
  rows: ChannelSnapshotRow[];
  topics: readonly ThemeTopic[] | null;
  activeChannelId: string | null;
  /** 折りたたみ中も未読行を残すための未読 ID。起動シェルでは渡さない。 */
  unreadChannelIds?: ReadonlySet<string>;
  userId: string | null;
  apiBaseUrl: string;
  onOpen?: () => void;
  renderThreads?: (row: ChannelSnapshotRow) => ReactNode;
}) {
  const { t } = useTranslation();
  const entries = useMemo(() => themeTopicFolders(rows, topics ?? []), [rows, topics]);

  const renderRow = (
    row: ChannelSnapshotRow,
    folderPosition?: { first: boolean; last: boolean },
  ) => {
    const active = activeChannelId === row.channel_id;
    return (
      <div key={row.channel_id} className={folderPosition ? "relative pl-6" : undefined}>
        <Link
          to="/channels/$channelId"
          params={{ channelId: row.channel_id }}
          aria-current={active ? "page" : undefined}
          className={sidebarItemClassName(active, false)}
          onClick={onOpen}
        >
          {row.encrypted ? (
            <span role="img" aria-label={t("e2ee.badge")} title={t("e2ee.badge")}>
              <LockKeyholeIcon className="size-4 shrink-0" aria-hidden="true" />
            </span>
          ) : row.is_private ? (
            <LockIcon className="size-4 shrink-0" aria-hidden="true" />
          ) : (
            <HashIcon className="size-4 shrink-0 opacity-60" aria-hidden="true" />
          )}
          <span className="min-w-0 flex-1 truncate">{row.channel_name}</span>
          {row.is_nsfw ? (
            <span className="shrink-0 text-xs text-muted-foreground">NSFW</span>
          ) : null}
        </Link>
        {renderThreads?.(row)}
        {folderPosition ? (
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
        ) : null}
      </div>
    );
  };

  return (
    <>
      {entries.map((entry) => {
        if ("channel" in entry) return renderRow(entry.channel);
        const folderKey = themeTopicFolderStorageKey(apiBaseUrl, userId, entry.topic.prefix);
        const unread = entry.channels.some((row) => unreadChannelIds?.has(row.channel_id));
        return (
          <CollapsibleSection
            key={folderKey}
            title={entry.topic.name}
            triggerVariant="item"
            unread={unread}
            ariaLabel={
              unread ? `${entry.topic.name} · ${t("notifications.unreadStatus")}` : undefined
            }
            defaultOpen={() => !userId || readStorageValue(folderKey) !== "collapsed"}
            onOpenChange={(open) => {
              if (userId) writeStorageValue(folderKey, open ? "expanded" : "collapsed");
            }}
            icon={<FolderIcon />}
          >
            {(open) => {
              const visibleChannels = open
                ? entry.channels
                : entry.channels.filter(
                    (row) =>
                      row.channel_id === activeChannelId || unreadChannelIds?.has(row.channel_id),
                  );
              return (
                <div className="flex flex-col gap-0.5">
                  {visibleChannels.map((row, index) =>
                    renderRow(row, {
                      first: index === 0,
                      last: index === visibleChannels.length - 1,
                    }),
                  )}
                </div>
              );
            }}
          </CollapsibleSection>
        );
      })}
    </>
  );
}
