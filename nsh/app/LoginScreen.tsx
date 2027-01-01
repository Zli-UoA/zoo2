import { resource, signal, Text, View, Scroll, type Signal } from "nsh";
import { paneHeaderClass, SegmentedTabs, TextField, UiButton } from "../ui/controls";
import { hasBrowserRedirectAuth } from "../src/capabilities";
import { t } from "nsh/i18n";
import { type Session } from "../src/session";
import { noticeText, unreadNotificationsTotal } from "../notifications/notificationLogic";
import { NoticeBanner } from "./Notices";
import type { Pane } from "./prelude";

export function BootingScreen() {
  return (
    <View class="flex-1 items-center justify-center gap-4 p-6 bg-background">
      <View class="size-14 items-center justify-center rounded-2xl bg-primary">
        <Text class="text-2xl font-bold text-primary-foreground">Z</Text>
      </View>
      <Text class="text-lg font-semibold text-foreground">{t("app.name")}</Text>
      <Text class="text-sm text-muted-foreground">{t("login.beforeStarting")}</Text>
    </View>
  );
}

export function FailedScreen(props: { session: Session }) {
  return (
    <View class="flex-1 items-center justify-center p-6 bg-background">
      <View class="w-full max-w-sm gap-4 rounded-2xl border border-border bg-card p-5">
        <Text class="text-xl font-semibold text-card-foreground">{t("login.title")}</Text>
        <Text class="text-sm text-destructive">{noticeText(props.session)}</Text>
        <View class="flex-row gap-2">
          <UiButton
            variant="primary"
            size="lg"
            class="flex-1"
            onPress={() => props.session.retryStored()}
          >
            <Text class="font-semibold text-primary-foreground">{t("login.reconnect")}</Text>
          </UiButton>
          <UiButton
            variant="secondary"
            size="lg"
            class="flex-1"
            onPress={() => void props.session.logout()}
          >
            <Text class="font-semibold text-secondary-foreground">{t("common.logout")}</Text>
          </UiButton>
        </View>
      </View>
    </View>
  );
}

export function Field(props: {
  label: string;
  value: string;
  placeholder?: string;
  testID?: string;
  onChange: (value: string) => void;
}) {
  return (
    <View class="gap-1.5">
      <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
        {props.label}
      </Text>
      <TextField
        testID={props.testID}
        value={props.value}
        placeholder={props.placeholder}
        autoCapitalize="none"
        autoCorrect={false}
        onChange={(event) => props.onChange(event.value)}
      />
    </View>
  );
}

export function LoginScreen(props: { session: Session }) {
  const session = props.session;
  const showAdvanced = signal(false);

  const oidc = () => session.loginPrefs().oidc;
  const dev = () => session.loginPrefs().dev;
  const mode = () => session.loginPrefs().mode;
  const busy = () => session.loginBusy();

  return (
    <Scroll class="flex-1" contentClass="grow justify-center p-5">
      <View class="mx-auto w-full max-w-md gap-5">
        <View class="items-center gap-2">
          <View class="size-14 items-center justify-center rounded-2xl bg-primary">
            <Text class="text-2xl font-bold text-primary-foreground">Z</Text>
          </View>
          <Text class="text-2xl font-bold text-foreground">{t("login.title")}</Text>
          <Text class="text-center text-sm text-muted-foreground">{t("login.subtitle")}</Text>
        </View>

        <NoticeBanner session={session} />

        <SegmentedTabs
          value={mode()}
          disabled={busy()}
          onChange={(value) =>
            session.updatePrefs((prefs) => ({ ...prefs, mode: value }))
          }
          accessibilityLabel={t("login.title")}
          options={[
            { value: "oidc", label: t("login.oidcTab"), testID: "login-tab-oidc" },
            { value: "dev", label: t("login.devTab"), testID: "login-tab-dev" },
          ]}
        />

        <If when={mode() === "oidc"}>
          <View class="gap-3 rounded-2xl border border-border bg-card p-4">
            <Field
              label={t("login.serverUrl")}
              testID="oidc-server-url"
              value={oidc().apiBaseUrl}
              placeholder="https://zli.chat"
              onChange={(value) =>
                session.updatePrefs((prefs) => ({
                  ...prefs,
                  oidc: { ...prefs.oidc, apiBaseUrl: value },
                }))
              }
            />
            <UiButton
              variant="ghost"
              size="sm"
              class="self-start"
              onPress={() => showAdvanced.update((open) => !open)}
            >
              <Text class="text-sm font-medium text-primary">
                {showAdvanced() ? t("login.hideAdvanced") : t("login.advanced")}
              </Text>
            </UiButton>
            <If when={showAdvanced()}>
              <View class="gap-3">
                <Field
                  label={t("login.issuer")}
                  testID="oidc-issuer"
                  value={oidc().issuer}
                  onChange={(value) =>
                    session.updatePrefs((prefs) => ({
                      ...prefs,
                      oidc: { ...prefs.oidc, issuer: value },
                    }))
                  }
                />
                <Field
                  label={t("login.clientId")}
                  testID="oidc-client-id"
                  value={oidc().clientId}
                  onChange={(value) =>
                    session.updatePrefs((prefs) => ({
                      ...prefs,
                      oidc: { ...prefs.oidc, clientId: value },
                    }))
                  }
                />
                <Field
                  label={t("login.resource")}
                  testID="oidc-resource"
                  value={oidc().resource}
                  onChange={(value) =>
                    session.updatePrefs((prefs) => ({
                      ...prefs,
                      oidc: { ...prefs.oidc, resource: value },
                    }))
                  }
                />
                <Field
                  label={t("login.scope")}
                  testID="oidc-scope"
                  value={oidc().scope}
                  onChange={(value) =>
                    session.updatePrefs((prefs) => ({
                      ...prefs,
                      oidc: { ...prefs.oidc, scope: value },
                    }))
                  }
                />
                <Field
                  label={t("login.reauthRedirectUri")}
                  testID="oidc-reauth-redirect"
                  value={oidc().reauthRedirectUri ?? ""}
                  placeholder="works.zli.zoo.nsh://oauth/reauth"
                  onChange={(value) =>
                    session.updatePrefs((prefs) => ({
                      ...prefs,
                      oidc: { ...prefs.oidc, reauthRedirectUri: value },
                    }))
                  }
                />
              </View>
            </If>

            <If when={hasBrowserRedirectAuth && session.browserLoginUrl() !== null}>
              <View testID="oidc-browser-login" class="gap-3 rounded-xl bg-secondary p-3">
                <Text class="text-sm text-secondary-foreground">
                  {t("login.browserHint")}
                </Text>
                <UiButton
                  variant="primary"
                  size="md"
                  testID="oidc-open-browser"
                  onPress={() => void session.openOidcLoginPage()}
                >
                  <Text class="font-semibold text-primary-foreground">
                    {t("login.openBrowser")}
                  </Text>
                </UiButton>
                <Text class="text-sm text-muted-foreground">
                  {t("login.waitingForBrowser")}
                </Text>
                <UiButton
                  variant="ghost"
                  size="md"
                  testID="oidc-cancel-login"
                  onPress={() => session.cancelLogin()}
                >
                  <Text class="text-sm text-muted-foreground">{t("common.cancel")}</Text>
                </UiButton>
              </View>
            </If>

            <If when={session.deviceFlow() !== null}>
              {() => (
                <View testID="oidc-device-login" class="gap-3 rounded-xl bg-secondary p-3">
                  <Text class="text-sm text-secondary-foreground">
                    {t("login.deviceCodeHint")}
                  </Text>
                  <View class="items-center rounded-xl bg-card px-4 py-3">
                    <Text class="text-xs text-muted-foreground">{t("login.code")}</Text>
                    <Text class="text-2xl font-bold tracking-widest text-card-foreground">
                      {session.deviceFlow()!.userCode}
                    </Text>
                  </View>
                  <Text class="text-xs text-muted-foreground">
                    {session.deviceFlow()!.verificationUriComplete ??
                      session.deviceFlow()!.verificationUri}
                  </Text>
                  <UiButton
                    variant="primary"
                    size="md"
                    onPress={() => void session.openDeviceVerification()}
                  >
                    <Text class="font-semibold text-primary-foreground">
                      {t("login.openVerification")}
                    </Text>
                  </UiButton>
                  <Text class="text-sm text-muted-foreground">
                    {t("login.waitingForApproval")}
                  </Text>
                  <UiButton
                    variant="ghost"
                    size="md"
                    testID="oidc-cancel-device"
                    onPress={() => session.cancelLogin()}
                  >
                    <Text class="text-sm text-muted-foreground">{t("common.cancel")}</Text>
                  </UiButton>
                </View>
              )}
            </If>

            <If when={hasBrowserRedirectAuth}>
              <UiButton
                variant="primary"
                size="lg"
                testID="oidc-browser-sign-in"
                onPress={() => void session.beginOidcLogin(oidc())}
                disabled={busy()}
              >
                <Text class="font-semibold text-primary-foreground">
                  {busy() ? t("login.signingIn") : t("login.signInBrowser")}
                </Text>
              </UiButton>
            </If>
            <UiButton
              variant={hasBrowserRedirectAuth ? "secondary" : "primary"}
              size={hasBrowserRedirectAuth ? "md" : "lg"}
              testID="oidc-device-sign-in"
              onPress={() => void session.beginOidcDeviceLogin(oidc())}
              disabled={busy()}
            >
              <Text
                class={
                  hasBrowserRedirectAuth
                    ? "text-sm font-medium text-secondary-foreground"
                    : "font-semibold text-primary-foreground"
                }
              >
                {t("login.signInDevice")}
              </Text>
            </UiButton>
          </View>
        </If>

        <If when={mode() === "dev"}>
          <View class="gap-3 rounded-2xl border border-border bg-card p-4">
            <Field
              label={t("login.devServerUrl")}
              testID="dev-server-url"
              value={dev().apiBaseUrl}
              placeholder="http://localhost:8000"
              onChange={(value) =>
                session.updatePrefs((prefs) => ({
                  ...prefs,
                  dev: { ...prefs.dev, apiBaseUrl: value },
                }))
              }
            />
            <Field
              label={t("login.devUserId")}
              testID="dev-user-id"
              value={dev().devUserId}
              onChange={(value) =>
                session.updatePrefs((prefs) => ({
                  ...prefs,
                  dev: { ...prefs.dev, devUserId: value },
                }))
              }
            />
            <UiButton
              variant="primary"
              size="lg"
              onPress={() => void session.beginDevLogin(dev())}
            >
              <Text class="font-semibold text-primary-foreground">{t("login.signIn")}</Text>
            </UiButton>
          </View>
        </If>
      </View>
    </Scroll>
  );
}

export function TopBar(props: {
  session: Session;
  settingsOpen: Signal<boolean>;
  pane: Signal<Pane>;
  backVisible: () => boolean;
}) {
  const session = props.session;
  const unreadNotifications = () => unreadNotificationsTotal(session);
  const togglePane = (target: Pane) => {
    props.pane.update((pane) => (pane === target ? "channels" : target));
  };
  const goBack = () => {
    if (props.pane() !== "channels") {
      props.pane.set("channels");
    } else if (session.threadRootId()) {
      session.closeThread();
    } else {
      session.selectChannel(null);
    }
  };
  const navTextClass = (active: boolean) =>
    active
      ? "text-xs font-semibold text-primary-foreground"
      : "text-xs font-medium text-secondary-foreground";
  return (
    <View testID="topbar" class={`${paneHeaderClass} justify-between`}>
      <View class="min-w-0 flex-1 flex-row items-center gap-2">
        <If when={props.backVisible()}>
          <UiButton
            variant="ghost"
            size="icon"
            onPress={goBack}
            accessibilityLabel={t("chat.back")}
          >
            <Text class="text-2xl leading-none text-foreground">‹</Text>
          </UiButton>
        </If>
        <Text class="text-base font-semibold text-foreground line-clamp-1">
          {t("app.name")}
        </Text>
      </View>
      <View class="flex-row items-center gap-1.5">
        <UiButton
          variant={props.pane() === "home" ? "primary" : "secondary"}
          size="sm"
          onPress={() => togglePane("home")}
          accessibilityLabel={t("home.title")}
        >
          <Text class={navTextClass(props.pane() === "home")}>
            {t("home.short")}
          </Text>
        </UiButton>
        <UiButton
          variant={props.pane() === "search" ? "primary" : "secondary"}
          size="sm"
          onPress={() => togglePane("search")}
          accessibilityLabel={t("search.title")}
        >
          <Text class={navTextClass(props.pane() === "search")}>
            {t("search.short")}
          </Text>
        </UiButton>
        <UiButton
          variant={props.pane() === "notifications" ? "primary" : "secondary"}
          size="sm"
          onPress={() => togglePane("notifications")}
          accessibilityLabel={t("notifications.title")}
        >
          <View class="flex-row items-center gap-1">
            <Text class={navTextClass(props.pane() === "notifications")}>
              {t("notifications.short")}
            </Text>
            <If when={props.pane() !== "notifications" && unreadNotifications() > 0}>
              <View class="min-w-5 items-center justify-center rounded-full bg-destructive px-1.5 py-0.5">
                <Text class="text-[10px] font-semibold text-primary-foreground">
                  {unreadNotifications() > 99 ? "99+" : String(unreadNotifications())}
                </Text>
              </View>
            </If>
          </View>
        </UiButton>
        <UiButton
          variant="ghost"
          size="sm"
          onPress={() => props.settingsOpen.set(true)}
          accessibilityLabel={t("settings.title")}
        >
          <Text class="text-xs font-medium text-muted-foreground">
            {t("settings.title")}
          </Text>
        </UiButton>
      </View>
    </View>
  );
}

export function EmptyMessages(props: { session: Session }) {
  return (
    <View class="items-center justify-center gap-2 px-6 py-12">
      <Text class="text-sm text-muted-foreground">
        {props.session.messagesUpToDate() ? t("chat.emptyMessages") : t("chat.loadingMessages")}
      </Text>
    </View>
  );
}
