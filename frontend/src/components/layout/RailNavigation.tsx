import { Link } from "@tanstack/react-router";
import {
  ActivityIcon,
  HashIcon,
  HomeIcon,
  MessageCircleMoreIcon,
  SearchIcon,
  SettingsIcon,
  type LucideIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { Separator } from "../ui/separator";
import { PaneHeader } from "./PaneHeader";

export function RailLink({
  to,
  icon: Icon,
  label,
  title = label,
  exact = false,
  disabled,
  unreadCount = 0,
}: {
  to: "/home" | "/" | "/search" | "/notifications" | "/catch-up" | "/bubble" | "/realtime";
  icon: LucideIcon;
  label: string;
  title?: string;
  exact?: boolean;
  disabled?: boolean;
  unreadCount?: number;
}) {
  return (
    <Link
      to={to}
      activeOptions={{ exact }}
      disabled={disabled}
      aria-label={label}
      title={title}
      className="relative flex size-10 items-center justify-center rounded-xl text-muted-foreground transition-colors outline-none not-aria-disabled:hover:bg-accent not-aria-disabled:hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 data-[status=active]:bg-brand-muted data-[status=active]:text-brand-muted-foreground"
    >
      <Icon className="size-5" aria-hidden="true" />
      {unreadCount > 0 ? (
        <span
          aria-hidden="true"
          className="absolute -right-1 -top-1 rounded-full bg-destructive px-1 text-2xs text-white tabular-nums"
        >
          {unreadCount > 99 ? "99+" : unreadCount}
        </span>
      ) : null}
    </Link>
  );
}

export function RailNavigation({
  channelId,
  renderLogo,
  notifications,
  catchUp,
  update,
  onboarding,
  account,
}: {
  channelId: string | null;
  renderLogo?: (logo: ReactNode) => ReactNode;
  notifications: ReactNode;
  catchUp: ReactNode;
  /** 新しい版があるときだけ出すアイコン。ツアーの上に置く。 */
  update?: ReactNode;
  onboarding: ReactNode;
  account: ReactNode;
}) {
  const { t } = useTranslation();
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
      <RailLink to="/home" icon={HomeIcon} label={t("home.title")} exact />
      <RailLink to="/" icon={HashIcon} label={t("channels.title")} exact />
      <RailLink to="/search" icon={SearchIcon} label={t("globalSearch.openNav")} />
      {notifications}
      {catchUp}
      <RailLink to="/bubble" icon={MessageCircleMoreIcon} label={t("bubbleChat.title")} exact />
      {/* 同期の状態（/realtime）は開発時の確認用。本番ビルドでは出さない。 */}
      {import.meta.env.DEV ? (
        <RailLink to="/realtime" icon={ActivityIcon} label={t("sync.title")} exact />
      ) : null}

      <div className="mt-auto flex flex-col items-center gap-2">
        {update}
        {onboarding}
        <Link
          to="/settings"
          search={{ channel: channelId ?? undefined }}
          aria-label={t("settings.zooTitle")}
          title={t("settings.zooTitle")}
          className="flex size-10 items-center justify-center rounded-xl text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 data-[status=active]:bg-brand-muted data-[status=active]:text-brand-muted-foreground"
        >
          <SettingsIcon className="size-5" aria-hidden="true" />
        </Link>
        <Separator className="w-6" />
        {account}
      </div>
    </nav>
  );
}
