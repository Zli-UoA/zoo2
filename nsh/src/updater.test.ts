import { expect, test } from "nsh/test";
import {
  createUpdaterController,
  parseUpdaterPrefs,
  serializeUpdaterPrefs,
  updaterErrorKey,
  UPDATER_PREFS_KEY,
  type UpdaterDeps,
} from "./updater";

function memoryStorage(initial: Record<string, string> = {}) {
  const values = { ...initial };
  return {
    values,
    storage: {
      getItem: async (key: string) => values[key] ?? null,
      setItem: async (key: string, value: string) => {
        values[key] = value;
      },
    },
  };
}

function deps(overrides: Partial<UpdaterDeps> = {}): UpdaterDeps {
  const { storage } = memoryStorage();
  return {
    shellInfo: () => ({ version: "0.1.0", build: 1, nshVersion: "0.12.0", packages: true }),
    runningPackage: () => null,
    checkForPackage: async () => null,
    downloadPackage: async () => {},
    restartToPackage: async () => {},
    checkForUpdate: async () => null,
    downloadUpdate: async () => {},
    installAndRestart: async () => {},
    installOnQuit: async () => {},
    openUrl: async () => undefined,
    storage,
    locale: () => "ja",
    web: false,
    terminal: false,
    ...overrides,
  };
}

test("parses and serializes updater preferences with defaults", () => {
  expect(parseUpdaterPrefs(null)).toEqual({ autoCheck: true });
  expect(parseUpdaterPrefs("not json")).toEqual({ autoCheck: true });
  expect(parseUpdaterPrefs(JSON.stringify({ auto_check: false }))).toEqual({
    autoCheck: false,
  });
  expect(serializeUpdaterPrefs({ autoCheck: false })).toBe('{"auto_check":false}');
});

test("classifies updater errors for localized messages", () => {
  expect(updaterErrorKey({ code: "ERR_NSH_UPDATE_PERMISSION_REQUIRED" })).toBe("permission");
  expect(updaterErrorKey({ code: "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM" })).toBe(
    "unavailable",
  );
  expect(updaterErrorKey({ name: "AbortError" })).toBe("cancelled");
  expect(updaterErrorKey(new Error("manifest signature does not verify"))).toBe(
    "signature",
  );
  expect(updaterErrorKey(new Error("update download: SHA-256 mismatch"))).toBe(
    "signature",
  );
  expect(updaterErrorKey(new Error("network unreachable"))).toBe("network");
  expect(updaterErrorKey(new Error("something else"))).toBe("failed");
});

test("prefers an OTA package, reports progress, and skips the shell update", async () => {
  const intents: string[] = [];
  const progress: number[] = [];
  const controller = createUpdaterController(
    deps({
      checkForPackage: async (options) => {
        intents.push(`package:${options?.locale ?? ""}`);
        return {
          version: "0.2.0",
          build: 2,
          notes: "New things",
          size: 10,
        };
      },
      downloadPackage: async (onProgress) => {
        onProgress?.({ received: 4, total: 10 });
        onProgress?.({ received: 10, total: 10 });
      },
      checkForUpdate: async () => {
        intents.push("shell");
        return null;
      },
    }),
  );
  await controller.check(true);
  expect(intents).toEqual(["package:ja"]);
  expect(progress).toEqual([]);
  const state = controller.state();
  expect(state.supported).toBe(true);
  expect(state.packageUpdate?.version).toBe("0.2.0");
  expect(state.packageDownloaded).toBe(true);
  expect(state.packageProgress).toBe(1);
  expect(state.shellUpdate).toBeNull();
  expect(state.error).toBeNull();
});

test("downloads and installs a shell update on quit", async () => {
  const calls: string[] = [];
  const controller = createUpdaterController(
    deps({
      checkForUpdate: async () => ({
        version: "0.2.0",
        notes: "Shell notes",
        url: "https://example.test/app.tar.gz",
        canInstall: true,
        shell: false,
      }),
      downloadUpdate: async (onProgress) => {
        calls.push("download");
        onProgress?.({ received: 5, total: 10 });
        onProgress?.({ received: 10, total: 10 });
      },
      installOnQuit: async () => {
        calls.push("installOnQuit");
      },
    }),
  );
  await controller.check(true);
  expect(controller.state().shellUpdate?.version).toBe("0.2.0");
  await controller.installShell("quit");
  expect(calls).toEqual(["download", "installOnQuit"]);
  expect(controller.state().shellDownloaded).toBe(true);
  expect(controller.state().shellInstalledOnQuit).toBe(true);
  expect(controller.state().shellProgress).toBe(1);
});

test("persists auto-check and handles foreground throttling", async () => {
  let now = 1_000;
  let checks = 0;
  const memory = memoryStorage();
  const controller = createUpdaterController(
    deps({
      storage: memory.storage,
      now: () => now,
      foregroundIntervalMs: 100,
      checkForUpdate: async () => {
        checks += 1;
        return null;
      },
    }),
  );
  await controller.loadPreferences();
  expect(controller.state().autoCheck).toBe(true);
  await controller.setAutoCheck(false);
  expect(memory.values[UPDATER_PREFS_KEY]).toBe('{"auto_check":false}');
  expect(controller.state().autoCheck).toBe(false);
  await controller.setAutoCheck(true);
  await controller.check(true);
  expect(checks).toBe(1);
  now += 50;
  controller.onForeground();
  await Promise.resolve();
  expect(checks).toBe(1);
  now += 100;
  controller.onForeground();
  await Promise.resolve();
  await Promise.resolve();
  expect(checks).toBe(2);
});

test("blocks updates on web and terminal targets", async () => {
  let called = false;
  const controller = createUpdaterController(
    deps({
      web: true,
      checkForPackage: async () => {
        called = true;
        return null;
      },
    }),
  );
  expect(controller.state().supported).toBe(false);
  await controller.check(true);
  expect(called).toBe(false);
});

test("records signature failures without offering the update", async () => {
  const controller = createUpdaterController(
    deps({
      checkForPackage: async () => {
        throw new Error("update manifest signature is invalid");
      },
    }),
  );
  await controller.check(true);
  expect(controller.state().error).toBe("signature");
  expect(controller.state().packageUpdate).toBeNull();
});

test("runs the automatic check on startup and cancels it when disposed", async () => {
  let checks = 0;
  const controller = createUpdaterController(
    deps({
      autoStartDelayMs: 30,
      intervalMs: 60_000,
      checkForPackage: async () => {
        checks += 1;
        return null;
      },
    }),
  );
  const cancelled = controller.startAutoCheck();
  cancelled();
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(checks).toBe(0);
  const dispose = controller.startAutoCheck();
  const deadline = Date.now() + 1000;
  while (checks === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(checks).toBe(1);
  dispose();
});
