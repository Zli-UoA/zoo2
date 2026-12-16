import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser/context";
import { LocaleProvider } from "../../i18n/LocaleProvider";
import { ApiError } from "../../../lib/api/client";
import { AppConsole } from "./AppConsole";
import type { AppDetail, ConsoleSection } from "./model";
import "../../../styles.css";

const api = vi.hoisted(() => ({
  get: vi.fn(),
  request: vi.fn(),
  post: vi.fn(),
  delete: vi.fn(),
  navigate: vi.fn(),
  admin: false,
}));
vi.mock("../../../lib/api/client", async (original) => ({
  ...(await original<typeof import("../../../lib/api/client")>()),
  createConfiguredApiClient: () => api,
}));
vi.mock("../../../lib/electric/collections-context", async (original) => ({
  ...(await original<typeof import("../../../lib/electric/collections-context")>()),
  useCollections: () => ({ config: { apiBaseUrl: "/" } }),
}));
vi.mock("../../../hooks/useCurrentUser", () => ({
  useCurrentUser: () => ({ currentUserId: "me", isAdmin: api.admin }),
}));
const people = vi.hoisted(() => ({
  extra: [] as { id: string; display_name: string; user_name: string }[],
}));
vi.mock("../../../hooks/useRealtime", async (original) => ({
  ...(await original<typeof import("../../../hooks/useRealtime")>()),
  useAllUsers: () => ({
    data: [
      { id: "me", display_name: "Me", user_name: "me" },
      { id: "bot", display_name: "Echo", user_name: "echo_bot" },
      { id: "sam", display_name: "Sam Sato", user_name: "sam" },
      { id: "kai", display_name: "Kai Kato", user_name: "kai" },
      ...people.extra,
    ],
  }),
  useActiveChannels: () => ({
    data: [
      {
        id: "mine",
        channel_name: "deploys",
        created_user_id: "me",
        is_dm: false,
        archive_at: null,
        imported_from_slack: false,
        slack_import_kind: null,
        slack_imported_at: null,
      },
      {
        id: "theirs",
        channel_name: "alerts",
        created_user_id: "other",
        is_dm: false,
        archive_at: null,
        imported_from_slack: false,
        slack_import_kind: null,
        slack_imported_at: null,
      },
    ],
  }),
}));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  useNavigate: () => api.navigate,
  Link: ({ children }: { children: React.ReactNode }) => <a href="/">{children}</a>,
}));

const detail: AppDetail = {
  id: "echo",
  name: "Echo",
  description: "Echo app",
  icon_url: null,
  bot_user_id: "bot",
  owner_id: "me",
  status: "installed",
  revision: 2,
  updated_at: "2026-11-07T00:00:00.123",
  bot_username: "echo_bot",
  manifest: {
    scopes: ["messages:write"],
    events: [],
    commands: ["deploy"],
    redirect_uris: ["https://example.com/callback"],
    transport: "http",
    event_url: "https://example.com/draft",
  },
  installation: {
    revision: 1,
    active: true,
    transport: "http",
    event_url: "https://example.com/approved",
    endpoint_verified_at: null,
  },
};
const catalog = {
  native_events: [
    { name: "message.created", scope: "messages:read", audience: "channel" },
    { name: "app.mentioned", scope: "messages:read", audience: "channel" },
  ],
};
let current: AppDetail;
beforeEach(async () => {
  await page.viewport(1280, 800);
  current = structuredClone(detail);
  people.extra = [];
  api.admin = false;
  api.navigate.mockReset();
  api.get.mockReset().mockImplementation((path: string) => {
    if (path === "/api/apps/echo") return Promise.resolve(current);
    if (path === "/api/lime/echo/versions") return Promise.resolve({ items: [] });
    if (path === "/api/apps/events") return Promise.resolve(catalog);
    if (path === "/api/apps/echo/collaborators")
      return Promise.resolve([
        { user_id: "kai", added_by: "me", created_at: "2026-12-01T00:00:00Z" },
      ]);
    if (path === "/api/apps/echo/webhooks")
      return Promise.resolve({
        webhooks: [
          {
            id: "hook",
            name: "Deploys",
            path: "/api/webhooks/hook?token=secret",
            channel_id: "mine",
            channel_name: "deploys",
            created_at: "2026-11-07",
          },
        ],
        hidden_count: 2,
      });
    return Promise.resolve([]);
  });
  api.request.mockReset().mockResolvedValue({});
  api.post.mockReset().mockResolvedValue({ data: {} });
  api.delete.mockReset().mockResolvedValue({ data: {} });
});
function open(section: ConsoleSection) {
  return render(
    <LocaleProvider>
      <AppConsole appId="echo" section={section} />
    </LocaleProvider>,
  );
}
function patchBody() {
  const call = api.request.mock.calls.find(([, options]) => options?.method === "PATCH");
  return call?.[1]?.body as Record<string, any>;
}

describe("App console", () => {
  it("saves one section without dropping settings from the others", async () => {
    open("events");
    await userEvent.click(await screen.findByRole("checkbox", { name: /message\.created/ }));
    const bar = screen.getByRole("region", { name: "未保存の変更" });
    expect(bar.textContent).toContain("権限");
    expect(bar.textContent).toContain("イベント購読");
    expect(bar.textContent).toContain("再承認まで App が停止します");
    await userEvent.click(within(bar).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(patchBody()).toBeDefined());
    expect(patchBody()).toMatchObject({
      name: "Echo",
      expected_updated_at: detail.updated_at,
      bot_username: null,
      manifest: {
        events: ["message.created"],
        scopes: ["messages:write", "messages:read"],
        commands: ["deploy"],
        redirect_uris: ["https://example.com/callback"],
        event_url: "https://example.com/draft",
      },
    });
  });

  it("stops on a conflicting save and reloads without overwriting", async () => {
    api.request.mockImplementation((_path: string, options?: { method?: string }) =>
      options?.method === "PATCH"
        ? Promise.reject(new ApiError(409, "conflict"))
        : Promise.resolve({}),
    );
    open("basic");
    const name = await screen.findByRole("textbox", { name: "App名" });
    await userEvent.type(name, " 2");
    expect(screen.getByRole("region", { name: "未保存の変更" }).textContent).not.toContain(
      "再承認",
    );
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "ほかの画面で設定が更新されました",
    );
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
    current = { ...current, name: "Renamed elsewhere", updated_at: "2026-11-07T00:00:01.000" };
    await userEvent.click(screen.getByRole("button", { name: "再読み込み" }));
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "App名" })).toHaveValue("Renamed elsewhere"),
    );
    expect(screen.queryByRole("region", { name: "未保存の変更" })).toBeNull();
  });

  it("keeps the conflict baseline when an action reloads the app during edits", async () => {
    open("events");
    await userEvent.click(await screen.findByRole("checkbox", { name: /message\.created/ }));
    // Someone else changes the description before this screen reloads after verification.
    current = {
      ...current,
      description: "Changed elsewhere",
      updated_at: "2026-11-07T00:00:05.000",
    };
    await userEvent.click(screen.getByRole("button", { name: "承認済み URL を検証" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "ほかの画面で設定が更新されました",
    );
    const bar = screen.getByRole("region", { name: "未保存の変更" });
    expect(within(bar).getByRole("button", { name: "保存" })).toBeDisabled();
    expect(patchBody()).toBeUndefined();
  });

  it("reports a bot rename saved elsewhere while the username is being edited", async () => {
    const view = render(
      <LocaleProvider>
        <AppConsole appId="echo" section="basic" />
      </LocaleProvider>,
    );
    const username = await screen.findByRole("textbox", { name: "Bot のユーザー名" });
    await userEvent.clear(username);
    await userEvent.type(username, "alpha");
    current = { ...current, bot_username: "beta", updated_at: "2026-11-07T00:00:05.000" };
    // Move to another section and run an action that reloads the detail.
    view.rerender(
      <LocaleProvider>
        <AppConsole appId="echo" section="events" />
      </LocaleProvider>,
    );
    await userEvent.click(await screen.findByRole("button", { name: "承認済み URL を検証" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "ほかの画面で設定が更新されました",
    );
    expect(patchBody()).toBeUndefined();
  });

  it("does not report its own save as a conflict after a failed reload", async () => {
    let failNext = false;
    api.get.mockImplementation((path: string) => {
      if (path === "/api/apps/events") return Promise.resolve(catalog);
      if (path !== "/api/apps/echo") return Promise.resolve([]);
      if (failNext) {
        failNext = false;
        return Promise.reject(new Error("offline"));
      }
      return Promise.resolve(current);
    });
    api.request.mockImplementation(
      (_path: string, options?: { method?: string; body?: Record<string, any> }) => {
        if (options?.method === "PATCH") {
          current = {
            ...current,
            manifest: options.body!.manifest,
            updated_at: "2026-11-07T00:00:09.000",
          };
          return Promise.resolve({ updated_at: current.updated_at });
        }
        return Promise.resolve({});
      },
    );
    open("events");
    await userEvent.click(await screen.findByRole("checkbox", { name: /message\.created/ }));
    failNext = true;
    await userEvent.click(screen.getByRole("button", { name: "承認済み URL を検証" }));
    await waitFor(() =>
      expect(api.get.mock.calls.filter(([path]) => path === "/api/apps/echo")).toHaveLength(2),
    );
    const bar = screen.getByRole("region", { name: "未保存の変更" });
    await userEvent.click(within(bar).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "未保存の変更" })).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps edits and takes the new version when a reload finds no other changes", async () => {
    open("events");
    await userEvent.click(await screen.findByRole("checkbox", { name: /message\.created/ }));
    current = { ...current, updated_at: "2026-11-07T00:00:05.000" };
    await userEvent.click(screen.getByRole("button", { name: "承認済み URL を検証" }));
    await waitFor(() =>
      expect(api.get.mock.calls.filter(([path]) => path === "/api/apps/echo")).toHaveLength(2),
    );
    const bar = screen.getByRole("region", { name: "未保存の変更" });
    expect(screen.queryByRole("alert")).toBeNull();
    await userEvent.click(within(bar).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(patchBody()).toBeDefined());
    expect(patchBody()).toMatchObject({
      expected_updated_at: "2026-11-07T00:00:05.000",
      manifest: { events: ["message.created"] },
    });
  });

  it("keeps edits made while a save is in flight", async () => {
    let finish = () => {};
    api.request.mockImplementation(
      (_path: string, options?: { method?: string; body?: Record<string, any> }) => {
        if (options?.method !== "PATCH") return Promise.resolve({});
        const body = options.body!;
        return new Promise((resolve) => {
          finish = () => {
            current = {
              ...current,
              manifest: body.manifest,
              updated_at: "2026-11-07T00:00:09.000",
            };
            resolve({ updated_at: current.updated_at });
          };
        });
      },
    );
    open("events");
    await userEvent.click(await screen.findByRole("checkbox", { name: /message\.created/ }));
    const bar = screen.getByRole("region", { name: "未保存の変更" });
    await userEvent.click(within(bar).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(patchBody()).toBeDefined());
    await userEvent.click(screen.getByRole("checkbox", { name: /app\.mentioned/ }));
    finish();
    await waitFor(() =>
      expect(api.get.mock.calls.filter(([path]) => path === "/api/apps/echo")).toHaveLength(2),
    );
    expect(screen.getByRole("checkbox", { name: /app\.mentioned/ })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: /message\.created/ })).toBeChecked();
    expect(screen.getByRole("region", { name: "未保存の変更" }).textContent).toContain(
      "イベント購読",
    );
  });

  it("does not report its own save when an action reload replaces the post-save reload", async () => {
    let finishPatch = () => {};
    let finishVerify = () => {};
    api.request.mockImplementation(
      (path: string, options?: { method?: string; body?: Record<string, any> }) => {
        if (options?.method === "PATCH") {
          const body = options.body!;
          return new Promise((resolve) => {
            finishPatch = () => {
              current = {
                ...current,
                manifest: body.manifest,
                updated_at: "2026-11-07T00:00:09.000",
              };
              resolve({ updated_at: current.updated_at });
            };
          });
        }
        if (path.endsWith("/verify-endpoint"))
          return new Promise((resolve) => {
            finishVerify = () => resolve({});
          });
        return Promise.resolve({});
      },
    );
    open("events");
    await userEvent.click(await screen.findByRole("checkbox", { name: /message\.created/ }));
    const bar = screen.getByRole("region", { name: "未保存の変更" });
    await userEvent.click(within(bar).getByRole("button", { name: "保存" }));
    await userEvent.click(screen.getByRole("button", { name: "承認済み URL を検証" }));
    // The save returns, and the verify refresh replaces the post-save reload before it is sent.
    finishPatch();
    finishVerify();
    await waitFor(() =>
      expect(api.get.mock.calls.filter(([path]) => path === "/api/apps/echo")).toHaveLength(2),
    );
    await waitFor(() => expect(screen.queryByRole("region", { name: "未保存の変更" })).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("ignores the previous save's reload once another save starts", async () => {
    const held: (() => void)[] = [];
    let hold = false;
    api.get.mockImplementation((path: string) => {
      if (path === "/api/apps/events") return Promise.resolve(catalog);
      if (path !== "/api/apps/echo") return Promise.resolve([]);
      if (!hold) return Promise.resolve(current);
      hold = false;
      // Reads the detail when released, after the second save has committed.
      return new Promise((resolve) => held.push(() => resolve(current)));
    });
    let version = 0;
    let respond = () => {};
    api.request.mockImplementation(
      (_path: string, options?: { method?: string; body?: Record<string, any> }) => {
        if (options?.method !== "PATCH") return Promise.resolve({});
        version += 1;
        current = {
          ...current,
          manifest: options.body!.manifest,
          updated_at: `2026-11-07T00:00:1${version}.000`,
        };
        const result = { updated_at: current.updated_at };
        // The second save commits at once but its response arrives late.
        if (version === 1) return Promise.resolve(result);
        return new Promise((resolve) => {
          respond = () => resolve(result);
        });
      },
    );
    open("events");
    await userEvent.click(await screen.findByRole("checkbox", { name: /message\.created/ }));
    hold = true;
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(held).toHaveLength(1));
    // Edit again and save before the first save's reload has answered.
    await userEvent.click(screen.getByRole("checkbox", { name: /app\.mentioned/ }));
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(version).toBe(2));
    // The first save's reload now reads the second save's version.
    held[0]!();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByRole("alert")).toBeNull();
    respond();
    await waitFor(() =>
      expect(api.get.mock.calls.filter(([path]) => path === "/api/apps/echo")).toHaveLength(3),
    );
    await waitFor(() => expect(screen.queryByRole("region", { name: "未保存の変更" })).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("checkbox", { name: /app\.mentioned/ })).toBeChecked();
  });

  it("reports a save that lands between this save and its reload", async () => {
    api.request.mockImplementation(
      (_path: string, options?: { method?: string; body?: Record<string, any> }) => {
        if (options?.method !== "PATCH") return Promise.resolve({});
        // This save gets T9, then someone else saves (T10) before the reload reads the detail.
        current = {
          ...current,
          manifest: { ...options.body!.manifest, commands: ["other"] },
          updated_at: "2026-11-07T00:00:10.000",
        };
        return Promise.resolve({ updated_at: "2026-11-07T00:00:09.000" });
      },
    );
    open("events");
    await userEvent.click(await screen.findByRole("checkbox", { name: /message\.created/ }));
    const bar = screen.getByRole("region", { name: "未保存の変更" });
    await userEvent.click(within(bar).getByRole("button", { name: "保存" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "ほかの画面で設定が更新されました",
    );
  });

  it("shows the saved bot username right after saving", async () => {
    api.request.mockImplementation(
      (_path: string, options?: { method?: string; body?: Record<string, any> }) => {
        if (options?.method !== "PATCH") return Promise.resolve({});
        current = {
          ...current,
          bot_username: options.body!.bot_username ?? current.bot_username,
          updated_at: "2026-11-07T00:00:09.000",
        };
        return Promise.resolve({ updated_at: current.updated_at });
      },
    );
    open("basic");
    const username = await screen.findByRole("textbox", { name: "Bot のユーザー名" });
    expect(username).toHaveValue("echo_bot");
    await userEvent.clear(username);
    await userEvent.type(username, "echo_new");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(api.get.mock.calls.filter(([path]) => path === "/api/apps/echo")).toHaveLength(2),
    );
    // The realtime user list still says echo_bot; the detail is what the field shows.
    expect(screen.getByRole("textbox", { name: "Bot のユーザー名" })).toHaveValue("echo_new");
    expect(screen.queryByRole("region", { name: "未保存の変更" })).toBeNull();
  });

  it("sends a username changed back before the post-save reload lands", async () => {
    const held: (() => void)[] = [];
    let hold = false;
    api.get.mockImplementation((path: string) => {
      if (path === "/api/apps/events") return Promise.resolve(catalog);
      if (path !== "/api/apps/echo") return Promise.resolve([]);
      if (!hold) return Promise.resolve(current);
      hold = false;
      return new Promise((resolve) => held.push(() => resolve(current)));
    });
    let version = 0;
    api.request.mockImplementation(
      (_path: string, options?: { method?: string; body?: Record<string, any> }) => {
        if (options?.method !== "PATCH") return Promise.resolve({});
        version += 1;
        current = {
          ...current,
          bot_username: options.body!.bot_username ?? current.bot_username,
          updated_at: `2026-11-07T00:00:1${version}.000`,
        };
        return Promise.resolve({ updated_at: current.updated_at });
      },
    );
    open("basic");
    const username = await screen.findByRole("textbox", { name: "Bot のユーザー名" });
    await userEvent.clear(username);
    await userEvent.type(username, "echo_new");
    hold = true;
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(held).toHaveLength(1));
    await userEvent.clear(username);
    await userEvent.type(username, "echo_bot");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(version).toBe(2));
    const patches = api.request.mock.calls.filter(([, options]) => options?.method === "PATCH");
    expect(patches[1]![1].body.bot_username).toBe("echo_bot");
  });

  it("adds the scopes DMs need when they are turned on", async () => {
    open("home");
    await userEvent.click(await screen.findByRole("checkbox", { name: /DM を受け付ける/ }));
    const bar = screen.getByRole("region", { name: "未保存の変更" });
    expect(bar.textContent).toContain("権限");
    await userEvent.click(within(bar).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(patchBody()).toBeDefined());
    expect(patchBody().manifest).toMatchObject({
      dm_enabled: true,
      scopes: ["messages:write", "messages:read", "dm:write"],
    });
  });

  it("locks the scopes DMs need while DMs are on", async () => {
    const view = render(
      <LocaleProvider>
        <AppConsole appId="echo" section="home" />
      </LocaleProvider>,
    );
    await userEvent.click(await screen.findByRole("checkbox", { name: /DM を受け付ける/ }));
    view.rerender(
      <LocaleProvider>
        <AppConsole appId="echo" section="permissions" />
      </LocaleProvider>,
    );
    const scope = await screen.findByRole("checkbox", { name: /dm:write/ });
    expect(scope).toBeChecked();
    expect(scope).toBeDisabled();
    expect(scope.closest("label")?.textContent).toContain("dm_enabled");
  });

  it("adds the scope workspace-wide commands need and leaves the default out of the save", async () => {
    open("interactivity");
    expect(
      await screen.findByRole("radio", { name: /Bot が参加しているチャンネル/ }),
    ).toBeChecked();
    await userEvent.click(
      screen.getByRole("radio", { name: /利用者が見られるすべての公開チャンネル/ }),
    );
    const bar = screen.getByRole("region", { name: "未保存の変更" });
    expect(bar.textContent).toContain("権限");
    await userEvent.click(within(bar).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(patchBody()).toBeDefined());
    expect(patchBody().manifest).toMatchObject({
      command_availability: "workspace",
      scopes: ["messages:write", "messages:read.addressed"],
    });
  });

  it("does not send the default command availability", async () => {
    open("events");
    await userEvent.click(await screen.findByRole("checkbox", { name: /message\.created/ }));
    const bar = screen.getByRole("region", { name: "未保存の変更" });
    await userEvent.click(within(bar).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(patchBody()).toBeDefined());
    expect(patchBody().manifest).not.toHaveProperty("command_availability");
  });

  it("warns administrators about events from channels the bot has not joined", async () => {
    api.admin = true;
    current = {
      ...current,
      status: "pending",
      manifest: {
        ...current.manifest,
        scopes: ["messages:write", "messages:read.addressed", "messages:write.unjoined"],
        command_availability: "workspace",
      },
    };
    open("install");
    const warning = await screen.findByText(
      "この設定では、Bot が参加していないチャンネルでも App が動作します",
    );
    const list = within(warning.parentElement!.parentElement!).getAllByRole("listitem");
    expect(list.map((item) => item.textContent)).toEqual([
      expect.stringContaining("messages:read.addressed"),
      expect.stringContaining("利用者が見られるすべての公開チャンネル"),
      expect.stringContaining("messages:write.unjoined"),
    ]);
    expect(
      screen.getByRole("button", { name: /リビジョン 2 を承認してインストール/ }),
    ).toBeVisible();
  });

  it("shows no approval warning for apps limited to joined channels", async () => {
    api.admin = true;
    current = { ...current, status: "pending" };
    open("install");
    await screen.findByRole("button", { name: /リビジョン 2 を承認してインストール/ });
    expect(
      screen.queryByText("この設定では、Bot が参加していないチャンネルでも App が動作します"),
    ).toBeNull();
  });

  it("does not offer DMs to notification-only apps", async () => {
    current = { ...current, manifest: { notification_only: true, scopes: [], events: [] } };
    open("home");
    expect(await screen.findByRole("checkbox", { name: /DM を受け付ける/ })).toBeDisabled();
    expect(screen.getByText("通知専用 App では DM を受け付けられません。")).toBeVisible();
  });

  it("verifies the approved URL and says the edited one needs re-approval", async () => {
    open("events");
    const verification = (
      await screen.findByRole("heading", { name: "承認済み URL の検証" })
    ).closest("section")!;
    expect(verification.textContent).toContain("https://example.com/approved");
    expect(verification.textContent).toContain(
      "編集中の URL（https://example.com/draft）は再承認後に検証できます。",
    );
    await userEvent.click(
      within(verification).getByRole("button", { name: "承認済み URL を検証" }),
    );
    await waitFor(() =>
      expect(api.request).toHaveBeenCalledWith("/api/apps/echo/actions/verify-endpoint", {
        method: "POST",
      }),
    );
  });

  it("does not offer verification before the first approval", async () => {
    current = { ...current, status: "draft", installation: null };
    open("events");
    const verification = (
      await screen.findByRole("heading", { name: "承認済み URL の検証" })
    ).closest("section")!;
    expect(verification.textContent).toContain("承認後に検証できます。");
    expect(within(verification).queryByRole("button")).toBeNull();
  });

  it("shows the signing secret on request and the bot token only once", async () => {
    api.request.mockImplementation((path: string) =>
      Promise.resolve(
        path.endsWith("/connection")
          ? { signing_secret: "zoo_sign_secret" }
          : path.endsWith("/token")
            ? { access_token: "zoo_at_x" }
            : {},
      ),
    );
    open("credentials");
    expect(await screen.findByText(/表示するたびに監査履歴に記録されます/)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "表示" }));
    await waitFor(() => expect(screen.getByDisplayValue("zoo_sign_secret")).toBeInTheDocument());
    await userEvent.click(screen.getByRole("button", { name: "トークンを発行" }));
    expect(await screen.findByText(/この値は今だけ表示されます/)).toBeVisible();
  });

  it("keeps revoking credentials whose refresh token still works", async () => {
    const hour = 60 * 60 * 1000;
    const at = (offset: number) => new Date(Date.now() + offset).toISOString();
    const base = api.get.getMockImplementation()!;
    api.get.mockImplementation((path: string) =>
      path === "/api/apps/echo/records/credentials"
        ? Promise.resolve([
            {
              id: "refreshable-1",
              user_id: null,
              scopes: ["messages:write"],
              expires_at: at(-2 * hour),
              refresh_expires_at: at(24 * hour),
              revoked_at: null,
            },
            {
              id: "expired-22",
              user_id: null,
              scopes: ["messages:write"],
              expires_at: at(-40 * 24 * hour),
              refresh_expires_at: at(-10 * 24 * hour),
              revoked_at: null,
            },
          ])
        : base(path),
    );
    open("credentials");
    const refreshable = (await screen.findByText("refresha")).closest("li")!;
    expect(refreshable.textContent).toContain("アクセストークンは期限切れ");
    await userEvent.click(within(refreshable).getByRole("button", { name: "失効" }));
    await waitFor(() =>
      expect(api.request).toHaveBeenCalledWith("/api/apps/echo/credentials/refreshable-1", {
        method: "DELETE",
      }),
    );
    const expired = screen.getByText("expired-").closest("li")!;
    expect(expired.textContent).toContain("期限切れ");
    expect(within(expired).queryByRole("button")).toBeNull();
  });

  it("rejects malformed manifest JSON without saving", async () => {
    open("manifest");
    const manifest = await screen.findByRole("textbox", { name: "App設定（JSON）" });
    await userEvent.clear(manifest);
    await userEvent.type(manifest, "invalid JSON");
    await userEvent.click(screen.getByRole("button", { name: "反映" }));
    expect(screen.getByRole("alert").textContent).toContain(
      "Manifestに有効なJSONを入力してください。",
    );
    expect(screen.queryByRole("region", { name: "未保存の変更" })).toBeNull();
    expect(patchBody()).toBeUndefined();
  });

  it("limits webhooks to managed channels and counts the rest", async () => {
    current = { ...current, manifest: { notification_only: true, scopes: [], events: [] } };
    open("webhooks");
    const hooks = (await screen.findByRole("heading", { name: "この App の Webhook" })).closest(
      "section",
    )!;
    expect(await within(hooks).findByText("#deploys")).toBeVisible();
    expect(screen.getByText(/ほかに 2 件あります/)).toBeVisible();
    const channel = screen.getByRole("combobox", { name: "投稿先チャンネル" });
    expect(within(channel).queryByRole("option", { name: "#alerts" })).toBeNull();
    await userEvent.selectOptions(channel, "mine");
    await userEvent.click(screen.getByRole("button", { name: "作成" }));
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith("/api/channels/mine/webhooks", {
        name: "Webhook",
        app_id: "echo",
      }),
    );
  });

  it("reloads the app after a webhook is removed", async () => {
    current = { ...current, manifest: { notification_only: true, scopes: [], events: [] } };
    open("webhooks");
    const hooks = (await screen.findByRole("heading", { name: "この App の Webhook" })).closest(
      "section",
    )!;
    await within(hooks).findByText("#deploys");
    // The server disables a notification-only app when its last webhook is removed.
    current = { ...current, status: "disabled" };
    await userEvent.click(within(hooks).getByRole("button", { name: "削除" }));
    await userEvent.click(within(hooks).getByRole("button", { name: "実行" }));
    await waitFor(() =>
      expect(api.delete).toHaveBeenCalledWith("/api/channels/mine/webhooks/hook"),
    );
    await waitFor(() => expect(screen.queryByRole("button", { name: "作成" })).toBeNull());
    expect(screen.getByRole("heading", { level: 1 }).parentElement!.textContent).toContain("無効");
  });

  it("names the manifest field that has the wrong type", async () => {
    open("manifest");
    const manifest = await screen.findByRole("textbox", { name: "App設定（JSON）" });
    // Replace the whole value at once; clearing a long controlled textarea is unreliable here.
    fireEvent.change(manifest, { target: { value: '{"scopes":42}' } });
    await userEvent.click(screen.getByRole("button", { name: "反映" }));
    expect(screen.getByRole("alert").textContent).toContain("「scopes」");
    expect(screen.queryByRole("region", { name: "未保存の変更" })).toBeNull();
  });

  it("hides incoming webhooks for regular apps", async () => {
    open("basic");
    await screen.findByRole("textbox", { name: "App名" });
    const nav = screen.getByRole("navigation", { name: "設定項目" });
    expect(within(nav).queryByRole("button", { name: "Incoming Webhook" })).toBeNull();
  });

  it("switches sections with a select on narrow screens", async () => {
    await page.viewport(390, 800);
    open("basic");
    const sections = await screen.findByRole("combobox", { name: "設定項目" });
    expect(screen.queryByRole("navigation", { name: "設定項目" })).toBeNull();
    await userEvent.selectOptions(sections, "events");
    expect(api.navigate).toHaveBeenCalledWith({
      to: "/apps/$appId",
      params: { appId: "echo" },
      search: { section: "events" },
      replace: true,
    });
  });

  it("shows a standard app read-only, without deletion, with its own disable warning", async () => {
    api.admin = true;
    current = {
      ...current,
      owner_id: "bot",
      system_key: "zoobot",
      status: "pending",
      manifest: { ...current.manifest, transport: "websocket" },
      installation: {
        ...current.installation!,
        transport: "websocket",
        rate_limit_per_minute: 600,
      },
    } as AppDetail;
    open("install");
    expect((await screen.findByRole("note")).textContent).toContain(
      "Zoo に同梱された標準 App です",
    );
    expect(screen.getByText(/標準 App$/)).toBeVisible();
    expect(screen.getByText("App API の上限: 1 分あたり 600 リクエスト")).toBeVisible();
    expect(screen.getByText(/標準 App は削除できませんが、無効化はできます/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Appを削除" })).toBeNull();
    // Administrators still approve and disable it.
    expect(
      screen.getByRole("button", { name: /リビジョン 2 を承認してインストール/ }),
    ).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: "無効化" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("リマインダーなど");
  });

  it("opens the management screen from the server's can_manage even when the cached admin flag is stale", async () => {
    api.admin = false;
    current = { ...current, owner_id: "someone-else", can_manage: true };
    open("basic");
    expect(await screen.findByDisplayValue("Echo")).toBeEnabled();
    expect(screen.queryByText("この App は閲覧のみです")).toBeNull();
  });

  it("fetches the detail again when the administrator flag changes", async () => {
    api.admin = false;
    current = { ...current, owner_id: "someone-else", can_manage: false };
    const view = open("basic");
    await screen.findByText(/コラボレーターだけ/);
    const calls = () => api.get.mock.calls.filter(([path]) => path === "/api/apps/echo").length;
    const before = calls();
    api.admin = true;
    current = { ...current, can_manage: true };
    view.rerender(
      <LocaleProvider>
        <AppConsole appId="echo" section="basic" />
      </LocaleProvider>,
    );
    await waitFor(() => expect(calls()).toBeGreaterThan(before));
    expect(await screen.findByDisplayValue("Echo")).toBeEnabled();
  });

  it("leaves the editor when a reload after a permission change is refused", async () => {
    api.admin = true;
    current = { ...current, owner_id: "someone-else", can_manage: true, status: "draft" };
    const view = open("basic");
    expect(await screen.findByDisplayValue("Echo")).toBeEnabled();
    api.get.mockImplementation((path: string) =>
      path === "/api/apps/echo"
        ? Promise.reject(new ApiError(403, "forbidden"))
        : Promise.resolve([]),
    );
    api.admin = false;
    view.rerender(
      <LocaleProvider>
        <AppConsole appId="echo" section="basic" />
      </LocaleProvider>,
    );
    expect(await screen.findByText("この App を管理する権限がなくなりました。")).toBeVisible();
    expect(screen.queryByDisplayValue("Echo")).toBeNull();
  });

  it("lets the developer add and remove collaborators", async () => {
    open("collaborators");
    expect(await screen.findByText("Kai Kato (@kai)")).toBeVisible();
    await userEvent.type(screen.getByRole("textbox", { name: "メンバーを検索" }), "sam");
    await userEvent.click(
      await screen.findByRole("button", { name: "Sam Sato をコラボレーターに追加" }),
    );
    expect(api.request).toHaveBeenCalledWith("/api/apps/echo/collaborators/sam", {
      method: "PUT",
    });
    await userEvent.click(screen.getByRole("button", { name: "外す" }));
    await userEvent.click(await screen.findByRole("button", { name: "外す", hidden: false }));
    await waitFor(() =>
      expect(api.request).toHaveBeenCalledWith("/api/apps/echo/collaborators/kai", {
        method: "DELETE",
      }),
    );
  });

  it("returns to the list when a collaborator leaves the app", async () => {
    current = { ...current, owner_id: "someone-else", can_manage: true, role: "collaborator" };
    api.get.mockImplementation((path: string) =>
      path === "/api/apps/echo"
        ? Promise.resolve(current)
        : path === "/api/apps/echo/collaborators"
          ? Promise.resolve([
              { user_id: "me", added_by: "kai", created_at: "2026-12-01T00:00:00Z" },
            ])
          : Promise.resolve([]),
    );
    open("collaborators");
    await userEvent.click(await screen.findByRole("button", { name: "抜ける" }));
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "外す" }),
    );
    await waitFor(() => expect(api.navigate).toHaveBeenCalledWith({ to: "/apps" }));
    expect(api.request).toHaveBeenCalledWith("/api/apps/echo/collaborators/me", {
      method: "DELETE",
    });
  });

  it("lists the exact user name first even when many people match", async () => {
    people.extra.push(
      ...Array.from({ length: 9 }, (_, index) => ({
        id: `sato${index}`,
        display_name: "Sato",
        user_name: `sato${index}x`,
      })),
      { id: "satoexact", display_name: "Sato", user_name: "sato" },
    );
    open("collaborators");
    await screen.findByText("Kai Kato (@kai)");
    await userEvent.type(screen.getByRole("textbox", { name: "メンバーを検索" }), "sato");
    expect(await screen.findByText("@sato")).toBeVisible();
  });

  it("shows collaborators who cannot add anyone or delete the app", async () => {
    current = { ...current, owner_id: "someone-else", can_manage: true, role: "collaborator" };
    open("collaborators");
    expect(await screen.findByText("Kai Kato (@kai)")).toBeVisible();
    expect(screen.queryByRole("textbox", { name: "メンバーを検索" })).toBeNull();
    expect(screen.queryByRole("button", { name: "外す" })).toBeNull();
  });

  it("hides app deletion from collaborators but not from the developer", async () => {
    open("install");
    expect(await screen.findAllByRole("button", { name: "Appを削除" })).not.toHaveLength(0);
    cleanup();
    current = { ...current, owner_id: "someone-else", can_manage: true, role: "collaborator" };
    open("install");
    await screen.findByRole("button", { name: "無効化" });
    expect(screen.queryByRole("button", { name: "Appを削除" })).toBeNull();
  });

  it("does not let anyone edit a standard app's configuration", async () => {
    api.admin = true;
    current = { ...current, owner_id: "bot", system_key: "zoobot" };
    open("basic");
    const name = await screen.findByDisplayValue("Echo");
    expect(name).toBeDisabled();
    fireEvent.change(name, { target: { value: "Renamed" } });
    expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
    expect(api.request).not.toHaveBeenCalledWith(
      "/api/apps/echo",
      expect.objectContaining({ method: "PATCH" }),
    );
  });

  it("keeps the event filter usable while a standard app's subscriptions stay read-only", async () => {
    api.admin = true;
    current = { ...current, owner_id: "bot", system_key: "zoobot" };
    open("events");
    const created = await screen.findByRole("checkbox", { name: /message\.created/ });
    expect(created).toBeDisabled();
    for (const radio of screen.getAllByRole("radio")) expect(radio).toBeDisabled();
    const filter = screen.getByRole("textbox", { name: "イベントを検索" });
    expect(filter).toBeEnabled();
    await userEvent.type(filter, "mentioned");
    await waitFor(() =>
      expect(screen.queryByRole("checkbox", { name: /message\.created/ })).toBeNull(),
    );
    expect(screen.getByRole("checkbox", { name: /app\.mentioned/ })).toBeDisabled();
    expect(screen.queryByRole("region", { name: "未保存の変更" })).toBeNull();
  });

  it("lists unjoined-channel posts apart from the audit log and loads older pages", async () => {
    const entry = (id: string, action: string, minute: number) => ({
      id,
      actor_id: "me",
      action,
      created_at: `2026-11-07T00:${String(minute % 60).padStart(2, "0")}:00Z`,
    });
    const posts = Array.from({ length: 100 }, (_, index) =>
      entry(`post-${index}`, `unjoined.posted grant:g${index} channel:c`, 59 - (index % 60)),
    );
    api.get.mockImplementation((path: string) => {
      if (path === "/api/apps/echo") return Promise.resolve(current);
      if (path === "/api/lime/echo/versions") return Promise.resolve({ items: [] });
      if (path === "/api/apps/events") return Promise.resolve(catalog);
      if (path === "/api/apps/echo/records/audit")
        return Promise.resolve([entry("admin", "app.installed", 0)]);
      if (path === "/api/apps/echo/records/audit?category=posts") return Promise.resolve(posts);
      if (path.startsWith("/api/apps/echo/records/audit?category=posts&"))
        return Promise.resolve([entry("older", "unjoined.deleted message:m channel:c", 1)]);
      return Promise.resolve([]);
    });
    open("history");
    const section = async (title: string) =>
      (await screen.findByRole("heading", { name: title })).closest("section") as HTMLElement;
    const admin = await section("監査履歴");
    const postLog = await section("参加していないチャンネルへの投稿の記録");
    await within(admin).findByText("app.installed");
    expect(within(admin).queryByText(/^unjoined\./)).toBeNull();
    expect(within(postLog).queryByText("app.installed")).toBeNull();
    expect(within(postLog).getAllByText(/^unjoined\.posted/)).toHaveLength(100);
    fireEvent.click(within(postLog).getByRole("button", { name: "さらに読み込む" }));
    await within(postLog).findByText("unjoined.deleted message:m channel:c");
    expect(within(admin).queryByText("unjoined.deleted message:m channel:c")).toBeNull();
    const last = posts[99]!;
    const query = new URLSearchParams({
      category: "posts",
      before_at: last.created_at,
      before_id: last.id,
    });
    expect(api.get).toHaveBeenCalledWith(`/api/apps/echo/records/audit?${query}`);
    // A short page ends the list.
    expect(screen.queryByRole("button", { name: "さらに読み込む" })).toBeNull();
  });

  it("confirms deletion and returns to the app list", async () => {
    open("install");
    await userEvent.click(await screen.findByRole("button", { name: "Appを削除" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("「Echo」を削除しますか？");
    await userEvent.click(within(dialog).getByRole("button", { name: "Appを削除" }));
    await waitFor(() =>
      expect(api.request).toHaveBeenCalledWith("/api/apps/echo/actions/delete", { method: "POST" }),
    );
    await waitFor(() => expect(api.navigate).toHaveBeenCalledWith({ to: "/apps" }));
  });
});
