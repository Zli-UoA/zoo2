import { visiblePoll } from "../../lib/visiblePoll";
import { APP_SURFACES_CHANGED, refreshAppSurfaces } from "../../lib/appSurfaceEvents";
import { appClientContext } from "../../lib/appClientContext";
import { Select } from "../ui/select";
import { Input } from "../ui/input";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeftIcon, ExternalLinkIcon, PlusIcon, SearchIcon } from "lucide-react";
import { Tabs } from "@base-ui/react/tabs";
import { cn } from "cn";
import { SettingsSection, panelTabClassName } from "../ui/control-panel";
import { useNavigate } from "@tanstack/react-router";
import { createConfiguredApiClient } from "../../lib/api/client";
import { useCollections } from "../../lib/electric/collections-context";
import { useActiveChannels, useAllUsers } from "../../hooks/useRealtime";
import { useCurrentUser } from "../../hooks/useCurrentUser";
import { useShell } from "../layout/shell-context";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../ui/dialog";
import { AppPermissions } from "./AppSettingsSections";
import { AppConnections } from "./AppConnections";
import { AppBlocks } from "./AppBlocks";
import { AppAvatar } from "./AppIdentity";
import { AppEncryptedChannelConsent } from "./AppEncryptedChannelConsent";
import { apiPath } from "../../lib/api/path";
import { type AppRole, appAccess } from "../apps/console/model";

type Manifest = {
  scopes?: string[];
  events?: string[];
  user_connections?: boolean;
  transport?: string;
  event_url?: string | null;
  notification_only?: boolean;
  dm_enabled?: boolean;
  commands?: string[];
  shortcuts?: string[];
  message_shortcuts?: string[];
};
type App = {
  id: string;
  name: string;
  description: string;
  icon_url: string | null;
  bot_user_id: string;
  owner_id: string;
  /** Decided by the server; older servers omit it. */
  can_manage?: boolean;
  role?: AppRole | null;
  revision: number;
  status: "draft" | "pending" | "installed" | "disabled";
  manifest: Manifest;
};
type Surface = {
  id: string;
  kind: string;
  channel_id: string | null;
  document: { blocks?: unknown; components?: unknown; flags?: number };
};
export function AppsDialog({
  initialId,
  messageId,
  onClose,
}: {
  initialId?: string;
  messageId?: string;
  onClose: () => void;
}) {
  const { currentUserId } = useCurrentUser();
  return currentUserId ? (
    <UserAppsDialog
      key={currentUserId}
      initialId={initialId}
      messageId={messageId}
      onClose={onClose}
    />
  ) : null;
}
export function AppsPanel({ onClose, channelId }: { onClose: () => void; channelId?: string }) {
  const { currentUserId } = useCurrentUser();
  return currentUserId ? (
    <UserAppsDialog key={currentUserId} embedded channelId={channelId} onClose={onClose} />
  ) : null;
}

function UserAppsDialog({
  embedded = false,
  channelId,
  initialId,
  messageId,
  onClose,
}: {
  embedded?: boolean;
  channelId?: string;
  initialId?: string;
  messageId?: string;
  onClose: () => void;
}) {
  // i18next's language is the LocaleProvider's locale; reading it here also works without the provider.
  const { t, i18n } = useTranslation();
  const { config } = useCollections();
  const { currentUserId, isAdmin } = useCurrentUser();
  const shell = useShell();
  const [targetChannelId, setTargetChannelId] = useState(
    channelId ?? shell.selectedChannelId ?? "",
  );
  const channels = (useActiveChannels().data ?? []).filter(
    (channel) => !channel.is_dm && !channel.archive_at,
  );

  const navigate = useNavigate();
  const client = useMemo(() => createConfiguredApiClient(config), [config]);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [detailTab, setDetailTab] = useState("overview");
  const [apps, setApps] = useState<App[]>([]);
  const [selected, setSelected] = useState(initialId);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [commandArguments, setCommandArguments] = useState<Record<string, string>>({});
  const [home, setHome] = useState<{ appId: string; surface: Surface } | null>(null);
  const [consent, setConsent] = useState<{ pending: boolean; error: string } | null>(null);
  const people = useAllUsers().data ?? [];
  const targetChannel = channels.find((channel) => channel.id === targetChannelId);
  const encryptedTarget = Boolean(targetChannel?.encrypted);
  const app = apps.find((a) => a.id === selected);
  const homeAppId =
    !messageId && app?.status === "installed" && app.manifest.scopes?.includes("ui:write")
      ? app.id
      : null;
  const homeSurface = home && home.appId === homeAppId ? home.surface : null;
  const canManage = app && appAccess(app, currentUserId, isAdmin).canManage;
  const visibleApps = apps
    .filter((candidate) => {
      if (
        messageId &&
        (candidate.status !== "installed" || !candidate.manifest.message_shortcuts?.length)
      )
        return false;
      if (filter === "mine" && candidate.owner_id !== currentUserId) return false;
      if (filter === "installed" && candidate.status !== "installed") return false;
      if (filter === "pending" && candidate.status !== "pending") return false;
      return `${candidate.name} ${candidate.description}`
        .toLowerCase()
        .includes(query.trim().toLowerCase());
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    client
      .get<App[]>("/api/apps", { signal: controller.signal })
      .then(async (list) => {
        if (initialId && !list.some((a) => a.id === initialId)) {
          try {
            const detail = await client.get<App>(`/api/apps/${encodeURIComponent(initialId)}`, {
              signal: controller.signal,
            });
            list = [...list, detail];
          } catch {
            /* Unpublished apps remain private. */
          }
        }
        if (!controller.signal.aborted) setApps(list);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(t("apps.loadError"));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [client, revision, t, initialId, isAdmin]);
  useEffect(() => {
    setCommandArguments({});
  }, [selected]);
  useEffect(() => {
    if (!homeAppId) return;
    let watchUntil = 0;
    const polling = visiblePoll(
      async (signal) => {
        const rows = await client.get<Surface[]>(apiPath`/api/apps/${homeAppId}/surfaces`, {
          signal,
        });
        const surface = rows.find((row) => row.kind === "home");
        if (!signal.aborted) setHome(surface ? { appId: homeAppId, surface } : null);
        return Boolean(surface) || Date.now() < watchUntil;
      },
      { interval: 2000, maxInterval: 30000 },
    );
    const changed = () => {
      watchUntil = Date.now() + 15000;
      polling.refresh();
    };
    window.addEventListener(APP_SURFACES_CHANGED, changed);
    return () => {
      window.removeEventListener(APP_SURFACES_CHANGED, changed);
      polling.dispose();
      setHome(null);
    };
  }, [client, homeAppId]);
  async function run(fn: () => Promise<unknown>, reload = true) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await fn();
      if (reload) setRevision((v) => v + 1);
    } catch {
      setError(t("apps.actionError"));
    } finally {
      setBusy(false);
    }
  }
  /**
   * Add the App's bot to an encrypted channel after a member's explicit consent (#366). The server
   * accepts it only with `e2ee_allowed` and only for Apps whose bot has set up an E2EE device.
   */
  async function addToEncryptedChannel() {
    if (!app || !targetChannelId || consent?.pending) return;
    setConsent({ pending: true, error: "" });
    try {
      await client.request(apiPath`/api/apps/${app.id}/channels/${targetChannelId}`, {
        method: "POST",
        body: { e2ee_allowed: true },
      });
      setConsent(null);
      setRevision((v) => v + 1);
    } catch (cause) {
      const code = (cause as { body?: { code?: unknown } | null }).body?.code;
      setConsent({
        pending: false,
        error: t(code === "E2EE_BOT_NOT_READY" ? "apps.e2ee.notReady" : "apps.actionError"),
      });
    }
  }
  /** Settings, credentials and approval live in the developer console. */
  function openConsole(path: "/apps" | "/apps/$appId") {
    onClose();
    if (path === "/apps" || !selected) void navigate({ to: "/apps" });
    else
      void navigate({
        to: "/apps/$appId",
        params: { appId: selected },
        search: { section: "basic" },
      });
  }
  async function invoke(kind: string, command?: string) {
    await run(
      () =>
        client.request(apiPath`/api/apps/${selected}/invoke`, {
          method: "POST",
          body: {
            kind,
            name: command,
            values: kind === "command" ? { text: commandArguments[command ?? ""] ?? "" } : {},
            message_id: kind === "shortcut" ? messageId : undefined,
            channel_id: kind === "home" ? null : targetChannelId || null,
            ...appClientContext(i18n.language),
          },
        }),
      kind !== "home",
    );
    refreshAppSurfaces();
  }
  async function dm() {
    if (!app) return;
    await run(async () => {
      const result = await client.post<{ id: string }>("/api/dms", {
        target_user_ids: [app.bot_user_id],
      });
      onClose();
      await navigate({ to: "/channels/$channelId", params: { channelId: result.data.id } });
    });
  }
  const content = (
    <>
      {!messageId ? (
        <label className="flex flex-wrap items-center gap-3 text-sm">
          <span>{t("apps.ui.channel")}</span>
          <Select
            className="min-w-0 w-auto max-w-full"
            value={targetChannelId}
            onChange={(event) => setTargetChannelId(event.target.value)}
          >
            <option value="">{t("apps.ui.chooseChannel")}</option>
            {channels.map((channel) => (
              <option key={channel.id} value={channel.id}>
                #{channel.channel_name}
              </option>
            ))}
          </Select>
        </label>
      ) : null}
      {!embedded ? (
        <DialogHeader className="pr-8">
          <DialogTitle>{messageId ? t("apps.messageActions") : t("apps.title")}</DialogTitle>
          <DialogDescription>{t("apps.description")}</DialogDescription>
        </DialogHeader>
      ) : null}
      {error ? (
        <p
          role="alert"
          className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive"
        >
          {error}
        </p>
      ) : null}
      <div className="grid min-h-0 flex-1 gap-4 md:grid-cols-[14rem_minmax(0,1fr)]">
        <div
          className={cn(
            "flex min-h-0 flex-col gap-3 md:border-r md:pr-4",
            selected && "hidden md:flex",
          )}
        >
          <label className="relative block">
            <SearchIcon
              className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              className="w-full pl-8"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("apps.ui.search")}
              aria-label={t("apps.ui.search")}
            />
          </label>
          {!messageId ? (
            <Select
              className="w-auto"
              aria-label={t("apps.ui.filter")}
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            >
              <option value="all">{t("apps.ui.all")}</option>
              <option value="installed">{t("apps.status.installed")}</option>
              <option value="mine">{t("apps.ui.mine")}</option>
              {isAdmin ? <option value="pending">{t("apps.status.pending")}</option> : null}
            </Select>
          ) : null}
          <div
            className="min-h-0 max-h-[50dvh] flex-1 space-y-1 overflow-y-auto md:max-h-none"
            aria-label={t("apps.title")}
          >
            {loading ? (
              <p role="status" className="p-3 text-sm text-muted-foreground">
                {t("apps.loading")}
              </p>
            ) : null}
            {!loading && !visibleApps.length ? (
              <p className="p-3 text-sm text-muted-foreground">{t("apps.ui.empty")}</p>
            ) : null}
            {visibleApps.map((candidate) => (
              <button
                type="button"
                key={candidate.id}
                disabled={busy}
                aria-pressed={selected === candidate.id}
                className={cn(
                  "flex w-full items-center gap-3 rounded-lg p-3 text-left text-sm outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
                  selected === candidate.id && "bg-brand-muted text-brand-muted-foreground",
                )}
                onClick={() => {
                  setSelected(candidate.id);
                  setDetailTab("overview");
                  setError("");
                }}
              >
                <AppAvatar label={candidate.name} isBot src={candidate.icon_url} size="sm" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{candidate.name}</span>
                  <span className="block text-xs text-muted-foreground">
                    {t(`apps.status.${candidate.status}`)}
                  </span>
                </span>
              </button>
            ))}
          </div>
          {error && !loading ? (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => {
                setError("");
                setRevision((v) => v + 1);
              }}
            >
              {t("offline.retry")}
            </Button>
          ) : null}
          {!messageId ? (
            <div>
              {embedded ? (
                <p className="mb-1 text-xs text-muted-foreground">{t("settings.scopeWorkspace")}</p>
              ) : null}
              <Button
                variant="outline"
                className="w-full"
                disabled={busy}
                onClick={() => openConsole("/apps")}
              >
                <PlusIcon />
                {t("apps.create")}
              </Button>
            </div>
          ) : null}
        </div>
        <div
          className={cn(
            "min-h-0 min-w-0 space-y-4 overflow-y-auto",
            !embedded && "md:max-h-[65dvh]",
            !selected && "hidden md:block",
          )}
        >
          {selected ? (
            <Button
              variant="ghost"
              size="sm"
              className="md:hidden"
              disabled={busy}
              onClick={() => {
                setSelected(undefined);
                setError("");
              }}
            >
              <ArrowLeftIcon />
              {t("apps.ui.back")}
            </Button>
          ) : null}
          {app ? (
            <>
              <div className="flex items-center gap-3">
                <AppAvatar label={app.name} isBot src={app.icon_url} />
                <div>
                  <h2 className="font-semibold">
                    {app.name} <span className="text-xs text-muted-foreground">APP</span>
                  </h2>
                  <p className="text-xs text-muted-foreground">{t(`apps.status.${app.status}`)}</p>
                </div>
              </div>
              <p className="whitespace-pre-wrap text-sm">{app.description}</p>
              <Tabs.Root value={detailTab} onValueChange={(value) => setDetailTab(String(value))}>
                <Tabs.List
                  className="mb-4 flex gap-1 rounded-lg bg-muted p-1"
                  aria-label={app.name}
                >
                  <Tabs.Tab value="overview" className={panelTabClassName}>
                    {t("apps.ui.overview")}
                  </Tabs.Tab>
                  {canManage ? (
                    <Tabs.Tab value="manage" className={panelTabClassName}>
                      {t("apps.ui.manage")}
                    </Tabs.Tab>
                  ) : null}
                </Tabs.List>
                <Tabs.Panel value="overview" className="space-y-4">
                  {embedded &&
                  app.status === "installed" &&
                  (app.manifest.user_connections ||
                    app.manifest.scopes?.includes("assistant:write")) ? (
                    <p className="text-xs text-muted-foreground">{t("settings.scopeAccount")}</p>
                  ) : null}
                  {app.status === "installed" ? (
                    <AppConnections
                      key={app.id}
                      appId={app.id}
                      channelId={targetChannelId || null}
                      connections={Boolean(app.manifest.user_connections)}
                      assistant={Boolean(app.manifest.scopes?.includes("assistant:write"))}
                    />
                  ) : null}
                  <p className="break-all text-xs text-muted-foreground">
                    {t("apps.developer")}:{" "}
                    {people.find((user) => user.id === app.owner_id)?.display_name ||
                      t("apps.unknownDeveloper")}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {app.status === "installed" &&
                    app.manifest.dm_enabled &&
                    !app.manifest.notification_only ? (
                      <Button disabled={busy} onClick={() => void dm()}>
                        {t("apps.message")}
                      </Button>
                    ) : null}
                    {app.status === "installed" &&
                    !app.manifest.notification_only &&
                    targetChannelId ? (
                      <div>
                        {embedded ? (
                          <p className="mb-1 break-all text-xs text-muted-foreground">
                            {t("settings.scopeWorkspace")}
                            {targetChannel ? ` · #${targetChannel.channel_name}` : ""}
                          </p>
                        ) : null}
                        <Button
                          variant="outline"
                          disabled={busy}
                          title={encryptedTarget ? t("apps.e2ee.encryptedHint") : undefined}
                          onClick={() =>
                            encryptedTarget
                              ? setConsent({ pending: false, error: "" })
                              : void run(() =>
                                  client.request(
                                    apiPath`/api/apps/${app.id}/channels/${targetChannelId}`,
                                    {
                                      method: "POST",
                                    },
                                  ),
                                )
                          }
                        >
                          {encryptedTarget ? t("apps.e2ee.addEncrypted") : t("apps.addChannel")}
                        </Button>
                      </div>
                    ) : null}
                  </div>

                  {app.status === "installed" &&
                    app.manifest.commands?.map((command) => (
                      <div key={command} className="flex items-end gap-2">
                        <label className="flex flex-1 flex-col gap-1 text-sm">
                          /{command} {t("apps.commandArguments")}
                          <Input
                            value={commandArguments[command] ?? ""}
                            maxLength={4000}
                            onChange={(e) =>
                              setCommandArguments((previous) => ({
                                ...previous,
                                [command]: e.target.value,
                              }))
                            }
                          />
                        </label>
                        <Button
                          variant="outline"
                          disabled={busy || !targetChannelId}
                          onClick={() => void invoke("command", command)}
                        >
                          /{command}
                        </Button>
                      </div>
                    ))}
                  {app.status === "installed" &&
                    (messageId ? app.manifest.message_shortcuts : app.manifest.shortcuts)?.map(
                      (shortcut) => (
                        <Button
                          key={shortcut}
                          variant="outline"
                          disabled={busy}
                          onClick={() => void invoke("shortcut", shortcut)}
                        >
                          {shortcut}
                        </Button>
                      ),
                    )}
                  {homeAppId &&
                  app.manifest.events?.some(
                    (event) => event === "home.opened" || event === "app_home_opened",
                  ) ? (
                    <Button variant="ghost" disabled={busy} onClick={() => void invoke("home")}>
                      {t("apps.openHome")}
                    </Button>
                  ) : null}
                  {homeSurface ? (
                    <section
                      key={homeSurface.id}
                      className="rounded-lg border p-3"
                      aria-label={t("apps.home")}
                    >
                      <AppBlocks
                        blocks={homeSurface.document}
                        appId={app.id}
                        surfaceId={homeSurface.id}
                        channelId={homeSurface.channel_id}
                      />
                    </section>
                  ) : null}
                  <AppPermissions scopes={app.manifest.scopes} />
                  <div className="border-t pt-3">
                    {embedded ? (
                      <p className="text-xs text-muted-foreground">{t("settings.scopeAccount")}</p>
                    ) : null}
                    <Button
                      variant="ghost"
                      disabled={busy}
                      onClick={() =>
                        void run(() =>
                          client.request(apiPath`/api/apps/${app.id}/authorization`, {
                            method: "DELETE",
                          }),
                        )
                      }
                    >
                      {t("apps.revokeConsent")}
                    </Button>
                  </div>
                </Tabs.Panel>
                {canManage ? (
                  <Tabs.Panel value="manage" className="space-y-4">
                    <SettingsSection
                      title={t("apps.ui.configuration")}
                      description={
                        embedded
                          ? `${t("settings.scopeWorkspace")} · ${t("appConsole.dialogHelp")}`
                          : t("appConsole.dialogHelp")
                      }
                    >
                      <div>
                        <Button onClick={() => openConsole("/apps/$appId")}>
                          <ExternalLinkIcon />
                          {t("appConsole.open")}
                        </Button>
                      </div>
                    </SettingsSection>
                    <AppPermissions scopes={app.manifest.scopes} />
                  </Tabs.Panel>
                ) : null}
              </Tabs.Root>
            </>
          ) : (
            <p className="text-sm text-muted-foreground">{t("apps.choose")}</p>
          )}
        </div>
      </div>
      {app && targetChannel && consent ? (
        // Mounted only while open and keyed by App and channel, so the consent checkbox always starts
        // unchecked: an earlier tick (cancelled, or for another App) never carries over.
        <AppEncryptedChannelConsent
          key={`${app.id}:${targetChannel.id}`}
          open
          appName={app.name}
          channelName={targetChannel.channel_name}
          supported={Boolean(app.manifest.scopes?.includes("e2ee:device"))}
          pending={consent?.pending}
          error={consent?.error || undefined}
          onConfirm={addToEncryptedChannel}
          onOpenChange={(open) => {
            if (!open) setConsent(null);
          }}
        />
      ) : null}
    </>
  );
  return embedded ? (
    <div className="flex min-h-0 flex-col gap-4">{content}</div>
  ) : (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent className="flex max-h-[90dvh] flex-col overflow-hidden sm:max-w-4xl">
        {content}
      </DialogContent>
    </Dialog>
  );
}
