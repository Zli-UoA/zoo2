import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { LocaleProvider } from "../i18n/LocaleProvider";
import { AuthGate } from "./AuthGate";
import { notifyUnauthorized } from "../../lib/auth";
import { resolvePublicConfig } from "../../lib/config";
import {
  clearReadPositions,
  loadReadPosition,
  readPositionsNamespace,
  saveReadPosition,
} from "../../lib/offline/readPositions";
import { resetDesktopForTest } from "../../lib/desktop";
import { markLoggedOut } from "../../lib/oidc/pending";
import { readPushRecipient, rememberPushRecipient } from "../../lib/e2ee/push/recipient";

const mocks = vi.hoisted(() => ({
  client: {
    hasSession: true,
    getSavedViewer: () => null,
    isCallbackUrl: () => false,
    getAccessToken: vi.fn<() => Promise<string | null>>(),
    setReauthorizeHandler: vi.fn(),
    resetSession: vi.fn(),
    login: vi.fn(async () => "https://id.example/authorize"),
  },
  router: { history: { replace: vi.fn() }, load: vi.fn(async () => {}) },
}));
vi.mock("@tanstack/react-router", () => ({ useRouter: () => mocks.router }));
vi.mock("../../lib/oidc/session", () => ({ getOidcClient: () => mocks.client }));
vi.mock("../../lib/config", async (original) => ({
  ...(await original<typeof import("../../lib/config")>()),
  resolveConfig: () => ({ oidc: { issuer: "https://id.example", clientId: "zoo" } }),
}));

beforeEach(() => {
  sessionStorage.clear();
  mocks.client.login.mockClear();
  mocks.client.getAccessToken.mockReset();
});
afterEach(() => {
  sessionStorage.clear();
});

it("does not restart login when an in-flight request returns 401 after logout", async () => {
  render(
    <LocaleProvider>
      <AuthGate>
        <button>Cached history</button>
      </AuthGate>
    </LocaleProvider>,
  );
  await screen.findByRole("button", { name: "Cached history" });
  await act(async () => {
    markLoggedOut(sessionStorage);
    notifyUnauthorized();
  });
  await screen.findByRole("heading", { name: "ログアウトしました" });
  expect(mocks.client.login).not.toHaveBeenCalled();
  expect(sessionStorage.getItem("zoo.oidc.loggedOut")).toBe("1");
});

it.each(["token", null])("rechecks a restored session on reconnect (token: %s)", async (token) => {
  mocks.client.getAccessToken.mockResolvedValue(token);
  render(
    <LocaleProvider>
      <AuthGate>
        <button>Cached history</button>
      </AuthGate>
    </LocaleProvider>,
  );
  await screen.findByRole("button", { name: "Cached history" });
  await act(async () => {
    window.dispatchEvent(new Event("online"));
  });
  await waitFor(() => expect(mocks.client.getAccessToken).toHaveBeenCalledOnce());
  if (token) {
    expect(mocks.client.login).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Cached history" })).toBeTruthy();
  } else {
    await waitFor(() => expect(mocks.client.login).toHaveBeenCalledOnce());
  }
});

it.each([
  ["a protocol mismatch", async () => ({ protocol: 999, ui: "remote" })],
  [
    "a failed zoo_session",
    async () => {
      throw new Error("ipc failed");
    },
  ],
])("shows an update notice instead of OIDC login in Tauri on %s", async (_, invoke) => {
  const win = window as unknown as { __TAURI_INTERNALS__?: unknown };
  win.__TAURI_INTERNALS__ = { invoke: vi.fn(invoke), transformCallback: vi.fn() };
  resetDesktopForTest();
  mocks.client.hasSession = false;
  try {
    render(
      <LocaleProvider>
        <AuthGate>
          <button>Cached history</button>
        </AuthGate>
      </LocaleProvider>,
    );
    await screen.findByRole("heading", { name: "デスクトップ版の更新が必要です" });
    expect(screen.getByRole("button", { name: "再読み込み" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Cached history" })).toBeNull();
    expect(mocks.client.login).not.toHaveBeenCalled();
  } finally {
    delete win.__TAURI_INTERNALS__;
    resetDesktopForTest();
    mocks.client.hasSession = true;
  }
});

it("forgets the push recipient when the session expires (401) so the next user never sees it", async () => {
  // Service Worker は、この宛先と一致する Push だけを復号する（docs/e2ee.md の「Web Push の復号」）。
  await rememberPushRecipient("00000000-0000-4000-8000-00000000000a");
  render(
    <LocaleProvider>
      <AuthGate>
        <button>Cached history</button>
      </AuthGate>
    </LocaleProvider>,
  );
  await screen.findByRole("button", { name: "Cached history" });
  await act(async () => {
    notifyUnauthorized();
  });
  await waitFor(() => expect(mocks.client.login).toHaveBeenCalledOnce());
  await waitFor(async () => expect(await readPushRecipient()).toBeNull());
});

it("clears only the desktop session's saved read positions before logging out on 401", async () => {
  const win = window as unknown as { __TAURI_INTERNALS__?: unknown };
  const scope = readPositionsNamespace(resolvePublicConfig(), "desktop-user");
  const otherScope = readPositionsNamespace(resolvePublicConfig(), "another-user");
  saveReadPosition(scope, "private-channel", 1);
  saveReadPosition(otherScope, "private-channel", 2);
  const invoke = vi.fn(async (command: string) => {
    if (command === "zoo_session") {
      return { protocol: 1, ui: "remote", state: { state: "ready", me: { id: "desktop-user" } } };
    }
    expect(command).toBe("zoo_logout");
    expect(loadReadPosition(scope, "private-channel")).toBeNull();
    expect(loadReadPosition(otherScope, "private-channel")?.lastReadAt).toBe(2);
  });
  win.__TAURI_INTERNALS__ = { invoke, transformCallback: vi.fn() };
  resetDesktopForTest();
  try {
    render(
      <LocaleProvider>
        <AuthGate>
          <button>Desktop session</button>
        </AuthGate>
      </LocaleProvider>,
    );
    await screen.findByRole("button", { name: "Desktop session" });
    await act(async () => notifyUnauthorized());
    expect(invoke).toHaveBeenCalledWith("zoo_logout", undefined);
  } finally {
    delete win.__TAURI_INTERNALS__;
    resetDesktopForTest();
    clearReadPositions(scope);
    clearReadPositions(otherScope);
  }
});
