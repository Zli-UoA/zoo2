import { effect, lifecycle, signal, Text, View, Storage } from "nsh";
import { IncomingCallPrompt } from "./calls/IncomingCallPrompt";
import { ConfirmDialogHost } from "./ui/confirm";
import { setLocale, t } from "nsh/i18n";
import { createSession } from "./src/session";
import { BootingScreen, FailedScreen, LoginScreen } from "./app/LoginScreen";
import { CallMediaHost, RtcMediaHost } from "./app/MediaHosts";
import { SignedInApp } from "./app/Shell";
import { LOCALE_KEY } from "./app/prelude";
import { EncryptedAttachmentViewer, PlainAttachmentViewer } from "./attachments/AttachmentViews";
import { SasVerificationSheet } from "./e2ee/SasVerificationSheet";
import { SettingsSheet } from "./settings/SettingsSheet";
import { createUpdater } from "./src/updater";

export function App() {
  const session = createSession();
  const updater = createUpdater();
  const settingsOpen = signal(false);

  effect(() => {
    void Storage.getItem(LOCALE_KEY).then((value) => {
      if (value) setLocale(value);
    });
    session.boot();
    return () => session.dispose();
  });

  effect(() => {
    void updater.loadPreferences();
  });
  effect(() => {
    return updater.startAutoCheck();
  });
  let reconnectOnForeground = false;
  effect(() => {
    if (lifecycle() === "background") {
      reconnectOnForeground = true;
      return;
    }
    void Promise.resolve().then(() => {
      if (reconnectOnForeground && lifecycle() !== "background") {
        reconnectOnForeground = false;
        session.reconnectShapes();
      }
      updater.onForeground();
    });
  });

  return (
    <View class="flex-1 bg-background pt-[env(safe-area-inset-top)] pb-[env(keyboard-inset-height)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]">
      <If when={session.phase() === "booting"}>
        <BootingScreen />
      </If>
      <If when={session.phase() === "login"}>
        <LoginScreen session={session} />
      </If>
      <If when={session.phase() === "connecting"}>
        <View class="flex-1 items-center justify-center p-6">
          <Text class="text-base text-muted-foreground">{t("login.connecting")}</Text>
        </View>
      </If>
      <If when={session.phase() === "failed"}>
        <FailedScreen session={session} />
      </If>
      <If when={session.phase() === "ready"}>
        <SignedInApp session={session} settingsOpen={settingsOpen} />
        <IncomingCallPrompt session={session} />
        <SettingsSheet session={session} updater={updater} open={settingsOpen} />
        <PlainAttachmentViewer session={session} />
        <EncryptedAttachmentViewer session={session} />
        <SasVerificationSheet session={session} />
        <If when={session.rtcMediaAvailable()}>
          <RtcMediaHost session={session} />
          <CallMediaHost session={session} />
        </If>
      </If>
      <ConfirmDialogHost />
    </View>
  );
}
export { HomePane } from "./home/HomePane";
