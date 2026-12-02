import { useLayoutEffect } from "react";
import { useRouterState } from "@tanstack/react-router";

import { isUuid } from "../../lib/api/path";
import { markStartup } from "../../lib/pwa/startup-marks";
import { Skeleton } from "../ui/skeleton";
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
  const railSlot = <Skeleton aria-hidden="true" className="size-10 rounded-xl" />;

  return (
    <ShellSkeleton
      startup
      rail={
        pathname === "/settings" ? null : (
          <RailNavigation
            channelId={channelId}
            notifications={railSlot}
            catchUp={railSlot}
            apps={railSlot}
            onboarding={railSlot}
            account={<Skeleton aria-hidden="true" className="size-8 rounded-full" />}
          />
        )
      }
      sidebarClassName={isIndex ? "flex" : channelId ? "hidden md:flex" : "hidden"}
      mainClassName={isIndex ? "hidden md:flex" : "flex"}
    />
  );
}
