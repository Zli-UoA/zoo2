import "../../styles.css";
import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { AppConfig } from "../../lib/config";
import type { CurrentUserState } from "../../lib/currentUser";
import {
  channelSnapshotKey,
  clearChannelSnapshotCaches,
  mirrorChannelSnapshot,
  writeChannelSnapshotTopics,
} from "../../lib/offline/channelSnapshot";
import { LocaleProvider } from "../i18n/LocaleProvider";
import { StartupShell } from "./StartupShell";

const GENERAL = "11111111-1111-4111-8111-111111111111";
const RANDOM = "22222222-2222-4222-8222-222222222222";

const fixture = vi.hoisted(() => ({
  state: {
    currentUserId: null,
    isLoading: true,
    isAdmin: false,
    me: null,
    error: null,
  } as CurrentUserState,
  listeners: new Set<() => void>(),
  pathname: "/",
  channelId: null as string | null,
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    to,
    params,
    ...props
  }: import("react").AnchorHTMLAttributes<HTMLAnchorElement> & {
    to: string;
    params?: { channelId: string };
  }) => (
    <a href={params ? `/channels/${params.channelId}` : to} {...props}>
      {children}
    </a>
  ),
  useRouterState: ({
    select,
  }: {
    select: (state: {
      location: { pathname: string };
      matches: Array<{ params: Record<string, string> }>;
    }) => unknown;
  }) =>
    select({
      location: { pathname: fixture.pathname },
      matches: fixture.channelId ? [{ params: { channelId: fixture.channelId } }] : [],
    }),
}));

vi.mock("../../lib/currentUser", () => ({
  getCurrentUserStore: () => ({
    subscribe: (listener: () => void) => {
      fixture.listeners.add(listener);
      return () => fixture.listeners.delete(listener);
    },
    getState: () => fixture.state,
  }),
}));

vi.mock("../../lib/electric/collections-context", () => ({
  useOptionalCollections: () => null,
}));

const config = { devUserId: "user-a", oidc: null } as AppConfig;

function setUserState(state: CurrentUserState): void {
  fixture.state = state;
  for (const listener of fixture.listeners) listener();
}

function view() {
  return (
    <LocaleProvider>
      <StartupShell config={config} />
    </LocaleProvider>
  );
}

beforeEach(async () => {
  clearChannelSnapshotCaches();
  window.localStorage.clear();
  // clear で消えるロケールを戻す（ブラウザーの言語が en の CI では
  // 日本語のラベルが見つからなくなる）。
  window.localStorage.setItem("zoo-locale", "ja");
  fixture.listeners.clear();
  fixture.pathname = "/";
  fixture.channelId = null;
  fixture.state = {
    currentUserId: "user-a",
    isLoading: true,
    isRestored: true,
    isAdmin: false,
    me: null,
    error: null,
  };
  await mirrorChannelSnapshot("user-a", [
    { channel_id: GENERAL, channel_name: "general" },
    { channel_id: RANDOM, channel_name: "random" },
  ]);
  await mirrorChannelSnapshot("user-b", [{ channel_id: RANDOM, channel_name: "bob-random" }]);
});

describe("StartupShell channel snapshot", () => {
  it("shows the restored user's previous channels as links without a DbProvider", async () => {
    fixture.channelId = GENERAL;
    render(view());

    const nav = await screen.findByRole("navigation", { name: "チャンネル" }, { timeout: 10_000 });
    expect(nav).toHaveAttribute("aria-label", "チャンネル");
    const general = await screen.findByRole("link", { name: "general" }, { timeout: 10_000 });
    expect(general).toHaveAttribute("href", `/channels/${GENERAL}`);
    expect(general).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: "random" })).toHaveAttribute(
      "href",
      `/channels/${RANDOM}`,
    );
    expect(screen.getByRole("link", { name: "random" })).not.toHaveAttribute("aria-current");
  });

  it("shows the NSFW label saved in the snapshot", async () => {
    clearChannelSnapshotCaches();
    await mirrorChannelSnapshot("user-a", [
      { channel_id: GENERAL, channel_name: "general", is_nsfw: true },
    ]);
    render(view());

    const general = await screen.findByRole("link", { name: /general/ }, { timeout: 10_000 });
    expect(general.textContent).toContain("NSFW");
    expect(general).toHaveAttribute("href", `/channels/${GENERAL}`);
  });

  it("shows lock icons for private and encrypted snapshot rows like the real list", async () => {
    clearChannelSnapshotCaches();
    await mirrorChannelSnapshot("user-a", [
      { channel_id: GENERAL, channel_name: "general", is_private: true },
      { channel_id: RANDOM, channel_name: "random", encrypted: true },
    ]);
    render(view());

    const general = await screen.findByRole("link", { name: /general/ }, { timeout: 10_000 });
    expect(general.querySelector("svg.lucide-lock")).not.toBeNull();
    expect(general.querySelector("svg.lucide-hash")).toBeNull();
    const random = await screen.findByRole("link", { name: /random/ }, { timeout: 10_000 });
    expect(random.querySelector("svg.lucide-lock-keyhole")).not.toBeNull();
  });

  it("groups snapshot rows into topic folders like the real list", async () => {
    clearChannelSnapshotCaches();
    await mirrorChannelSnapshot("user-a", [
      { channel_id: GENERAL, channel_name: "dev-general" },
      { channel_id: RANDOM, channel_name: "random" },
    ]);
    writeChannelSnapshotTopics(config.apiBaseUrl, "user-a", [{ prefix: "dev-", name: "開発" }]);
    render(view());

    expect(await screen.findByRole("button", { name: "開発" }, { timeout: 10_000 })).toBeVisible();
    expect(await screen.findByRole("link", { name: /dev-general/ })).toBeVisible();
    expect(screen.getByRole("link", { name: /random/ })).toBeVisible();
  });

  it("collapses the snapshot list from its section heading like the real sidebar", async () => {
    render(view());
    expect(await screen.findByRole("link", { name: "general" }, { timeout: 10_000 })).toBeVisible();

    const heading = screen.getByRole("button", { name: "チャンネル" });
    heading.click();

    await waitFor(() => expect(screen.queryByRole("link", { name: "general" })).toBeNull());
    expect(heading).toHaveAttribute("aria-expanded", "false");
  });

  it("does not show another user's snapshot after verification switches the user", async () => {
    render(view());
    expect(await screen.findByRole("link", { name: "general" }, { timeout: 10_000 })).toBeVisible();

    await act(async () => {
      setUserState({
        currentUserId: "user-b",
        isLoading: true,
        isRestored: true,
        isAdmin: false,
        me: null,
        error: null,
      });
    });

    expect(
      await screen.findByRole("link", { name: "bob-random" }, { timeout: 10_000 }),
    ).toBeVisible();
    await waitFor(() => expect(screen.queryByRole("link", { name: "general" })).toBeNull());
    expect(screen.queryByText("general")).toBeNull();
  });

  it("hides the snapshot when verification leaves no signed-in user", async () => {
    render(view());
    expect(await screen.findByRole("link", { name: "general" }, { timeout: 10_000 })).toBeVisible();

    await act(async () => {
      setUserState({
        currentUserId: null,
        isLoading: false,
        isAdmin: false,
        me: null,
        error: null,
      });
    });

    await waitFor(() => expect(screen.queryByRole("link", { name: "general" })).toBeNull());
    expect(document.querySelector('[data-slot="skeleton"]')).not.toBeNull();
  });

  it("falls back to the skeleton for an unresolved user", async () => {
    setUserState({
      currentUserId: null,
      isLoading: true,
      isAdmin: false,
      me: null,
      error: null,
    });
    render(view());

    await waitFor(() => expect(document.querySelector('[data-slot="skeleton"]')).not.toBeNull());
    expect(screen.queryByRole("link", { name: "general" })).toBeNull();
  });

  it("falls back to the skeleton when the stored snapshot is broken", async () => {
    clearChannelSnapshotCaches();
    window.localStorage.setItem(channelSnapshotKey("user-a"), "{broken");
    render(view());

    await waitFor(() => expect(document.querySelector('[data-slot="skeleton"]')).not.toBeNull());
    expect(screen.queryByRole("link", { name: "general" })).toBeNull();
    expect(screen.queryByRole("link", { name: "random" })).toBeNull();
  });

  it("ignores invalid snapshot rows and shows the valid ones", async () => {
    clearChannelSnapshotCaches();
    const raw: Record<string, unknown> = {};
    raw[`s:${GENERAL}`] = {
      versionKey: "v1",
      data: { channel_id: GENERAL, channel_name: "general" },
    };
    raw[`s:${RANDOM}`] = { versionKey: "v2", data: { channel_id: RANDOM } };
    window.localStorage.setItem(channelSnapshotKey("user-a"), JSON.stringify(raw));
    render(view());

    expect(await screen.findByRole("link", { name: "general" }, { timeout: 10_000 })).toBeVisible();
    expect(screen.queryByRole("link", { name: "random" })).toBeNull();
  });
});
