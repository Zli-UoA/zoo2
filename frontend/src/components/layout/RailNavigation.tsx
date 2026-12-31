import { Link } from "@tanstack/react-router";
import {
  ActivityIcon,
  BellIcon,
  BookOpenCheckIcon,
  CompassIcon,
  HashIcon,
  HomeIcon,
  LayoutGridIcon,
  MessageCircleMoreIcon,
  SearchIcon,
  SettingsIcon,
  type LucideIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { useHomeVisible } from "../../lib/homeVisibility";
import { Button } from "../ui/button";
import { Separator } from "../ui/separator";
import { PaneHeader } from "./PaneHeader";

function RailLink({
  to,
  icon: Icon,
  label,
  title = label,
  exact = false,
  disabled,
  search,
  unreadCount = 0,
}: {
  to:
    | "/home"
    | "/"
    | "/search"
    | "/notifications"
    | "/catch-up"
    | "/bubble"
    | "/realtime"
    | "/settings"
    | "/zap";
  icon: LucideIcon;
  label: string;
  title?: string;
  exact?: boolean;
  disabled?: boolean;
  search?: { channel?: string };
  unreadCount?: number;
}) {
  const linkProps = {
    "aria-label": label,
    title,
    className:
      "relative flex size-10 items-center justify-center rounded-xl text-muted-foreground transition-colors outline-none not-aria-disabled:hover:bg-accent not-aria-disabled:hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 data-[status=active]:bg-brand-muted data-[status=active]:text-brand-muted-foreground",
  };
  const content = (
    <>
      <Icon className="size-5" aria-hidden="true" />
      {unreadCount > 0 ? (
        <span
          aria-hidden="true"
          className="absolute -right-1 -top-1 rounded-full bg-destructive px-1 text-2xs text-white tabular-nums"
        >
          {unreadCount > 99 ? "99+" : unreadCount}
        </span>
      ) : null}
    </>
  );
  if (disabled) {
    return (
      <a role="link" aria-disabled="true" {...linkProps}>
        {content}
      </a>
    );
  }
  return (
    <Link to={to} search={search} activeOptions={{ exact }} {...linkProps}>
      {content}
    </Link>
  );
}

export function NotificationsRailLink({ unreadCount }: { unreadCount?: number }) {
  const { t } = useTranslation();
  const title = t("notifications.title");
  return (
    <RailLink
      to="/notifications"
      icon={BellIcon}
      label={unreadCount === undefined ? title : t("notifications.unread", { count: unreadCount })}
      title={title}
      disabled={unreadCount === undefined}
      unreadCount={unreadCount}
    />
  );
}

export function CatchUpRailLink({ unreadCount }: { unreadCount?: number }) {
  const { t } = useTranslation();
  const title = t("catchUp.title");
  return (
    <RailLink
      to="/catch-up"
      icon={BookOpenCheckIcon}
      label={
        unreadCount !== undefined && unreadCount > 0
          ? t("catchUp.navUnread", { count: unreadCount })
          : title
      }
      title={title}
      disabled={unreadCount === undefined}
      unreadCount={unreadCount}
    />
  );
}

export function OnboardingRailButton({ onClick }: { onClick?: () => void }) {
  const { t } = useTranslation();
  return (
    <Button
      variant="ghost"
      size="icon"
      className="size-10"
      disabled={!onClick}
      onClick={onClick}
      aria-label={t("onboarding.replay")}
      title={t("onboarding.replay")}
    >
      <CompassIcon aria-hidden="true" className="size-5 text-muted-foreground" />
    </Button>
  );
}

export function RailNavigation({
  channelId,
  disabled,
  renderLogo,
  notifications,
  catchUp,
  update,
  omikuji,
  onboarding,
  account,
}: {
  channelId: string | null;
  disabled?: boolean;
  renderLogo?: (logo: ReactNode) => ReactNode;
  notifications: ReactNode;
  catchUp: ReactNode;
  /** 新しい版があるときだけ出すアイコン。ツアーの上に置く。 */
  update?: ReactNode;
  /** 元日だけボタンを置く。他の日は呼び出し側が何も返さない。 */
  omikuji?: ReactNode;
  onboarding: ReactNode;
  account: ReactNode;
}) {
  const { t } = useTranslation();
  const homeVisible = useHomeVisible();
  const logo = (
    <img src="/icons/zoo.svg" alt="" width={36} height={36} className="size-9 rounded-xl" />
  );
  return (
    <nav
      aria-label={t("nav.main")}
      className="flex w-14 shrink-0 flex-col items-center gap-1 overflow-y-auto border-r bg-sidebar pb-3 md:w-16"
    >
      <PaneHeader className="mb-1 w-full justify-center px-0">
        {renderLogo ? renderLogo(logo) : logo}
      </PaneHeader>
      {homeVisible ? (
        <RailLink to="/home" icon={HomeIcon} label={t("home.title")} disabled={disabled} exact />
      ) : null}
      <RailLink to="/" icon={HashIcon} label={t("channels.title")} disabled={disabled} exact />
      <RailLink
        to="/search"
        icon={SearchIcon}
        label={t("globalSearch.openNav")}
        disabled={disabled}
      />
      {notifications}
      {catchUp}
      <RailLink
        to="/bubble"
        icon={MessageCircleMoreIcon}
        label={t("bubbleChat.title")}
        disabled={disabled}
        exact
      />
      <RailLink to="/zap" icon={LayoutGridIcon} label="ZAP" disabled={disabled} />
      {/* 同期の状態（/realtime）は開発時の確認用。本番ビルドでは出さない。 */}
      {import.meta.env.DEV ? (
        <RailLink
          to="/realtime"
          icon={ActivityIcon}
          label={t("sync.title")}
          disabled={disabled}
          exact
        />
      ) : null}

      <div className="mt-auto flex flex-col items-center gap-2">
        {update}
        {omikuji}
        {onboarding}
        <RailLink
          to="/settings"
          icon={SettingsIcon}
          disabled={disabled}
          search={{ channel: channelId ?? undefined }}
          label={t("settings.zooTitle")}
        />
        <Separator className="w-6" />
        {account}
      </div>
    </nav>
  );
}
