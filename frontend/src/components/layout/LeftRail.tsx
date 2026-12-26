import { useStatusView } from "../profile/status-context";
import { OnboardingButton } from "./OnboardingTour";
import { useShell } from "./shell-context";
import { useTranslation } from "react-i18next";
import { useCurrentUser } from "../../hooks/useCurrentUser";
import { useUsers } from "../../hooks/useRealtime";
import { useCollections } from "../../lib/electric/collections-context";
import { isDesktopSession } from "../../lib/desktop";
import { accountProfileUrl } from "../../lib/oidc/accountUrl";
import { AppAvatar } from "../chat/AppIdentity";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "../ui/dialog";
import { AppDialogHost } from "../chat/AppDialogHost";
import { NotificationsButton } from "../chat/NotificationsButton";
import { CatchUpButton } from "../chat/CatchUpButton";
import { AppUpdateButton } from "../pwa/AppUpdateNotice";
import { RailNavigation } from "./RailNavigation";

/**
 * 最左の固定レール。アプリの印と主要ナビ、テーマ切替、現在ユーザーを置く。
 * 画面幅に関わらず表示し、狭幅でも操作の入口を保つ。
 */
export function LeftRail() {
  const { t } = useTranslation();
  const version =
    document.documentElement.dataset.zooBuildSha?.slice(0, 12) || t("aboutZoo.versionUnknown");
  const shell = useShell();
  const status = useStatusView();
  const { config } = useCollections();
  const { currentUserId, me: myProfile } = useCurrentUser();
  const usersQuery = useUsers();
  // Shared Shape に本人が居ないとき（所属0件・ゲスト）は /me のプロフィールを使う。
  const me = (usersQuery.data ?? []).find((user) => user.id === currentUserId) ?? myProfile;
  // プロフィールは AuthZ で編集する。保存後にこの画面へ戻れるよう、現在の origin を渡す。
  // デスクトップ版では AuthZ が既定のブラウザーで開き、戻り先もブラウザーの Web 版になるため付けない。
  const profileUrl = config.oidc
    ? accountProfileUrl(config.oidc.issuer, isDesktopSession() ? null : window.location.origin)
    : null;
  const avatarLabel = me ? me.display_name || me.user_name : undefined;
  const meLabel = avatarLabel ?? currentUserId ?? "?";

  return (
    <>
      <RailNavigation
        channelId={shell.selectedChannelId}
        renderLogo={(logo) => (
          <Dialog>
            <DialogTrigger
              aria-label={t("aboutZoo.title")}
              title={t("aboutZoo.title")}
              render={<Button size="icon" variant="ghost" className="size-11" />}
            >
              {logo}
            </DialogTrigger>
            <DialogContent>
              <DialogTitle className="pr-8">{t("aboutZoo.title")}</DialogTitle>
              <DialogDescription>{t("aboutZoo.version", { version })}</DialogDescription>
            </DialogContent>
          </Dialog>
        )}
        notifications={<NotificationsButton />}
        catchUp={<CatchUpButton />}
        update={<AppUpdateButton />}
        onboarding={<OnboardingButton />}
        account={
          status?.account ??
          (profileUrl ? (
            <a
              href={profileUrl}
              aria-label={`${meLabel} - ${t("auth.profile")}`}
              title={`${meLabel} - ${t("auth.profile")}`}
              className="rounded-full outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              <AppAvatar label={avatarLabel} src={me?.avatar_url} size="sm" />
            </a>
          ) : (
            <AppAvatar label={avatarLabel} src={me?.avatar_url} size="sm" title={meLabel} />
          ))
        }
      />
      <AppDialogHost />
    </>
  );
}
