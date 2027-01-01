import { effect, signal, Text, View, Scroll, Clipboard, Storage, type Signal } from "nsh";
import { Sheet } from "nsh/base";
import type { E2eeKeySlot, RevocationScope } from "../src/e2ee";
import { CheckboxField, SegmentedTabs, SheetHeader, sheetPopupClass, sheetScrollMaxHeight, SwitchRow, TextField, UiButton, UiSwitch } from "../ui/controls";
import { showConfirm } from "../ui/confirm";
import { isWeb } from "../src/capabilities";
import { SipSettingsScreen } from "../sip/SipPanel";
import { availableLocales, setLocale, t } from "nsh/i18n";
import { type E2eeDevice, type Session } from "../src/session";
import { displayNameOf, formatTimestamp, type ApubProfile, type Row } from "../src/types";
import { AdminSettingsPanel } from "../admin/AdminPanels";
import { AuthzSteps } from "../app/Notices";
import { LOCALE_KEY, languageName } from "../app/prelude";
import { AppsSettingsScreen } from "../apps/AppsPanel";
import { EmojiSettingsPanel, NativePushSettings, WebPushSettings } from "./EmojiSettingsPanel";
import { NotificationKeywordsPanel } from "./NotificationKeywordsPanel";
import { EncryptionSettingsPanel } from "./EncryptionSettingsPanel";
import { UpdaterSettingsPanel } from "./UpdaterSettings";
import type { UpdaterController } from "../src/updater";

export function SettingsSheet(props: { session: Session; updater: UpdaterController; open: Signal<boolean> }) {
  const session = props.session;
  const selectedLocale = signal<string | null>(null);
  const view = signal<"main" | "keywords" | "emojis" | "admin" | "apps" | "sip">("main");
  const apubProfile = signal<ApubProfile | null>(null);
  const apubName = signal("");
  const apubSummary = signal("");
  const apubProfileLoading = signal(false);
  const apubProfileSaving = signal(false);
  const apubProfileSaved = signal(false);
  const apubProfileError = signal<string | null>(null);
  const revStarted = signal(false);
  const deviceNotificationBusy = signal(false);
  const deviceNotificationError = signal<string | null>(null);
  const signOut = async () => {
    if (
      session.e2eeRevocationStatus() !== null ||
      session.e2eeRevocationIntent() !== null ||
      revStarted()
    ) {
      const confirmed = await showConfirm({
        title: t("e2ee.revocation.logoutTitle"),
        description: t("e2ee.revocation.logoutDescription"),
        actions: [
          { id: "logout", label: t("e2ee.revocation.logoutConfirm"), role: "destructive" },
          { id: "cancel", label: t("common.cancel"), role: "cancel" },
        ],
      });
      if (confirmed.action !== "logout") return;
    }
    props.open.set(false);
    await session.logout();
  };
  effect(() => {
    void Storage.getItem(LOCALE_KEY).then((value) => {
      if (value) selectedLocale.set(value);
    });
  });
  const chooseLocale = (tag: string | null) => {
    setLocale(tag);
    selectedLocale.set(tag);
    if (tag) void Storage.setItem(LOCALE_KEY, tag);
    else void Storage.removeItem(LOCALE_KEY);
  };
  const apubNameError = () => {
    const value = apubName().trim();
    if (Array.from(value).length > 100) {
      return t("apub.profileEdit.displayNameTooLong");
    }
    if (/[\u0000-\u001F\u007F-\u009F]/.test(value)) {
      return t("apub.profileEdit.displayNameControl");
    }
    return null;
  };
  const apubSummaryError = () =>
    Array.from(apubSummary()).length > 1000 ? t("apub.profileEdit.bioTooLong") : null;
  const loadApubProfile = async () => {
    if (apubProfileLoading()) return;
    apubProfileLoading.set(true);
    apubProfileError.set(null);
    const result = await session.fetchApubProfile();
    apubProfileLoading.set(false);
    if (result.ok && result.profile) {
      apubProfile.set(result.profile);
      apubName.set(result.profile.display_name);
      apubSummary.set(result.profile.summary);
      apubProfileSaved.set(false);
    } else {
      apubProfileError.set(t("apub.profileEdit.loadError"));
    }
  };
  const saveApubProfile = async () => {
    if (apubProfileSaving()) return;
    if (apubNameError() !== null || apubSummaryError() !== null) return;
    apubProfileSaving.set(true);
    apubProfileError.set(null);
    apubProfileSaved.set(false);
    const result = await session.updateApubProfile(
      apubName().trim(),
      apubSummary(),
    );
    apubProfileSaving.set(false);
    if (!result.ok || !result.profile) {
      apubProfileError.set(result.error ?? t("apub.profileEdit.saveError"));
      return;
    }
    apubProfile.set(result.profile);
    apubName.set(result.profile.display_name);
    apubSummary.set(result.profile.summary);
    apubProfileSaved.set(true);
  };
  const resetApubProfile = () => {
    const current = apubProfile();
    if (!current) return;
    apubName.set(current.display_name);
    apubSummary.set(current.summary);
    apubProfileError.set(null);
    apubProfileSaved.set(false);
  };
  effect(() => {
    if (!props.open()) return;
    void Promise.resolve().then(() => {
      void loadApubProfile();
      void session.refreshNotificationPermission();
    });
  });
  const deviceNotificationsOn = () =>
    session.deviceNotificationsEnabled() &&
    session.notificationPermission() === "granted";
  const deviceNotificationsDescription = () => {
    const permission = session.notificationPermission();
    if (permission === "unavailable") return t("notifications.device.unavailable");
    if (permission === "denied") return t("notifications.device.blocked");
    if (permission === "default") return t("notifications.device.permissionNeeded");
    return session.deviceNotificationsEnabled()
      ? t("notifications.device.onDescription")
      : t("notifications.device.offDescription");
  };
  const toggleDeviceNotifications = async (enabled: boolean) => {
    if (deviceNotificationBusy()) return;
    deviceNotificationBusy.set(true);
    deviceNotificationError.set(null);
    const result = await session.setDeviceNotificationsEnabled(enabled);
    deviceNotificationBusy.set(false);
    if (!result.ok) {
      deviceNotificationError.set(
        result.error ?? t("notifications.device.error"),
      );
    }
  };
  return (
    <Sheet
      open={props.open()}
      onOpenChange={({ open }) => {
        if (!open && view() !== "main") {
          view.set("main");
          return;
        }
        if (!open) view.set("main");
        props.open.set(open);
      }}
      onClose={() => view.set("main")}
      accessibilityLabel={t("settings.title")}
      popupClass={sheetPopupClass}
      backdropClass="bg-black/30"
    >
      <If when={view() === "main"}>
        <Scroll style={{ maxHeight: sheetScrollMaxHeight(560) }} contentClass="gap-4">
        <SheetHeader
          title={t("settings.title")}
          onClose={() => props.open.set(false)}
          closeLabel={t("settings.close")}
          closeTestID="settings-close"
        />
        <View class="gap-1 rounded-xl bg-secondary p-3">
          <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t("settings.account")}
          </Text>
          <Text class="text-base font-semibold text-secondary-foreground">
            {session.me() ? displayNameOf(session.me()!) : ""}
          </Text>
          <Text class="text-sm text-muted-foreground">
            {session.me() ? `@${session.me()!.user_name}` : ""}
          </Text>
        </View>
        <View testID="apub-profile-settings" class="gap-2 rounded-xl border border-border p-3">
          <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t("apub.profileEdit.title")}
          </Text>
          <Text class="text-xs text-muted-foreground">
            {t("apub.profileEdit.description")}
          </Text>
          <If when={apubProfileLoading() && apubProfile() === null}>
            <Text testID="apub-profile-loading" class="text-sm text-muted-foreground">
              {t("apub.profileEdit.loading")}
            </Text>
          </If>
          <If
            when={
              apubProfile() === null &&
              !apubProfileLoading() &&
              apubProfileError() !== null
            }
          >
            <View class="gap-2">
              <Text testID="apub-profile-load-error" class="text-xs text-destructive">
                {apubProfileError() ?? ""}
              </Text>
              <UiButton
                variant="secondary"
                size="sm"
                class="self-start"
                testID="apub-profile-reload"
                onPress={() => void loadApubProfile()}
              >
                <Text class="text-xs font-medium text-secondary-foreground">
                  {t("common.retry")}
                </Text>
              </UiButton>
            </View>
          </If>
          <If when={apubProfile() !== null}>
            <View testID="apub-profile-form" class="gap-2">
              <Text class="text-xs font-medium text-foreground">
                {t("apub.profileEdit.displayName")}
              </Text>
              <TextField
                testID="apub-profile-display-name"
                value={apubName()}
                placeholder={apubProfile()?.default_display_name ?? ""}
                disabled={apubProfileSaving()}
                onChange={(event) => {
                  apubName.set(event.value);
                  apubProfileSaved.set(false);
                  apubProfileError.set(null);
                }}
              />
              <Text class="text-xs text-muted-foreground">
                {t("apub.profileEdit.displayNameHint")}
              </Text>
              <If when={apubNameError() !== null}>
                <Text
                  testID="apub-profile-display-name-error"
                  class="text-xs text-destructive"
                >
                  {apubNameError() ?? ""}
                </Text>
              </If>
              <Text class="text-xs font-medium text-foreground">
                {t("apub.profileEdit.bio")}
              </Text>
              <TextField
                testID="apub-profile-summary"
                value={apubSummary()}
                multiline
                disabled={apubProfileSaving()}
                onChange={(event) => {
                  apubSummary.set(event.value);
                  apubProfileSaved.set(false);
                  apubProfileError.set(null);
                }}
                style={{ minHeight: 96, maxHeight: 220 }}
              />
              <View class="flex-row flex-wrap items-center justify-between gap-2">
                <Text class="text-xs text-muted-foreground">
                  {t("apub.profileEdit.bioHint")}
                </Text>
                <If when={apubSummaryError() !== null}>
                  <Text
                    testID="apub-profile-summary-error"
                    class="text-xs text-destructive"
                  >
                    {apubSummaryError() ?? ""}
                  </Text>
                </If>
              </View>
              <If when={apubProfileError() !== null}>
                <Text testID="apub-profile-save-error" class="text-xs text-destructive">
                  {apubProfileError() ?? ""}
                </Text>
              </If>
              <View class="flex-row flex-wrap items-center gap-2">
                <UiButton
                  variant="primary"
                  size="md"
                  testID="apub-profile-save"
                  disabled={
                    apubProfileSaving() ||
                    apubNameError() !== null ||
                    apubSummaryError() !== null
                  }
                  onPress={() => void saveApubProfile()}
                >
                  <Text class="text-sm font-semibold text-primary-foreground">
                    {apubProfileSaving()
                      ? t("apub.profileEdit.saving")
                      : t("apub.profileEdit.save")}
                  </Text>
                </UiButton>
                <UiButton
                  variant="ghost"
                  size="md"
                  testID="apub-profile-cancel"
                  disabled={apubProfileSaving()}
                  onPress={resetApubProfile}
                >
                  <Text class="text-xs font-medium text-muted-foreground">
                    {t("common.cancel")}
                  </Text>
                </UiButton>
                <If when={apubProfileSaved()}>
                  <Text
                    testID="apub-profile-saved"
                    class="text-xs font-medium text-primary"
                  >
                    {t("apub.profileEdit.saved")}
                  </Text>
                </If>
              </View>
            </View>
          </If>
        </View>
        <View class="gap-1 rounded-xl border border-border p-3">
          <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t("settings.server")}
          </Text>
          <Text class="text-sm text-foreground">{session.auth()?.apiBaseUrl ?? ""}</Text>
          <Text class="text-xs text-muted-foreground">
            {session.auth()?.mode === "dev"
              ? t("settings.connectionDev")
              : t("settings.connection")}
          </Text>
        </View>
        <If when={props.updater.state().supported}>
          <UpdaterSettingsPanel session={session} updater={props.updater} />
        </If>
        <EncryptionSettingsPanel session={session} open={props.open} revStarted={revStarted} />
        <View class="gap-2 rounded-xl border border-border p-3">
          <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t("settings.language")}
          </Text>
          <SegmentedTabs
            value={selectedLocale() ?? ""}
            onChange={(value) => chooseLocale(value === "" ? null : value)}
            accessibilityLabel={t("settings.language")}
            options={[
              { value: "", label: t("settings.followSystem") },
              ...availableLocales().map((tag) => ({
                value: tag,
                label: languageName(tag),
              })),
            ]}
          />
        </View>
        <View class="gap-2 rounded-xl border border-border p-3">
          <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t("notifications.title")}
          </Text>
          <View
            testID="device-notifications-settings"
            class="gap-1.5 rounded-xl bg-secondary/50 p-3"
          >
            <View class="flex-row items-start justify-between gap-3">
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="text-sm font-medium text-foreground">
                  {t("notifications.device.title")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {deviceNotificationsDescription()}
                </Text>
              </View>
              <UiSwitch
                testID="device-notifications-toggle"
                checked={deviceNotificationsOn()}
                disabled={
                  session.notificationPermission() === "unavailable" ||
                  session.notificationPermission() === "denied" ||
                  deviceNotificationBusy()
                }
                onChange={(checked) => {
                  void toggleDeviceNotifications(checked);
                }}
                accessibilityLabel={t("notifications.device.title")}
              />
            </View>
            <If when={deviceNotificationError() !== null}>
              <Text
                testID="device-notifications-error"
                class="text-xs text-destructive"
              >
                {deviceNotificationError() ?? ""}
              </Text>
            </If>
          </View>
          <If when={isWeb}>
            <WebPushSettings session={session} active={() => props.open()} />
          </If>
          <If when={session.nativePushState().supported}>
            <NativePushSettings session={session} active={() => props.open()} />
          </If>
          <UiButton
            variant="secondary"
            size="md"
            class="justify-between gap-3"
            onPress={() => view.set("keywords")}
            testID="settings-keywords"
          >
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-sm font-medium text-secondary-foreground">
                {t("notifications.keywordsTitle")}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {t("notifications.keywordsShort")}
              </Text>
            </View>
            <Text class="text-sm text-muted-foreground">›</Text>
          </UiButton>
        </View>
        <View class="gap-2 rounded-xl border border-border p-3">
          <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t("call.settingsTitle")}
          </Text>
          <View
            testID="call-sounds-settings"
            class="gap-1.5 rounded-xl bg-secondary/50 p-3"
          >
            <View class="flex-row items-start justify-between gap-3">
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="text-sm font-medium text-foreground">
                  {t("call.soundsLabel")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("call.soundsDescription")}
                </Text>
              </View>
              <UiSwitch
                testID="call-sounds-toggle"
                checked={session.callSoundsEnabled()}
                onChange={(checked) => {
                  void session.setCallSoundsEnabled(checked);
                }}
                accessibilityLabel={t("call.soundsLabel")}
              />
            </View>
          </View>
        </View>
        <View class="gap-2 rounded-xl border border-border p-3">
          <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t("customEmoji.title")}
          </Text>
          <UiButton
            variant="secondary"
            size="md"
            class="justify-between gap-3"
            onPress={() => view.set("emojis")}
            testID="settings-emojis"
          >
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-sm font-medium text-secondary-foreground">
                {t("customEmoji.manageTitle")}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {t("customEmoji.manageShort")}
              </Text>
            </View>
            <Text class="text-sm text-muted-foreground">›</Text>
          </UiButton>
        </View>
        <View class="gap-2 rounded-xl border border-border p-3">
          <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t("settings.labs")}
          </Text>
          <SwitchRow
            testID="labs-translation"
            label={t("settings.translation")}
            description={t("settings.translationHint")}
            checked={session.translationEnabled()}
            onChange={(checked) => session.setTranslationEnabled(checked)}
          />
        </View>
        <View testID="settings-sip-section" class="gap-2 rounded-xl border border-border p-3">
          <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t("sip.title")}
          </Text>
          <UiButton
            variant="secondary"
            size="md"
            class="justify-between gap-3"
            testID="settings-sip"
            onPress={() => view.set("sip")}
          >
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-sm font-medium text-secondary-foreground">
                {t("sip.open")}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {t("sip.settingsShort")}
              </Text>
            </View>
            <Text class="text-sm text-muted-foreground">›</Text>
          </UiButton>
        </View>
        <View testID="settings-apps-section" class="gap-2 rounded-xl border border-border p-3">
          <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t("admin.apps.title")}
          </Text>
          <UiButton
            variant="secondary"
            size="md"
            class="justify-between gap-3"
            testID="settings-apps"
            onPress={() => view.set("apps")}
          >
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-sm font-medium text-secondary-foreground">
                {t("admin.apps.open")}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {t("admin.apps.openShort")}
              </Text>
            </View>
            <Text class="text-sm text-muted-foreground">›</Text>
          </UiButton>
        </View>
        <If when={session.me()?.is_admin === true}>
          <View testID="settings-admin-section" class="gap-2 rounded-xl border border-border p-3">
            <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              {t("admin.title")}
            </Text>
            <UiButton
              variant="secondary"
              size="md"
              class="justify-between gap-3"
              onPress={() => view.set("admin")}
              testID="settings-admin"
            >
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="text-sm font-medium text-secondary-foreground">
                  {t("admin.open")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("admin.openShort")}
                </Text>
              </View>
              <Text class="text-sm text-muted-foreground">›</Text>
            </UiButton>
          </View>
        </If>
        <UiButton
          variant="danger"
          size="lg"
          onPress={() => void signOut()}
        >
          <Text class="font-semibold text-primary-foreground">{t("settings.signOut")}</Text>
        </UiButton>
        </Scroll>
      </If>
      <If when={view() === "keywords"}>
        <NotificationKeywordsPanel
          session={session}
          onBack={() => view.set("main")}
          onClose={() => {
            props.open.set(false);
          }}
        />
      </If>
      <If when={view() === "emojis"}>
        <EmojiSettingsPanel
          session={session}
          onBack={() => view.set("main")}
          onClose={() => {
            props.open.set(false);
          }}
        />
      </If>
      <If when={view() === "admin"}>
        <AdminSettingsPanel
          session={session}
          onBack={() => view.set("main")}
          onClose={() => {
            props.open.set(false);
          }}
        />
      </If>
      <If when={view() === "apps"}>
        <AppsSettingsScreen
          session={session}
          onBack={() => view.set("main")}
          onClose={() => {
            props.open.set(false);
          }}
        />
      </If>
      <If when={view() === "sip"}>
        <SipSettingsScreen
          session={session}
          onBack={() => view.set("main")}
          onClose={() => {
            props.open.set(false);
          }}
        />
      </If>
    </Sheet>
  );
}
