import { SipProvider } from "../components/sip/SipProvider";
import { SipCallBanner } from "../components/sip/SipPanel";
import { HomeLiveProvider } from "../hooks/useHomeLive";
import { Outlet, createFileRoute } from "@tanstack/react-router";
import { useState } from "react";

import { AppShell } from "../components/layout/AppShell";
import { LiveUserStatus } from "../components/profile/LiveUserStatus";
import { OfflineProvider } from "../components/offline/OfflineProvider";
import { E2eeProvider } from "../components/e2ee/E2eeProvider";
import { SasVerificationHost } from "../components/e2ee/SasVerificationHost";
import { StartupShell } from "../components/layout/StartupShell";
import { IncomingCallDialog } from "../components/call/IncomingCallDialog";
import { CallProvider } from "../lib/call/call-context";
import { PinnedChannelsProvider } from "../hooks/usePinnedChannels";
import { ThemeTopicsProvider } from "../hooks/useThemeTopics";
import { NotificationsProvider } from "../hooks/useUnifiedNotifications";
import { UnreadProvider } from "../hooks/useUnread";
import { resolveConfig } from "../lib/config";

export const Route = createFileRoute("/_shell")({ component: ShellLayout });

/**
 * ルートの ClientOnly 配下で静的シェルを描画し、OfflineProvider の準備後に購読を始める。
 */
function ShellLayout() {
  // AuthGate が設定を検証済み。ここでは同一インスタンスを使い回し、
  // OfflineProvider の初期化が再レンダーで繰り返されないようにする。
  const [config] = useState(resolveConfig);

  return (
    <OfflineProvider config={config} loadingFallback={<StartupShell config={config} />}>
      <E2eeProvider config={config}>
        <CallProvider config={config}>
          <SipProvider config={config}>
            <HomeLiveProvider>
              <NotificationsProvider>
                <UnreadProvider>
                  <PinnedChannelsProvider>
                    <ThemeTopicsProvider>
                      <LiveUserStatus>
                        <AppShell>
                          <Outlet />
                        </AppShell>
                      </LiveUserStatus>
                    </ThemeTopicsProvider>
                    <SasVerificationHost />
                    <IncomingCallDialog />
                  </PinnedChannelsProvider>
                </UnreadProvider>
              </NotificationsProvider>
            </HomeLiveProvider>
            <SipCallBanner />
          </SipProvider>
        </CallProvider>
      </E2eeProvider>
    </OfflineProvider>
  );
}
