import { effect, signal, Text, View, Clipboard } from "nsh";
import { TextField, UiButton } from "../ui/controls";
import { showConfirm } from "../ui/confirm";
import { t } from "nsh/i18n";
import { type Session } from "../src/session";
import { canManageWebhookChannel, webhookApps, type AppDetail, type AppSummary, type AppWebhook } from "../src/apps";
import { appActionFailureText } from "./AppsPanel";

export function AppWebhooksPanel(props: {
  session: Session;
  appId: string;
  detail: () => AppDetail;
  onChanged: () => void;
  onRefreshDetail: () => Promise<void>;
}) {
  const session = props.session;
  const data = signal<{ webhooks: AppWebhook[]; hidden_count: number } | null>(
    null,
  );
  const loading = signal(true);
  const loadError = signal(false);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const name = signal("Webhook");
  const channelId = signal("");
  const channelOpen = signal(false);
  const urlVisible = signal<Record<string, boolean>>({});
  const copyState = signal<{ id: string; ok: boolean } | null>(null);
  const appChoices = signal<AppSummary[] | null>(null);
  const appsLoading = signal(false);
  const postingOpen = signal<string | null>(null);
  let alive = true;
  let loadSeq = 0;
  effect(() => () => {
    alive = false;
  });
  const load = async () => {
    loading.set(true);
    loadError.set(false);
    const seq = ++loadSeq;
    const result = await session.listAppWebhooks(props.appId);
    if (!alive || seq !== loadSeq) return;
    loading.set(false);
    if (!result.ok || !result.webhooks) {
      loadError.set(true);
      return;
    }
    data.set(result.webhooks);
  };
  let initialLoadStarted = false;
  effect(() => {
    if (initialLoadStarted) return;
    initialLoadStarted = true;
    void Promise.resolve().then(() => load());
  });
  const readOnly = () => props.detail().system_key !== null;
  const installed = () => props.detail().status === "installed";
  const manageableChannels = () => {
    const me = session.me();
    const admin = me?.is_admin === true;
    return session
      .channels()
      .filter((channel) =>
        canManageWebhookChannel(channel, me?.id ?? null, admin),
      );
  };
  const selectedChannel = () =>
    manageableChannels().find((channel) => channel.id === channelId()) ?? null;
  const hookUrl = (hook: AppWebhook) => session.resolveUrl(hook.path);
  const toggleUrl = (id: string) => {
    urlVisible.update((map) => ({ ...map, [id]: !map[id] }));
    if (copyState()?.id === id) copyState.set(null);
  };
  const copyUrl = async (hook: AppWebhook) => {
    try {
      const result = await Clipboard.writeText(hookUrl(hook));
      if (!alive) return;
      copyState.set({ id: hook.id, ok: result !== "failed" });
    } catch {
      if (!alive) return;
      copyState.set({ id: hook.id, ok: false });
    }
  };
  const loadPostingApps = async () => {
    if (appsLoading() || appChoices() !== null) return;
    appsLoading.set(true);
    const result = await session.listApps();
    if (!alive) return;
    appsLoading.set(false);
    if (!result.ok || !result.apps) {
      error.set(appActionFailureText(result, t("admin.apps.webhooks.error")));
      return;
    }
    appChoices.set(webhookApps(result.apps));
  };
  const togglePosting = (hookId: string) => {
    if (postingOpen() === hookId) {
      postingOpen.set(null);
      return;
    }
    postingOpen.set(hookId);
    if (appChoices() === null) void loadPostingApps();
  };
  const createWebhook = async () => {
    const cleanName = name().trim();
    const targetChannel = channelId();
    if (
      busy() ||
      readOnly() ||
      cleanName === "" ||
      targetChannel === "" ||
      !installed()
    ) {
      return;
    }
    busy.set(true);
    error.set(null);
    const result = await session.createChannelWebhook(
      targetChannel,
      cleanName,
      props.appId,
    );
    if (!alive) return;
    busy.set(false);
    if (!result.ok) {
      error.set(appActionFailureText(result, t("admin.apps.webhooks.error")));
      return;
    }
    name.set("Webhook");
    channelOpen.set(false);
    await load();
    if (!alive) return;
    props.onChanged();
  };
  const rotateWebhook = async (hook: AppWebhook) => {
    if (busy() || readOnly()) return;
    const confirmed = await showConfirm({
      title: t("admin.apps.webhooks.rotate"),
      description: t("admin.apps.webhooks.rotateConfirm"),
      actions: [
        {
          id: "confirm",
          label: t("admin.apps.webhooks.confirm"),
          role: "destructive",
        },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (confirmed.action !== "confirm" || busy() || readOnly()) return;
    busy.set(true);
    error.set(null);
    const result = await session.rotateChannelWebhook(
      hook.channel_id,
      hook.id,
    );
    if (!alive) return;
    busy.set(false);
    if (!result.ok || !result.webhook) {
      error.set(appActionFailureText(result, t("admin.apps.webhooks.error")));
      return;
    }
    const updated = result.webhook;
    urlVisible.update((map) => ({ ...map, [hook.id]: false }));
    copyState.set(null);
    data.update((current) =>
      current
        ? {
            ...current,
            webhooks: current.webhooks.map((item) =>
              item.id === hook.id ? { ...item, ...updated } : item,
            ),
          }
        : current,
    );
  };
  const deleteWebhook = async (hook: AppWebhook) => {
    if (busy() || readOnly()) return;
    const confirmed = await showConfirm({
      title: t("admin.apps.webhooks.delete"),
      description: t("admin.apps.webhooks.deleteConfirm"),
      actions: [
        {
          id: "confirm",
          label: t("admin.apps.webhooks.confirm"),
          role: "destructive",
        },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (confirmed.action !== "confirm" || busy() || readOnly()) return;
    busy.set(true);
    error.set(null);
    const result = await session.deleteChannelWebhook(
      hook.channel_id,
      hook.id,
    );
    if (!alive) return;
    busy.set(false);
    if (!result.ok) {
      error.set(appActionFailureText(result, t("admin.apps.webhooks.error")));
      return;
    }
    data.update((current) =>
      current
        ? {
            ...current,
            webhooks: current.webhooks.filter((item) => item.id !== hook.id),
          }
        : current,
    );
    if (postingOpen() === hook.id) postingOpen.set(null);
    props.onChanged();
    await props.onRefreshDetail();
  };
  const associateApp = async (hook: AppWebhook, appId: string) => {
    if (busy() || readOnly()) return;
    busy.set(true);
    error.set(null);
    const result = await session.setChannelWebhookApp(
      hook.channel_id,
      hook.id,
      appId,
    );
    if (!alive) return;
    busy.set(false);
    if (!result.ok) {
      error.set(appActionFailureText(result, t("admin.apps.webhooks.error")));
      return;
    }
    postingOpen.set(null);
    await load();
    if (!alive) return;
    props.onChanged();
  };
  return (
    <View testID="app-webhooks" class="gap-3">
      <View testID="app-webhook-create" class="gap-2 rounded-xl border border-border p-3">
        <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {t("admin.apps.webhooks.create")}
        </Text>
        <Text class="text-xs text-muted-foreground">
          {t("admin.apps.webhooks.createHelp")}
        </Text>
        <Text class="text-xs text-muted-foreground">
          {t("admin.apps.webhooks.instructions")}
        </Text>
        <If when={installed()}>
          <If when={readOnly()}>
            <Text class="text-xs text-muted-foreground">
              {t("admin.apps.standard")}
            </Text>
          </If>
          <Text class="text-xs font-medium text-foreground">
            {t("admin.apps.webhooks.name")}
          </Text>
          <TextField
            testID="app-webhook-name"
            accessibilityLabel={t("admin.apps.webhooks.name")}
            value={name()}
            maxLength={80}
            disabled={busy() || readOnly()}
            onChange={(event) => name.set(event.value)}
          />
          <Text class="text-xs font-medium text-foreground">
            {t("admin.apps.webhooks.channel")}
          </Text>
          <UiButton
            variant="secondary"
            size="md"
            class="self-start"
            testID="app-webhook-channel-toggle"
            disabled={busy() || readOnly()}
            onPress={() => channelOpen.update((value) => !value)}
          >
            <Text class="text-xs font-medium text-secondary-foreground">
              {selectedChannel()
                ? `#${selectedChannel()!.channel_name}`
                : t("admin.apps.webhooks.chooseChannel")}
            </Text>
          </UiButton>
          <If when={channelOpen()}>
            <View testID="app-webhook-channel-options" class="flex-row flex-wrap gap-1.5">
              <Each of={manageableChannels()} key={(channel) => channel.id}>
                {(channel) => (
                  <UiButton
                    variant={
                      channelId() === channel().id ? "primary" : "secondary"
                    }
                    size="sm"
                    testID={`app-webhook-channel-option-${channel().id}`}
                    disabled={busy() || readOnly()}
                    onPress={() => {
                      channelId.set(channel().id);
                      channelOpen.set(false);
                    }}
                  >
                    <Text
                      class={
                        channelId() === channel().id
                          ? "text-xs font-semibold text-primary-foreground"
                          : "text-xs font-medium text-secondary-foreground"
                      }
                    >
                      {`#${channel().channel_name}`}
                    </Text>
                  </UiButton>
                )}
              </Each>
            </View>
          </If>
          <If when={manageableChannels().length === 0}>
            <Text testID="app-webhook-no-channels" class="text-xs text-muted-foreground">
              {t("admin.apps.webhooks.noChannels")}
            </Text>
          </If>
          <UiButton
            variant="primary"
            size="md"
            class="self-start"
            testID="app-webhook-create-submit"
            disabled={
              busy() ||
              readOnly() ||
              name().trim() === "" ||
              channelId() === ""
            }
            onPress={() => void createWebhook()}
          >
            <Text class="text-sm font-semibold text-primary-foreground">
              {t("admin.apps.webhooks.create")}
            </Text>
          </UiButton>
        </If>
        <If when={!installed()}>
          <Text testID="app-webhook-needs-install" class="text-sm text-muted-foreground">
            {t("admin.apps.credentials.needsInstall")}
          </Text>
        </If>
      </View>
      <View testID="app-webhook-list" class="gap-2 rounded-xl border border-border p-3">
        <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {t("admin.apps.webhooks.list")}
        </Text>
        <If when={loading() && data() === null}>
          <Text testID="app-webhooks-loading" class="text-sm text-muted-foreground">
            {t("chat.loading")}
          </Text>
        </If>
        <If when={loadError()}>
          <View role="alert" class="gap-2">
            <Text testID="app-webhooks-load-error" class="text-sm text-destructive">
              {t("admin.apps.webhooks.loadError")}
            </Text>
            <UiButton
              variant="secondary"
              size="sm"
              class="self-start"
              testID="app-webhooks-retry"
              onPress={() => void load()}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {t("common.retry")}
              </Text>
            </UiButton>
          </View>
        </If>
        <If when={error() !== null}>
          <View role="alert">
            <Text testID="app-webhooks-error" class="text-sm text-destructive">
              {error() ?? ""}
            </Text>
          </View>
        </If>
        <If when={data() !== null && data()!.webhooks.length === 0}>
          <Text testID="app-webhooks-empty" class="text-sm text-muted-foreground">
            {t("admin.apps.webhooks.empty")}
          </Text>
        </If>
        <Each of={data()?.webhooks ?? []} key={(hook) => hook.id}>
          {(hook) => (
            <View
              testID={`app-webhook-${hook().id}`}
              class="gap-2 rounded-xl border border-border p-3"
            >
              <Text class="text-sm font-semibold text-foreground">
                {hook().name}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {`#${hook().channel_name}`}
              </Text>
              <View class="gap-1">
                <UiButton
                  variant="secondary"
                  size="sm"
                  class="self-start"
                  testID={`app-webhook-posting-toggle-${hook().id}`}
                  disabled={busy() || readOnly()}
                  onPress={() => togglePosting(hook().id)}
                >
                  <Text class="text-xs font-medium text-secondary-foreground">
                    {t("admin.apps.webhooks.changePostingApp")}
                  </Text>
                </UiButton>
                <If when={postingOpen() === hook().id}>
                  <If when={appsLoading()}>
                    <Text class="text-xs text-muted-foreground">
                      {t("chat.loading")}
                    </Text>
                  </If>
                  <View
                    testID={`app-webhook-posting-options-${hook().id}`}
                    class="flex-row flex-wrap gap-1.5"
                  >
                    <Each of={appChoices() ?? []} key={(app) => app.id}>
                      {(app) => (
                        <UiButton
                          variant={
                            app().bot_user_id === hook().bot_user_id
                              ? "primary"
                              : "secondary"
                          }
                          size="sm"
                          testID={`app-webhook-posting-option-${hook().id}-${app().id}`}
                          disabled={busy() || readOnly()}
                          onPress={() => void associateApp(hook(), app().id)}
                        >
                          <Text
                            class={
                              app().bot_user_id === hook().bot_user_id
                                ? "text-xs font-semibold text-primary-foreground"
                                : "text-xs font-medium text-secondary-foreground"
                            }
                          >
                            {app().name}
                          </Text>
                        </UiButton>
                      )}
                    </Each>
                  </View>
                  <If when={appChoices() !== null && appChoices()!.length === 0}>
                    <Text class="text-xs text-muted-foreground">
                      {t("admin.apps.webhooks.choosePostingApp")}
                    </Text>
                  </If>
                </If>
              </View>
              <View class="gap-1">
                <Text class="text-xs text-muted-foreground">
                  {t("admin.apps.webhooks.url")}
                </Text>
                <Text
                  testID={`app-webhook-url-value-${hook().id}`}
                  class="text-xs text-foreground"
                  style={{ fontFamily: "monospace", lineHeight: 18 }}
                >
                  {urlVisible()[hook().id]
                    ? hookUrl(hook())
                    : "••••••••••••••••"}
                </Text>
                <View class="flex-row flex-wrap items-center gap-2">
                  <UiButton
                    variant="secondary"
                    size="sm"
                    testID={`app-webhook-url-toggle-${hook().id}`}
                    accessibilityLabel={
                      urlVisible()[hook().id]
                        ? t("admin.apps.webhooks.hideUrl")
                        : t("admin.apps.webhooks.showUrl")
                    }
                    onPress={() => toggleUrl(hook().id)}
                  >
                    <Text class="text-xs font-medium text-secondary-foreground">
                      {urlVisible()[hook().id]
                        ? t("admin.apps.webhooks.hideUrl")
                        : t("admin.apps.webhooks.showUrl")}
                    </Text>
                  </UiButton>
                  <UiButton
                    variant="outline"
                    size="sm"
                    testID={`app-webhook-url-copy-${hook().id}`}
                    accessibilityLabel={t("admin.apps.webhooks.copyLabel")}
                    onPress={() => void copyUrl(hook())}
                  >
                    <Text class="text-xs font-medium text-foreground">
                      {t("admin.apps.webhooks.copy")}
                    </Text>
                  </UiButton>
                </View>
                <If when={copyState()?.id === hook().id}>
                  <Text
                    testID={`app-webhook-copy-status-${hook().id}`}
                    class={
                      copyState()?.ok
                        ? "text-xs text-muted-foreground"
                        : "text-xs text-destructive"
                    }
                  >
                    {copyState()?.ok
                      ? t("admin.apps.webhooks.copied")
                      : t("admin.apps.webhooks.copyError")}
                  </Text>
                </If>
              </View>
              <View class="flex-row flex-wrap gap-2">
                <UiButton
                  variant="outline"
                  size="sm"
                  testID={`app-webhook-rotate-${hook().id}`}
                  disabled={busy() || readOnly()}
                  onPress={() => void rotateWebhook(hook())}
                >
                  <Text class="text-xs font-medium text-foreground">
                    {t("admin.apps.webhooks.rotate")}
                  </Text>
                </UiButton>
                <UiButton
                  variant="outline"
                  size="sm"
                  testID={`app-webhook-delete-${hook().id}`}
                  disabled={busy() || readOnly()}
                  onPress={() => void deleteWebhook(hook())}
                >
                  <Text class="text-xs font-medium text-destructive">
                    {t("admin.apps.webhooks.delete")}
                  </Text>
                </UiButton>
              </View>
            </View>
          )}
        </Each>
        <If when={data() !== null && data()!.hidden_count > 0}>
          <Text testID="app-webhook-hidden" class="text-xs text-muted-foreground">
            {t(
              data()!.hidden_count === 1
                ? "admin.apps.webhooks.hiddenOne"
                : "admin.apps.webhooks.hidden",
              { count: data()!.hidden_count },
            )}
          </Text>
        </If>
      </View>
    </View>
  );
}
