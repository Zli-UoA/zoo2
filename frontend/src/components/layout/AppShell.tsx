import { StartupShell } from "./StartupShell";
import { useCurrentUser } from "../../hooks/useCurrentUser";
import { OmikujiProvider } from "./OmikujiDialog";
import { OnboardingProvider } from "./OnboardingTour";
import "./navigation";
import { useRouter, useRouterState } from "@tanstack/react-router";
import { cn } from "cn";
import { useTranslation } from "react-i18next";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";

import { isUuid } from "../../lib/api/path";
import { usePresence, useConversationView } from "../../hooks/usePresence";
import { AppSurfaceHost } from "../chat/AppSurfaceHost";
import { useActiveChannels } from "../../hooks/useRealtime";
import { useCall } from "../../lib/call/call-context";
import { MfmChannelsProvider } from "../chat/messages/MfmChannels";
import { MfmAccountsProvider } from "../chat/messages/MfmAccounts";
import { useAuthZAccounts } from "../../lib/emoji/accounts";
import { CallBar } from "../chat/CallBar";
import { CallScreenProvider, useCallScreen } from "../call/call-screen-context";
import { DesktopBridge } from "../desktop/DesktopBridge";
import { AppBadgeBridge } from "../pwa/AppBadgeBridge";
import { ChannelSidebar } from "../chat/ChannelSidebar";
import { ChannelMembersDialog } from "../chat/ChannelMembersDialog";
import { SearchPreferencesProvider } from "../preferences/SearchPreferences";
import { PwaProvider } from "../pwa/PwaControls";
import { useOfflineStatus } from "../../lib/offline/offline-context";
import { OfflineBanner } from "../offline/OfflineBanner";
import { AppUpdateNotice } from "../pwa/AppUpdateNotice";
import { LeftRail } from "./LeftRail";
import { PaneResizeHandle } from "../ui/pane-resize-handle";
import {
  BREAKPOINT_MD_QUERY,
  clampPaneWidth,
  defaultSidebarWidthPx,
  isSidebarToggleShortcut,
  resolveSidebarBounds,
  SIDEBAR_COLLAPSE_SNAP_WIDTH,
  THREAD_MIN_WIDTH,
  updateStoredPaneLayout,
} from "./paneResize";
import { ShellContext, type ShellContextValue, type ShellPane } from "./shell-context";
import { useMediaQuery } from "./useMediaQuery";
import {
  useContainerWidth,
  usePaneResize,
  useRootFontSize,
  useStoredPaneLayout,
} from "./usePaneLayout";
import { useVisualViewport } from "./useVisualViewport";

/**
 * アプリシェル。左レール＋サイドバー / メイン。
 *
 * レイアウトの表示は CSS のブレークポイントに任せ、JS は狭幅のペイン状態と
 * メンバーの開閉だけを持つ:
 *
 * - `md` (768px) 未満: `pane` に従ってサイドバーとチャットを切り替える。
 * - `md` 以上: サイドバーとチャットを並べる（`md:flex`）。
 * - チャンネルのメンバーは、画面幅によらず、スレッドのメンバーと同じ画面中央のダイアログに出す。
 *
 * メンバーの既定は閉じ。このコンポーネントは Electric のコレクションを触るため、
 * ルート側でマウント後の一度だけレンダリングする（SSR では呼ばない）。
 */
function AppShellContent({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const accounts = useAuthZAccounts();
  usePresence();
  const viewportRef = useVisualViewport();
  const shellRef = useRef<HTMLDivElement | null>(null);
  const setShellElement = useCallback(
    (element: HTMLDivElement | null) => {
      shellRef.current = element;
      viewportRef(element);
    },
    [viewportRef],
  );
  const sidebarId = useId();
  const router = useRouter();
  const threadRootId = useRouterState({
    select: (state) => {
      const search = state.location.search as { thread?: unknown };
      return typeof search.thread === "string" ? search.thread : null;
    },
  });
  const notesTabParam = useRouterState({
    select: (state) => {
      const search = state.location.search as { notes?: unknown };
      return search.notes === "active" || search.notes === "deleted" ? search.notes : null;
    },
  });
  const isDesktop = useMediaQuery(BREAKPOINT_MD_QUERY);

  const call = useCall();
  const callScreen = useCallScreen();
  // 右下の通話バーを出している間だけ、本文の下に通話バーの分の余白を空ける
  const isCallActive = Boolean(
    call.currentChannelId && call.connectionState !== "idle" && !callScreen.open,
  );

  const { persistenceStatus } = useOfflineStatus();
  const channelsQuery = useActiveChannels();
  const channels = channelsQuery.data ?? [];
  const isChannelListSyncing =
    persistenceStatus === "ready" &&
    channels.length > 0 &&
    channelsQuery.isInitialSyncLoading &&
    !channelsQuery.isSyncError &&
    !channelsQuery.isCrashed;

  const hideRail = useRouterState({
    select: ({ location, matches }) =>
      location.pathname === "/settings" ||
      matches.some((match) => match.routeId === "/_shell/zap/$appId"),
  });
  const isHome = useRouterState({ select: (state) => state.location.pathname === "/" });
  const selectedChannelId = useRouterState({
    select: (state) => {
      for (let index = state.matches.length - 1; index >= 0; index -= 1) {
        const channelId = (state.matches[index].params as { channelId?: string }).channelId;
        // UUID でない値（細工した URL など）はチャンネルとして扱わず、API も呼ばない。
        if (isUuid(channelId)) {
          return channelId;
        }
      }
      return null;
    },
  });
  useConversationView(selectedChannelId);
  const selectedChannel = useMemo(
    () => channels.find((channel) => channel.id === selectedChannelId) ?? null,
    [channels, selectedChannelId],
  );
  const membersChannel = selectedChannel && !selectedChannel.is_dm ? selectedChannel : null;
  const [membersDialogOpen, setMembersDialogOpen] = useState(false);
  // 別のチャンネル・DM へ移ったら閉じる。前のチャンネルの一覧を、移った先で開いたままにしない。
  const [prevMembersChannelId, setPrevMembersChannelId] = useState(membersChannel?.id ?? null);
  if (prevMembersChannelId !== (membersChannel?.id ?? null)) {
    setPrevMembersChannelId(membersChannel?.id ?? null);
    setMembersDialogOpen(false);
  }
  const membersOpen = membersDialogOpen && !!membersChannel;

  const pane: ShellPane = isHome ? "sidebar" : "chat";
  const mainRef = useRef<HTMLElement>(null);
  const sidebarSkipRef = useRef<HTMLSpanElement>(null);

  const setMembersOpen = setMembersDialogOpen;

  const openThread = useCallback(
    (rootId: string) => {
      if (!selectedChannelId) return;
      const current = router.state.location;
      const search = current.search as { message?: string; thread?: string };
      if (search.thread !== rootId) {
        void router.navigate({
          to: "/channels/$channelId",
          params: { channelId: selectedChannelId },
          search: { ...search, thread: rootId },
          replace: !!search.thread,
          state: (previous) => ({
            ...previous,
            zooThreadParent: search.thread ? previous.zooThreadParent : selectedChannelId,
          }),
        });
      }
    },
    [router, selectedChannelId],
  );
  const closeThread = useCallback(() => {
    if (!selectedChannelId) return;
    const current = router.state.location;
    if (!(current.search as { thread?: string }).thread) return;
    if (current.state.zooThreadParent === selectedChannelId && router.history.canGoBack()) {
      router.history.back();
    } else {
      void router.navigate({
        to: "/channels/$channelId",
        params: { channelId: selectedChannelId },
        search: {},
        replace: true,
      });
    }
  }, [router, selectedChannelId]);

  const showSidebar = useCallback(() => {
    setMembersDialogOpen(false);
    if (isDesktop) {
      updateStoredPaneLayout((prev) =>
        prev.sidebarCollapsed ? { ...prev, sidebarCollapsed: false } : prev,
      );
    }
    if ((router.state.location.state.__TSR_index ?? 0) > 0) router.history.back();
    else void router.navigate({ to: "/", replace: true });
  }, [isDesktop, router]);

  // The conversation column belongs to the channel index and channel/DM routes only.
  const isChannelView = isHome || selectedChannelId !== null;
  const sidebarVisible = pane === "sidebar";
  const showChat = pane === "chat";

  const storedLayout = useStoredPaneLayout();
  const canResizeSidebar = isDesktop && isChannelView;
  const shellWidth = useContainerWidth(shellRef, canResizeSidebar);
  const rootFontSize = useRootFontSize(canResizeSidebar);
  const defaultSidebarWidth = defaultSidebarWidthPx(rootFontSize);
  const sidebarCollapsed = canResizeSidebar && storedLayout.sidebarCollapsed === true;
  // ノート表示中や通話全画面でチャットが隠れているときは、非表示スレッド分の幅を確保しない。
  const notesHidingChat =
    notesTabParam !== null &&
    selectedChannel !== null &&
    !selectedChannel.is_dm &&
    selectedChannel.encrypted !== true;
  const callHidingChat = callScreen.open && !callScreen.chatOpen;
  const threadVisibleInMain = Boolean(
    threadRootId && selectedChannelId && !notesHidingChat && !callHidingChat,
  );
  const sidebarBounds = useMemo(
    () =>
      resolveSidebarBounds(shellWidth, threadVisibleInMain ? THREAD_MIN_WIDTH : 0, rootFontSize),
    [shellWidth, threadVisibleInMain, rootFontSize],
  );
  const hasStoredSidebarWidth = storedLayout.sidebarWidth !== undefined;
  const effectiveSidebarWidth = clampPaneWidth(
    storedLayout.sidebarWidth ?? defaultSidebarWidth,
    sidebarBounds.min,
    sidebarBounds.max,
  );
  const setSidebarCollapsed = useCallback((collapsed: boolean) => {
    updateStoredPaneLayout((prev) => ({ ...prev, sidebarCollapsed: collapsed }));
  }, []);
  const toggleSidebar = useCallback(() => {
    updateStoredPaneLayout((prev) => ({ ...prev, sidebarCollapsed: !prev.sidebarCollapsed }));
  }, []);
  const commitSidebarWidth = useCallback((width: number) => {
    updateStoredPaneLayout((prev) => ({ ...prev, sidebarWidth: width, sidebarCollapsed: false }));
  }, []);
  const resetSidebarLayout = useCallback(() => {
    updateStoredPaneLayout((prev) => ({
      ...prev,
      sidebarWidth: undefined,
      sidebarCollapsed: false,
    }));
  }, []);

  const sidebarResize = usePaneResize({
    side: "left",
    enabled: canResizeSidebar,
    width: effectiveSidebarWidth,
    min: sidebarBounds.min,
    max: sidebarBounds.max,
    collapsible: true,
    collapsed: sidebarCollapsed,
    collapseSnapWidth: SIDEBAR_COLLAPSE_SNAP_WIDTH,
    onCommitWidth: commitSidebarWidth,
    onCommitCollapsed: setSidebarCollapsed,
    onReset: resetSidebarLayout,
  });

  useEffect(() => {
    if (!canResizeSidebar) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isSidebarToggleShortcut(event)) return;
      if (
        document.querySelector(
          '[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]',
        )
      ) {
        return;
      }
      event.preventDefault();
      toggleSidebar();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [canResizeSidebar, toggleSidebar]);

  const sidebarShownOnDesktop = !sidebarCollapsed || sidebarResize.isPreviewExpanded;
  const sidebarWidthPx =
    hasStoredSidebarWidth ||
    sidebarResize.isDragging ||
    effectiveSidebarWidth !== defaultSidebarWidth
      ? sidebarResize.liveWidth
      : undefined;

  const value = useMemo<ShellContextValue>(
    () => ({
      pane,
      showSidebar,
      showChat: () => {},
      membersOpen,
      setMembersOpen,
      toggleMembers: () => setMembersOpen(!membersOpen),
      threadRootId,
      openThread,
      closeThread,
      selectedChannelId,
      isChannelListSyncing,
      sidebarCollapsed,
      setSidebarCollapsed,
      toggleSidebar,
      sidebarId,
    }),
    [
      pane,
      showSidebar,
      membersOpen,
      setMembersOpen,
      threadRootId,
      openThread,
      closeThread,
      selectedChannelId,
      isChannelListSyncing,
      sidebarCollapsed,
      setSidebarCollapsed,
      toggleSidebar,
      sidebarId,
    ],
  );

  // 狭幅のホームでは main が hidden なので、代わりに表示中のサイドバーへフォーカスする。
  const skipTarget = !showChat && !isDesktop ? sidebarSkipRef : mainRef;

  return (
    <SearchPreferencesProvider>
      {/* 通話の画面がチャットを格納している間は、本文が見えないので、表示中のチャンネルとして
          扱わない（そのチャンネルの通知を止めない） */}
      <DesktopBridge
        channelId={callScreen.open && !callScreen.chatOpen ? null : (selectedChannelId ?? null)}
      />
      <AppBadgeBridge />
      <PwaProvider>
        <ShellContext.Provider value={value}>
          <MfmChannelsProvider channels={channels} ready={!channelsQuery.isInitialSyncLoading}>
            <MfmAccountsProvider accounts={accounts}>
              <div
                ref={setShellElement}
                data-app-shell
                className="fixed inset-x-0 top-0 flex h-dvh w-full overflow-hidden bg-background text-foreground"
              >
                <a
                  href="#main-content"
                  // フラグメント移動だと state が null の履歴が積まれ、thread/members の
                  // 閉じる処理が履歴を辿れなくなる。移動せずフォーカスだけを当てる。
                  onClick={(event) => {
                    event.preventDefault();
                    skipTarget.current?.focus();
                  }}
                  className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:rounded-md focus:bg-background focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-foreground focus:shadow-lg focus:ring-2 focus:ring-ring focus:outline-none"
                >
                  {t("a11y.skipToContent")}
                </a>
                <OfflineBanner syncing={isChannelListSyncing} />
                <AppUpdateNotice />
                <AppSurfaceHost />
                <div className={hideRail ? "hidden" : "contents"}>
                  <LeftRail />
                  {/* display:contents の親はフォーカスできないので、実体のある目標を置く。
                      共通ナビゲーションを飛ばすため LeftRail の後・サイドバーの前に置く。 */}
                  <span
                    ref={sidebarSkipRef}
                    id="sidebar-content"
                    tabIndex={-1}
                    className="sr-only"
                  />
                  <ChannelSidebar
                    id={sidebarId}
                    channels={channels}
                    loading={channelsQuery.isLoading}
                    error={channelsQuery.isLoadingError || channelsQuery.isCrashed}
                    initialSyncLoading={channelsQuery.isInitialSyncLoading}
                    widthPx={sidebarWidthPx}
                    snapCollapsing={sidebarResize.isDragging && sidebarResize.willSnapCollapse}
                    className={
                      isChannelView
                        ? sidebarVisible
                          ? sidebarShownOnDesktop
                            ? "flex"
                            : "flex md:hidden"
                          : sidebarShownOnDesktop
                            ? "hidden md:flex"
                            : "hidden"
                        : "hidden"
                    }
                  />
                  {canResizeSidebar ? (
                    <PaneResizeHandle
                      label={t("layout.resizeSidebar")}
                      title={t("layout.resizeSidebarHint")}
                      controls={sidebarId}
                      value={sidebarShownOnDesktop ? sidebarResize.liveWidth : 0}
                      min={0}
                      max={sidebarBounds.max}
                      valueText={
                        sidebarShownOnDesktop
                          ? t("layout.paneWidthPx", { width: sidebarResize.liveWidth })
                          : t("layout.paneCollapsed")
                      }
                      collapsed={!sidebarShownOnDesktop}
                      dragging={sidebarResize.isDragging}
                      snapCollapse={sidebarResize.isDragging && sidebarResize.willSnapCollapse}
                      {...sidebarResize.handleProps}
                    />
                  ) : null}
                </div>
                <main
                  ref={mainRef}
                  id="main-content"
                  tabIndex={-1}
                  className={cn(
                    "min-h-0 min-w-0 flex-1 flex-col",
                    showChat ? "flex" : "hidden md:flex",
                    isCallActive && "pb-20",
                  )}
                >
                  {children}
                </main>
                {membersChannel ? (
                  <ChannelMembersDialog
                    channel={membersChannel}
                    open={membersOpen}
                    onOpenChange={setMembersOpen}
                  />
                ) : null}
                <CallBar channels={channels} />
              </div>
            </MfmAccountsProvider>
          </MfmChannelsProvider>
        </ShellContext.Provider>
      </PwaProvider>
    </SearchPreferencesProvider>
  );
}

export function AppShell({
  children,
  now,
}: {
  children: ReactNode;
  /** 元日のおみくじの日付。テストと Storybook で固定する。 */
  now?: () => Date;
}) {
  const router = useRouter();
  const channelId = useRouterState({
    select: (state) => {
      const id = state.location.pathname.startsWith("/channels/")
        ? state.location.pathname.split("/")[2]
        : null;
      return isUuid(id) ? id : null;
    },
  });
  const lastChannel = useRef<string | null>(null);
  useEffect(() => {
    if (channelId) lastChannel.current = channelId;
  }, [channelId]);
  const { currentUserId, isLoading } = useCurrentUser();
  if (isLoading && currentUserId === null) return <StartupShell />;
  return (
    <OmikujiProvider key={currentUserId ?? "anonymous"} userId={currentUserId} now={now}>
      <OnboardingProvider
        key={currentUserId ?? "anonymous"}
        userId={currentUserId}
        channelSelected={!!channelId}
        onStepChange={async (step) => {
          if (step === "welcome" || step === "channels") await router.navigate({ to: "/" });
          if (step === "messages" && lastChannel.current)
            await router.navigate({
              to: "/channels/$channelId",
              params: { channelId: lastChannel.current },
            });
          if (step === "notifications") await router.navigate({ to: "/notifications" });
          if (step === "slack")
            await router.navigate({
              to: "/settings",
              search: { tab: "workspace", section: "slack" },
            });
          if (step === "settings")
            await router.navigate({ to: "/settings", search: { tab: "display" } });
        }}
      >
        <CallScreenProvider>
          <AppShellContent>{children}</AppShellContent>
        </CallScreenProvider>
      </OnboardingProvider>
    </OmikujiProvider>
  );
}
