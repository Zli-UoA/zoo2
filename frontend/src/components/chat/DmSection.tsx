import { useStatusView } from "../profile/status-context";
import { useTranslation } from "react-i18next";
import { PlusIcon, UsersIcon } from "lucide-react";
import { cn } from "cn";
import { useMemo } from "react";

import type { ChannelRow, ChannelUserRow } from "../../lib/electric/types";
import { useLocale } from "../i18n/LocaleProvider";
import { Button } from "../ui/button";
import { CollapsibleSection } from "../ui/collapsible-section";
import { Skeleton } from "../ui/skeleton";
import { sidebarItemClassName } from "../ui/sidebar-row-styles";
import { AppAvatar } from "./AppIdentity";
import { ChannelPinMenu } from "./ChannelPinMenu";
import { buildDmLabels, dmAvatarPeerId, isSelfDm, type DmUser } from "./dm";
import { DmListItem } from "./DmListItem";
import { userLabel } from "./memberCandidates";

const SKELETON_ROWS = [0, 1, 2];

export function DmSection({
  channels,
  memberships,
  users,
  currentUserId,
  loading,
  error,
  usersError,
  activeChannelId,
  unreadChannelIds,
  onCreate,
  onOpen,
  onOpenSelf,
  selfPending = false,
  selfFailed = false,
  onReload,
  className,
}: {
  channels: ChannelRow[];
  memberships: ChannelUserRow[];
  users: readonly DmUser[];
  currentUserId: string | null;
  loading: boolean;
  error: boolean;
  usersError: boolean;
  activeChannelId: string | null;
  unreadChannelIds: ReadonlySet<string>;
  onCreate: () => void;
  onOpen: () => void;
  /** まだ作っていない自分自身との DM（メモ用）を作って開く。省くと常設の行は出さない。 */
  onOpenSelf?: () => void;
  selfPending?: boolean;
  selfFailed?: boolean;
  onReload: () => void;
  className?: string;
}) {
  const { t } = useTranslation();
  const status = useStatusView();
  const { locale } = useLocale();

  const labels = useMemo(
    () =>
      buildDmLabels({
        channels,
        memberships,
        users,
        currentUserId,
        locale,
        t,
      }),
    [channels, currentUserId, locale, memberships, t, users],
  );

  const me = users.find((user) => user.id === currentUserId);
  // 自分自身との DM（平文・暗号化を問わず）を持っていなければ、作成用の行を常に出す（開くか最初の投稿で作る）。
  const showSelfRow =
    onOpenSelf !== undefined &&
    !loading &&
    !error &&
    !usersError &&
    currentUserId !== null &&
    !channels.some((channel) => isSelfDm(channel.channel_name, currentUserId));

  return (
    <CollapsibleSection
      title={t("dms.title")}
      icon={<UsersIcon />}
      count={loading ? "…" : channels.length}
      className={className}
      actions={
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t("dms.createTitle")}
          title={t("dms.createTitle")}
          onClick={onCreate}
        >
          <PlusIcon />
        </Button>
      }
    >
      <div className="flex flex-col gap-0.5 px-2 pb-2">
        {loading ? (
          SKELETON_ROWS.map((row) => (
            <Skeleton key={row} className="h-9 w-full rounded-md md:h-8" />
          ))
        ) : error ? (
          <p className="px-2 py-1 text-xs text-destructive">{t("dms.loadError")}</p>
        ) : usersError ? (
          <div role="alert" className="flex flex-col items-start gap-2 px-2 py-2">
            <p className="text-xs text-destructive">{t("dms.usersError")}</p>
            <Button variant="outline" size="sm" className="min-h-11" onClick={onReload}>
              {t("dms.reload")}
            </Button>
          </div>
        ) : (
          <>
            {showSelfRow ? (
              <button
                type="button"
                className={cn(sidebarItemClassName(false, false), "w-full text-left")}
                title={t("dms.selfNotesHint")}
                disabled={selfPending}
                onClick={onOpenSelf}
              >
                <AppAvatar
                  userId={me?.id}
                  label={me ? userLabel(me) : t("dms.selfNotes")}
                  src={me?.avatar_url}
                  size="sm"
                  aria-hidden
                />
                <span className="min-w-0 flex-1 truncate">
                  {me ? t("dms.selfName", { name: userLabel(me) }) : t("dms.selfNotes")}
                </span>
                {me && status?.emoji(me.id)}
              </button>
            ) : null}
            {showSelfRow && selfFailed ? (
              <p role="alert" className="px-2 py-1 text-xs text-destructive">
                {t("dms.selfOpenError")}
              </p>
            ) : null}
            {channels.length === 0 && !showSelfRow ? (
              <div className="flex flex-col items-start gap-2 px-2 py-2">
                <p className="text-sm text-muted-foreground">{t("dms.empty")}</p>
              </div>
            ) : null}
            {channels.map((channel) => {
              const peerId = dmAvatarPeerId(channel.channel_name, currentUserId);
              const peer = users.find((user) => user.id === peerId);
              return (
                <DmListItem
                  peerId={peerId}
                  key={channel.id}
                  channel={channel}
                  label={labels.get(channel.id) ?? t("dms.untitled")}
                  avatarUrl={peer?.avatar_url}
                  active={activeChannelId === channel.id}
                  unread={unreadChannelIds.has(channel.id)}
                  onOpen={onOpen}
                  actions={
                    <ChannelPinMenu
                      channelId={channel.id}
                      itemLabel={labels.get(channel.id) ?? t("dms.untitled")}
                      isDm
                    />
                  }
                />
              );
            })}
          </>
        )}
      </div>
    </CollapsibleSection>
  );
}
