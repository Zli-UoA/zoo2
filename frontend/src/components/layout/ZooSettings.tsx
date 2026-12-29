import { useStatusView } from "../profile/status-context";
import { SipPanel } from "../sip/SipPanel";
import { useWorkspaceEmojis } from "../../lib/emoji/workspace";
import { ExternalLink } from "../ui/external-link";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { createChannelNotesApi } from "../../lib/api/channelNotes";
import { createConfiguredApiClient } from "../../lib/api/client";
import { useCollections } from "../../lib/electric/collections-context";
import { Textarea } from "../ui/textarea";
import { Input } from "../ui/input";
import { SettingsSection } from "../ui/control-panel";
import {
  ArrowLeftIcon,
  BellIcon,
  DownloadIcon,
  HomeIcon,
  LanguagesIcon,
  LogOutIcon,
  PaletteIcon,
  SearchIcon,
  Volume2Icon,
} from "lucide-react";
import { Switch } from "../ui/switch";
import { Tabs } from "@base-ui/react/tabs";
import { useLiveQuery } from "@tanstack/react-db";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { SearchEngineSelect } from "../preferences/SearchEngineSelect";
import { LanguageToggle } from "../i18n/LanguageToggle";
import {
  isMunhwaoFilterEnabled,
  setMunhwaoFilterEnabled,
  subscribeMunhwaoFilterPreference,
} from "../../lib/i18n/munhwaoFilterPreference";
import { ModeToggle } from "../theme/ModeToggle";
import { setHomeVisible, useHomeVisible } from "../../lib/homeVisibility";
import { PwaControls, PwaInstallButton } from "../pwa/PwaControls";
import { isDesktopSession } from "../../lib/desktop";
import { DesktopNotificationSelect } from "../desktop/DesktopNotificationSelect";
import { DesktopDownloadSettings } from "../desktop/DesktopDownloadSettings";
import { AppsPanel } from "../chat/AppsDialog";
import { CallSettingsDevices } from "../call/CallSettingsDevices";
import { CallSoundsSwitch } from "../call/CallSoundsSwitch";
import { AppPostingSettings } from "./AppPostingSettings";
import { DefaultChannelsSettings } from "./DefaultChannelsSettings";
import { ThemeTopicsSettings } from "./ThemeTopicsSettings";
import { NotificationKeywordsSettings } from "./NotificationKeywordsSettings";
import { WorkspaceMembers } from "./WorkspaceMembers";
import { EncryptionTab } from "../e2ee/EncryptionTab";
import { IntegrationSettings } from "./IntegrationSettings";
import { SlackImportPanel } from "./SlackImportPanel";
import { SlackLinkPanel } from "./SlackLinkPanel";
import { LabsPanel } from "./LabsPanel";
import { getCurrentUserStore } from "../../lib/currentUser";
import { useCurrentUser } from "../../hooks/useCurrentUser";
import { useMyChannelMemberships } from "../../hooks/useRealtime";
import {
  normalizeSettingsSearch,
  SETTINGS_GROUPS,
  SETTINGS_SECTIONS,
  type SettingsAnchor,
  type SettingsTab,
} from "./settingsSearch";
import { Button } from "../ui/button";
import { Select } from "../ui/select";
import { SettingRow, panelTabClassName } from "../ui/control-panel";
import { useShell } from "./shell-context";
import { joinUrl } from "../../lib/config";
import { ConfirmActionDialog } from "../ui/confirm-action-dialog";
import { PaneHeader } from "./PaneHeader";
import { LogoutButton } from "../auth/LogoutSetting";
import { accountProfileUrl, accountRevocationUrls } from "../../lib/oidc/accountUrl";
import { useAppUpdateAvailable } from "../../lib/pwa/update-available";
import { useSip } from "../sip/SipProvider";
import { LAB_FEATURES } from "../../lib/labs";

export function ZooSettings() {
  const status = useStatusView();
  const { t, i18n } = useTranslation();
  const munhwaoFilterEnabled = useSyncExternalStore(
    subscribeMunhwaoFilterPreference,
    isMunhwaoFilterEnabled,
    () => true,
  );
  const homeVisible = useHomeVisible();
  const shell = useShell();
  const navigate = useNavigate();
  const rawSearch = useRouterState({
    select: (state) => state.location.search as Record<string, unknown>,
  });
  // 古い `?tab=devices` も、ここで暗号化タブの端末のセクションに直す。
  const search = useMemo(() => normalizeSettingsSearch(rawSearch), [rawSearch]);
  const { config } = useCollections();
  const { isAdmin, currentUserId, me } = useCurrentUser();
  const sip = useSip();
  const updateAvailable = useAppUpdateAvailable();
  const profileUrl = config.oidc
    ? accountProfileUrl(config.oidc.issuer, isDesktopSession() ? null : window.location.origin)
    : null;
  const servicesUrl =
    config.oidc && me?.zeee_enabled && !me.zeee_connected && !isDesktopSession()
      ? accountRevocationUrls(config.oidc.issuer)?.services
      : null;
  const available = (id: SettingsTab) => {
    if (id === "account") return homeVisible || !!config.oidc;
    if (id === "admin") return isAdmin;
    if (id === "labs") return LAB_FEATURES.length > 0;
    return true;
  };
  const unavailable =
    (!homeVisible && (search.section === "activitypub" || search.section === "timeline")) ||
    (!sip && (search.section === "sip" || search.section === "shared-sip"));
  const tab = !unavailable && search.tab && available(search.tab) ? search.tab : "display";
  const labels = {
    account: t("settings.account"),
    display: t("settings.display"),
    notifications: t("notifications.title"),
    call: t("call.settingsTab"),
    encryption: t("settings.security"),
    workspace: t("settings.workspace"),
    device: t("settings.device"),
    labs: t("labs.tab"),
    admin: t("settings.administration"),
  };
  const details = {
    audio: t("settings.audio"),
    sip: t("sip.title"),
    members: t("members.title"),
    emojis: t("home.customEmojis"),
    apps: t("apps.title"),
    slack: t("slackLink.tab"),
    roles: t("settings.roles"),
    defaults: t("defaultChannels.title"),
    topics: t("themeTopics.title"),
    timeline: t("home.channelRule"),
    posting: t("settings.appAdmin"),
    "shared-sip": t("settings.sharedSip"),
    "slack-import": t("slackImport.tab"),
    integrations: t("integrationStatus.title"),
  };
  const options =
    tab === "workspace" || tab === "admin" || tab === "call"
      ? SETTINGS_SECTIONS[tab].filter(
          (id) =>
            (id !== "timeline" || homeVisible) && ((id !== "sip" && id !== "shared-sip") || sip),
        )
      : [];
  const detail = options.find((id) => id === search.section) ?? options[0];
  const select = (tab: SettingsTab, section?: SettingsAnchor) =>
    void navigate({
      to: "/settings",
      search: { ...search, tab, section },
      replace: true,
    });
  const local = t("settings.scopeDevice");
  const account = t("settings.scopeAccount");
  const workspace = t("settings.scopeWorkspace");
  const scope = (label: string) => (
    <p className="mb-2 text-xs font-medium text-muted-foreground">{label}</p>
  );
  const clearSection = useCallback(
    () =>
      void navigate({
        to: "/settings",
        search: { ...search, section: undefined },
        replace: true,
      }),
    [navigate, search],
  );
  return (
    <section className="flex h-full min-h-0 flex-col" aria-labelledby="zoo-settings-title">
      <PaneHeader>
        <Button
          variant="ghost"
          size="icon-sm"
          className="size-11"
          aria-label={t("channels.back")}
          onClick={shell.showSidebar}
        >
          <ArrowLeftIcon />
        </Button>
        <h1 id="zoo-settings-title" className="min-w-0 text-lg font-semibold">
          {t("settings.zooTitle")}
        </h1>
      </PaneHeader>
      <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
        <Tabs.Root
          value={tab}
          onValueChange={(value) => select(value as SettingsTab)}
          className="flex w-full min-h-0 flex-col gap-4"
        >
          <Tabs.List
            data-onboarding="settings"
            className="flex flex-wrap gap-2"
            aria-label={t("settings.zooTitle")}
          >
            {SETTINGS_GROUPS.map((group) => {
              const ids = group.tabs.filter(available);
              const label =
                group.id === "personal"
                  ? t("settings.personal")
                  : group.id === "services"
                    ? t("settings.services")
                    : "";
              return ids.length ? (
                <div
                  key={group.id}
                  className="flex flex-wrap items-center gap-1 rounded-lg bg-muted p-1"
                >
                  {label ? (
                    <span className="px-2 text-xs font-semibold text-muted-foreground">
                      {label}
                    </span>
                  ) : null}
                  {ids.map((id) => (
                    <Tabs.Tab key={id} value={id} className={panelTabClassName}>
                      {labels[id]}
                    </Tabs.Tab>
                  ))}
                </div>
              ) : null;
            })}
          </Tabs.List>
          <Tabs.Panel key={tab} value={tab} className="min-h-0 space-y-4">
            <h2 className="sr-only">{labels[tab]}</h2>
            {tab === "account" ? (
              <>
                {profileUrl ? (
                  <SettingsSection title="AuthZ" description={account}>
                    <ExternalLink href={profileUrl}>{t("auth.profile")}</ExternalLink>
                    {servicesUrl ? (
                      <div className="mt-2 space-y-1">
                        <p className="text-sm text-muted-foreground">{t("notes.zeeeAuthZHelp")}</p>
                        <ExternalLink href={servicesUrl}>
                          {t("e2ee.authz.open.services")}
                        </ExternalLink>
                      </div>
                    ) : null}
                  </SettingsSection>
                ) : null}
                {status?.settings}
                {me?.zeee_enabled && !isDesktopSession() ? (
                  <ZeeeAccountSettings
                    key={`zeee-${currentUserId}`}
                    connected={me.zeee_connected === true}
                    statusUnknown={me.zeeeStatusUnknown === true}
                    revocationUnknown={me.zeeeRevocationUnknown === true}
                  />
                ) : null}
                {homeVisible ? <ActivityPubSettings key={currentUserId} /> : null}
                {config.oidc ? (
                  <div className="mt-6 overflow-hidden rounded-lg border border-destructive/50">
                    <SettingRow icon={<LogOutIcon />} label={t("auth.logout")} description={local}>
                      <LogoutButton />
                    </SettingRow>
                  </div>
                ) : null}
              </>
            ) : null}
            {tab === "display" ? (
              <div>
                {scope(local)}
                <div className="divide-y rounded-lg border">
                  <SettingRow icon={<PaletteIcon />} label={t("theme.title")}>
                    <ModeToggle />
                  </SettingRow>
                  <SettingRow icon={<LanguagesIcon />} label={t("language.title")}>
                    <LanguageToggle presentation="select" />
                  </SettingRow>
                  {i18n.language === "ko-KP" ? (
                    <SettingRow
                      icon={<LanguagesIcon />}
                      label={t("munhwaoFilter.settingLabel")}
                      description={t("munhwaoFilter.settingDescription")}
                    >
                      <Switch
                        checked={munhwaoFilterEnabled}
                        aria-label={t("munhwaoFilter.settingLabel")}
                        onCheckedChange={setMunhwaoFilterEnabled}
                      />
                    </SettingRow>
                  ) : null}
                  <SettingRow
                    icon={<HomeIcon />}
                    label={t("homeVisibility.label")}
                    description={t("homeVisibility.description")}
                  >
                    <Switch
                      checked={homeVisible}
                      aria-label={t("homeVisibility.label")}
                      onCheckedChange={(visible) => {
                        if (search.tab !== tab) select(tab);
                        setHomeVisible(visible);
                      }}
                    />
                  </SettingRow>
                </div>
                <div className="mt-4 rounded-lg border">
                  <SettingRow
                    description={account}
                    icon={<SearchIcon />}
                    label={t("search.engine")}
                  >
                    <SearchEngineSelect />
                  </SettingRow>
                </div>
              </div>
            ) : null}
            {tab === "notifications" ? (
              <>
                <div>
                  {scope(local)}
                  <div className="rounded-lg border">
                    {isDesktopSession() ? (
                      // デスクトップ版では Web Push を使わず、アプリが OS の通知を出す (lib/desktop.ts)。
                      <SettingRow
                        icon={<BellIcon />}
                        label={t("pwa.desktopTitle")}
                        description={`${t("pwa.desktopDescription")} ${t("notifications.settingsDefault")}`}
                      >
                        <DesktopNotificationSelect />
                      </SettingRow>
                    ) : (
                      <SettingRow
                        icon={<BellIcon />}
                        label={t("pwa.title")}
                        description={t("notifications.settingsDefault")}
                      >
                        <PwaControls presentation="select" />
                      </SettingRow>
                    )}
                  </div>
                </div>
                {currentUserId ? (
                  <NotificationKeywordsSettings key={`${config.apiBaseUrl}:${currentUserId}`} />
                ) : null}
                <ChannelNotificationGuide />
              </>
            ) : null}
            {tab === "device" ? (
              <SettingsSection title={labels.device} description={local}>
                {isDesktopSession() ? (
                  // デスクトップ版は、WebView 任せにせず OS の保存ダイアログで保存する (lib/desktopDownloads.ts)。
                  <SettingRow
                    icon={<DownloadIcon />}
                    label={t("downloads.desktopTitle")}
                    description={t("downloads.desktopDescription")}
                  >
                    <DesktopDownloadSettings />
                  </SettingRow>
                ) : null}

                {!isDesktopSession() ? <PwaInstallButton /> : null}
                {updateAvailable ? (
                  <Button variant="outline" onClick={() => window.location.reload()}>
                    {t("appUpdate.reload")}
                  </Button>
                ) : null}
                <p className="text-sm">
                  {t("aboutZoo.version", {
                    version:
                      document.documentElement.dataset.zooBuildSha?.slice(0, 12) ||
                      t("aboutZoo.versionUnknown"),
                  })}
                </p>
              </SettingsSection>
            ) : null}
            {tab === "encryption" ? (
              <EncryptionTab
                focusDevices={search.section === "devices"}
                onDevicesFocused={clearSection}
              />
            ) : null}
            {tab === "labs" ? (
              <div>
                {scope(local)}
                <LabsPanel />
              </div>
            ) : null}
            {detail ? (
              <Tabs.Root
                value={detail}
                onValueChange={(value) => select(tab, value as SettingsAnchor)}
                className="space-y-4"
              >
                {options.length > 1 ? (
                  <Tabs.List
                    className="flex flex-wrap gap-1 rounded-lg bg-muted p-1"
                    aria-label={labels[tab]}
                  >
                    {options.map((id) => (
                      <Tabs.Tab key={id} value={id} className={panelTabClassName}>
                        {details[id]}
                      </Tabs.Tab>
                    ))}
                  </Tabs.List>
                ) : null}
                <Tabs.Panel key={detail} value={detail} className="space-y-4">
                  {detail === "audio" ? (
                    <div>
                      {scope(local)}
                      <div className="divide-y rounded-lg border">
                        <SettingRow
                          icon={<Volume2Icon />}
                          label={t("call.soundsLabel")}
                          description={t("call.soundsDescription")}
                        >
                          <CallSoundsSwitch label={t("call.soundsLabel")} />
                        </SettingRow>
                      </div>
                      <div className="mt-4 rounded-lg border p-4">
                        <p className="mb-3 text-xs text-muted-foreground">
                          {t("call.defaultsDescription")}
                        </p>
                        <CallSettingsDevices />
                      </div>
                    </div>
                  ) : null}
                  {detail === "sip" ? <SipPanel /> : null}
                  {detail === "members" ? <WorkspaceMembers /> : null}
                  {detail === "emojis" ? (
                    <div>
                      {scope(workspace)}
                      <CustomEmojiSettings />
                    </div>
                  ) : null}
                  {detail === "apps" ? (
                    <div>
                      <AppsPanel channelId={search.channel} onClose={() => {}} />
                    </div>
                  ) : null}
                  {detail === "slack" ? <SlackLinkPanel /> : null}
                  {isAdmin && tab === "admin" ? (
                    <div key={currentUserId} className="space-y-4">
                      {detail !== "integrations" ? scope(workspace) : null}
                      {detail === "roles" ? <WorkspaceMembers manageRoles /> : null}
                      {detail === "defaults" ? <DefaultChannelsSettings /> : null}
                      {detail === "topics" ? <ThemeTopicsSettings /> : null}
                      {detail === "timeline" && homeVisible ? <ChannelTimelineSettings /> : null}
                      {detail === "posting" ? (
                        <>
                          <AppPostingSettings />
                          <Link className="text-link" to="/apps">
                            {t("appConsole.list.pending")}
                          </Link>
                        </>
                      ) : null}
                      {detail === "shared-sip" ? <SipPanel sharedOnly /> : null}
                      {detail === "slack-import" ? <SlackImportPanel /> : null}
                      {detail === "integrations" ? <IntegrationSettings /> : null}
                    </div>
                  ) : null}
                </Tabs.Panel>
              </Tabs.Root>
            ) : null}
          </Tabs.Panel>
        </Tabs.Root>
      </div>
    </section>
  );
}

function ZeeeAccountSettings({
  connected,
  statusUnknown,
  revocationUnknown,
}: {
  connected: boolean;
  statusUnknown: boolean;
  revocationUnknown: boolean;
}) {
  const { t } = useTranslation();
  const { config } = useCollections();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<"done" | "error" | null>(null);
  if (!connected && !statusUnknown && !revocationUnknown && result !== "done") return null;
  const label = t("notes.zeeeDisconnect");
  const help = t("notes.zeeeDisconnectHelp");
  return (
    <SettingsSection title="Zeee" description={help}>
      {statusUnknown ? (
        <div className="flex items-center gap-2">
          <p role="status">{t("notes.zeeeStatusUnknown")}</p>
          <Button
            variant="outline"
            disabled={pending}
            onClick={async () => {
              setPending(true);
              try {
                await getCurrentUserStore(config).refresh();
              } finally {
                setPending(false);
              }
            }}
          >
            {t("notes.retry")}
          </Button>
        </div>
      ) : null}
      {!connected ? (
        statusUnknown && !revocationUnknown ? null : (
          <div className="flex items-center gap-2">
            <p role="status">
              {revocationUnknown ? t("notes.zeeeRevocationUnknown") : t("notes.zeeeDisconnected")}
            </p>
            {revocationUnknown ? (
              <Button
                variant="outline"
                onClick={() => {
                  setResult(null);
                  getCurrentUserStore(config).dismissZeeeWarning();
                }}
              >
                {t("common.close")}
              </Button>
            ) : null}
          </div>
        )
      ) : (
        <>
          {result === "error" ? <p role="alert">{t("notes.zeeeUnavailable")}</p> : null}
          <Button variant="outline" disabled={pending} onClick={() => setOpen(true)}>
            {label}
          </Button>
          <ConfirmActionDialog
            open={open}
            onOpenChange={setOpen}
            title={label}
            description={help}
            confirmLabel={label}
            pending={pending}
            onConfirm={async () => {
              setPending(true);
              try {
                const api = createChannelNotesApi(
                  createConfiguredApiClient(config),
                  getCurrentUserStore(config),
                );
                await api.disconnectZeee();
                setResult("done");
              } catch {
                setResult("error");
              } finally {
                setOpen(false);
                setPending(false);
              }
            }}
          />
        </>
      )}
    </SettingsSection>
  );
}

/**
 * 通知レベルはチャンネルごとにヘッダーから変更する。設定画面からは、その画面へ
 * 移動する導線だけを出す（値は本人の通知設定コレクションから読み、ここでは取得しない）。
 */
function ChannelNotificationGuide() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { channels } = useCollections();
  const { joinedChannelIds } = useMyChannelMemberships();
  const channelsQuery = useLiveQuery((q) => q.from({ channels }));
  const [selected, setSelected] = useState("");
  const options = useMemo(
    () =>
      (channelsQuery.data ?? []).filter(
        (channel) => !channel.is_dm && joinedChannelIds.has(channel.id),
      ),
    [channelsQuery.data, joinedChannelIds],
  );
  const target = options.find((channel) => channel.id === selected) ?? options[0];
  return (
    <SettingsSection
      className="mt-4"
      title={t("notifications.channelSettings")}
      description={`${t("settings.scopeAccount")} · ${t("notifications.settingsHint")}`}
    >
      {target ? (
        <div className="flex flex-wrap items-center gap-2">
          <Select
            aria-label={t("notifications.channelSettings")}
            value={target.id}
            onChange={(event) => setSelected(event.target.value)}
          >
            {options.map((channel) => (
              <option key={channel.id} value={channel.id}>
                #{channel.channel_name}
              </option>
            ))}
          </Select>
          <Button
            variant="outline"
            onClick={() =>
              void navigate({
                to: "/channels/$channelId",
                params: { channelId: target.id },
              })
            }
          >
            {t("notifications.openChannel")}
          </Button>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">{t("notifications.noChannel")}</p>
      )}
    </SettingsSection>
  );
}

/** Workspace-level channel publication rules belong in settings, outside the timeline. */
function ChannelTimelineSettings() {
  const { t } = useTranslation();
  const { config } = useCollections();
  const client = useMemo(() => createConfiguredApiClient(config), [config]);
  const [settings, setSettings] = useState<{
    can_manage: boolean;
    ltl_channel_pattern: string;
  } | null>(null);
  const [pattern, setPattern] = useState("");
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const load = useCallback(async () => {
    setFailed(false);
    try {
      const value = await client.get<NonNullable<typeof settings>>("/api/home/settings");
      setSettings(value);
      setPattern(value.ltl_channel_pattern);
    } catch {
      setFailed(true);
    }
  }, [client]);
  useEffect(() => {
    void load();
  }, [load]);
  if (!failed && !settings?.can_manage) return null;
  return (
    <SettingsSection
      className="mt-4"
      title={t("home.channelRule")}
      description={t("home.ruleHint")}
    >
      {settings?.can_manage ? (
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (pending) return;
            setPending(true);
            setFailed(false);
            void client
              .request("/api/home/settings", {
                method: "PUT",
                body: { ltl_channel_pattern: pattern },
              })
              .then(() => setSettings({ ...settings, ltl_channel_pattern: pattern }))
              .catch(() => setFailed(true))
              .finally(() => setPending(false));
          }}
        >
          <Input
            aria-label={t("home.channelRule")}
            value={pattern}
            onChange={(event) => setPattern(event.target.value)}
            placeholder="^public-.*$"
            maxLength={200}
            disabled={pending}
          />
          <Button type="submit" variant="outline" disabled={pending}>
            {t("home.save")}
          </Button>
          <Button
            type="button"
            variant="ghost"
            disabled={pending}
            onClick={() => {
              setPattern(settings.ltl_channel_pattern);
              setFailed(false);
            }}
          >
            {t("common.cancel")}
          </Button>
        </form>
      ) : null}
      {failed ? (
        <p role="alert" className="text-xs text-destructive">
          {t("home.controlsError")}{" "}
          <Button variant="link" onClick={() => void load()}>
            {t("home.refresh")}
          </Button>
        </p>
      ) : null}
    </SettingsSection>
  );
}

function ActivityPubSettings() {
  const { currentUserId } = useCurrentUser();
  const { t } = useTranslation();
  const { config } = useCollections();
  const client = useMemo(() => createConfiguredApiClient(config), [config]);
  const [profile, setProfile] = useState<{
    display_name: string;
    default_display_name: string;
    federation_enabled?: boolean;
    summary: string;
  } | null>(null);
  const [name, setName] = useState("");
  const [summary, setSummary] = useState("");
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const [saved, setSaved] = useState(false);
  const nameTooLong = Array.from(name.trim()).length > 100;
  const summaryLength = Array.from(summary).length;
  const load = useCallback(
    async (signal?: AbortSignal) => {
      setFailed(false);
      try {
        const value = await client.get<NonNullable<typeof profile>>("/api/activitypub/profile", {
          signal,
        });
        if (signal?.aborted) return;
        setProfile(value);
        setName(value.display_name);
        setSummary(value.summary);
      } catch {
        if (!signal?.aborted) setFailed(true);
      }
    },
    [client],
  );
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);
  return (
    <SettingsSection
      title="ActivityPub"
      description={`${t("settings.scopeAccount")} · ${t("activitypubSettings.description")} ${t("settings.audience")}`}
    >
      {currentUserId && profile?.federation_enabled === true ? (
        <Link className="text-link" to="/public/users/$userId" params={{ userId: currentUserId }}>
          {t("settings.publicPage")}
        </Link>
      ) : null}
      {profile ? (
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (pending || nameTooLong || summaryLength > 1000) return;
            setPending(true);
            setFailed(false);
            setSaved(false);
            void client
              .request<NonNullable<typeof profile>>("/api/activitypub/profile", {
                method: "PUT",
                body: { display_name: name, summary },
              })
              .then((value) => {
                setProfile(value);
                setName(value.display_name);
                setSummary(value.summary);
                setSaved(true);
              })
              .catch(() => setFailed(true))
              .finally(() => setPending(false));
          }}
        >
          <label className="block space-y-2 text-sm">
            <span className="block">{t("activitypubSettings.displayName")}</span>
            <Input
              className="w-full"
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                setSaved(false);
              }}
              placeholder={profile.default_display_name}
              disabled={pending}
              aria-invalid={nameTooLong}
              aria-describedby="apub-display-name-hint"
            />
          </label>
          <p id="apub-display-name-hint" className="text-sm text-muted-foreground">
            {t("activitypubSettings.nameHint")}
          </p>
          <label className="block space-y-2 text-sm">
            <span className="block">{t("activitypubSettings.bio")}</span>
            <Textarea
              value={summary}
              onChange={(event) => {
                setSummary(event.target.value);
                setSaved(false);
              }}
              disabled={pending}
              rows={4}
              aria-invalid={summaryLength > 1000}
            />
          </label>
          {summaryLength > 1000 ? (
            <p role="alert" className="text-sm text-destructive">
              {summaryLength} / 1000
            </p>
          ) : null}
          <Button type="submit" disabled={pending || nameTooLong || summaryLength > 1000}>
            {t("home.save")}
          </Button>
          <Button
            type="button"
            variant="ghost"
            disabled={pending}
            onClick={() => {
              setName(profile.display_name);
              setSummary(profile.summary);
              setSaved(false);
              setFailed(false);
            }}
          >
            {t("common.cancel")}
          </Button>
          {saved ? (
            <p role="status" className="text-sm">
              {t("activitypubSettings.saved")}
            </p>
          ) : null}
        </form>
      ) : !failed ? (
        <p role="status">{t("activitypubSettings.loading")}</p>
      ) : null}
      {failed ? (
        <p role="alert" className="text-sm text-destructive">
          {t("home.controlsError")}{" "}
          {!profile ? (
            <Button variant="link" onClick={() => void load()}>
              {t("home.refresh")}
            </Button>
          ) : null}
        </p>
      ) : null}
    </SettingsSection>
  );
}

/** 共有カタログを再検証し、変更があれば一覧を取り直す。連打は進行中の取得に合流する。 */
function EmojiSyncButton({ onSynced }: { onSynced?: () => void }) {
  const { t } = useTranslation();
  const { sync, syncing, failed } = useWorkspaceEmojis(false);
  const [error, setError] = useState(false);
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button
        type="button"
        variant="outline"
        disabled={syncing}
        onClick={() => {
          setError(false);
          void sync()
            .then(onSynced)
            .catch(() => setError(true));
        }}
      >
        {syncing ? t("customEmoji.syncing") : t("customEmoji.sync")}
      </Button>
      {syncing ? <span role="status">{t("home.loading")}</span> : null}
      {error || failed ? <span role="alert">{t("home.controlsError")}</span> : null}
    </div>
  );
}

function CustomEmojiSettings() {
  const { t } = useTranslation();
  const { config } = useCollections();
  const client = useMemo(() => createConfiguredApiClient(config), [config]);
  const [service, setService] = useState<{ url: string | null } | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(async () => {
    setFailed(false);
    try {
      setService(await client.get<{ url: string | null }>("/api/emoji-service"));
    } catch {
      setFailed(true);
    }
  }, [client]);
  useEffect(() => {
    void load();
  }, [load]);
  if (service?.url === null) return <LocalCustomEmojiSettings />;
  return (
    <SettingsSection title={t("home.customEmojis")} description={t("customEmoji.serviceHint")}>
      {service?.url && /^https?:\/\//.test(service.url) ? (
        <ExternalLink href={service.url}>{t("customEmoji.manageService")}</ExternalLink>
      ) : null}
      {service?.url ? <EmojiSyncButton /> : null}
      {!service && !failed ? <p role="status">{t("home.loading")}</p> : null}
      {failed ? (
        <p role="alert">
          {t("home.controlsError")}{" "}
          <Button variant="link" onClick={() => void load()}>
            {t("home.refresh")}
          </Button>
        </p>
      ) : null}
    </SettingsSection>
  );
}

function LocalCustomEmojiSettings() {
  const { t } = useTranslation();
  const { config } = useCollections();
  const client = useMemo(() => createConfiguredApiClient(config), [config]);
  const [items, setItems] = useState<
    { name: string; url: string; category: string; aliases: string[] }[]
  >([]);
  const [name, setName] = useState("");
  const [category, setCategory] = useState("");
  const [aliases, setAliases] = useState("");
  const [previous, setPrevious] = useState<string | null>(null);
  const [remove, setRemove] = useState<string | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [fileVersion, setFileVersion] = useState(0);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const load = useCallback(async () => {
    setLoading(true);
    setFailed(false);
    try {
      setItems(await client.get<typeof items>("/api/emojis"));
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, [client]);
  useEffect(() => {
    void load();
  }, [load]);
  const reset = () => {
    setPrevious(null);
    setName("");
    setCategory("");
    setAliases("");
    setFile(null);
    setFileVersion((value) => value + 1);
  };
  return (
    <SettingsSection title={t("home.customEmojis")} description={t("customEmoji.hint")}>
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (pending || (!file && !previous)) return;
          setPending(true);
          setFailed(false);
          void (async () => {
            if (file) {
              if (file.size > 2 * 1024 * 1024) throw new Error("Image too large");
              const data = await new Promise<string>((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () =>
                  resolve(
                    (typeof reader.result === "string" ? reader.result : "").split(",")[1] ?? "",
                  );
                reader.onerror = reject;
                reader.readAsDataURL(file);
              });
              await client.request("/api/emojis/upload", {
                method: "POST",
                body: {
                  name,
                  category: category.trim(),
                  aliases: [
                    ...new Set(
                      aliases
                        .split(",")
                        .map((a) => a.trim())
                        .filter(Boolean),
                    ),
                  ],
                  previous_name: previous,
                  content_type: file.type,
                  data,
                },
              });
            } else {
              await client.request("/api/emojis", {
                method: "POST",
                body: {
                  name,
                  category: category.trim(),
                  aliases: [
                    ...new Set(
                      aliases
                        .split(",")
                        .map((a) => a.trim())
                        .filter(Boolean),
                    ),
                  ],
                  previous_name: previous,
                  url: items.find((e) => e.name === previous)?.url,
                },
              });
            }
            reset();
            window.dispatchEvent(new Event("workspace-emojis-changed"));
            await load();
          })()
            .catch(() => setFailed(true))
            .finally(() => setPending(false));
        }}
      >
        <label className="block space-y-1">
          <span className="block text-sm">{t("customEmoji.name")}</span>
          <Input
            className="w-full"
            value={name}
            onChange={(e) => setName(e.target.value)}
            pattern="[a-z0-9_-]+"
            maxLength={64}
            required
            disabled={pending}
          />
        </label>
        <label className="block space-y-1">
          <span className="block text-sm">{t("customEmoji.category")}</span>
          <Input
            className="w-full"
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            maxLength={100}
            disabled={pending}
          />
        </label>
        <label className="block space-y-1">
          <span className="block text-sm">{t("customEmoji.aliases")}</span>
          <Input
            className="w-full"
            value={aliases}
            onChange={(e) => setAliases(e.target.value)}
            disabled={pending}
          />
        </label>
        <label className="block space-y-1">
          <span className="block text-sm">{t("customEmoji.image")}</span>
          <Input
            className="w-full"
            key={`${previous ?? "new"}:${fileVersion}`}
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            required={!previous}
            disabled={pending}
          />
        </label>
        <Button type="submit" disabled={pending || !name || (!file && !previous)}>
          {t("home.save")}
        </Button>
        {previous ? (
          <Button type="button" variant="outline" disabled={pending} onClick={reset}>
            {t("customEmoji.cancel")}
          </Button>
        ) : null}
      </form>
      <EmojiSyncButton onSynced={() => void load()} />
      {loading ? <p role="status">{t("home.loading")}</p> : null}
      {failed ? (
        <p role="alert">
          {t("home.controlsError")}{" "}
          <Button variant="link" onClick={() => void load()}>
            {t("home.refresh")}
          </Button>
        </p>
      ) : null}
      {!loading && !items.length ? <p>{t("home.noEmojis")}</p> : null}
      <ul className="mt-4 divide-y">
        {items.map((item) => (
          <li key={item.name} className="flex flex-wrap items-center gap-3 py-3">
            <div className="flex min-w-0 basis-48 grow items-center gap-3">
              <img
                src={joinUrl(config.apiBaseUrl, item.url)}
                alt={`:${item.name}:`}
                className="h-8 w-auto max-w-24 shrink-0 object-contain"
              />
              <span className="min-w-0 flex-1 break-all">
                :{item.name}:
                <small className="block text-muted-foreground">
                  {item.category || t("customEmoji.uncategorized")}
                  {item.aliases?.length ? ` · ${item.aliases.join(", ")}` : ""}
                </small>
              </span>
            </div>
            <div className="ml-auto flex shrink-0 gap-2">
              <Button
                variant="outline"
                disabled={pending}
                onClick={() => {
                  setPrevious(item.name);
                  setName(item.name);
                  setCategory(item.category ?? "");
                  setAliases(item.aliases?.join(", ") ?? "");
                  setFile(null);
                  setFileVersion((value) => value + 1);
                }}
              >
                {t("customEmoji.edit")}
              </Button>
              <Button variant="outline" disabled={pending} onClick={() => setRemove(item.name)}>
                {t("customEmoji.remove")}
              </Button>
            </div>
          </li>
        ))}
      </ul>
      <ConfirmActionDialog
        open={remove !== null}
        onOpenChange={(open) => {
          if (!open) setRemove(null);
        }}
        title={t("customEmoji.remove")}
        description={`:${remove ?? ""}:`}
        confirmLabel={t("customEmoji.remove")}
        pending={pending}
        error={failed ? t("home.controlsError") : undefined}
        onConfirm={async () => {
          if (!remove) return;
          setPending(true);
          setFailed(false);
          try {
            await client.request(`/api/emojis/${encodeURIComponent(remove)}`, { method: "DELETE" });
            if (previous === remove) reset();
            setRemove(null);
            window.dispatchEvent(new Event("workspace-emojis-changed"));
            await load();
          } catch {
            setFailed(true);
          } finally {
            setPending(false);
          }
        }}
      />
    </SettingsSection>
  );
}
