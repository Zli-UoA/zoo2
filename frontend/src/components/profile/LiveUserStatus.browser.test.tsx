import "../../styles.css";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { LocaleProvider } from "../i18n/LocaleProvider";
import { ApiError } from "../../lib/api/client";
import { LiveUserStatus } from "./LiveUserStatus";
import { useStatusView } from "./status-context";

type Call = [string, { method?: string; body?: Record<string, unknown> }?];
const state = vi.hoisted(() => ({
  /** The toasts shown, by kind and text. */
  toasts: [] as [string, string][],
  rows: [] as Record<string, unknown>[],
  profile: {} as Record<string, unknown>,
  failPatch: false,
  restored: false,
  others: { peer: "active" } as Record<string, string>,
  ready: true,
  synced: true,
  profileId: "",
  settings: false,
  /** Users in a long scrolled list (only its first rows are on screen). */
  list: [] as string[],
  outside: { status_emoji: "🌙", status_text: "", status_expires_at: null } as Record<
    string,
    string | null
  >,
  request: vi.fn(),
  get: vi.fn(),
  desktop: false,
  windowVisible: true,
  /** The handler of `zoo://main-window`, to show the window again. */
  windowEvents: null as ((visible: boolean) => void) | null,
  desktopOrder: [] as string[],
  setDnd: vi.fn(),
  holdDnd: vi.fn(),
  // The real collections context keeps one config object for the session.
  collections: { config: {} as Record<string, unknown> },
}));
vi.mock("sonner", () => ({
  toast: {
    warning: (text: string) => state.toasts.push(["warning", text]),
    error: (text: string) => state.toasts.push(["error", text]),
    info: (text: string) => state.toasts.push(["info", text]),
  },
}));
vi.mock("../../hooks/useCurrentUser", () => ({
  useCurrentUser: () => ({
    currentUserId: "me",
    me: { id: "me", user_name: "alice", display_name: "Alice" },
    isRestored: state.restored,
  }),
}));
vi.mock("../../hooks/useRealtime", () => ({
  useUsers: () => ({ data: state.rows, isReady: state.ready }),
  useUsersNetworkSynced: () => state.synced,
}));
vi.mock("../../lib/electric/collections-context", () => ({
  useCollections: () => state.collections,
  // The editor reads the shared account list (no list in these tests).
  useOptionalCollections: () => null,
}));
vi.mock("../../lib/desktop", () => ({
  desktopListen: async (_event: string, handler: (visible: boolean) => void) => {
    // Registering the listener takes a round trip to the app.
    await new Promise((resolve) => setTimeout(resolve, 20));
    state.windowEvents = handler;
    state.desktopOrder.push("listen");
    return () => {};
  },
  desktopMainWindowVisible: async () => {
    state.desktopOrder.push("visible");
    return state.windowVisible;
  },
  desktopSetDnd: state.setDnd,
  desktopHoldNotifications: state.holdDnd,
  isDesktopSession: () => state.desktop,
}));
vi.mock("../../lib/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/api/client")>()),
  createConfiguredApiClient: () => ({ request: state.request, get: state.get }),
}));

function Slots() {
  const status = useStatusView();
  return (
    <>
      <span data-testid="peer">
        {status?.emoji("peer")}
        {status?.badge("peer")}
      </span>
      <span data-testid="me">{status?.badge("me")}</span>
      <span data-testid="stale">{status?.emoji("stale")}</span>
      <span data-testid="outside">{status?.emoji("outside", state.outside)}</span>
      {status?.account}
      {state.settings && <div data-testid="settings">{status?.settings}</div>}
      {state.profileId && <div data-testid="profile">{status?.profile(state.profileId)}</div>}
      {state.list.length > 0 && (
        <div style={{ height: 100, overflowY: "auto" }}>
          {state.list.map((id) => (
            <div key={id} data-testid={`row-${id}`} style={{ height: 40, position: "relative" }}>
              {status?.badge(id)}
            </div>
          ))}
        </div>
      )}
    </>
  );
}

function renderSlots() {
  return render(
    <LocaleProvider>
      <LiveUserStatus>
        <Slots />
      </LiveUserStatus>
    </LocaleProvider>,
  );
}

function calls(path: string) {
  return (state.request.mock.calls as Call[]).filter(([p]) => p === path);
}

/** The bodies of the own-profile saves, in order. */
function patchBodies() {
  return calls("/api/users/me/profile").map(([, init]) => init!.body!);
}

/**
 * Answers the own-profile saves in turn (an Error rejects, a function gets the request); the
 * heartbeats and queries keep their default answers.
 */
function answerPatches(...answers: unknown[]) {
  const respond = state.request.getMockImplementation()!;
  state.request.mockImplementation(async (path: string, options: Call[1]) => {
    if (path !== "/api/users/me/profile") return respond(path, options);
    const next = answers.shift();
    if (next instanceof Error) throw next;
    return typeof next === "function" ? (next as (init: Call[1]) => unknown)(options) : next;
  });
}

async function openMenu() {
  await userEvent.click(await screen.findByRole("button", { name: "Alice のメニュー" }));
}

const DAY = 86_400_000;

describe("LiveUserStatus", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    state.outside = { status_emoji: "🌙", status_text: "", status_expires_at: null };
    localStorage.setItem("zoo:locale", "ja");
    localStorage.removeItem("zoo:presence:activity:me");
    state.failPatch = false;
    state.desktop = false;
    state.windowVisible = true;
    state.windowEvents = null;
    state.desktopOrder = [];
    state.setDnd.mockReset();
    state.holdDnd.mockReset();
    state.restored = false;
    state.ready = true;
    state.others = { peer: "active" };
    state.profile = {
      id: "me",
      status_text: "",
      status_emoji: "",
      presence: "active",
      presence_override: "auto",
      dnd_until: null,
    };
    state.get.mockReset();
    state.get.mockImplementation(async () => state.profile);
    state.request.mockReset();
    state.request.mockImplementation(async (path: string, options: Call[1]) => {
      if (path === "/api/presence/heartbeat")
        return { presence: state.profile.presence_override === "away" ? "away" : "active" };
      if (path === "/api/presence/query") {
        const users = (options?.body?.users ?? []) as { user_id: string }[];
        return {
          users: users
            .filter((u) => state.others[u.user_id])
            .map((u) => ({ user_id: u.user_id, presence: state.others[u.user_id] })),
        };
      }
      if (path === "/api/users/me/profile") {
        if (state.failPatch) throw new Error("offline");
        const { base_rev: _base, ...body } = options?.body ?? {};
        state.profile = { ...state.profile, ...body };
        // A profile with a revision gets a new one with every save, as on the server.
        if (typeof state.profile.profile_rev === "number") state.profile.profile_rev += 1;
        if (options?.body?.presence) state.profile.presence_override = options.body.presence;
        return state.profile;
      }
      throw new Error(`unexpected ${path}`);
    });
    state.synced = true;
    state.profileId = "";
    state.settings = false;
    localStorage.removeItem("zoo:time-zone:detected:me");
    state.list = [];
    state.toasts = [];
    state.collections = { config: {} };
    state.rows = [
      { id: "me", user_name: "alice", display_name: "Alice", status_text: "", status_emoji: "" },
      {
        id: "peer",
        user_name: "bob",
        display_name: "Bob",
        status_text: "昼休み",
        status_emoji: "🍱",
        status_expires_at: "2999-01-01 00:00:00+00",
      },
      {
        id: "stale",
        user_name: "carol",
        display_name: "Carol",
        status_text: "古い",
        status_emoji: "📚",
        status_expires_at: "2000-01-01 00:00:00+00",
      },
    ];
  });

  it("shows roster statuses and the lamps of shown users from one shared query", async () => {
    renderSlots();
    await waitFor(() => expect(screen.getByTestId("peer").textContent).toContain("🍱"));
    expect(screen.getByTestId("stale").textContent).toBe("");
    expect(screen.getByTestId("outside").textContent).toContain("🌙");
    await waitFor(() => expect(screen.getByTestId("peer").textContent).toContain("アクティブ"));
    const queries = calls("/api/presence/query");
    expect(queries).toHaveLength(1);
    expect(queries[0]![1]?.body).toEqual({ users: [{ user_id: "peer" }] });
    // Only the own profile is read; other users come from the roster.
    expect(state.get).toHaveBeenCalledTimes(1);
    // Opening zoo reports activity with the time left until the idle limit.
    await waitFor(() => expect(calls("/api/presence/heartbeat").length).toBeGreaterThan(0));
    expect(calls("/api/presence/heartbeat")[0]![1]?.body).toEqual({ remaining_seconds: 3600 });
  });

  it("asks for the lamps on screen first when a long list mounts more than 100 users", async () => {
    state.list = Array.from({ length: 30 }, (_, i) => `m${i}`);
    const view = renderSlots();
    await waitFor(() => expect(calls("/api/presence/query")).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    // 100 more rows below the fold mount later (newer), while the top rows stay on screen.
    state.list = Array.from({ length: 130 }, (_, i) => `m${i}`);
    view.rerender(
      <LocaleProvider>
        <LiveUserStatus>
          <Slots />
        </LiveUserStatus>
      </LocaleProvider>,
    );
    await waitFor(() => expect(calls("/api/presence/query")).toHaveLength(2), { timeout: 8_000 });
    const asked = (
      calls("/api/presence/query")[1]![1]?.body as { users: { user_id: string }[] }
    ).users.map((u) => u.user_id);
    expect(asked).toHaveLength(100);
    expect(asked).toEqual(expect.arrayContaining(["m0", "m1"]));
  });

  it("keeps statuses and the own menu without presence while showing restored offline data", async () => {
    state.restored = true;
    renderSlots();
    await waitFor(() => expect(screen.getByTestId("peer").textContent).toContain("🍱"));
    await openMenu();
    expect(
      await screen.findByRole("menuitem", { name: /ステータスを更新する/ }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /ログイン状態を/ })).not.toBeInTheDocument();
    expect(screen.getByTestId("peer").textContent).not.toContain("アクティブ");
    expect(state.request).not.toHaveBeenCalled();
  });

  it("saves all status fields together and keeps the input when saving fails", async () => {
    renderSlots();
    await openMenu();
    await userEvent.click(await screen.findByRole("menuitem", { name: /ステータスを更新する/ }));
    const dialog = await screen.findByRole("dialog", { name: "ステータスを編集" });
    await userEvent.type(screen.getByRole("textbox", { name: "ステータス" }), "会議中");
    state.failPatch = true;
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await screen.findByRole("alert");
    expect(screen.getByRole("textbox", { name: "ステータス" })).toHaveValue("会議中");
    state.failPatch = false;
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(calls("/api/users/me/profile").at(-1)![1]).toMatchObject({
      method: "PATCH",
      body: { status_text: "会議中", status_emoji: "", status_expires_at: null, base_rev: 0 },
    });
  });

  it("switches to manual away and back, then reports activity at once", async () => {
    renderSlots();
    await openMenu();
    await userEvent.click(await screen.findByRole("menuitem", { name: /ログイン状態を/ }));
    await waitFor(() =>
      expect(calls("/api/users/me/profile").at(-1)![1]?.body).toEqual({ presence: "away" }),
    );
    const before = calls("/api/presence/heartbeat").length;
    await openMenu();
    await userEvent.click(await screen.findByRole("menuitem", { name: /アクティブ.*変更/ }));
    await waitFor(() =>
      expect(calls("/api/users/me/profile").at(-1)![1]?.body).toEqual({ presence: "auto" }),
    );
    await waitFor(() => expect(calls("/api/presence/heartbeat").length).toBeGreaterThan(before));
  });

  it("offers manual away while automatic, even when the lease has run out", async () => {
    // Away only because no heartbeat got through; not set by hand.
    state.profile = { ...state.profile, presence: "away" };
    const respond = state.request.getMockImplementation()!;
    state.request.mockImplementation(async (path: string, options: Call[1]) => {
      if (path === "/api/presence/heartbeat") throw new Error("offline");
      return respond(path, options);
    });
    renderSlots();
    await waitFor(() => expect(state.get).toHaveBeenCalled());
    await openMenu();
    await userEvent.click(await screen.findByRole("menuitem", { name: /ログイン状態を/ }));
    await waitFor(() =>
      expect(calls("/api/users/me/profile").at(-1)![1]?.body).toEqual({ presence: "away" }),
    );
  });

  it("pauses notifications for the chosen period and resumes them", async () => {
    renderSlots();
    await openMenu();
    await userEvent.hover(await screen.findByRole("menuitem", { name: /通知/ }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "30分" }));
    await waitFor(() => {
      const body = calls("/api/users/me/profile").at(-1)?.[1]?.body;
      expect(typeof body?.dnd_until).toBe("string");
      const left = Date.parse(body!.dnd_until as string) - Date.now();
      expect(left).toBeGreaterThan(29 * 60_000);
      expect(left).toBeLessThanOrEqual(30 * 60_000);
    });
    await openMenu();
    await userEvent.hover(await screen.findByRole("menuitem", { name: /通知.*オフ/ }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "通知を再開" }));
    await waitFor(() =>
      expect(calls("/api/users/me/profile").at(-1)![1]?.body).toEqual({ dnd_until: null }),
    );
  });

  it("keeps the menu's actions as opened when the setting changes elsewhere meanwhile", async () => {
    state.profile = { ...state.profile, profile_rev: 1 };
    renderSlots();
    await waitFor(() => expect(state.get).toHaveBeenCalled());
    await openMenu();
    const toggle = await screen.findByRole("menuitem", { name: /ログイン状態を/ });
    // Another tab learns that another device set manual away (a newer revision).
    const other = new BroadcastChannel("zoo:presence:own:me");
    other.postMessage({
      kind: "profile",
      profile: { ...state.profile, presence_override: "away", profile_rev: 2 },
    });
    other.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The item under the pointer is still the one that was shown, and does what it said, from
    // the revision it showed: the change made elsewhere meanwhile is not overwritten silently.
    expect(toggle.textContent).toContain("ログイン状態を");
    await userEvent.click(toggle);
    await waitFor(() => expect(patchBodies()).toHaveLength(1));
    expect(patchBodies()[0]).toMatchObject({ presence: "away", base_rev: 1 });
  });

  it("resumes from the revision the menu showed, so a longer pause saved meanwhile is kept", async () => {
    const soon = new Date(Date.now() + 30 * 60_000).toISOString();
    const later = new Date(Date.now() + 2 * 3600_000).toISOString();
    state.profile = { ...state.profile, dnd_until: soon, profile_rev: 5 };
    const newer = { ...state.profile, dnd_until: later, profile_rev: 6 };
    answerPatches(new ApiError(409, "conflict", { error: "profile_conflict", profile: newer }));
    renderSlots();
    await waitFor(() => expect(state.get).toHaveBeenCalled());
    await openMenu();
    await userEvent.hover(await screen.findByRole("menuitem", { name: /通知.*オフ/ }));
    const resume = await screen.findByRole("menuitem", { name: "通知を再開" });
    // Another device lengthens the pause to 2 hours; this tab reads it (revision 6).
    const other = new BroadcastChannel("zoo:presence:own:me");
    other.postMessage({ kind: "profile", profile: newer });
    other.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await userEvent.click(resume);
    // Sent from revision 5 (what the menu showed): the server answers 409 instead of
    // cancelling the newer pause, and the newer pause stays.
    await waitFor(() => expect(patchBodies()).toHaveLength(1));
    expect(patchBodies()[0]).toEqual({ dnd_until: null, base_rev: 5 });
    await waitFor(() =>
      expect(state.toasts).toEqual([["warning", expect.stringContaining("保存されている設定")]]),
    );
    await openMenu();
    await userEvent.hover(await screen.findByRole("menuitem", { name: /通知.*オフ/ }));
    expect(await screen.findByRole("menuitem", { name: "通知を再開" })).toBeInTheDocument();
  });

  it("does not claim notifications are on while the own settings are unread, and reads on opening", async () => {
    state.get.mockRejectedValue(new Error("offline"));
    renderSlots();
    await waitFor(() => expect(state.get).toHaveBeenCalledTimes(1));
    await openMenu();
    const menu = await screen.findByRole("menu");
    expect(menu.textContent).toContain("確認中");
    expect(menu.textContent).not.toContain("オン");
    // Opening the menu read them again.
    await waitFor(() => expect(state.get).toHaveBeenCalledTimes(2));
  });

  it("reports only the latest of presence operations in a row", async () => {
    state.profile = { ...state.profile, presence: "away", presence_override: "away" };
    renderSlots();
    await waitFor(() => expect(screen.getByTestId("me").textContent).toBe("離席中"));
    await waitFor(() => expect(calls("/api/presence/heartbeat").length).toBeGreaterThan(0));
    // The report of "set active" hangs and then fails, after the user set away again.
    const respond = state.request.getMockImplementation()!;
    let fail!: () => void;
    state.request.mockImplementation(async (path: string, options: Call[1]) => {
      if (path !== "/api/presence/heartbeat") return respond(path, options);
      await new Promise<void>((resolve) => (fail = resolve));
      throw new Error("offline");
    });
    const beats = calls("/api/presence/heartbeat").length;
    await openMenu();
    await userEvent.click(await screen.findByRole("menuitem", { name: /アクティブに変更/ }));
    await waitFor(() => expect(calls("/api/presence/heartbeat")).toHaveLength(beats + 1));
    await openMenu();
    await userEvent.click(await screen.findByRole("menuitem", { name: /離席中に変更/ }));
    await waitFor(() => expect(patchBodies()).toHaveLength(2));
    fail();
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The older operation's failed report does not warn after the later one succeeded.
    expect(state.toasts).toEqual([]);
  });

  it("keeps an automatic away from an older tab out of manual away", async () => {
    renderSlots();
    await waitFor(() => expect(screen.getByTestId("me").textContent).toBe("アクティブ"));
    // A tab of b3612db0 sends the lamp as `presence` and the manual setting as `override`.
    const older = new BroadcastChannel("zoo:presence:own:me");
    older.postMessage({ kind: "presence", presence: "away", override: "auto", sentAt: Date.now() });
    older.close();
    // The message has arrived (the own lamp went away) before the menu opens.
    await waitFor(() => expect(screen.getByTestId("me").textContent).toBe("離席中"));
    await openMenu();
    const toggle = await screen.findByRole("menuitem", { name: /ログイン状態を/ });
    expect(toggle.textContent).toContain("離席中に変更");
    expect(screen.getByRole("menu").textContent).not.toContain("アクティブに変更");
  });

  it("does not report activity from a desktop page loaded while the window is only in the tray", async () => {
    state.desktop = true;
    state.windowVisible = false;
    renderSlots();
    // The own profile is read, but no heartbeat leaves while the window stays in the tray.
    await waitFor(() => expect(state.get).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(calls("/api/presence/heartbeat")).toHaveLength(0);
    // The state is read only after the listener is in place, so no change falls in between.
    expect(state.desktopOrder).toEqual(["listen", "visible"]);
    // Showing the window counts as an operation and reports at once.
    act(() => state.windowEvents?.(true));
    await waitFor(() => expect(calls("/api/presence/heartbeat")).toHaveLength(1));
  });

  it("hands the pause to the desktop app's notifications as soon as it is known or saved", async () => {
    state.desktop = true;
    state.profile = { ...state.profile, profile_rev: 1 };
    renderSlots();
    // The read own profile, then each save, with the revision of each value.
    await waitFor(() => expect(state.setDnd).toHaveBeenCalledWith("me", null, 1, false, false));
    await openMenu();
    await userEvent.hover(await screen.findByRole("menuitem", { name: /通知/ }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "30分" }));
    await waitFor(() =>
      expect(state.setDnd).toHaveBeenLastCalledWith("me", state.profile.dnd_until, 2, false, false),
    );
    expect(typeof state.profile.dnd_until).toBe("string");
    // Each change was sent from the revision this tab showed.
    expect(patchBodies().map((body) => body.base_rev)).toEqual([1]);
    await openMenu();
    await userEvent.hover(await screen.findByRole("menuitem", { name: /通知.*オフ/ }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "通知を再開" }));
    await waitFor(() => expect(state.setDnd).toHaveBeenLastCalledWith("me", null, 3, false, false));
    expect(patchBodies().map((body) => body.base_rev)).toEqual([1, 2]);
    expect(state.setDnd).toHaveBeenCalledTimes(3);
    // Another tab saves a status: the pause is the same, but the app learns the newer revision
    // (otherwise its own older read could bring back an earlier pause).
    const other = new BroadcastChannel("zoo:presence:own:me");
    other.postMessage({ kind: "profile", profile: { ...state.profile, profile_rev: 4 } });
    other.close();
    await waitFor(() => expect(state.setDnd).toHaveBeenLastCalledWith("me", null, 4, false, false));
    expect(state.setDnd).toHaveBeenCalledTimes(4);
    // Offline: the app holds new notifications until this connection confirms the settings.
    act(() => void window.dispatchEvent(new Event("offline")));
    await waitFor(() => expect(state.setDnd).toHaveBeenLastCalledWith("me", null, 4, false, true));
    const held = state.setDnd.mock.calls.length;
    // Another device paused meanwhile. Back online, the settings are read once even though they
    // looked fresh, and the app gets the pause together with the release.
    const until = new Date(Date.now() + 3600_000).toISOString();
    state.profile = { ...state.profile, dnd_until: until, profile_rev: 5 };
    act(() => void window.dispatchEvent(new Event("online")));
    await waitFor(() =>
      expect(state.setDnd).toHaveBeenLastCalledWith("me", until, 5, false, false),
    );
    // The hold is released only with the settings read on this connection.
    const released = state.setDnd.mock.calls.slice(held).filter((call) => call[4] === false);
    expect(released.map((call) => call[1])).toEqual([until]);
  });

  it("holds the desktop app's notifications after going offline even before the first read answered", async () => {
    state.desktop = true;
    state.profile = { ...state.profile, profile_rev: 1 };
    state.get.mockRejectedValue(new Error("down"));
    renderSlots();
    // Started (the desktop app first says whether the window is shown), and the first read failed.
    await waitFor(() => expect(calls("/api/presence/heartbeat").length).toBeGreaterThan(0));
    await waitFor(() => expect(state.get).toHaveBeenCalled());
    // Nothing to hand over yet.
    expect(state.setDnd).not.toHaveBeenCalled();
    // Offline: the app holds new notifications without a value (it keeps its own).
    act(() => void window.dispatchEvent(new Event("offline")));
    await waitFor(() => expect(state.holdDnd).toHaveBeenCalledWith("me"));
    expect(state.holdDnd).toHaveBeenCalledTimes(1);
    expect(state.setDnd).not.toHaveBeenCalled();
    // Another device paused meanwhile; back online, the read answers and releases with it.
    const until = new Date(Date.now() + 3600_000).toISOString();
    state.profile = { ...state.profile, dnd_until: until, profile_rev: 2 };
    state.get.mockImplementation(async () => state.profile);
    act(() => void window.dispatchEvent(new Event("online")));
    await waitFor(() =>
      expect(state.setDnd).toHaveBeenLastCalledWith("me", until, 2, false, false),
    );
  });

  it("adopts the current settings when a pause meets a change saved elsewhere", async () => {
    state.profile = { ...state.profile, profile_rev: 1 };
    const until = new Date(Date.now() + 2 * 3600_000).toISOString();
    answerPatches(
      new ApiError(409, "conflict", {
        error: "profile_conflict",
        profile: { ...state.profile, dnd_until: until, profile_rev: 4 },
      }),
    );
    renderSlots();
    await waitFor(() => expect(state.get).toHaveBeenCalled());
    await openMenu();
    await userEvent.hover(await screen.findByRole("menuitem", { name: /通知/ }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "30分" }));
    // Sent from the revision shown; the 409 brings the pause another device saved.
    await waitFor(() => expect(patchBodies().at(-1)?.base_rev).toBe(1));
    await openMenu();
    await userEvent.hover(await screen.findByRole("menuitem", { name: /通知.*オフ/ }));
    expect(await screen.findByRole("menuitem", { name: "通知を再開" })).toBeInTheDocument();
  });

  it("hides a status outside the roster when it expires beyond the timer limit", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] });
    state.outside = {
      status_emoji: "🌙",
      status_text: "",
      status_expires_at: new Date(Date.now() + 30 * DAY).toISOString(),
    };
    renderSlots();
    await waitFor(() => expect(screen.getByTestId("outside").textContent).toContain("🌙"));
    // setTimeout caps at about 23 days; the first wake-up must schedule the rest.
    await act(async () => vi.advanceTimersByTime(25 * DAY));
    expect(screen.getByTestId("outside").textContent).toContain("🌙");
    await act(async () => vi.advanceTimersByTime(5 * DAY + 1000));
    expect(screen.getByTestId("outside").textContent).toBe("");
  });

  it("does not save without a deadline when the kept deadline passes while editing", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] });
    state.rows[0] = {
      ...state.rows[0],
      status_text: "会議中",
      status_expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
    };
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    renderSlots();
    await user.click(await screen.findByRole("button", { name: "Alice のメニュー" }));
    await user.click(await screen.findByRole("menuitem", { name: /ステータスを更新する/ }));
    await screen.findByRole("dialog", { name: "ステータスを編集" });
    await act(async () => vi.advanceTimersByTime(11 * 60_000));
    await user.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(calls("/api/users/me/profile")).toHaveLength(1));
    const body = calls("/api/users/me/profile")[0]![1]!.body as Record<string, string>;
    expect(body.status_text).toBe("会議中");
    const minutes = (Date.parse(body.status_expires_at) - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(29);
    expect(minutes).toBeLessThanOrEqual(30);
  });

  it("reads the own settings again on opening the menu after the own row left the roster", async () => {
    state.profile = { ...state.profile, profile_rev: 1 };
    state.rows = state.rows.map((row) => (row.id === "me" ? { ...row, profile_rev: "1" } : row));
    const view = renderSlots();
    await waitFor(() => expect(state.get).toHaveBeenCalledTimes(1));
    // The user leaves their last channel: the own row leaves the roster.
    state.rows = state.rows.filter((row) => row.id !== "me");
    view.rerender(
      <LocaleProvider>
        <LiveUserStatus>
          <Slots />
        </LiveUserStatus>
      </LocaleProvider>,
    );
    // Another device pauses notifications; no roster revision tells of it.
    state.profile = {
      ...state.profile,
      dnd_until: "2099-01-01T00:00:00Z",
      profile_rev: 2,
    };
    await openMenu();
    await waitFor(() => expect(state.get).toHaveBeenCalledTimes(2));
    await userEvent.keyboard("{Escape}");
    await openMenu();
    expect(await screen.findByRole("menuitem", { name: /通知.*オフ/ })).toBeInTheDocument();
  });

  it("follows a change made elsewhere after saving without an own roster row", async () => {
    state.rows = state.rows.filter((row) => row.id !== "me");
    renderSlots();
    const openEditor = async () => {
      await openMenu();
      await userEvent.click(await screen.findByRole("menuitem", { name: /ステータスを更新する/ }));
      return screen.findByRole("textbox", { name: "ステータス" });
    };
    await userEvent.type(await openEditor(), "A");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    // Another tab saves a newer status; the shared own state reaches this tab. The server has
    // it too: without an own roster row, opening the menu reads the own profile again.
    state.profile = {
      ...state.profile,
      status_text: "B",
      status_emoji: "",
      status_expires_at: null,
    };
    const other = new BroadcastChannel("zoo:presence:own:me");
    other.postMessage({ kind: "profile", profile: state.profile });
    other.close();
    await waitFor(async () => {
      const input = await openEditor();
      const value = input.getAttribute("value");
      await userEvent.click(screen.getByRole("button", { name: "キャンセル" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(value).toBe("B");
    });
  });

  it("settles saves by revision, even when a save returns to the earlier value", async () => {
    // Shape row with an int8 revision, as Electric sends it.
    const own = (text: string, rev: number) => ({
      ...state.rows[0],
      status_text: text,
      profile_rev: String(rev),
    });
    state.rows[0] = own("A", 0);
    let rev = 0;
    const save = (init: Call[1]) => ({
      id: "me",
      status_text: init!.body!.status_text,
      status_emoji: "",
      status_expires_at: null,
      profile_rev: ++rev,
    });
    answerPatches(save, save, save);
    const view = renderSlots();
    const rerender = (text: string, rev: number) => {
      state.rows = [own(text, rev), ...state.rows.slice(1)];
      view.rerender(
        <LocaleProvider>
          <LiveUserStatus>
            <Slots />
          </LiveUserStatus>
        </LocaleProvider>,
      );
    };
    const openEditor = async () => {
      await userEvent.click(await screen.findByRole("button", { name: "Alice のメニュー" }));
      await userEvent.click(await screen.findByRole("menuitem", { name: /ステータスを更新する/ }));
      return screen.findByRole("textbox", { name: "ステータス" });
    };
    const editedText = async () => {
      const value = (await openEditor()).getAttribute("value");
      await userEvent.click(screen.getByRole("button", { name: "キャンセル" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      return value;
    };
    // A → B → A while the Shape still shows A at revision 0.
    for (const text of ["B", "A"]) {
      const input = await openEditor();
      await userEvent.clear(input);
      await userEvent.type(input, text);
      await userEvent.click(screen.getByRole("button", { name: "保存" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    }
    // Each save sends the revision it was edited from.
    expect(patchBodies().map((body) => body.base_rev)).toEqual([0, 1]);
    // B (revision 1) arriving is older than the last save, even though the Shape showed A before.
    rerender("B", 1);
    expect(await editedText()).toBe("A");
    rerender("A", 2);
    rerender("D", 3);
    expect(await editedText()).toBe("D");
  });

  it("keeps the input and saves from the current revision after a conflict", async () => {
    state.rows[0] = { ...state.rows[0], status_text: "A", profile_rev: "0" };
    answerPatches(
      new ApiError(409, "conflict", {
        error: "profile_conflict",
        profile: { id: "me", status_text: "他の端末", status_emoji: "", profile_rev: 5 },
      }),
      { id: "me", status_text: "会議中", profile_rev: 6 },
    );
    renderSlots();
    await userEvent.click(await screen.findByRole("button", { name: "Alice のメニュー" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /ステータスを更新する/ }));
    const input = await screen.findByRole("textbox", { name: "ステータス" });
    await userEvent.clear(input);
    await userEvent.type(input, "会議中");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "この編集で読み込んだものより新しくなっていました",
    );
    expect(input).toHaveValue("会議中");
    // The status saved elsewhere is shown next to the kept input before saving again.
    const saved = screen.getByRole("region", { name: "保存されている今のステータス" });
    expect(saved.textContent).toContain("他の端末");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(patchBodies().map((body) => body.base_rev)).toEqual([0, 5]);
  });

  it("updates the kept deadline and the conflict panel when they pass, even off the Shape", async () => {
    const soon = (ms: number) => new Date(Date.now() + ms).toISOString();
    state.rows[0] = {
      ...state.rows[0],
      status_text: "A",
      status_expires_at: soon(1500),
      profile_rev: "0",
    };
    answerPatches(
      new ApiError(409, "conflict", {
        error: "profile_conflict",
        profile: {
          id: "me",
          status_text: "他の端末",
          status_emoji: "",
          status_expires_at: soon(1500),
          profile_rev: 5,
        },
      }),
    );
    const view = renderSlots();
    await userEvent.click(await screen.findByRole("button", { name: "Alice のメニュー" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /ステータスを更新する/ }));
    const expiry = await screen.findByRole("combobox", { name: "ステータスの解除" });
    expect(expiry).toHaveValue("keep");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    const saved = await screen.findByRole("region", { name: "保存されている今のステータス" });
    expect(saved.textContent).toContain("他の端末");
    // Another device then saves without a deadline: the shared clock no longer follows either.
    state.rows = [
      { ...state.rows[0], status_text: "最新", status_expires_at: null, profile_rev: "6" },
      ...state.rows.slice(1),
    ];
    view.rerender(
      <LocaleProvider>
        <LiveUserStatus>
          <Slots />
        </LiveUserStatus>
      </LocaleProvider>,
    );
    await waitFor(
      () => {
        expect(saved.textContent).not.toContain("他の端末");
        expect(saved.textContent).toContain("未設定");
        expect(expiry).not.toHaveValue("keep");
      },
      { timeout: 4000 },
    );
    expect(expiry.querySelector('option[value="keep"]')).toBeNull();
  });

  it("re-arms the editor's deadline after the clock is set back on wake-up", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] });
    const start = Date.now();
    state.rows[0] = {
      ...state.rows[0],
      status_text: "A",
      status_expires_at: new Date(start + 10 * 60_000).toISOString(),
      profile_rev: "0",
    };
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const view = renderSlots();
    await user.click(await screen.findByRole("button", { name: "Alice のメニュー" }));
    await user.click(await screen.findByRole("menuitem", { name: /ステータスを更新する/ }));
    const expiry = await screen.findByRole("combobox", { name: "ステータスの解除" });
    // Another device saves without a deadline, so only the editor follows the kept one.
    state.rows = [
      { ...state.rows[0], status_text: "B", status_expires_at: null, profile_rev: "1" },
      ...state.rows.slice(1),
    ];
    view.rerender(
      <LocaleProvider>
        <LiveUserStatus>
          <Slots />
        </LiveUserStatus>
      </LocaleProvider>,
    );
    const keep = () => expiry.querySelector('option[value="keep"]');
    expect(keep()).not.toBeNull();
    // The clock moves past the deadline only once the editor is open.
    await act(async () => vi.advanceTimersByTime(11 * 60_000));
    expect(keep()).toBeNull();
    // The wall clock is corrected back before the deadline and the page wakes up.
    vi.setSystemTime(start + 5 * 60_000);
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(keep()).not.toBeNull();
    // The deadline passes again: the editor's timer must have been re-armed.
    await act(async () => vi.advanceTimersByTime(6 * 60_000));
    expect(keep()).toBeNull();
  });

  it("copies the status saved elsewhere into the input after a conflict", async () => {
    state.rows[0] = { ...state.rows[0], status_text: "A", profile_rev: "0" };
    const until = "2099-01-01T00:00:00.000Z";
    answerPatches(
      new ApiError(409, "conflict", {
        error: "profile_conflict",
        profile: {
          id: "me",
          status_text: "他の端末",
          status_emoji: "🌴",
          status_expires_at: until,
          profile_rev: 5,
        },
      }),
      { id: "me", status_text: "他の端末 (確認済み)", profile_rev: 6 },
    );
    renderSlots();
    await userEvent.click(await screen.findByRole("button", { name: "Alice のメニュー" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /ステータスを更新する/ }));
    const input = await screen.findByRole("textbox", { name: "ステータス" });
    await userEvent.clear(input);
    await userEvent.type(input, "会議中");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    const saved = await screen.findByRole("region", { name: "保存されている今のステータス" });
    expect(saved.textContent).toContain("まで");

    // Hold the animation frames: the dialog restores focus lost with a removed button on the next
    // frame, which here is run only once typing has begun.
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((step) => {
      frames.push(step);
      return frames.length;
    });
    await userEvent.click(screen.getByRole("button", { name: "この内容を編集する" }));
    expect(screen.queryByRole("region", { name: "保存されている今のステータス" })).toBeNull();
    expect(input).toHaveValue("他の端末");
    expect(input).toHaveFocus();
    expect(screen.getByRole("combobox", { name: "ステータスの解除" })).toHaveValue("keep");
    // Type where the focus is, without clicking the input, and let the held frames run midway.
    await userEvent.keyboard(" (");
    act(() => frames.splice(0).forEach((step) => step(performance.now())));
    await userEvent.keyboard("確認済み)");
    expect(input).toHaveFocus();
    expect(input).toHaveValue("他の端末 (確認済み)");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(patchBodies()[1]).toEqual({
      status_text: "他の端末 (確認済み)",
      status_emoji: "🌴",
      status_expires_at: until,
      base_rev: 5,
    });
  });

  it("opens the editor only once the own status is known and retries a failed read", async () => {
    state.rows = [];
    state.ready = false;
    // The first read fails, and so does the one the opened menu starts.
    state.get.mockRejectedValueOnce(new Error("offline"));
    state.get.mockRejectedValueOnce(new Error("offline"));
    state.get.mockResolvedValueOnce({
      id: "me",
      status_text: "休暇中",
      status_emoji: "🌴",
      status_expires_at: null,
    });
    const view = renderSlots();
    await userEvent.click(await screen.findByRole("button", { name: "Alice のメニュー" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /ステータスを更新する/ }));
    const dialog = await screen.findByRole("dialog", { name: "ステータスを編集" });
    expect(dialog.textContent).toContain("読み込み中…");
    expect(screen.queryByRole("textbox", { name: "ステータス" })).toBeNull();
    state.ready = true;
    view.rerender(
      <LocaleProvider>
        <LiveUserStatus>
          <Slots />
        </LiveUserStatus>
      </LocaleProvider>,
    );
    await userEvent.click(await screen.findByRole("button", { name: "再試行" }));
    expect(await screen.findByRole("textbox", { name: "ステータス" })).toHaveValue("休暇中");
    expect(state.get).toHaveBeenCalledTimes(3);
  });

  it("does not start a second save after reopening while the first is in flight", async () => {
    let answer: (value: unknown) => void = () => {};
    const respond = state.request.getMockImplementation()!;
    state.request.mockImplementation((path: string, options: Call[1]) =>
      path === "/api/users/me/profile"
        ? new Promise((resolve) => {
            answer = resolve;
          })
        : respond(path, options),
    );
    renderSlots();
    const openEditor = async () => {
      await userEvent.click(await screen.findByRole("button", { name: "Alice のメニュー" }));
      await userEvent.click(await screen.findByRole("menuitem", { name: /ステータスを更新する/ }));
      return screen.findByRole("textbox", { name: "ステータス" });
    };
    await userEvent.type(await openEditor(), "A");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await userEvent.click(await screen.findByRole("button", { name: "Alice のメニュー" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /ステータスを更新する/ }));
    // Reopening waits for the first answer instead of offering a second save.
    expect((await screen.findByRole("status")).textContent).toBe("前の保存を待っています…");
    expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
    expect(calls("/api/users/me/profile")).toHaveLength(1);
    await act(async () =>
      answer({
        id: "me",
        status_text: "A",
        status_emoji: "",
        status_expires_at: null,
        profile_rev: 1,
      }),
    );
    // The reopened editor starts from the saved answer.
    expect(await screen.findByRole("textbox", { name: "ステータス" })).toHaveValue("A");
    expect(screen.getByRole("button", { name: "保存" })).toBeEnabled();
  });

  it("applies a wall clock corrected backwards when the page wakes up", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] });
    const start = Date.now();
    state.rows[1] = {
      ...state.rows[1],
      status_expires_at: new Date(start + 10 * 60_000).toISOString(),
    };
    renderSlots();
    await waitFor(() => expect(screen.getByTestId("peer").textContent).toContain("🍱"));
    const wake = async (at: number) => {
      vi.setSystemTime(at);
      await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    };
    // The expiry timer moves the clock past the expiry.
    await act(async () => vi.advanceTimersByTime(11 * 60_000));
    expect(screen.getByTestId("peer").textContent).not.toContain("🍱");
    // The wall clock was ahead; after the correction the status shows again and still expires.
    await wake(start + 5 * 60_000);
    expect(screen.getByTestId("peer").textContent).toContain("🍱");
    await act(async () => vi.advanceTimersByTime(6 * 60_000));
    expect(screen.getByTestId("peer").textContent).not.toContain("🍱");
  });

  it("gives up a stalled save and lets the user edit and save again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] });
    state.request.mockImplementation(
      (_path: string, init: { signal: AbortSignal }) =>
        new Promise((_, reject) => {
          init.signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    renderSlots();
    await user.click(await screen.findByRole("button", { name: "Alice のメニュー" }));
    await user.click(await screen.findByRole("menuitem", { name: /ステータスを更新する/ }));
    await user.type(await screen.findByRole("textbox", { name: "ステータス" }), "会議中");
    await user.click(screen.getByRole("button", { name: "保存" }));
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
    await act(async () => vi.advanceTimersByTime(15_000));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "保存できませんでした。もう一度お試しください。",
    );
    expect(screen.getByRole("textbox", { name: "ステータス" })).toHaveValue("会議中");
    expect(screen.getByRole("button", { name: "保存" })).toBeEnabled();
  });

  async function openEditor() {
    await userEvent.click(await screen.findByRole("button", { name: "Alice のメニュー" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /ステータスを更新する/ }));
    return screen.findByRole("dialog", { name: "ステータスを編集" });
  }

  it("does not start editing from cached rows before the roster's first network sync", async () => {
    state.synced = false;
    const view = renderSlots();
    const dialog = await openEditor();
    expect(dialog.textContent).toContain("読み込み中");
    expect(screen.queryByRole("textbox", { name: "ステータス" })).not.toBeInTheDocument();
    state.synced = true;
    view.rerender(
      <LocaleProvider>
        <LiveUserStatus>
          <Slots />
        </LiveUserStatus>
      </LocaleProvider>,
    );
    expect(await screen.findByRole("textbox", { name: "ステータス" })).toBeEnabled();
  });

  it("disables the input while saving so nothing typed meanwhile is lost", async () => {
    let fail: (error: Error) => void = () => {};
    const serve = state.request.getMockImplementation()!;
    state.request.mockImplementation((path: string, options: Call[1]) =>
      path === "/api/users/me/profile" && options?.body?.status_text !== undefined
        ? new Promise((_resolve, reject) => (fail = reject))
        : serve(path, options),
    );
    renderSlots();
    await openEditor();
    const input = screen.getByRole("textbox", { name: "ステータス" });
    await userEvent.type(input, "会議中");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(input).toBeDisabled());
    expect(screen.getByRole("button", { name: "絵文字" })).toBeDisabled();
    expect(screen.getByRole("combobox")).toBeDisabled();
    await act(async () => fail(new Error("offline")));
    await waitFor(() => expect(input).toBeEnabled());
    expect(input).toHaveValue("会議中");
    await waitFor(() => expect(input).toHaveFocus());
  });

  it("keeps a rejected clear a clear, and says when the status is already cleared", async () => {
    // The clear button, and a normal save after emptying the text and the emoji by hand.
    for (const [current, already, byHand] of [
      ["他の端末", false, false],
      ["", true, false],
      ["他の端末", false, true],
      ["", true, true],
    ] as const) {
      state.rows[0] = {
        ...state.rows[0],
        status_text: "会議中",
        status_emoji: "🍱",
        profile_rev: "0",
      };
      // Status saves answer 409 first, then succeed; heartbeats and queries are served as usual.
      const serve = state.request.getMockImplementation()!;
      const saves = [
        () => {
          throw new ApiError(409, "conflict", {
            error: "profile_conflict",
            profile: { id: "me", status_text: current, status_emoji: "", profile_rev: 5 },
          });
        },
        () => ({ id: "me", status_text: "", status_emoji: "", profile_rev: 6 }),
      ];
      state.request.mockImplementation(async (path: string, options: Call[1]) =>
        path === "/api/users/me/profile" && options?.body?.status_text !== undefined
          ? saves.shift()!()
          : serve(path, options),
      );
      const view = renderSlots();
      const dialog = await openEditor();
      if (byHand) {
        await userEvent.clear(screen.getByRole("textbox", { name: "ステータス" }));
        await userEvent.click(screen.getByRole("button", { name: "絵文字を外す" }));
        await userEvent.click(screen.getByRole("button", { name: "保存" }));
      } else {
        await userEvent.click(screen.getByRole("button", { name: "ステータスを解除" }));
      }
      const input = screen.getByRole("textbox", { name: "ステータス" });
      await waitFor(() => expect(input).toHaveValue(""));
      if (already) {
        expect((await screen.findByRole("status")).textContent).toContain(
          "ステータスはすでに解除されています。",
        );
        expect(screen.queryByRole("region", { name: "保存されている今のステータス" })).toBeNull();
      } else {
        expect((await screen.findByRole("alert")).textContent).toContain("新しくなっていました");
        expect(
          screen.getByRole("region", { name: "保存されている今のステータス" }).textContent,
        ).toContain(current);
      }
      // Saving again sends the clear from the current revision, not the value before it.
      await userEvent.click(screen.getByRole("button", { name: "保存" }));
      await waitFor(() => expect(dialog).not.toBeInTheDocument());
      expect(state.request).toHaveBeenLastCalledWith(
        "/api/users/me/profile",
        expect.objectContaining({
          body: { status_text: "", status_emoji: "", status_expires_at: null, base_rev: 5 },
        }),
      );
      view.unmount();
      state.request.mockImplementation(serve);
    }
  });

  it("reads the status of someone outside the roster when their profile is shown", async () => {
    state.profileId = "far";
    let answer: (value: unknown) => void = () => {};
    const farCalls = () =>
      state.get.mock.calls.filter(([path]) => path === "/api/users/far/profile");
    state.get.mockImplementation((path: string) =>
      path === "/api/users/far/profile"
        ? new Promise((resolve, reject) => {
            answer = resolve;
            if (farCalls().length === 1) reject(new Error("offline"));
          })
        : Promise.resolve(state.profile),
    );
    renderSlots();
    const profile = await screen.findByTestId("profile");
    await waitFor(() =>
      expect(profile.textContent).toContain("ステータスを読み込めませんでした。"),
    );
    expect(profile.textContent).not.toContain("未設定");
    await userEvent.click(screen.getByRole("button", { name: "再試行" }));
    expect(profile.textContent).toContain("読み込み中");
    expect(profile.textContent).not.toContain("未設定");
    await act(async () =>
      answer({
        id: "far",
        status_text: "出張中",
        status_emoji: "🚄",
        status_expires_at: "2999-01-01T00:00:00Z",
      }),
    );
    await waitFor(() => expect(profile.textContent).toContain("出張中"));
    expect(farCalls()).toHaveLength(2);
    // Roster members show the roster's status at once; their time zone, which the roster does
    // not carry, is read once with the profile (the own profile is read once for presence).
    state.get.mockClear();
    state.get.mockImplementation(async (path: string) =>
      path === "/api/users/peer/profile"
        ? { id: "peer", status_text: "古い値", time_zone: "Asia/Kathmandu" }
        : state.profile,
    );
    state.profileId = "peer";
    renderSlots();
    const peer = screen.getAllByTestId("profile")[1];
    expect(peer.textContent).toContain("昼休み");
    await waitFor(() => expect(peer.textContent).toContain("Asia/Kathmandu、UTC+05:45"));
    expect(peer.textContent).not.toContain("古い値");
    expect(state.get.mock.calls.filter(([path]) => path !== "/api/users/me/profile")).toEqual([
      ["/api/users/peer/profile", expect.anything()],
    ]);
  });

  it("keeps a roster member's status and offers a retry when their time zone fails to load", async () => {
    state.profileId = "peer";
    const peerCalls = () =>
      state.get.mock.calls.filter(([path]) => path === "/api/users/peer/profile");
    state.get.mockImplementation(async (path: string) => {
      if (path !== "/api/users/peer/profile") return state.profile;
      if (peerCalls().length === 1) throw new Error("offline");
      return { id: "peer", time_zone: "Asia/Kathmandu" };
    });
    renderSlots();
    const peer = await screen.findByTestId("profile");
    expect(peer.textContent).toContain("昼休み");
    await waitFor(() => expect(peer.textContent).toContain("現地時刻を読み込めませんでした。"));
    expect(peer.textContent).toContain("昼休み");
    await userEvent.click(screen.getByRole("button", { name: "再試行" }));
    await waitFor(() => expect(peer.textContent).toContain("Asia/Kathmandu、UTC+05:45"));
    expect(peerCalls()).toHaveLength(2);
  });

  it("drops a time zone read for a roster member when they leave the roster", async () => {
    state.profileId = "peer";
    const peerCalls = () =>
      state.get.mock.calls.filter(([path]) => path === "/api/users/peer/profile");
    state.get.mockImplementation(async (path: string) => {
      if (path !== "/api/users/peer/profile") return state.profile;
      if (peerCalls().length === 1) return { id: "peer", time_zone: "Asia/Kathmandu" };
      // No longer allowed to see them (a guest without a shared channel).
      throw new ApiError(404, "not found");
    });
    const view = renderSlots();
    const peer = await screen.findByTestId("profile");
    await waitFor(() => expect(peer.textContent).toContain("Asia/Kathmandu、UTC+05:45"));
    state.rows = state.rows.filter((row) => row.id !== "peer");
    view.rerender(
      <LocaleProvider>
        <LiveUserStatus>
          <Slots />
        </LiveUserStatus>
      </LocaleProvider>,
    );
    await waitFor(() => expect(peerCalls()).toHaveLength(2));
    await waitFor(() =>
      expect(screen.getByTestId("profile").textContent).toContain("読み込めませんでした"),
    );
    expect(screen.getByTestId("profile").textContent).not.toContain("Asia/Kathmandu");
    expect(screen.getByTestId("profile").textContent).not.toContain("昼休み");
  });

  it("applies the device time zone while automatic and says that everyone sees it", async () => {
    const device = Intl.DateTimeFormat().resolvedOptions().timeZone;
    state.profile = { ...state.profile, time_zone: null, time_zone_automatic: true };
    renderSlots();
    await waitFor(() => expect(patchBodies()).toEqual([{ time_zone: device }]));
    await waitFor(() =>
      expect(state.toasts).toEqual([["info", expect.stringMatching(/zoo の全員に表示され/)]]),
    );
    // Shown again (focus, visibility): unchanged, so nothing more is sent.
    window.dispatchEvent(new Event("focus"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(patchBodies()).toHaveLength(1);
  });

  it("reads the own settings again from the time zone setting after the first read failed", async () => {
    const manual = "Asia/Kathmandu";
    state.profile = { ...state.profile, time_zone: manual, time_zone_automatic: false };
    const reads = () => state.get.mock.calls.filter(([path]) => path === "/api/users/me/profile");
    let fail = true;
    state.get.mockImplementation(async () => {
      if (fail) throw new Error("offline");
      return state.profile;
    });
    const view = renderSlots();
    await waitFor(() => expect(reads()).toHaveLength(1));
    // Back online: opening the settings reads again and shows the setting.
    state.settings = true;
    view.rerender(
      <LocaleProvider>
        <LiveUserStatus>
          <Slots />
        </LiveUserStatus>
      </LocaleProvider>,
    );
    const settings = await screen.findByTestId("settings");
    await waitFor(() =>
      expect(settings.textContent).toContain("タイムゾーンの設定を読み込めませんでした。"),
    );
    await waitFor(() => expect(reads().length).toBeGreaterThanOrEqual(2));
    // A retry once the connection is back shows the setting to change.
    fail = false;
    await userEvent.click(screen.getByRole("button", { name: "再試行" }));
    const toggle = await screen.findByRole("switch", { name: "自動で設定する" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });

  it("keeps a manual time zone and switches back to the device's from the settings", async () => {
    const device = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const manual = device === "Asia/Kathmandu" ? "Australia/Eucla" : "Asia/Kathmandu";
    // The device has moved since its last detection (made before the zone turned manual).
    localStorage.setItem("zoo:time-zone:detected:me", manual);
    state.profile = { ...state.profile, time_zone: manual, time_zone_automatic: false };
    state.settings = true;
    renderSlots();
    const toggle = await screen.findByRole("switch", { name: "自動で設定する" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(
      (screen.getByRole("combobox", { name: "タイムゾーン" }) as HTMLSelectElement).value,
    ).toBe(manual);
    window.dispatchEvent(new Event("focus"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(patchBodies()).toEqual([]);
    await userEvent.click(toggle);
    await waitFor(() =>
      expect(patchBodies()).toEqual([{ time_zone: device, time_zone_automatic: true }]),
    );
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
    // Watching the device again once automatic does not send the same zone a second time.
    window.dispatchEvent(new Event("focus"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(patchBodies()).toEqual([{ time_zone: device, time_zone_automatic: true }]);
    expect(localStorage.getItem("zoo:time-zone:detected:me")).toBe(device);
    // Turning it off keeps the current value by hand.
    await userEvent.click(toggle);
    await waitFor(() =>
      expect(patchBodies().at(-1)).toEqual({ time_zone: device, time_zone_automatic: false }),
    );
  });

  it("keeps by hand the zone shown while automatic when turning automatic off", async () => {
    const device = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const other = device === "Asia/Kathmandu" ? "Australia/Eucla" : "Asia/Kathmandu";
    // Another device's zone is saved; this device has not moved since it last detected its own.
    localStorage.setItem("zoo:time-zone:detected:me", device);
    state.profile = { ...state.profile, time_zone: other, time_zone_automatic: true };
    state.settings = true;
    renderSlots();
    const toggle = await screen.findByRole("switch", { name: "自動で設定する" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await userEvent.click(toggle);
    await waitFor(() =>
      expect(patchBodies().at(-1)).toEqual({ time_zone: device, time_zone_automatic: false }),
    );
  });

  it("keeps the saved zone by hand when the server refuses this device's on turning automatic off", async () => {
    const device = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const other = device === "Asia/Kathmandu" ? "Australia/Eucla" : "Asia/Kathmandu";
    localStorage.setItem("zoo:time-zone:detected:me", device);
    state.profile = { ...state.profile, time_zone: other, time_zone_automatic: true };
    state.settings = true;
    // The server's tz database does not know this device's zone; the saved one is kept.
    answerPatches(
      new ApiError(400, "invalid", { error: "invalid_time_zone" }),
      (init: Call[1]) => ({
        ...state.profile,
        ...(init!.body as object),
      }),
    );
    renderSlots();
    const toggle = await screen.findByRole("switch", { name: "自動で設定する" });
    await userEvent.click(toggle);
    await waitFor(() =>
      expect(patchBodies()).toEqual([
        { time_zone: device, time_zone_automatic: false },
        { time_zone: other, time_zone_automatic: false },
      ]),
    );
    // Manual now: the list to choose another zone is shown.
    await screen.findByRole("combobox", { name: "タイムゾーン" });
    expect(state.toasts).toContainEqual(["error", expect.stringContaining("タイムゾーン")]);
  });

  it("reads the own profile when the settings open, for a zone changed on another device", async () => {
    let reads = 0;
    state.get.mockImplementation(async (path: string) => {
      if (path !== "/api/users/me/profile") return state.profile;
      reads += 1;
      // Saving a zone keeps the revision: only a read finds the other device's choice.
      const zone = reads === 1 ? "Asia/Kathmandu" : "Australia/Eucla";
      return { ...state.profile, time_zone: zone, time_zone_automatic: false };
    });
    state.settings = true;
    renderSlots();
    await waitFor(() =>
      expect(
        (screen.getByRole("combobox", { name: "タイムゾーン" }) as HTMLSelectElement).value,
      ).toBe("Australia/Eucla"),
    );
    expect(reads).toBe(2);
  });

  it("keeps the AuthZ profile link in the own menu next to presence and notifications", async () => {
    state.collections = { config: { oidc: { issuer: "https://account.example/api/auth" } } };
    renderSlots();
    await userEvent.click(await screen.findByRole("button", { name: "Alice のメニュー" }));
    const link = await screen.findByRole("menuitem", { name: "プロフィールを編集" });
    expect(link.getAttribute("href")).toMatch(/^https:\/\/account\.example\/settings\/profile/);
    const menu = screen.getByRole("menu").textContent ?? "";
    for (const item of ["ステータスを更新する", "ログイン状態を", "通知オン"])
      expect(menu).toContain(item);
  });

  it("waits for the roster's first sync before reading a profile one by one", async () => {
    state.synced = false;
    state.profileId = "late";
    state.get.mockImplementation(async (path: string) =>
      path === "/api/users/me/profile"
        ? state.profile
        : { id: "far", status_text: "出張中", status_emoji: "" },
    );
    // The own profile is read once for presence (shared with the own status); only reads of
    // other people count here.
    const others = () => state.get.mock.calls.filter(([path]) => path !== "/api/users/me/profile");
    const view = renderSlots();
    const profile = await screen.findByTestId("profile");
    // A co-member's row may just not have arrived: loading, not "unset", and no request.
    await waitFor(() => expect(profile.textContent).toContain("読み込み中"));
    expect(profile.textContent).not.toContain("未設定");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(others()).toEqual([]);
    const rerender = () =>
      view.rerender(
        <LocaleProvider>
          <LiveUserStatus>
            <Slots />
          </LiveUserStatus>
        </LocaleProvider>,
      );
    // The row arrives with the sync: the roster value is used, and only the time zone is read.
    state.rows = [
      ...state.rows,
      {
        id: "late",
        user_name: "erin",
        display_name: "Erin",
        status_text: "在宅",
        status_emoji: "",
      },
    ];
    state.synced = true;
    rerender();
    await waitFor(() => expect(profile.textContent).toContain("在宅"));
    await waitFor(() => expect(others()).toHaveLength(1));
    expect(others()).toEqual([["/api/users/late/profile", expect.anything()]]);
    // Someone still absent after the sync is read once.
    state.profileId = "far";
    rerender();
    await waitFor(() => expect(screen.getByTestId("profile").textContent).toContain("出張中"));
    expect(others().slice(1)).toEqual([["/api/users/far/profile", expect.anything()]]);
  });

  it("judges an outside profile's expiry again when the page wakes with a clock moved ahead", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] });
    const start = Date.now();
    state.profileId = "far";
    state.get.mockResolvedValue({
      id: "far",
      status_text: "出張中",
      status_emoji: "🚄",
      status_expires_at: new Date(start + 10 * 60_000).toISOString(),
    });
    renderSlots();
    const profile = await screen.findByTestId("profile");
    await waitFor(() => expect(profile.textContent).toContain("出張中"));
    // The wall clock jumps past the expiry while asleep; the old timer has not fired yet.
    vi.setSystemTime(start + 11 * 60_000);
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    expect(profile.textContent).not.toContain("出張中");
    expect(profile.textContent).toContain("未設定");
  });
});
