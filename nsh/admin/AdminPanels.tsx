import { effect, signal, Text, View, Scroll } from "nsh";
import { Avatar } from "nsh/base";
import { sheetScrollMaxHeight, TextField, UiButton, UiSwitch } from "../ui/controls";
import { showConfirm } from "../ui/confirm";
import { SipPanel } from "../sip/SipPanel";
import { t } from "nsh/i18n";
import { type Session } from "../src/session";
import { validateThemeTopics, type ThemeTopic } from "../src/admin";
import { displayNameOf, type User } from "../src/types";
import { AppsPanel } from "../apps/AppsPanel";
import { AdminSlackImportPanel } from "../apps/SlackImportPanel";

export type AdminSection =
  | "menu"
  | "roles"
  | "defaults"
  | "topics"
  | "ltl"
  | "apps"
  | "app-console"
  | "slack"
  | "integrations"
  | "sip-shared";

export interface AdminActionResult {
  status?: number;
  error?: string;
  code?: string;
}

export function AdminMenuCard(props: {
  testID: string;
  title: string;
  short: string;
  onPress: () => void;
}) {
  return (
    <UiButton
      variant="secondary"
      size="md"
      class="justify-between gap-3"
      testID={props.testID}
      onPress={props.onPress}
    >
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class="text-sm font-medium text-secondary-foreground">
          {props.title}
        </Text>
        <Text class="text-xs text-muted-foreground">{props.short}</Text>
      </View>
      <Text class="text-sm text-muted-foreground">›</Text>
    </UiButton>
  );
}

export function AdminSettingsPanel(props: {
  session: Session;
  onBack: () => void;
  onClose: () => void;
}) {
  const section = signal<AdminSection>("menu");
  const title = () => {
    switch (section()) {
      case "roles":
        return t("admin.roles.title");
      case "defaults":
        return t("admin.defaultChannels.title");
      case "topics":
        return t("admin.themeTopics.title");
      case "ltl":
        return t("admin.ltl.title");
      case "apps":
        return t("admin.appPosting.title");
      case "app-console":
        return t("admin.apps.title");
      case "slack":
        return t("admin.slackImport.title");
      case "integrations":
        return t("admin.integrationStatus.title");
      case "sip-shared":
        return t("sip.sharedTitle");
      default:
        return t("admin.title");
    }
  };
  return (
    <View class="gap-3">
      <View class="flex-row items-center justify-between gap-2">
        <View class="min-w-0 flex-1 flex-row items-center gap-1">
          <UiButton
            variant="ghost"
            size="icon"
            testID="admin-back"
            onPress={() => {
              if (section() === "menu") props.onBack();
              else section.set("menu");
            }}
            accessibilityLabel={
              section() === "menu" ? t("chat.back") : t("admin.back")
            }
          >
            <Text class="text-2xl text-foreground">‹</Text>
          </UiButton>
          <Text class="min-w-0 flex-1 text-xl font-bold text-card-foreground line-clamp-1">
            {title()}
          </Text>
        </View>
        <UiButton
          variant="ghost"
          size="sm"
          testID="admin-close"
          onPress={props.onClose}
        >
          <Text class="text-sm text-muted-foreground">{t("common.close")}</Text>
        </UiButton>
      </View>
      <If when={section() === "menu"}>
        <Scroll style={{ maxHeight: sheetScrollMaxHeight(470) }} contentClass="gap-3 pb-2">
          <Text class="text-sm text-muted-foreground">{t("admin.description")}</Text>
          <AdminMenuCard
            testID="admin-menu-roles"
            title={t("admin.roles.title")}
            short={t("admin.roles.short")}
            onPress={() => section.set("roles")}
          />
          <AdminMenuCard
            testID="admin-menu-defaults"
            title={t("admin.defaultChannels.title")}
            short={t("admin.defaultChannels.short")}
            onPress={() => section.set("defaults")}
          />
          <AdminMenuCard
            testID="admin-menu-topics"
            title={t("admin.themeTopics.title")}
            short={t("admin.themeTopics.short")}
            onPress={() => section.set("topics")}
          />
          <AdminMenuCard
            testID="admin-menu-ltl"
            title={t("admin.ltl.title")}
            short={t("admin.ltl.short")}
            onPress={() => section.set("ltl")}
          />
          <AdminMenuCard
            testID="admin-menu-apps"
            title={t("admin.appPosting.title")}
            short={t("admin.appPosting.short")}
            onPress={() => section.set("apps")}
          />
          <AdminMenuCard
            testID="admin-menu-app-console"
            title={t("admin.apps.title")}
            short={t("admin.apps.short")}
            onPress={() => section.set("app-console")}
          />
          <AdminMenuCard
            testID="admin-menu-slack"
            title={t("admin.slackImport.title")}
            short={t("admin.slackImport.short")}
            onPress={() => section.set("slack")}
          />
          <AdminMenuCard
            testID="admin-menu-integrations"
            title={t("admin.integrationStatus.title")}
            short={t("admin.integrationStatus.short")}
            onPress={() => section.set("integrations")}
          />
          <AdminMenuCard
            testID="admin-menu-shared-sip"
            title={t("sip.sharedTitle")}
            short={t("sip.sharedShort")}
            onPress={() => section.set("sip-shared")}
          />
        </Scroll>
      </If>
      <If when={section() === "roles"}>
        <AdminRolesPanel session={props.session} />
      </If>
      <If when={section() === "defaults"}>
        <AdminDefaultChannelsPanel session={props.session} />
      </If>
      <If when={section() === "topics"}>
        <AdminThemeTopicsPanel session={props.session} />
      </If>
      <If when={section() === "ltl"}>
        <AdminLtlPanel session={props.session} />
      </If>
      <If when={section() === "apps"}>
        <AdminAppPostingPanel
          session={props.session}
          onOpenApps={() => section.set("app-console")}
        />
      </If>
      <If when={section() === "app-console"}>
        <AppsPanel session={props.session} />
      </If>
      <If when={section() === "slack"}>
        <AdminSlackImportPanel session={props.session} />
      </If>
      <If when={section() === "integrations"}>
        <AdminIntegrationStatusPanel session={props.session} />
      </If>
      <If when={section() === "sip-shared"}>
        <SipPanel session={props.session} sharedOnly />
      </If>
    </View>
  );
}

export function AdminRolesPanel(props: { session: Session }) {
  const session = props.session;
  const loading = signal(true);
  const loadFailed = signal(false);
  const actionError = signal<string | null>(null);
  const admins = signal<string[]>([]);
  const protectedIds = signal<string[]>([]);
  const query = signal("");
  const pending = signal(false);
  let alive = true;
  effect(() => () => {
    alive = false;
  });
  const load = async () => {
    loading.set(true);
    loadFailed.set(false);
    const result = await session.listWorkspaceAdmins();
    if (!alive) return;
    loading.set(false);
    if (!result.ok || !result.admins) {
      loadFailed.set(true);
      return;
    }
    admins.set(result.admins.user_ids);
    protectedIds.set(result.admins.protected_user_ids);
  };
  let initialLoadStarted = false;
  effect(() => {
    if (initialLoadStarted) return;
    initialLoadStarted = true;
    void Promise.resolve().then(() => load());
  });
  const members = () => {
    const all: Record<string, User> = { ...session.users() };
    const current = session.me();
    if (current && !all[current.id]) all[current.id] = current;
    const needle = query().trim().toLowerCase();
    return Object.values(all)
      .filter((user) => !user.is_bot)
      .filter((user) => {
        if (!needle) return true;
        return (
          displayNameOf(user).toLowerCase().includes(needle) ||
          user.user_name.toLowerCase().includes(needle)
        );
      })
      .sort((a, b) => displayNameOf(a).localeCompare(displayNameOf(b)));
  };
  const isLastAdmin = (userId: string) => admins().includes(userId) && admins().length <= 1;
  const promptRole = async (user: User, currentlyAdmin: boolean) => {
    if (pending()) return;
    const actionLabel = currentlyAdmin
      ? t("admin.roles.removeAdmin")
      : t("admin.roles.makeAdmin");
    const confirmed = await showConfirm({
      title: actionLabel,
      description: t("admin.roles.roleConfirm", {
        name: displayNameOf(user),
        role: currentlyAdmin ? t("admin.roles.member") : t("admin.roles.admin"),
      }),
      actions: [
        {
          id: "confirm",
          label: actionLabel,
          role: currentlyAdmin ? "destructive" : "default",
        },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (confirmed.action !== "confirm") return;
    pending.set(true);
    actionError.set(null);
    const result = await session.setWorkspaceAdmin(user.id, !currentlyAdmin);
    if (!alive) return;
    pending.set(false);
    if (!result.ok) {
      actionError.set(
        result.status === 409
          ? t("admin.roles.lastAdmin")
          : t("admin.roles.writeError"),
      );
      return;
    }
    admins.update((list) =>
      currentlyAdmin
        ? list.filter((id) => id !== user.id)
        : list.includes(user.id)
          ? list
          : [...list, user.id],
    );
  };
  return (
    <Scroll style={{ maxHeight: sheetScrollMaxHeight(470) }} contentClass="gap-3 pb-2">
      <Text class="text-sm text-muted-foreground">
        {t("admin.roles.description")}
      </Text>
      <TextField
        testID="admin-roles-search"
        value={query()}
        placeholder={t("admin.roles.findMember")}
        accessibilityLabel={t("admin.roles.findMember")}
        onChange={(event) => query.set(event.value)}
      />
      <If when={loading()}>
        <Text testID="admin-roles-loading" class="text-sm text-muted-foreground">
          {t("admin.roles.loading")}
        </Text>
      </If>
      <If when={loadFailed()}>
        <View role="alert" class="gap-2">
          <Text testID="admin-roles-load-error" class="text-sm text-destructive">
            {t("admin.roles.loadError")}
          </Text>
          <UiButton
            variant="secondary"
            size="sm"
            class="self-start"
            testID="admin-roles-retry"
            onPress={() => void load()}
          >
            <Text class="text-xs font-medium text-secondary-foreground">
              {t("common.retry")}
            </Text>
          </UiButton>
        </View>
      </If>
      <If when={actionError() !== null}>
        <View role="alert">
          <Text testID="admin-roles-error" class="text-sm text-destructive">
            {actionError() ?? ""}
          </Text>
        </View>
      </If>
      <If when={!loading() && !loadFailed() && members().length === 0}>
        <Text class="text-sm text-muted-foreground">{t("admin.roles.noMembers")}</Text>
      </If>
      <View class="gap-2">
        <Each of={members()} key={(user) => user.id}>
          {(user) => (
            <View
              testID={`admin-role-row-${user().id}`}
              class="flex-row flex-wrap items-center gap-2 rounded-xl border border-border p-3"
            >
              <Avatar
                class="size-8 rounded-full"
                name={displayNameOf(user())}
                src={user().avatar_url ? session.resolveUrl(user().avatar_url!) : null}
                fallbackClass="items-center justify-center rounded-full bg-secondary text-xs font-semibold text-secondary-foreground"
              />
              <View class="min-w-0 flex-1 gap-0.5">
                <View class="flex-row flex-wrap items-center gap-1.5">
                  <Text class="text-sm font-medium text-foreground">
                    {displayNameOf(user())}
                  </Text>
                  <If when={user().id === session.me()?.id}>
                    <Text class="text-xs text-muted-foreground">
                      {t("admin.roles.you")}
                    </Text>
                  </If>
                  <If when={admins().includes(user().id)}>
                    <Text
                      testID={`admin-role-badge-${user().id}`}
                      class="rounded-md bg-secondary px-1.5 py-0.5 text-xs font-medium text-secondary-foreground"
                    >
                      {t("admin.roles.admin")}
                    </Text>
                  </If>
                </View>
                <Text class="text-xs text-muted-foreground">@{user().user_name}</Text>
              </View>
              <UiButton
                variant="outline"
                size="sm"
                testID={`admin-role-action-${user().id}`}
                disabled={
                  loading() ||
                  loadFailed() ||
                  pending() ||
                  protectedIds().includes(user().id) ||
                  isLastAdmin(user().id)
                }
                accessibilityLabel={
                  admins().includes(user().id)
                    ? t("admin.roles.removeAdmin")
                    : t("admin.roles.makeAdmin")
                }
                onPress={() =>
                  void promptRole(user(), admins().includes(user().id))
                }
              >
                <Text class="text-xs font-medium text-foreground">
                  {admins().includes(user().id)
                    ? t("admin.roles.removeAdmin")
                    : t("admin.roles.makeAdmin")}
                </Text>
              </UiButton>
            </View>
          )}
        </Each>
      </View>
    </Scroll>
  );
}

export function AdminDefaultChannelsPanel(props: { session: Session }) {
  const session = props.session;
  const settings = signal<{
    channel_ids: string[];
    channels: { id: string; channel_name: string }[];
  } | null>(null);
  const selected = signal<string[]>([]);
  const loading = signal(true);
  const loadError = signal(false);
  const writeError = signal(false);
  const pending = signal(false);
  const saved = signal(false);
  const refreshed = signal(false);
  let alive = true;
  effect(() => () => {
    alive = false;
  });
  const load = async (restore: string[] | null = null) => {
    loading.set(true);
    loadError.set(false);
    settings.set(null);
    const result = await session.getDefaultChannels();
    if (!alive) return;
    loading.set(false);
    if (!result.ok || !result.settings) {
      loadError.set(true);
      return;
    }
    const next = result.settings;
    settings.set(next);
    const ids = restore ?? next.channel_ids;
    selected.set(ids.filter((id) => next.channels.some((channel) => channel.id === id)));
  };
  let initialLoadStarted = false;
  effect(() => {
    if (initialLoadStarted) return;
    initialLoadStarted = true;
    void Promise.resolve().then(() => load());
  });
  const toggle = (channelId: string, checked: boolean) => {
    saved.set(false);
    selected.update((list) =>
      checked ? [...list, channelId] : list.filter((id) => id !== channelId),
    );
  };
  const save = async () => {
    if (pending()) return;
    refreshed.set(false);
    if (selected().length > 100) {
      writeError.set(true);
      return;
    }
    pending.set(true);
    writeError.set(false);
    saved.set(false);
    const ids = selected();
    const result = await session.updateDefaultChannels(ids);
    if (!alive) return;
    pending.set(false);
    if (result.ok && result.settings) {
      settings.set(result.settings);
      selected.set(result.settings.channel_ids);
      saved.set(true);
      return;
    }
    if (
      result.status === 400 &&
      result.code === "default_channel_unavailable"
    ) {
      refreshed.set(true);
      await load(ids);
      return;
    }
    writeError.set(true);
  };
  return (
    <Scroll style={{ maxHeight: sheetScrollMaxHeight(470) }} contentClass="gap-3 pb-2">
      <Text class="text-sm text-muted-foreground">
        {t("admin.defaultChannels.description")}
      </Text>
      <Text class="text-xs text-muted-foreground">
        {t("admin.defaultChannels.limit")}
      </Text>
      <If when={refreshed() && settings() !== null}>
        <View role="alert">
          <Text testID="admin-defaults-refreshed" class="text-sm text-foreground">
            {t("admin.defaultChannels.refreshed")}
          </Text>
        </View>
      </If>
      <If when={loadError()}>
        <View role="alert" class="gap-2">
          <Text testID="admin-defaults-load-error" class="text-sm text-destructive">
            {t("admin.defaultChannels.loadError")}
          </Text>
          <UiButton
            variant="secondary"
            size="sm"
            class="self-start"
            testID="admin-defaults-retry"
            onPress={() => void load()}
          >
            <Text class="text-xs font-medium text-secondary-foreground">
              {t("common.retry")}
            </Text>
          </UiButton>
        </View>
      </If>
      <If when={writeError()}>
        <View role="alert">
          <Text testID="admin-defaults-error" class="text-sm text-destructive">
            {t("admin.defaultChannels.writeError")}
          </Text>
        </View>
      </If>
      <If when={loading() && settings() === null}>
        <Text testID="admin-defaults-loading" class="text-sm text-muted-foreground">
          {t("chat.loading")}
        </Text>
      </If>
      <If when={settings() !== null}>
        <View class="gap-2 rounded-xl border border-border p-3">
          <If when={(settings()?.channels.length ?? 0) === 0}>
            <Text class="text-sm text-muted-foreground">
              {t("admin.defaultChannels.empty")}
            </Text>
          </If>
          <Each
            of={settings()?.channels ?? []}
            key={(channel) => channel.id}
          >
            {(channel) => (
              <View class="flex-row items-center justify-between gap-3">
                <Text class="min-w-0 flex-1 text-sm text-foreground">
                  #{channel().channel_name}
                </Text>
                <UiSwitch
                  testID={`admin-default-channel-${channel().id}`}
                  accessibilityLabel={`#${channel().channel_name}`}
                  checked={selected().includes(channel().id)}
                  disabled={
                    pending() ||
                    (selected().length >= 100 && !selected().includes(channel().id))
                  }
                  onChange={(checked) => toggle(channel().id, checked)}
                />
              </View>
            )}
          </Each>
          <UiButton
            variant="primary"
            size="md"
            class="self-start"
            testID="admin-defaults-save"
            disabled={pending() || loading()}
            onPress={() => void save()}
          >
            <Text class="text-sm font-semibold text-primary-foreground">
              {t("admin.ltl.save")}
            </Text>
          </UiButton>
          <If when={saved()}>
            <Text testID="admin-defaults-saved" class="text-sm text-muted-foreground">
              {t("admin.defaultChannels.saved")}
            </Text>
          </If>
        </View>
      </If>
    </Scroll>
  );
}

export function AdminThemeTopicsPanel(props: { session: Session }) {
  const session = props.session;
  type DraftRow = ThemeTopic & { key: string };
  const topics = signal<ThemeTopic[] | null>(null);
  const draft = signal<DraftRow[] | null>(null);
  const loadError = signal(false);
  const saving = signal(false);
  const status = signal<"idle" | "saved" | "invalid" | "failed">("idle");
  let nextKey = 0;
  let alive = true;
  effect(() => () => {
    alive = false;
  });
  const rows = () =>
    draft() ??
    (topics() ?? []).map((topic) => ({
      ...topic,
      key: `prefix:${topic.prefix}`,
    }));
  const edit = (next: DraftRow[]) => {
    status.set("idle");
    draft.set(next);
  };
  const load = async () => {
    loadError.set(false);
    topics.set(null);
    draft.set(null);
    const result = await session.getThemeTopics();
    if (!alive) return;
    if (!result.ok || !result.topics) {
      loadError.set(true);
      return;
    }
    topics.set(result.topics);
  };
  let initialLoadStarted = false;
  effect(() => {
    if (initialLoadStarted) return;
    initialLoadStarted = true;
    void Promise.resolve().then(() => load());
  });
  const save = async () => {
    if (!draft() || saving()) return;
    const payload = rows().map(({ prefix, name }) => ({
      prefix,
      name: name.trim(),
    }));
    if (!validateThemeTopics(payload)) {
      status.set("invalid");
      return;
    }
    status.set("idle");
    saving.set(true);
    const result = await session.updateThemeTopics(payload);
    if (!alive) return;
    saving.set(false);
    if (result.ok && result.topics) {
      topics.set(result.topics);
      draft.set(null);
      status.set("saved");
      return;
    }
    status.set(result.status === 400 ? "invalid" : "failed");
  };
  return (
    <Scroll style={{ maxHeight: sheetScrollMaxHeight(470) }} contentClass="gap-3 pb-2">
      <Text class="text-sm text-muted-foreground">
        {t("admin.themeTopics.description")}
      </Text>
      <If when={topics() === null && !loadError()}>
        <Text testID="admin-topics-loading" class="text-sm text-muted-foreground">
          {t("chat.loading")}
        </Text>
      </If>
      <If when={loadError()}>
        <View role="alert" class="gap-2">
          <Text testID="admin-topics-load-error" class="text-sm text-destructive">
            {t("admin.themeTopics.loadError")}
          </Text>
          <UiButton
            variant="secondary"
            size="sm"
            class="self-start"
            testID="admin-topics-retry"
            onPress={() => void load()}
          >
            <Text class="text-xs font-medium text-secondary-foreground">
              {t("common.retry")}
            </Text>
          </UiButton>
        </View>
      </If>
      <If when={topics() !== null}>
        <View class="gap-3">
          <Each of={rows()} key={(row) => row.key}>
            {(row, index) => (
              <View
                testID={`admin-topic-row-${index()}`}
                class="gap-2 rounded-xl border border-border p-3"
              >
                <Text class="text-xs font-medium text-muted-foreground">
                  {t("admin.themeTopics.prefix")}
                </Text>
                <TextField
                  testID={`admin-topic-prefix-${index()}`}
                  accessibilityLabel={t("admin.themeTopics.prefix")}
                  value={row().prefix}
                  disabled={saving()}
                  onChange={(event) =>
                    edit(
                      rows().map((item) =>
                        item === row()
                          ? { ...item, prefix: event.value }
                          : item,
                      ),
                    )
                  }
                />
                <Text class="text-xs font-medium text-muted-foreground">
                  {t("admin.themeTopics.displayName")}
                </Text>
                <TextField
                  testID={`admin-topic-name-${index()}`}
                  accessibilityLabel={t("admin.themeTopics.displayName")}
                  value={row().name}
                  disabled={saving()}
                  onChange={(event) =>
                    edit(
                      rows().map((item) =>
                        item === row()
                          ? { ...item, name: event.value }
                          : item,
                      ),
                    )
                  }
                />
                <UiButton
                  variant="outline"
                  size="sm"
                  class="self-start"
                  testID={`admin-topic-remove-${index()}`}
                  disabled={saving()}
                  onPress={() =>
                    edit(rows().filter((item) => item !== row()))
                  }
                >
                  <Text class="text-xs font-medium text-foreground">
                    {t("admin.themeTopics.remove")}
                  </Text>
                </UiButton>
              </View>
            )}
          </Each>
          <View class="flex-row flex-wrap gap-2">
            <UiButton
              variant="outline"
              size="sm"
              testID="admin-topic-add"
              disabled={saving() || rows().length >= 100}
              onPress={() =>
                edit([
                  ...rows(),
                  { key: `new:${nextKey++}`, prefix: "", name: "" },
                ])
              }
            >
              <Text class="text-xs font-medium text-foreground">
                {t("admin.themeTopics.add")}
              </Text>
            </UiButton>
            <UiButton
              variant="primary"
              size="sm"
              testID="admin-topic-save"
              disabled={saving() || draft() === null}
              onPress={() => void save()}
            >
              <Text class="text-xs font-semibold text-primary-foreground">
                {saving() ? t("notes.saving") : t("admin.ltl.save")}
              </Text>
            </UiButton>
          </View>
          <If when={status() === "invalid"}>
            <View role="alert">
              <Text testID="admin-topics-invalid" class="text-sm text-destructive">
                {t("admin.themeTopics.invalid")}
              </Text>
            </View>
          </If>
          <If when={status() === "failed"}>
            <View role="alert">
              <Text testID="admin-topics-failed" class="text-sm text-destructive">
                {t("admin.themeTopics.writeError")}
              </Text>
            </View>
          </If>
          <If when={status() === "saved"}>
            <Text testID="admin-topics-saved" class="text-sm text-muted-foreground">
              {t("admin.themeTopics.saved")}
            </Text>
          </If>
        </View>
      </If>
    </Scroll>
  );
}

export function AdminLtlPanel(props: { session: Session }) {
  const session = props.session;
  const settings = signal<{ ltl_channel_pattern: string; can_manage: boolean } | null>(null);
  const pattern = signal("");
  const loading = signal(true);
  const pending = signal(false);
  const saved = signal(false);
  const error = signal<string | null>(null);
  let alive = true;
  effect(() => () => {
    alive = false;
  });
  const load = async () => {
    loading.set(true);
    error.set(null);
    const result = await session.getHomeSettings();
    if (!alive) return;
    loading.set(false);
    if (!result.ok || !result.settings) {
      error.set(t("admin.ltl.loadError"));
      return;
    }
    settings.set(result.settings);
    pattern.set(result.settings.ltl_channel_pattern);
    if (!result.settings.can_manage) {
      error.set(t("admin.ltl.forbidden"));
    }
  };
  let initialLoadStarted = false;
  effect(() => {
    if (initialLoadStarted) return;
    initialLoadStarted = true;
    void Promise.resolve().then(() => load());
  });
  const save = async () => {
    if (pending() || settings()?.can_manage !== true) return;
    const value = pattern();
    saved.set(false);
    if (Array.from(value).length > 200 || value.includes("\0")) {
      error.set(t("admin.ltl.invalid"));
      return;
    }
    pending.set(true);
    error.set(null);
    const result = await session.updateHomeSettings(value);
    if (!alive) return;
    pending.set(false);
    if (!result.ok) {
      error.set(
        result.status === 400
          ? t("admin.ltl.invalid")
          : result.status === 403
            ? t("admin.ltl.forbidden")
            : t("admin.ltl.writeError"),
      );
      return;
    }
    const current = settings();
    if (current) settings.set({ ...current, ltl_channel_pattern: value });
    saved.set(true);
  };
  return (
    <Scroll style={{ maxHeight: sheetScrollMaxHeight(470) }} contentClass="gap-3 pb-2">
      <Text class="text-sm text-muted-foreground">{t("admin.ltl.description")}</Text>
      <If when={loading() && settings() === null}>
        <Text testID="admin-ltl-loading" class="text-sm text-muted-foreground">
          {t("chat.loading")}
        </Text>
      </If>
      <If when={error() !== null}>
        <View role="alert" class="gap-2">
          <Text testID="admin-ltl-error" class="text-sm text-destructive">
            {error() ?? ""}
          </Text>
          <If when={settings() === null}>
            <UiButton
              variant="secondary"
              size="sm"
              class="self-start"
              testID="admin-ltl-retry"
              onPress={() => void load()}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {t("common.retry")}
              </Text>
            </UiButton>
          </If>
        </View>
      </If>
      <If when={settings()?.can_manage === true}>
        <View class="gap-2">
          <Text class="text-xs text-muted-foreground">{t("admin.ltl.hint")}</Text>
          <TextField
            testID="admin-ltl-input"
            accessibilityLabel={t("admin.ltl.inputLabel")}
            value={pattern()}
            placeholder="^public-.*$"
            maxLength={200}
            disabled={pending()}
            onChange={(event) => {
              pattern.set(event.value);
              saved.set(false);
              error.set(null);
            }}
          />
          <View class="flex-row flex-wrap gap-2">
            <UiButton
              variant="primary"
              size="md"
              testID="admin-ltl-save"
              disabled={pending()}
              onPress={() => void save()}
            >
              <Text class="text-sm font-semibold text-primary-foreground">
                {pending() ? t("notes.saving") : t("admin.ltl.save")}
              </Text>
            </UiButton>
            <UiButton
              variant="secondary"
              size="md"
              testID="admin-ltl-reset"
              disabled={pending()}
              onPress={() => {
                pattern.set(settings()?.ltl_channel_pattern ?? "");
                saved.set(false);
                error.set(null);
              }}
            >
              <Text class="text-sm font-medium text-secondary-foreground">
                {t("common.cancel")}
              </Text>
            </UiButton>
          </View>
          <If when={saved()}>
            <Text testID="admin-ltl-saved" class="text-sm text-muted-foreground">
              {t("admin.ltl.saved")}
            </Text>
          </If>
        </View>
      </If>
    </Scroll>
  );
}

export function AdminAppPostingPanel(props: {
  session: Session;
  onOpenApps?: () => void;
}) {
  const session = props.session;
  const settings = signal<{ unjoined_posts_enabled: boolean } | null>(null);
  const loading = signal(true);
  const pending = signal(false);
  const saved = signal(false);
  const error = signal<string | null>(null);
  let alive = true;
  effect(() => () => {
    alive = false;
  });
  const load = async () => {
    loading.set(true);
    error.set(null);
    const result = await session.getAppPostingSettings();
    if (!alive) return;
    loading.set(false);
    if (!result.ok || !result.settings) {
      error.set(t("admin.appPosting.loadError"));
      return;
    }
    settings.set(result.settings);
  };
  let initialLoadStarted = false;
  effect(() => {
    if (initialLoadStarted) return;
    initialLoadStarted = true;
    void Promise.resolve().then(() => load());
  });
  const update = async (enabled: boolean) => {
    if (pending() || !settings()) return;
    pending.set(true);
    saved.set(false);
    error.set(null);
    const result = await session.updateAppPostingSettings(enabled);
    if (!alive) return;
    pending.set(false);
    if (!result.ok || !result.settings) {
      error.set(t("admin.appPosting.writeError"));
      return;
    }
    settings.set(result.settings);
    saved.set(true);
  };
  return (
    <Scroll style={{ maxHeight: sheetScrollMaxHeight(470) }} contentClass="gap-3 pb-2">
      <Text class="text-sm text-muted-foreground">
        {t("admin.appPosting.description")}
      </Text>
      <If when={loading() && settings() === null}>
        <Text testID="admin-app-posting-loading" class="text-sm text-muted-foreground">
          {t("chat.loading")}
        </Text>
      </If>
      <If when={error() !== null}>
        <View role="alert" class="gap-2">
          <Text testID="admin-app-posting-error" class="text-sm text-destructive">
            {error() ?? ""}
          </Text>
          <If when={settings() === null}>
            <UiButton
              variant="secondary"
              size="sm"
              class="self-start"
              testID="admin-app-posting-retry"
              onPress={() => void load()}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {t("common.retry")}
              </Text>
            </UiButton>
          </If>
        </View>
      </If>
      <If when={settings() !== null}>
        <View class="gap-2 rounded-xl border border-border p-3">
          <View class="flex-row items-center justify-between gap-3">
            <Text class="min-w-0 flex-1 text-sm text-foreground">
              {t("admin.appPosting.toggle")}
            </Text>
            <UiSwitch
              testID="admin-app-posting-toggle"
              accessibilityLabel={t("admin.appPosting.toggle")}
              checked={settings()?.unjoined_posts_enabled === true}
              disabled={pending()}
              onChange={(checked) => void update(checked)}
            />
          </View>
        </View>
      </If>
      <If when={saved()}>
        <Text testID="admin-app-posting-saved" class="text-sm text-muted-foreground">
          {t("admin.appPosting.saved")}
        </Text>
      </If>
      <If when={props.onOpenApps !== undefined}>
        <UiButton
          variant="secondary"
          size="sm"
          class="self-start"
          testID="admin-app-posting-open-apps"
          onPress={() => props.onOpenApps?.()}
        >
          <Text class="text-xs font-medium text-secondary-foreground">
            {t("admin.appPosting.openApps")}
          </Text>
        </UiButton>
      </If>
    </Scroll>
  );
}

export function AdminIntegrationStatusPanel(props: { session: Session }) {
  const session = props.session;
  const integrations = signal<
    {
      id: string;
      name: string;
      enabled: boolean;
      configured: boolean;
      worker_mode: "embedded" | "dedicated" | "off";
      queue: { due: number; capped: boolean } | null;
    }[]
  >([]);
  const loaded = signal(false);
  const loadError = signal(false);
  let alive = true;
  effect(() => () => {
    alive = false;
  });
  const load = async () => {
    loadError.set(false);
    loaded.set(false);
    integrations.set([]);
    const result = await session.fetchIntegrationStatuses();
    if (!alive) return;
    if (!result.ok || !result.integrations) {
      loadError.set(true);
      return;
    }
    integrations.set(result.integrations);
    loaded.set(true);
  };
  let initialLoadStarted = false;
  effect(() => {
    if (initialLoadStarted) return;
    initialLoadStarted = true;
    void Promise.resolve().then(() => load());
  });
  const queueText = (queue: { due: number; capped: boolean } | null) => {
    if (queue === null) return t("admin.integrationStatus.queueUnavailable");
    if (queue.capped) {
      return t("admin.integrationStatus.queueMore", { limit: queue.due });
    }
    return String(queue.due);
  };
  return (
    <Scroll style={{ maxHeight: sheetScrollMaxHeight(470) }} contentClass="gap-3 pb-2">
      <Text class="text-sm text-muted-foreground">
        {t("admin.integrationStatus.description")}
      </Text>
      <If when={!loaded() && !loadError()}>
        <Text testID="admin-integrations-loading" class="text-sm text-muted-foreground">
          {t("chat.loading")}
        </Text>
      </If>
      <If when={loadError()}>
        <View role="alert" class="gap-2">
          <Text testID="admin-integrations-error" class="text-sm text-destructive">
            {t("admin.integrationStatus.loadError")}
          </Text>
          <UiButton
            variant="secondary"
            size="sm"
            class="self-start"
            testID="admin-integrations-retry"
            onPress={() => void load()}
          >
            <Text class="text-xs font-medium text-secondary-foreground">
              {t("common.retry")}
            </Text>
          </UiButton>
        </View>
      </If>
      <If when={loaded() && integrations().length === 0}>
        <Text testID="admin-integrations-empty" class="text-sm text-muted-foreground">
          {t("admin.integrationStatus.empty")}
        </Text>
      </If>
      <Each of={integrations()} key={(integration) => integration.id}>
        {(integration) => (
          <View
            testID={`admin-integration-${integration().id}`}
            class="gap-2 rounded-xl border border-border p-3"
          >
            <Text class="text-sm font-semibold text-foreground">
              {integration().name}
            </Text>
            <If when={integration().id === "slack"}>
              <Text class="text-xs text-muted-foreground">
                {t("admin.integrationStatus.slackQueueDescription")}
              </Text>
            </If>
            <View class="flex-row justify-between gap-2">
              <Text class="text-xs text-muted-foreground">
                {t("admin.integrationStatus.service")}
              </Text>
              <Text class="text-xs text-foreground">
                {t(
                  integration().enabled
                    ? "admin.integrationStatus.enabled"
                    : "admin.integrationStatus.disabled",
                )}
              </Text>
            </View>
            <View class="flex-row justify-between gap-2">
              <Text class="text-xs text-muted-foreground">
                {t(
                  integration().id === "slack"
                    ? "admin.integrationStatus.oauth"
                    : "admin.integrationStatus.configuration",
                )}
              </Text>
              <Text class="text-xs text-foreground">
                {t(
                  integration().configured
                    ? "admin.integrationStatus.configured"
                    : "admin.integrationStatus.unconfigured",
                )}
              </Text>
            </View>
            <View class="flex-row justify-between gap-2">
              <Text class="text-xs text-muted-foreground">
                {t("admin.integrationStatus.worker")}
              </Text>
              <Text class="text-xs text-foreground">
                {t(`admin.integrationStatus.${integration().worker_mode}`)}
              </Text>
            </View>
            <View class="flex-row justify-between gap-2">
              <Text class="text-xs text-muted-foreground">
                {t("admin.integrationStatus.queueDue")}
              </Text>
              <Text class="text-xs text-foreground">
                {queueText(integration().queue)}
              </Text>
            </View>
          </View>
        )}
      </Each>
    </Scroll>
  );
}
