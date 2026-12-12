import { useLayoutEffect } from "react";
import { useRouterState } from "@tanstack/react-router";

import { isUuid } from "../../lib/api/path";
import { markStartup } from "../../lib/pwa/startup-marks";
import { AppAvatar } from "../chat/AppIdentity";
import { CatchUpRailLink } from "../chat/CatchUpButton";
import { NotificationsRailLink } from "../chat/NotificationsButton";
import { OnboardingButton } from "./OnboardingTour";
import { RailNavigation } from "./RailNavigation";
import { ShellSkeleton } from "./ShellSkeleton";

/** ナビゲーションと枠を先に描画する。アカウントのデータは準備済みのシェルで表示する。 */
export function StartupShell() {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const channelId = useRouterState({
    select: (state) => {
      for (const match of state.matches) {
        if ("channelId" in match.params && isUuid(match.params.channelId)) {
          return match.params.channelId;
        }
      }
      return null;
    },
  });
  useLayoutEffect(() => {
    markStartup("shell");
  }, []);

  const isIndex = pathname === "/";

  return (
    <ShellSkeleton
      startup
      rail={
        pathname === "/settings" ? null : (
          <RailNavigation
            channelId={channelId}
            notifications={<NotificationsRailLink />}
            catchUp={<CatchUpRailLink />}
            onboarding={<OnboardingButton disabled />}
            account={<AppAvatar size="sm" aria-hidden />}
          />
        )
      }
      sidebarClassName={isIndex ? "flex" : channelId ? "hidden md:flex" : "hidden"}
      mainClassName={isIndex ? "hidden md:flex" : "flex"}
    />
  );
}
