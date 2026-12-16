import { cn } from "cn";
import { useRouterState } from "@tanstack/react-router";
import { useState, type CSSProperties, type ReactNode } from "react";
import { I18nextProvider } from "react-i18next";

import { isUuid } from "../../lib/api/path";
import { createI18n } from "../../lib/i18n";
import { DEFAULT_LOCALE } from "../../lib/i18n/locale";
import { AppAvatar } from "../chat/AppIdentity";
import { Skeleton } from "../ui/skeleton";
import { PaneHeader } from "./PaneHeader";
import {
  clampPaneWidth,
  readStoredPaneLayout,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
} from "./paneResize";
import {
  CatchUpRailLink,
  NotificationsRailLink,
  OnboardingRailButton,
  RailNavigation,
} from "./RailNavigation";

const SIDEBAR_ROWS = [0, 1, 2, 3, 4, 5];

/** 事前生成した HTML はすべてのロケールで共有する。 */
export function InitialShell() {
  const [i18n] = useState(() => createI18n(DEFAULT_LOCALE));
  return (
    <I18nextProvider i18n={i18n}>
      <ShellSkeleton prerendered />
    </I18nextProvider>
  );
}

/** シェルのデータ購読が始まるまでのプレースホルダ。3ペインの形だけをなぞる。 */
export function ShellSkeleton({
  sidebar,
  startup = false,
  prerendered = false,
}: {
  /** 差し込む場合、その中身はスケルトンではなく実要素として出す。 */
  sidebar?: ReactNode;
  startup?: boolean;
  prerendered?: boolean;
}) {
  // すべての URL が同じ事前生成 HTML を読むため、初回の構成を hydration まで揃える。
  const pathname = useRouterState({
    select: (state) => (prerendered ? "/" : state.location.pathname),
  });
  const channelId = useRouterState({
    select: (state) => {
      if (prerendered) return null;
      for (const match of state.matches) {
        if ("channelId" in match.params && isUuid(match.params.channelId)) {
          return match.params.channelId;
        }
      }
      return null;
    },
  });
  const isIndex = pathname === "/";
  const storedLayout = prerendered ? {} : readStoredPaneLayout();
  const sidebarCollapsedDesktop = !prerendered && storedLayout.sidebarCollapsed === true;
  const sidebarWidthPx =
    !prerendered && storedLayout.sidebarWidth !== undefined
      ? clampPaneWidth(storedLayout.sidebarWidth, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH)
      : undefined;

  return (
    <div
      data-app-shell
      data-startup-shell={startup ? "" : undefined}
      lang={prerendered ? DEFAULT_LOCALE : undefined}
      className="flex h-dvh w-full overflow-hidden bg-background text-foreground"
    >
      {pathname === "/settings" ? null : (
        <RailNavigation
          channelId={channelId}
          disabled={!startup}
          notifications={<NotificationsRailLink />}
          catchUp={<CatchUpRailLink />}
          onboarding={<OnboardingRailButton />}
          account={<AppAvatar size="sm" aria-hidden />}
        />
      )}
      <div
        aria-hidden={sidebar ? undefined : "true"}
        style={
          sidebarWidthPx !== undefined
            ? ({ "--sidebar-width": `${sidebarWidthPx}px` } as CSSProperties)
            : undefined
        }
        className={cn(
          "max-w-full shrink-0 flex-col border-r",
          sidebarWidthPx !== undefined ? "w-72 md:w-(--sidebar-width)" : "w-72",
          isIndex
            ? sidebarCollapsedDesktop
              ? "flex max-md:min-w-0 max-md:flex-1 md:hidden"
              : "flex max-md:min-w-0 max-md:flex-1"
            : channelId && !sidebarCollapsedDesktop
              ? "hidden md:flex"
              : "hidden",
        )}
      >
        {sidebar ?? (
          <>
            {/* 同期後の節見出し・一覧と同じ位置と間隔にする。 */}
            <div className="mt-1 flex min-h-9 items-center px-3">
              <Skeleton className="h-4 w-24" />
            </div>
            <div className="flex flex-col gap-0.5 px-2 pb-2">
              {SIDEBAR_ROWS.map((row) => (
                <Skeleton key={row} className="h-9 w-full rounded-md md:h-8" />
              ))}
            </div>
          </>
        )}
      </div>
      <div
        aria-hidden="true"
        className={cn("min-w-0 flex-1 flex-col", isIndex ? "hidden md:flex" : "flex")}
      >
        <PaneHeader>
          <Skeleton className="size-8 rounded-lg" />
          <div className="flex flex-1 flex-col gap-1.5">
            <Skeleton className="h-4 w-40" />
            <Skeleton className="h-3 w-24" />
          </div>
        </PaneHeader>
        <div className="flex flex-1 flex-col gap-3 p-4">
          <Skeleton className="h-16 w-full rounded-lg" />
          <Skeleton className="h-16 w-3/4 rounded-lg" />
          <Skeleton className="h-16 w-1/2 rounded-lg" />
        </div>
      </div>
    </div>
  );
}
