import { resolveConfig } from "../../lib/config";
import { offlineViewerKey, readOfflineViewerRecord } from "../../lib/offline/identity";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import type { ReactNode } from "react";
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
    isCallbackUrl: vi.fn(() => false),
    handleCallback: vi.fn<() => Promise<{ returnTo: string; reusedViewer?: boolean }>>(),
    offlineViewerRecord: undefined as string | undefined,
    saveOfflineViewerRecord: vi.fn<(value: string) => Promise<void>>(),
    getAccessToken: vi.fn<() => Promise<string | null>>(),
    setReauthorizeHandler: vi.fn(),
    resetSession: vi.fn(),
    login: vi.fn(async () => "https://id.example/authorize"),
  },
}));
vi.mock("../../lib/oidc/session", () => ({ getOidcClient: () => mocks.client }));
vi.mock("../../lib/config", async (original) => ({
  ...(await original<typeof import("../../lib/config")>()),
  resolveConfig: () => ({ oidc: { issuer: "https://id.example", clientId: "zoo" } }),
}));

async function renderAuthGate(children: ReactNode) {
  const routeTree = createRootRoute({
    component: () => <AuthGate>{children}</AuthGate>,
  });
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  await act(async () => {
    render(
      <LocaleProvider>
        <RouterProvider router={router} />
      </LocaleProvider>,
    );
  });
}

beforeEach(() => {
  sessionStorage.clear();
  mocks.client.login.mockClear();
  mocks.client.getAccessToken.mockReset();
});
afterEach(() => {
  sessionStorage.clear();
});

it("shows the rail without navigation while checking authentication", async () => {
  mocks.client.isCallbackUrl.mockReturnValueOnce(true);
  mocks.client.handleCallback.mockReturnValueOnce(new Promise(() => {}));
  await renderAuthGate(<button>Cached history</button>);
  const notifications = await screen.findByRole("link", { name: "通知" });
  expect(notifications).toHaveAttribute("aria-disabled", "true");
  expect(notifications).not.toHaveAttribute("href");
  expect(notifications.querySelector("svg")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Cached history" })).toBeNull();
});

it("starts a fresh offline viewer record when reauthorization inherits an obsolete one", async () => {
  const config = resolveConfig();
  const key = offlineViewerKey(config);
  const invalidated = JSON.stringify({ generation: "invalidated", userId: null });
  localStorage.setItem(key, invalidated);
  mocks.client.offlineViewerRecord = JSON.stringify({ generation: "old", userId: "alice" });
  mocks.client.isCallbackUrl.mockReturnValueOnce(true);
  mocks.client.handleCallback.mockResolvedValueOnce({ returnTo: "/", reusedViewer: true });
  try {
    await renderAuthGate(<button>Cached history</button>);
    await screen.findByRole("button", { name: "Cached history" });
    const record = readOfflineViewerRecord(config);
    expect(record).not.toBe(invalidated);
    expect(mocks.client.saveOfflineViewerRecord).toHaveBeenCalledWith(record);
  } finally {
    localStorage.removeItem(key);
    mocks.client.offlineViewerRecord = undefined;
  }
});

it("does not restart login when an in-flight request returns 401 after logout", async () => {
  await renderAuthGate(<button>Cached history</button>);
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
  await renderAuthGate(<button>Cached history</button>);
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
    await renderAuthGate(<button>Cached history</button>);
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
  await renderAuthGate(<button>Cached history</button>);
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
    await renderAuthGate(<button>Desktop session</button>);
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
