import "../../styles.css";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { LocaleProvider } from "../i18n/LocaleProvider";
import { ApiError } from "../../lib/api/client";
import { LiveUserStatus } from "./LiveUserStatus";
import { useStatusView } from "./status-context";

const state = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  ready: true,
  synced: true,
  profileId: "",
  config: {} as Record<string, unknown>,
  outside: { status_emoji: "🌙", status_text: "", status_expires_at: null } as Record<
    string,
    string | null
  >,
  request: vi.fn(),
  get: vi.fn(),
}));
vi.mock("../../hooks/useCurrentUser", () => ({
  useCurrentUser: () => ({
    currentUserId: "me",
    me: { id: "me", user_name: "alice", display_name: "Alice" },
  }),
}));
vi.mock("../../hooks/useRealtime", () => ({
  useUsers: () => ({ data: state.rows, isReady: state.ready }),
  useUsersNetworkSynced: () => state.synced,
}));
vi.mock("../../lib/electric/collections-context", () => ({
  // The real context keeps one config object; a new one per render would refetch.
  useCollections: () => ({ config: state.config }),
  // The editor reads the shared account list (no list in these tests).
  useOptionalCollections: () => null,
}));
vi.mock("../../lib/api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/api/client")>()),
  createConfiguredApiClient: () => ({ request: state.request, get: state.get }),
}));

function Slots() {
  const status = useStatusView();
  return (
    <>
      <span data-testid="peer">{status?.emoji("peer")}</span>
      <span data-testid="stale">{status?.emoji("stale")}</span>
      <span data-testid="outside">{status?.emoji("outside", state.outside)}</span>
      {status?.account}
      {state.profileId && <div data-testid="profile">{status?.profile(state.profileId)}</div>}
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

const DAY = 86_400_000;

describe("LiveUserStatus", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    state.outside = { status_emoji: "🌙", status_text: "", status_expires_at: null };
    localStorage.setItem("zoo:locale", "ja");
    state.request.mockReset();
    state.get.mockReset();
    state.get.mockResolvedValue({ id: "me", status_text: "", status_emoji: "" });
    state.ready = true;
    state.synced = true;
    state.profileId = "";
    state.config = {};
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

  it("shows roster statuses and hides expired ones without fetching each user", async () => {
    renderSlots();
    await waitFor(() => expect(screen.getByTestId("peer").textContent).toContain("🍱"));
    expect(screen.getByTestId("stale").textContent).toBe("");
    expect(screen.getByTestId("outside").textContent).toContain("🌙");
    expect(state.get).not.toHaveBeenCalled();
  });

  it("reads the own profile only when a synced roster lacks the own row", async () => {
    state.rows = [];
    state.ready = false;
    const view = renderSlots();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(state.get).not.toHaveBeenCalled();
    state.ready = true;
    view.rerender(
      <LocaleProvider>
        <LiveUserStatus>
          <Slots />
        </LiveUserStatus>
      </LocaleProvider>,
    );
    await waitFor(() => expect(state.get).toHaveBeenCalledTimes(1));
  });

  it("saves all status fields together and keeps the input when saving fails", async () => {
    state.request.mockRejectedValueOnce(new Error("offline"));
    state.request.mockResolvedValueOnce({
      id: "me",
      status_text: "会議中",
      status_emoji: "",
      status_expires_at: null,
    });
    renderSlots();
    await userEvent.click(await screen.findByRole("button", { name: "Alice のメニュー" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /ステータスを更新する/ }));
    const dialog = await screen.findByRole("dialog", { name: "ステータスを編集" });
    await userEvent.type(screen.getByRole("textbox", { name: "ステータス" }), "会議中");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await screen.findByRole("alert");
    expect(screen.getByRole("textbox", { name: "ステータス" })).toHaveValue("会議中");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(state.request).toHaveBeenLastCalledWith(
      "/api/users/me/profile",
      expect.objectContaining({
        method: "PATCH",
        body: { status_text: "会議中", status_emoji: "", status_expires_at: null, base_rev: 0 },
      }),
    );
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
    state.request.mockResolvedValue({ id: "me" });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    renderSlots();
    await user.click(await screen.findByRole("button", { name: "Alice のメニュー" }));
    await user.click(await screen.findByRole("menuitem", { name: /ステータスを更新する/ }));
    await screen.findByRole("dialog", { name: "ステータスを編集" });
    await act(async () => vi.advanceTimersByTime(11 * 60_000));
    await user.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(state.request).toHaveBeenCalledTimes(1));
    const body = state.request.mock.calls[0][1].body;
    expect(body.status_text).toBe("会議中");
    const minutes = (Date.parse(body.status_expires_at) - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(29);
    expect(minutes).toBeLessThanOrEqual(30);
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
    state.request.mockImplementation(
      async (_path: string, init: { body: { status_text: string } }) => ({
        id: "me",
        status_text: init.body.status_text,
        status_emoji: "",
        status_expires_at: null,
        profile_rev: ++rev,
      }),
    );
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
    expect(state.request.mock.calls.map((call) => call[1].body.base_rev)).toEqual([0, 1]);
    // B (revision 1) arriving is older than the last save, even though the Shape showed A before.
    rerender("B", 1);
    expect(await editedText()).toBe("A");
    rerender("A", 2);
    rerender("D", 3);
    expect(await editedText()).toBe("D");
  });

  it("keeps the input and saves from the current revision after a conflict", async () => {
    state.rows[0] = { ...state.rows[0], status_text: "A", profile_rev: "0" };
    state.request
      .mockRejectedValueOnce(
        new ApiError(409, "conflict", {
          error: "profile_conflict",
          profile: { id: "me", status_text: "他の端末", status_emoji: "", profile_rev: 5 },
        }),
      )
      .mockResolvedValueOnce({ id: "me", status_text: "会議中", profile_rev: 6 });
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
    expect(state.request.mock.calls.map((call) => call[1].body.base_rev)).toEqual([0, 5]);
  });

  it("updates the kept deadline and the conflict panel when they pass, even off the Shape", async () => {
    const soon = (ms: number) => new Date(Date.now() + ms).toISOString();
    state.rows[0] = {
      ...state.rows[0],
      status_text: "A",
      status_expires_at: soon(1500),
      profile_rev: "0",
    };
    state.request.mockRejectedValueOnce(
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
    state.request
      .mockRejectedValueOnce(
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
      )
      .mockResolvedValueOnce({ id: "me", status_text: "他の端末 (確認済み)", profile_rev: 6 });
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
    expect(state.request.mock.calls[1][1].body).toEqual({
      status_text: "他の端末 (確認済み)",
      status_emoji: "🌴",
      status_expires_at: until,
      base_rev: 5,
    });
  });

  it("opens the editor only once the own status is known and retries a failed read", async () => {
    state.rows = [];
    state.ready = false;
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
    expect(state.get).toHaveBeenCalledTimes(2);
  });

  it("does not start a second save after reopening while the first is in flight", async () => {
    let answer: (value: unknown) => void = () => {};
    state.request.mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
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
    expect(state.request).toHaveBeenCalledTimes(1);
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
    expect(screen.getByTestId("peer").textContent).toBe("");
    // The wall clock was ahead; after the correction the status shows again and still expires.
    await wake(start + 5 * 60_000);
    expect(screen.getByTestId("peer").textContent).toContain("🍱");
    await act(async () => vi.advanceTimersByTime(6 * 60_000));
    expect(screen.getByTestId("peer").textContent).toBe("");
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
    expect(state.get).not.toHaveBeenCalled();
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
    state.request.mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)));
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
      state.request.mockReset();
      state.request
        .mockRejectedValueOnce(
          new ApiError(409, "conflict", {
            error: "profile_conflict",
            profile: { id: "me", status_text: current, status_emoji: "", profile_rev: 5 },
          }),
        )
        .mockResolvedValueOnce({ id: "me", status_text: "", status_emoji: "", profile_rev: 6 });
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
    }
  });

  it("reads the status of someone outside the roster when their profile is shown", async () => {
    state.profileId = "far";
    let answer: (value: unknown) => void = () => {};
    state.get.mockImplementation((path: string) =>
      path === "/api/users/far/profile"
        ? new Promise((resolve, reject) => {
            answer = resolve;
            if (state.get.mock.calls.length === 1) reject(new Error("offline"));
          })
        : Promise.resolve({ id: "me" }),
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
    expect(state.get).toHaveBeenCalledTimes(2);
    // Roster members use the roster; nothing is fetched for them.
    state.get.mockClear();
    state.profileId = "peer";
    renderSlots();
    await waitFor(() =>
      expect(screen.getAllByTestId("profile")[1].textContent).toContain("昼休み"),
    );
    expect(state.get).not.toHaveBeenCalled();
  });

  it("keeps the AuthZ profile link in the own menu", async () => {
    state.config = { oidc: { issuer: "https://account.example/api/auth" } };
    renderSlots();
    await userEvent.click(await screen.findByRole("button", { name: "Alice のメニュー" }));
    const link = await screen.findByRole("menuitem", { name: "プロフィールを編集" });
    expect(link.getAttribute("href")).toMatch(/^https:\/\/account\.example\/settings\/profile/);
  });

  it("waits for the roster's first sync before reading a profile one by one", async () => {
    state.synced = false;
    state.profileId = "late";
    state.get.mockResolvedValue({ id: "far", status_text: "出張中", status_emoji: "" });
    const view = renderSlots();
    const profile = await screen.findByTestId("profile");
    // A co-member's row may just not have arrived: loading, not "unset", and no request.
    await waitFor(() => expect(profile.textContent).toContain("読み込み中"));
    expect(profile.textContent).not.toContain("未設定");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(state.get).not.toHaveBeenCalled();
    const rerender = () =>
      view.rerender(
        <LocaleProvider>
          <LiveUserStatus>
            <Slots />
          </LiveUserStatus>
        </LocaleProvider>,
      );
    // The row arrives with the sync: the roster value is used and nothing is fetched.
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
    expect(state.get).not.toHaveBeenCalled();
    // Someone still absent after the sync is read once.
    state.profileId = "far";
    rerender();
    await waitFor(() => expect(screen.getByTestId("profile").textContent).toContain("出張中"));
    expect(state.get).toHaveBeenCalledTimes(1);
    expect(state.get).toHaveBeenCalledWith("/api/users/far/profile", expect.anything());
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
