import { expect, open, test } from "nsh/test";
import { baseRoutes, expectConfirmDialog } from "./harness";

test("checks for an OTA update, downloads it, and offers a restart", async () => {
  const app = await open("./UpdaterFixture.tsx", { locale: "en-US" });
  await app.waitFor("id:updater-settings");
  expect(app.texts("id:updater-current-version").join("")).toContain("Version 0.1.0 (build 1)");
  expect(app.texts("id:updater-runtime").join("")).toContain("NSH runtime 0.12.0");

  await app.press("id:updater-auto-check");
  expect(JSON.parse(app.storage()["zoo.nsh.updater"] ?? "null")).toEqual({
    auto_check: false,
  });

  await app.press("id:updater-check");
  await app.waitFor("id:updater-package-ready");
  expect(app.enabled("id:updater-restart-package")).toBe(true);
  expect(app.texts("id:updater-package").join(" ")).toContain(
    "Update 0.2.0 (build 2) is available.",
  );
  expect(app.texts("id:updater-package").join(" ")).toContain("Release notes for 0.2.0");

  const confirm = expectConfirmDialog(
    app,
    "Apply the update now?",
    "Restart and apply",
    "restart",
  );
  await app.press("id:updater-restart-package");
  await confirm();
  await app.waitUntil(() => app.storage()["test.nsh.updater.restart"] === "1");
});

test("downloads a shell update and installs it on quit", async () => {
  const app = await open("./UpdaterFixture.tsx", {
    locale: "en-US",
    storage: { "test.nsh.updater.shell": "1" },
  });
  await app.waitFor("id:updater-settings");
  await app.press("id:updater-check");
  await app.waitFor("id:updater-shell");
  expect(app.texts("id:updater-shell").join(" ")).toContain(
    "Version 0.2.0 is available.",
  );
  await app.press("id:updater-install-quit");
  await app.waitFor("id:updater-shell-installed");
  expect(app.storage()["test.nsh.updater.quit"]).toBe("1");
  expect(app.shows("id:updater-shell-installed")).toBe(true);
});

test("shows a localized signature error and hides updater settings in the app by default", async () => {
  const app = await open("./UpdaterFixture.tsx", {
    locale: "ja",
    storage: { "test.nsh.updater.error": "1" },
  });
  await app.waitFor("id:updater-settings");
  expect(app.shows("text:更新")).toBe(true);
  await app.press("id:updater-check");
  await app.waitFor("id:updater-error");
  expect(app.texts("id:updater-error").join("")).toBe(
    "更新の署名またはチェックサムを検証できなかったため、適用しませんでした。",
  );

  const real = await open("../App.tsx", {
    locale: "en-US",
    storage: {
      "zoo.nsh.auth": JSON.stringify({
        mode: "dev",
        apiBaseUrl: "https://zoo.test",
        devUserId: "u1",
      }),
    },
    network: baseRoutes({
      "GET https://zoo.test/api/users/me": {
        body: { id: "u1", user_name: "alice", display_name: "Alice" },
      },
    }),
  });
  await real.waitFor("text:general");
  await real.press("text:Settings");
  await real.waitFor("text:Alice");
  expect(real.shows("id:updater-settings")).toBe(false);
});

test("disables restarting while a SIP call is dialing, ringing, or active", async () => {
  for (const status of ["dialing", "incoming", "active"]) {
    const app = await open("./UpdaterFixture.tsx", {
      locale: "en-US",
      storage: { "test.nsh.updater.sip": status },
    });
    await app.waitFor("id:updater-settings");
    await app.press("id:updater-check");
    await app.waitFor("id:updater-restart-package");
    await app.waitUntil(() => app.enabled("id:updater-restart-package") === false);
    expect(app.enabled("id:updater-restart-package")).toBe(false);
    app.dispose();
  }
});
