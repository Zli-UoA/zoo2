import { effect, signal, Text, View, Clipboard } from "nsh";
import { UiButton } from "../ui/controls";
import { showConfirm } from "../ui/confirm";
import { t } from "nsh/i18n";
import { type Session } from "../src/session";
import { appCredentialState, type AppCredential, type AppDelivery, type AppDetail } from "../src/apps";
import { appActionFailureText, formatAppTime } from "./AppsPanel";

export function AppCredentialsPanel(props: {
  session: Session;
  appId: string;
  detail: () => AppDetail;
}) {
  const session = props.session;
  const credentials = signal<AppCredential[] | null>(null);
  const loading = signal(true);
  const loadError = signal(false);
  const busy = signal(false);
  const actionError = signal<string | null>(null);
  const token = signal<string | null>(null);
  const tokenCopied = signal(false);
  const secret = signal<string | null>(null);
  const secretCopied = signal(false);
  let alive = true;
  let loadSeq = 0;
  effect(() => () => {
    alive = false;
  });
  const load = async () => {
    loading.set(true);
    loadError.set(false);
    const seq = ++loadSeq;
    const result = await session.listAppCredentials(props.appId);
    if (!alive || seq !== loadSeq) return;
    loading.set(false);
    if (!result.ok || !result.credentials) {
      loadError.set(true);
      return;
    }
    credentials.set(result.credentials);
  };
  let initialLoadStarted = false;
  effect(() => {
    if (initialLoadStarted) return;
    initialLoadStarted = true;
    void Promise.resolve().then(() => load());
  });
  const installed = () =>
    props.detail().status === "installed" &&
    props.detail().installation?.active === true;
  const http = () => props.detail().installation?.transport === "http";
  const issueToken = async () => {
    if (busy()) return;
    busy.set(true);
    actionError.set(null);
    tokenCopied.set(false);
    const result = await session.issueAppToken(props.appId);
    if (!alive) return;
    busy.set(false);
    if (!result.ok || !result.token) {
      actionError.set(
        appActionFailureText(result, t("admin.apps.credentials.error")),
      );
      return;
    }
    token.set(result.token);
    void load();
  };
  const copyToken = async () => {
    const value = token();
    if (!value) return;
    try {
      const result = await Clipboard.writeText(value);
      if (result !== "failed") tokenCopied.set(true);
    } catch {
      // Leave the token visible to copy manually.
    }
  };
  const copySecret = async () => {
    const value = secret();
    if (!value) return;
    try {
      const result = await Clipboard.writeText(value);
      if (result !== "failed") secretCopied.set(true);
    } catch {
      // Leave the secret visible to copy manually.
    }
  };
  const showSecret = async () => {
    if (busy()) return;
    busy.set(true);
    actionError.set(null);
    secretCopied.set(false);
    const result = await session.fetchAppSigningSecret(props.appId);
    if (!alive) return;
    busy.set(false);
    if (!result.ok || !result.secret) {
      actionError.set(
        appActionFailureText(result, t("admin.apps.credentials.error")),
      );
      return;
    }
    secret.set(result.secret);
  };
  const rotateSecret = async () => {
    if (busy()) return;
    const confirmed = await showConfirm({
      title: t("admin.apps.credentials.rotateSecret"),
      description: t("admin.apps.credentials.rotateHelp"),
      actions: [
        {
          id: "confirm",
          label: t("admin.apps.credentials.rotateSecret"),
          role: "destructive",
        },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (confirmed.action !== "confirm") return;
    busy.set(true);
    actionError.set(null);
    secretCopied.set(false);
    const result = await session.rotateAppSigningSecret(props.appId);
    if (!alive) return;
    busy.set(false);
    if (!result.ok || !result.secret) {
      actionError.set(
        appActionFailureText(result, t("admin.apps.credentials.error")),
      );
      return;
    }
    secret.set(result.secret);
  };
  const revokeCredential = async (credentialId: string) => {
    if (busy()) return;
    busy.set(true);
    actionError.set(null);
    const result = await session.revokeAppCredential(
      props.appId,
      credentialId,
    );
    if (!alive) return;
    busy.set(false);
    if (!result.ok) {
      actionError.set(
        appActionFailureText(result, t("admin.apps.credentials.error")),
      );
      return;
    }
    await load();
  };
  const credentialStateText = (record: AppCredential) => {
    const state = appCredentialState(record);
    if (state === "refreshable") {
      return t("admin.apps.credentials.state.refreshable", {
        time: formatAppTime(record.refresh_expires_at),
      });
    }
    const base = t(`admin.apps.credentials.state.${state}`);
    return state === "active" && record.expires_at
      ? `${base} · ${t("admin.apps.credentials.expires", {
          time: formatAppTime(record.expires_at),
        })}`
      : base;
  };
  return (
    <View testID="app-credentials" class="gap-3">
      <View class="gap-2 rounded-xl border border-border p-3">
        <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {t("admin.apps.credentials.botToken")}
        </Text>
        <Text class="text-xs text-muted-foreground">
          {t("admin.apps.credentials.botTokenHelp")}
        </Text>
        <If when={installed() && !props.detail().manifest.notification_only}>
          <UiButton
            variant="secondary"
            size="md"
            class="self-start"
            testID="app-issue-token"
            disabled={busy()}
            onPress={() => void issueToken()}
          >
            <Text class="text-xs font-medium text-secondary-foreground">
              {t("admin.apps.credentials.issueToken")}
            </Text>
          </UiButton>
        </If>
        <If when={!(installed() && !props.detail().manifest.notification_only)}>
          <Text class="text-sm text-muted-foreground">
            {t("admin.apps.credentials.needsInstall")}
          </Text>
        </If>
        <If when={token() !== null}>
          <View class="gap-2 rounded-xl bg-secondary p-3">
            <Text class="text-xs text-destructive">
              {t("admin.apps.credentials.tokenOnce")}
            </Text>
            <Text
              testID="app-token-value"
              class="text-xs text-foreground"
              style={{ fontFamily: "monospace", lineHeight: 18 }}
            >
              {token() ?? ""}
            </Text>
            <UiButton
              variant="secondary"
              size="sm"
              class="self-start"
              testID="app-token-copy"
              onPress={() => void copyToken()}
            >
              <Text class="text-xs font-medium text-foreground">
                {tokenCopied()
                  ? t("admin.apps.credentials.copied")
                  : t("admin.apps.credentials.copy")}
              </Text>
            </UiButton>
          </View>
        </If>
      </View>
      <View testID="app-signing-secret" class="gap-2 rounded-xl border border-border p-3">
        <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {t("admin.apps.credentials.signingSecret")}
        </Text>
        <Text class="text-xs text-muted-foreground">
          {t("admin.apps.credentials.signingSecretHelp")}
        </Text>
        <If when={installed() && http()}>
          <View class="flex-row flex-wrap gap-2">
            <UiButton
              variant="secondary"
              size="md"
              testID="app-show-secret"
              disabled={busy()}
              onPress={() => void showSecret()}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {t("admin.apps.credentials.showSecret")}
              </Text>
            </UiButton>
            <UiButton
              variant="secondary"
              size="md"
              testID="app-rotate-secret"
              disabled={busy()}
              onPress={() => void rotateSecret()}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {t("admin.apps.credentials.rotateSecret")}
              </Text>
            </UiButton>
          </View>
          <Text class="text-xs text-muted-foreground">
            {t("admin.apps.credentials.secretAudited")}
          </Text>
          <If when={secret() !== null}>
            <View class="gap-2 rounded-xl bg-secondary p-3">
              <Text
                testID="app-secret-value"
                class="text-xs text-foreground"
                style={{ fontFamily: "monospace", lineHeight: 18 }}
              >
                {secret() ?? ""}
              </Text>
              <UiButton
                variant="secondary"
                size="sm"
                class="self-start"
                testID="app-secret-copy"
                onPress={() => void copySecret()}
              >
                <Text class="text-xs font-medium text-foreground">
                  {secretCopied()
                    ? t("admin.apps.credentials.copied")
                    : t("admin.apps.credentials.copy")}
                </Text>
              </UiButton>
            </View>
          </If>
        </If>
        <If when={!(installed() && http())}>
          <Text class="text-sm text-muted-foreground">
            {t("admin.apps.credentials.secretHttpOnly")}
          </Text>
        </If>
      </View>
      <If when={actionError() !== null}>
        <View role="alert">
          <Text testID="app-credentials-error" class="text-sm text-destructive">
            {actionError() ?? ""}
          </Text>
        </View>
      </If>
      <View testID="app-credential-list" class="gap-2 rounded-xl border border-border p-3">
        <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {t("admin.apps.credentials.issued")}
        </Text>
        <If when={loading() && credentials() === null}>
          <Text class="text-sm text-muted-foreground">{t("chat.loading")}</Text>
        </If>
        <If when={loadError()}>
          <View role="alert" class="gap-2">
            <Text testID="app-credentials-load-error" class="text-sm text-destructive">
              {t("admin.apps.credentials.loadError")}
            </Text>
            <UiButton
              variant="secondary"
              size="sm"
              class="self-start"
              testID="app-credentials-retry"
              onPress={() => void load()}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {t("common.retry")}
              </Text>
            </UiButton>
          </View>
        </If>
        <If when={credentials() !== null && credentials()!.length === 0}>
          <Text class="text-sm text-muted-foreground">
            {t("admin.apps.credentials.none")}
          </Text>
        </If>
        <Each of={credentials() ?? []} key={(credential) => credential.id}>
          {(credential) => (
            <View
              testID={`app-credential-${credential().id}`}
              class="flex-row flex-wrap items-center gap-2 rounded-xl border border-border p-2"
            >
              <View class="min-w-0 flex-1 gap-0.5">
                <Text
                  class="text-xs font-medium text-foreground"
                  style={{ fontFamily: "monospace" }}
                >
                  {credential().id.slice(0, 8)}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {credential().user_id
                    ? t("admin.apps.credentials.userToken")
                    : t("admin.apps.credentials.botType")}{" "}
                  · {credential().scopes.join(", ")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {credentialStateText(credential())}
                </Text>
              </View>
              <If
                when={
                  appCredentialState(credential()) === "active" ||
                  appCredentialState(credential()) === "refreshable"
                }
              >
                <UiButton
                  variant="outline"
                  size="sm"
                  testID={`app-credential-revoke-${credential().id}`}
                  disabled={busy()}
                  onPress={() => void revokeCredential(credential().id)}
                >
                  <Text class="text-xs font-medium text-foreground">
                    {t("admin.apps.credentials.revoke")}
                  </Text>
                </UiButton>
              </If>
            </View>
          )}
        </Each>
      </View>
    </View>
  );
}

export function AppDeliveriesPanel(props: { session: Session; appId: string }) {
  const session = props.session;
  const deliveries = signal<AppDelivery[] | null>(null);
  const loading = signal(true);
  const loadError = signal(false);
  const busy = signal(false);
  const actionError = signal<string | null>(null);
  let alive = true;
  let loadSeq = 0;
  effect(() => () => {
    alive = false;
  });
  const load = async () => {
    loading.set(true);
    loadError.set(false);
    const seq = ++loadSeq;
    const result = await session.listAppDeliveries(props.appId);
    if (!alive || seq !== loadSeq) return;
    loading.set(false);
    if (!result.ok || !result.deliveries) {
      loadError.set(true);
      return;
    }
    deliveries.set(result.deliveries);
  };
  let initialLoadStarted = false;
  effect(() => {
    if (initialLoadStarted) return;
    initialLoadStarted = true;
    void Promise.resolve().then(() => load());
  });
  const retry = async (deliveryId: string) => {
    if (busy()) return;
    busy.set(true);
    actionError.set(null);
    const result = await session.retryAppDelivery(props.appId, deliveryId);
    if (!alive) return;
    busy.set(false);
    if (!result.ok) {
      actionError.set(
        appActionFailureText(result, t("admin.apps.deliveries.error")),
      );
      return;
    }
    await load();
  };
  return (
    <View testID="app-deliveries" class="gap-3">
      <View class="flex-row items-start justify-between gap-2">
        <Text class="min-w-0 flex-1 text-sm text-muted-foreground">
          {t("admin.apps.deliveries.help")}
        </Text>
        <UiButton
          variant="secondary"
          size="sm"
          testID="app-deliveries-refresh"
          disabled={loading()}
          onPress={() => void load()}
        >
          <Text class="text-xs font-medium text-secondary-foreground">
            {t("admin.apps.refresh")}
          </Text>
        </UiButton>
      </View>
      <If when={actionError() !== null}>
        <View role="alert">
          <Text testID="app-deliveries-error" class="text-sm text-destructive">
            {actionError() ?? ""}
          </Text>
        </View>
      </If>
      <If when={loading() && deliveries() === null}>
        <Text testID="app-deliveries-loading" class="text-sm text-muted-foreground">
          {t("chat.loading")}
        </Text>
      </If>
      <If when={loadError()}>
        <View role="alert" class="gap-2">
          <Text testID="app-deliveries-load-error" class="text-sm text-destructive">
            {t("admin.apps.deliveries.loadError")}
          </Text>
          <UiButton
            variant="secondary"
            size="sm"
            class="self-start"
            testID="app-deliveries-retry"
            onPress={() => void load()}
          >
            <Text class="text-xs font-medium text-secondary-foreground">
              {t("common.retry")}
            </Text>
          </UiButton>
        </View>
      </If>
      <If when={deliveries() !== null && deliveries()!.length === 0}>
        <Text testID="app-deliveries-empty" class="text-sm text-muted-foreground">
          {t("admin.apps.deliveries.none")}
        </Text>
      </If>
      <Each of={deliveries() ?? []} key={(delivery) => delivery.id}>
        {(delivery) => (
          <View
            testID={`app-delivery-${delivery().id}`}
            class="flex-row flex-wrap items-center gap-2 rounded-xl border border-border p-3"
          >
            <View class="min-w-0 flex-1 gap-0.5">
              <Text
                class="text-xs font-medium text-foreground"
                style={{ fontFamily: "monospace" }}
              >
                {delivery().type}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {formatAppTime(delivery().created_at)} ·{" "}
                {t("admin.apps.deliveries.attempts", {
                  count: delivery().attempts,
                })}{" "}
                ·{" "}
                {t(
                  delivery().acked_at
                    ? "admin.apps.deliveries.delivered"
                    : "admin.apps.deliveries.pending",
                )}
              </Text>
              <If
                when={
                  delivery().acked_at === null &&
                  delivery().last_error !== null
                }
              >
                <Text class="text-xs text-destructive">
                  {delivery().last_error ?? ""}
                </Text>
              </If>
            </View>
            <If when={delivery().acked_at === null}>
              <UiButton
                variant="outline"
                size="sm"
                testID={`app-delivery-retry-${delivery().id}`}
                disabled={busy()}
                onPress={() => void retry(delivery().id)}
              >
                <Text class="text-xs font-medium text-foreground">
                  {t("admin.apps.deliveries.retry")}
                </Text>
              </UiButton>
            </If>
          </View>
        )}
      </Each>
    </View>
  );
}
