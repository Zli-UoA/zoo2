import { effect, locale, mount, signal, Storage, View } from "nsh";
import { initialCallState } from "../src/call";
import type { Session } from "../src/session";
import { initialSipState } from "../src/sip";
import { createUpdaterController } from "../src/updater";
import { UpdaterSettingsPanel } from "../settings/UpdaterSettings";
import { ConfirmDialogHost } from "../ui/confirm";

const updater = createUpdaterController({
  shellInfo: () => ({
    version: "0.1.0",
    build: 1,
    nshVersion: "0.12.0",
    packages: true,
  }),
  runningPackage: () => null,
  checkForPackage: async () => {
    if ((await Storage.getItem("test.nsh.updater.shell")) === "1") return null;
    const error = await Storage.getItem("test.nsh.updater.error");
    if (error) throw new Error(`update manifest signature is invalid: ${error}`);
    return {
      version: "0.2.0",
      build: 2,
      notes: "Release notes for 0.2.0",
      size: 10,
    };
  },
  downloadPackage: async (onProgress) => {
    onProgress?.({ received: 4, total: 10 });
    onProgress?.({ received: 10, total: 10 });
  },
  restartToPackage: async () => {
    await Storage.setItem("test.nsh.updater.restart", "1");
  },
  checkForUpdate: async () => {
    if ((await Storage.getItem("test.nsh.updater.shell")) !== "1") return null;
    return {
      version: "0.2.0",
      notes: "Shell notes for 0.2.0",
      url: "https://example.test/Zoo-NSH-0.2.0-linux-x86_64.tar.gz",
      canInstall: true,
      shell: false,
    };
  },
  downloadUpdate: async (onProgress) => {
    onProgress?.({ received: 5, total: 10 });
    onProgress?.({ received: 10, total: 10 });
  },
  installAndRestart: async () => {
    await Storage.setItem("test.nsh.updater.restartInstall", "1");
  },
  installOnQuit: async () => {
    await Storage.setItem("test.nsh.updater.quit", "1");
  },
  openUrl: async () => undefined,
  storage: {
    getItem: (key) => Storage.getItem(key),
    setItem: (key, value) => Storage.setItem(key, value),
  },
  locale: () => locale(),
  web: false,
  terminal: false,
});

function UpdaterFixture() {
  effect(() => {
    void updater.loadPreferences();
  });
  const callState = signal({ ...initialCallState });
  const sipState = signal({ ...initialSipState });
  effect(() => {
    void Storage.getItem("test.nsh.updater.sip").then((status) => {
      if (status === "dialing" || status === "incoming" || status === "active") {
        sipState.set({ ...sipState(), status });
      }
    });
  });
  const session = { callState, sipState } as unknown as Session;
  return (
    <View class="flex-1 gap-4 p-4">
      <UpdaterSettingsPanel session={session} updater={updater} />
      <ConfirmDialogHost />
    </View>
  );
}

mount(() => <UpdaterFixture />);
