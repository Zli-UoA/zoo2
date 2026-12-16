import { useLocation, useParams, useRouter } from "@tanstack/react-router";
import { ArrowLeftIcon, LayoutGridIcon, XIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCurrentUser } from "../../../hooks/useCurrentUser";
import { createConfiguredApiClient } from "../../../lib/api/client";
import { useCollections } from "../../../lib/electric/collections-context";
import { AppAvatar } from "../../chat/AppIdentity";
import { ScreenHeader } from "../../layout/PaneHeader";
import { useShell } from "../../layout/shell-context";
import { Button } from "../../ui/button";
import { LimeHome } from "./LimeHome";
import { apiPath } from "../../../lib/api/path";

type App = {
  id: string;
  name: string;
  description: string;
  icon_url: string | null;
  version: string;
};

type Props = {
  appId?: string;
  previewVersion?: string;
  page?: string;
  openApp: (id: string) => void;
  closeApp: () => void;
};

export function Lime(props: Props) {
  const { currentUserId } = useCurrentUser();
  return currentUserId ? <UserLime key={currentUserId} {...props} /> : null;
}

function UserLime({ appId, previewVersion, page, openApp, closeApp }: Props) {
  const { t } = useTranslation();
  const { config } = useCollections();
  const { showSidebar } = useShell();
  const client = useMemo(() => createConfiguredApiClient(config), [config]);
  const [apps, setApps] = useState<App[]>();
  const [next, setNext] = useState<string>();
  const [after, setAfter] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [app, setApp] = useState<App>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const lastLaunch = useRef<HTMLButtonElement>(null);
  const appTitle = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (appId) return;
    const controller = new AbortController();
    setFailed(false);
    setLoading(true);
    const suffix = after ? `?after=${encodeURIComponent(after)}` : "";
    void client
      .get<{ items: App[]; next?: string }>(`/api/lime${suffix}`, { signal: controller.signal })
      .then(
        (result) => {
          if (controller.signal.aborted) return;
          setApps((list) =>
            after
              ? [
                  ...(list ?? []).filter((row) => !result.items.some((item) => item.id === row.id)),
                  ...result.items,
                ]
              : result.items,
          );
          setNext(result.next);
          setLoading(false);
        },
        () => {
          if (controller.signal.aborted) return;
          setFailed(true);
          setLoading(false);
        },
      );
    return () => controller.abort();
  }, [client, after, attempt, appId]);

  useEffect(() => {
    if (!appId || previewVersion || apps?.some((row) => row.id === appId)) return;
    const controller = new AbortController();
    setApp(undefined);
    setFailed(false);
    void client.get<App>(apiPath`/api/lime/${appId}`, { signal: controller.signal }).then(
      (row) => {
        if (!controller.signal.aborted) setApp(row);
      },
      () => {
        if (!controller.signal.aborted) setFailed(true);
      },
    );
    return () => controller.abort();
  }, [client, appId, attempt, previewVersion, apps]);

  useEffect(() => {
    if (appId) appTitle.current?.focus();
    else lastLaunch.current?.focus();
  }, [appId]);

  const opened = app?.id === appId ? app : apps?.find((row) => row.id === appId);
  const status = failed ? (
    <div role="alert" className="space-y-3">
      <p>{t("apps.loadError")}</p>
      <Button variant="outline" onClick={() => setAttempt((value) => value + 1)}>
        {t("offline.retry")}
      </Button>
    </div>
  ) : !(appId ? opened || previewVersion : apps) ? (
    <p role="status">{t("apps.loading")}</p>
  ) : null;

  return (
    <>
      <section
        aria-labelledby="lime-catalog-title"
        hidden={Boolean(appId)}
        className={appId ? "hidden" : "flex min-h-0 flex-1 flex-col"}
      >
        <ScreenHeader
          icon={LayoutGridIcon}
          title="LIME"
          titleId="lime-catalog-title"
          leading={
            <Button
              variant="ghost"
              size="icon-lg"
              className="size-11 md:hidden"
              aria-label={t("channels.back")}
              onClick={showSidebar}
            >
              <ArrowLeftIcon />
            </Button>
          }
        />
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-4xl px-4 py-6 sm:px-8">
            {(!apps || (!appId && failed) ? status : null) ??
              (apps?.length ? (
                <ul className="grid gap-3 sm:grid-cols-2">
                  {apps.map((candidate) => (
                    <li key={candidate.id}>
                      <button
                        type="button"
                        className="flex min-h-16 w-full items-center gap-3 rounded-lg border px-4 py-3 text-start hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={(event) => {
                          lastLaunch.current = event.currentTarget;
                          openApp(candidate.id);
                        }}
                      >
                        <AppAvatar label={candidate.name} isBot src={candidate.icon_url} />
                        <span className="min-w-0 break-words">
                          <span className="block font-semibold">{candidate.name}</span>
                          {candidate.description && (
                            <span className="block text-xs font-normal text-muted-foreground">
                              {candidate.description}
                            </span>
                          )}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p>{t("apps.ui.empty")}</p>
              ))}
            {next && (
              <Button variant="outline" disabled={loading} onClick={() => setAfter(next)}>
                {t("lime.more")}
              </Button>
            )}
          </div>
        </div>
      </section>
      {appId && (
        <section aria-labelledby="lime-app-title" className="flex min-h-0 flex-1 flex-col">
          <ScreenHeader
            icon={LayoutGridIcon}
            leading={
              opened ? (
                <AppAvatar label={opened.name} isBot src={opened.icon_url} size="sm" />
              ) : undefined
            }
            title={opened?.name ?? apps?.find((row) => row.id === appId)?.name ?? "LIME"}
            titleId="lime-app-title"
            titleRef={appTitle}
            actions={
              <Button variant="ghost" size="lg" className="min-h-11" onClick={closeApp}>
                <XIcon />
                {t("apps.close")}
              </Button>
            }
          />
          <div className="min-h-0 flex-1 overflow-y-auto">
            <div className="mx-auto w-full max-w-3xl px-4 py-6 sm:px-8 sm:py-10">
              {status ??
                (opened || previewVersion ? (
                  <LimeHome appId={appId} previewVersion={previewVersion} page={page} />
                ) : (
                  <p role="status">{t("apps.ui.empty")}</p>
                ))}
            </div>
          </div>
        </section>
      )}
    </>
  );
}

export function LimeRoute() {
  const router = useRouter();
  const appId = useParams({ strict: false, select: (params) => params.appId });
  const search = useLocation({ select: (location) => location.searchStr });
  const query = new URLSearchParams(search);
  const preview = query.get("preview");
  const page = query.get("page");
  return (
    <Lime
      appId={appId}
      previewVersion={preview && /^[a-f0-9-]{36}$/i.test(preview) ? preview : undefined}
      page={page && page.length <= 2048 ? page : undefined}
      openApp={(id) =>
        void router.navigate({
          to: "/lime/$appId",
          params: { appId: id },
          state: { zooLimeLaunch: true },
        })
      }
      closeApp={() => {
        if (router.state.location.state.zooLimeLaunch && router.history.canGoBack()) {
          router.history.back();
        } else {
          void router.navigate({ to: "/lime", replace: true });
        }
      }}
    />
  );
}
