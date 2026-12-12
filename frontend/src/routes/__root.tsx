import { useEffect, useState } from "react";
import { ClientOnly, HeadContent, Scripts, createRootRoute } from "@tanstack/react-router";
import { TanStackRouterDevtoolsPanel } from "@tanstack/react-router-devtools";
import { TanStackDevtools } from "@tanstack/react-devtools";
import { I18nextProvider } from "react-i18next";

import { RouteAccess } from "@/components/auth/RouteAccess";
import { ThemeProvider } from "@/components/theme/ThemeProvider";
import { themeInitScript } from "@/components/theme/theme";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";

import { ShellSkeleton } from "../components/layout/ShellSkeleton";
import { resolvePublicConfig } from "../lib/config";
import { createI18n } from "../lib/i18n";
import { localeInitScript } from "../lib/i18n/locale";
import { LocaleProvider } from "../components/i18n/LocaleProvider";
import { installBrowserTelemetry } from "../lib/telemetry/capture";
import { TelemetryErrorBoundary } from "../components/telemetry/TelemetryErrorBoundary";

import appCss from "../styles.css?url";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { name: "apple-mobile-web-app-title", content: "Zoo" },
      {
        charSet: "utf-8",
      },
      {
        name: "viewport",
        content: "width=device-width, initial-scale=1",
      },
      {
        title: "Zoo",
      },
      { property: "og:title", content: "Zoo" },
      { property: "og:type", content: "website" },
      { property: "og:image", content: "https://zli.chat/icons/icon-512.png" },
      { property: "og:image:alt", content: "Zoo" },
    ],
    links: [
      { rel: "shortcut icon", href: "/favicon.ico" },
      { rel: "icon", type: "image/png", sizes: "32x32", href: "/icons/favicon-32.png" },
      { rel: "icon", type: "image/svg+xml", sizes: "any", href: "/icons/zoo.svg" },
      { rel: "manifest", href: "/manifest.webmanifest" },
      { rel: "apple-touch-icon", href: "/icons/icon-180.png" },
      {
        rel: "stylesheet",
        href: appCss,
      },
    ],
  }),
  shellComponent: RootDocument,
});

function InitialShell() {
  const [i18n] = useState(() => createI18n());
  return (
    <I18nextProvider i18n={i18n}>
      <ShellSkeleton prerendered />
    </I18nextProvider>
  );
}

function RootDocument({ children }: { children: React.ReactNode }) {
  useEffect(() => {
    return installBrowserTelemetry(resolvePublicConfig());
  }, []);

  return (
    <html lang="ja" data-zoo-build-sha="" suppressHydrationWarning>
      <head>
        {/* HeadContent は name ごとに meta を dedupe するため、配色別の 2 つはここに置く。
            OS のダーク設定に合わせてステータスバーも暗くする。スプラッシュ自体は
            manifest の background_color で決まり、ブラウザーからは切り替えられない。 */}
        <meta name="theme-color" content="#FFD600" media="(prefers-color-scheme: light)" />
        <meta name="theme-color" content="#000000" media="(prefers-color-scheme: dark)" />
        <script dangerouslySetInnerHTML={{ __html: localeInitScript }} />
        <HeadContent />
        <script dangerouslySetInnerHTML={{ __html: themeInitScript }} />
      </head>
      <body>
        <ClientOnly fallback={<InitialShell />}>
          <LocaleProvider>
            <ThemeProvider>
              <TooltipProvider>
                <TelemetryErrorBoundary>
                  <RouteAccess>{children}</RouteAccess>
                </TelemetryErrorBoundary>
                <Toaster />
              </TooltipProvider>
            </ThemeProvider>
          </LocaleProvider>
        </ClientOnly>
        <TanStackDevtools
          config={{
            position: "bottom-right",
          }}
          plugins={[
            {
              name: "Tanstack Router",
              render: <TanStackRouterDevtoolsPanel />,
            },
          ]}
        />
        <Scripts />
      </body>
    </html>
  );
}
