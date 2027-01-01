import { locale, openUrl, signal, Storage, type Signal } from "nsh";
import {
  checkForPackage as nshCheckForPackage,
  checkForUpdate as nshCheckForUpdate,
  downloadPackage as nshDownloadPackage,
  downloadUpdate as nshDownloadUpdate,
  installAndRestart as nshInstallAndRestart,
  installOnQuit as nshInstallOnQuit,
  restartToPackage as nshRestartToPackage,
  runningPackage as nshRunningPackage,
  shellInfo as nshShellInfo,
  type AppUpdate,
  type PackageUpdate,
  type RunningPackage,
  type ShellInfo,
  type UpdateProgress,
} from "nsh/updater";
import { isTerminal, isWeb } from "./capabilities";

export const UPDATER_PREFS_KEY = "zoo.nsh.updater";

export type UpdaterErrorKey =
  | "network"
  | "signature"
  | "unavailable"
  | "permission"
  | "cancelled"
  | "failed";

export interface UpdaterPrefs {
  autoCheck: boolean;
}

export interface UpdaterState {
  supported: boolean;
  shell: ShellInfo | null;
  running: RunningPackage | null;
  autoCheck: boolean;
  loaded: boolean;
  checking: boolean;
  downloadingPackage: boolean;
  packageUpdate: PackageUpdate | null;
  packageDownloaded: boolean;
  packageProgress: number | null;
  downloadingShell: boolean;
  shellUpdate: AppUpdate | null;
  shellDownloaded: boolean;
  shellProgress: number | null;
  installing: boolean;
  shellInstalledOnQuit: boolean;
  error: UpdaterErrorKey | null;
  lastCheckedAt: number | null;
}

export interface UpdaterStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

export interface UpdaterDeps {
  shellInfo: () => ShellInfo;
  runningPackage: () => RunningPackage | null;
  checkForPackage: (options?: { locale?: string | null }) => Promise<PackageUpdate | null>;
  downloadPackage: (onProgress?: ((progress: UpdateProgress) => void) | null) => Promise<void>;
  restartToPackage: () => Promise<void>;
  checkForUpdate: (options?: { locale?: string | null }) => Promise<AppUpdate | null>;
  downloadUpdate: (
    onProgress?: ((progress: UpdateProgress) => void) | null,
  ) => Promise<void>;
  installAndRestart: () => Promise<void>;
  installOnQuit: () => Promise<void>;
  openUrl: (url: string) => Promise<unknown>;
  storage: UpdaterStorage;
  locale: () => string;
  web?: boolean;
  terminal?: boolean;
  now?: () => number;
  autoStartDelayMs?: number;
  intervalMs?: number;
  foregroundIntervalMs?: number;
}

export interface UpdaterController {
  state: Signal<UpdaterState>;
  loadPreferences(): Promise<void>;
  setAutoCheck(enabled: boolean): Promise<void>;
  check(manual?: boolean): Promise<void>;
  startAutoCheck(): () => void;
  onForeground(): void;
  installShell(mode: "quit" | "restart"): Promise<void>;
  openShellDownload(): Promise<void>;
  restartPackage(): Promise<void>;
}

export function parseUpdaterPrefs(raw: string | null): UpdaterPrefs {
  if (!raw) return { autoCheck: true };
  try {
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const autoCheck = (value as Record<string, unknown>).auto_check;
      if (typeof autoCheck === "boolean") return { autoCheck };
    }
  } catch {
    // Ignore a malformed preference and use the default.
  }
  return { autoCheck: true };
}

export function serializeUpdaterPrefs(prefs: UpdaterPrefs): string {
  return JSON.stringify({ auto_check: prefs.autoCheck });
}

export function updaterErrorKey(error: unknown): UpdaterErrorKey {
  const code =
    error && typeof error === "object" && "code" in error
      ? String((error as { code?: unknown }).code ?? "")
      : "";
  if (code === "ERR_NSH_UPDATE_PERMISSION_REQUIRED") return "permission";
  if (
    code === "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM" ||
    code === "ERR_NSH_UPDATE_NOT_DOWNLOADED"
  ) {
    return "unavailable";
  }
  if (code === "ABORT_ERR") return "cancelled";
  const name =
    error && typeof error === "object" && "name" in error
      ? String((error as { name?: unknown }).name ?? "")
      : "";
  if (name === "AbortError") return "cancelled";
  const message =
    error && typeof error === "object" && "message" in error
      ? String((error as { message?: unknown }).message ?? "")
      : String(error ?? "");
  if (
    /signature|signed|sha-?256|manifest|verify|refused|downgrade|newer|older|app id|another app|bytes?/i.test(
      message,
    )
  ) {
    return "signature";
  }
  if (/network|fetch|timed? out|timeout|offline|connection|dns|socket/i.test(message)) {
    return "network";
  }
  return "failed";
}

function readShellInfo(deps: UpdaterDeps): ShellInfo | null {
  try {
    return deps.shellInfo();
  } catch {
    return null;
  }
}

function readRunningPackage(deps: UpdaterDeps): RunningPackage | null {
  try {
    return deps.runningPackage();
  } catch {
    return null;
  }
}

export function createUpdaterController(deps: UpdaterDeps): UpdaterController {
  const now = deps.now ?? (() => Date.now());
  const info = readShellInfo(deps);
  const running = readRunningPackage(deps);
  const supported =
    !(deps.web ?? isWeb) &&
    !(deps.terminal ?? isTerminal) &&
    info !== null &&
    info.version !== null &&
    info.version !== undefined &&
    info.build !== null &&
    info.build !== undefined;
  const state = signal<UpdaterState>({
    supported,
    shell: info,
    running,
    autoCheck: true,
    loaded: false,
    checking: false,
    downloadingPackage: false,
    packageUpdate: null,
    packageDownloaded: false,
    packageProgress: null,
    downloadingShell: false,
    shellUpdate: null,
    shellDownloaded: false,
    shellProgress: null,
    installing: false,
    shellInstalledOnQuit: false,
    error: null,
    lastCheckedAt: null,
  });

  const patch = (value: Partial<UpdaterState>) => {
    state.set({ ...state(), ...value });
  };

  const busy = () => {
    const current = state();
    return (
      current.checking ||
      current.downloadingPackage ||
      current.downloadingShell ||
      current.installing
    );
  };

  const setProgress = (
    total: number | undefined | null,
    received: number,
    update: (value: number | null) => void,
  ) => {
    if (typeof total === "number" && total > 0) {
      update(Math.min(1, Math.max(0, received / total)));
    } else {
      update(null);
    }
  };

  const loadPreferences = async () => {
    let prefs: UpdaterPrefs = { autoCheck: true };
    try {
      prefs = parseUpdaterPrefs(await deps.storage.getItem(UPDATER_PREFS_KEY));
    } catch {
      // A storage failure keeps the default preference.
    }
    patch({ autoCheck: prefs.autoCheck, loaded: true });
  };

  const setAutoCheck = async (enabled: boolean) => {
    patch({ autoCheck: enabled });
    try {
      await deps.storage.setItem(
        UPDATER_PREFS_KEY,
        serializeUpdaterPrefs({ autoCheck: enabled }),
      );
    } catch {
      // Preferences are best-effort.
    }
  };

  const check = async (_manual = false) => {
    if (!state().supported || busy()) return;
    patch({ checking: true, error: null });
    try {
      const localeTag = deps.locale();
      const packageUpdate = await deps.checkForPackage({ locale: localeTag });
      if (packageUpdate) {
        const previous = state().packageUpdate;
        if (
          state().packageDownloaded &&
          previous &&
          previous.version === packageUpdate.version &&
          previous.build === packageUpdate.build
        ) {
          patch({ checking: false, packageUpdate, lastCheckedAt: now() });
          return;
        }
        patch({
          packageUpdate,
          packageDownloaded: false,
          packageProgress: null,
          shellUpdate: null,
          shellDownloaded: false,
          shellProgress: null,
          shellInstalledOnQuit: false,
          lastCheckedAt: now(),
        });
        patch({ checking: false, downloadingPackage: true });
        let lastProgress: number | null | undefined = undefined;
        await deps.downloadPackage(({ received, total }) => {
          let next: number | null = null;
          setProgress(total, received, (value) => {
            next = value;
          });
          if (next !== lastProgress) {
            lastProgress = next;
            patch({ packageProgress: next });
          }
        });
        patch({
          downloadingPackage: false,
          packageDownloaded: true,
          packageProgress: 1,
          lastCheckedAt: now(),
        });
        return;
      }

      const shellUpdate = await deps.checkForUpdate({ locale: localeTag });
      const previousShell = state().shellUpdate;
      const keepDownloaded =
        shellUpdate !== null &&
        Boolean(state().shellDownloaded) &&
        previousShell !== null &&
        previousShell !== undefined &&
        previousShell.version === shellUpdate.version;
      patch({
        checking: false,
        packageUpdate: null,
        packageDownloaded: false,
        packageProgress: null,
        shellUpdate: shellUpdate ?? null,
        shellDownloaded: keepDownloaded,
        shellProgress: keepDownloaded ? 1 : null,
        shellInstalledOnQuit: keepDownloaded ? state().shellInstalledOnQuit : false,
        lastCheckedAt: now(),
      });
    } catch (error) {
      const key = updaterErrorKey(error);
      patch({
        checking: false,
        downloadingPackage: false,
        downloadingShell: false,
        installing: false,
        ...(key === "cancelled" ? {} : { error: key }),
        lastCheckedAt: now(),
      });
    }
  };

  const installShell = async (mode: "quit" | "restart") => {
    if (!state().supported || busy()) return;
    const update = state().shellUpdate;
    if (!update) return;
    if (!update.canInstall) {
      await openShellDownload();
      return;
    }
    patch({ error: null });
    try {
      if (!state().shellDownloaded) {
        patch({ downloadingShell: true, shellProgress: 0 });
        let lastProgress: number | null | undefined = undefined;
        await deps.downloadUpdate(({ received, total }) => {
          let next: number | null = null;
          setProgress(total, received, (value) => {
            next = value;
          });
          if (next !== lastProgress) {
            lastProgress = next;
            patch({ shellProgress: next });
          }
        });
        patch({ downloadingShell: false, shellDownloaded: true, shellProgress: 1 });
      }
      patch({ installing: true });
      if (mode === "quit") await deps.installOnQuit();
      else await deps.installAndRestart();
      patch({
        installing: false,
        ...(mode === "quit" ? { shellInstalledOnQuit: true } : {}),
      });
    } catch (error) {
      const key = updaterErrorKey(error);
      patch({
        downloadingShell: false,
        installing: false,
        ...(key === "cancelled" ? {} : { error: key }),
      });
    }
  };

  const openShellDownload = async () => {
    const update = state().shellUpdate;
    if (!update) return;
    try {
      await deps.openUrl(update.url);
    } catch (error) {
      patch({ error: updaterErrorKey(error) });
    }
  };

  const restartPackage = async () => {
    if (!state().supported || !state().packageDownloaded || busy()) return;
    patch({ installing: true, error: null });
    try {
      await deps.restartToPackage();
      patch({ installing: false });
    } catch (error) {
      const key = updaterErrorKey(error);
      patch({
        installing: false,
        ...(key === "cancelled" ? {} : { error: key }),
      });
    }
  };

  const startAutoCheck = () => {
    // state の変化で AppView の effect が再実行され、30 秒の起動タイマーが張り直されないように、
    // ここでは初期化時に決めた値だけを読む。
    if (!supported) return () => {};
    let disposed = false;
    const run = () => {
      if (disposed || !state().autoCheck) return;
      void check(false);
    };
    const startup = setTimeout(run, deps.autoStartDelayMs ?? 30_000);
    const interval = setInterval(run, deps.intervalMs ?? 6 * 60 * 60 * 1000);
    return () => {
      disposed = true;
      clearTimeout(startup);
      clearInterval(interval);
    };
  };

  const onForeground = () => {
    if (!state().supported || !state().autoCheck || busy()) return;
    const last = state().lastCheckedAt;
    if (last === null) return;
    if (now() - last < (deps.foregroundIntervalMs ?? 15 * 60 * 1000)) return;
    void check(false);
  };

  return {
    state,
    loadPreferences,
    setAutoCheck,
    check,
    startAutoCheck,
    onForeground,
    installShell,
    openShellDownload,
    restartPackage,
  };
}

export function createUpdater(): UpdaterController {
  return createUpdaterController({
    shellInfo: () => nshShellInfo(),
    runningPackage: () => nshRunningPackage(),
    checkForPackage: (options) => nshCheckForPackage(options),
    downloadPackage: (onProgress) => nshDownloadPackage(onProgress),
    restartToPackage: () => nshRestartToPackage(),
    checkForUpdate: (options) => nshCheckForUpdate(options),
    downloadUpdate: (onProgress) => nshDownloadUpdate(onProgress),
    installAndRestart: () => nshInstallAndRestart(),
    installOnQuit: () => nshInstallOnQuit(),
    openUrl: (url) => openUrl(url),
    storage: {
      getItem: (key) => Storage.getItem(key),
      setItem: (key, value) => Storage.setItem(key, value),
    },
    locale: () => locale(),
  });
}
