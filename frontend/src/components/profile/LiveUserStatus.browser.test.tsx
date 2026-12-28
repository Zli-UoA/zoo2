import "../../styles.css";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { LocaleProvider } from "../i18n/LocaleProvider";
import { LiveUserStatus } from "./LiveUserStatus";
import { useStatusView } from "./status-context";

const state = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  ready: true,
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
}));
vi.mock("../../lib/electric/collections-context", () => ({
  useCollections: () => ({ config: {} }),
}));
vi.mock("../../lib/api/client", () => ({
  createConfiguredApiClient: () => ({ request: state.request, get: state.get }),
}));

function Slots() {
  const status = useStatusView();
  return (
    <>
      <span data-testid="peer">{status?.emoji("peer")}</span>
      <span data-testid="stale">{status?.emoji("stale")}</span>
      <span data-testid="outside">
        {status?.emoji("outside", { status_emoji: "🌙", status_text: "", status_expires_at: null })}
      </span>
      {status?.account}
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

describe("LiveUserStatus", () => {
  beforeEach(() => {
    localStorage.setItem("zoo:locale", "ja");
    state.request.mockReset();
    state.get.mockReset();
    state.get.mockResolvedValue({ id: "me", status_text: "", status_emoji: "" });
    state.ready = true;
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
    expect(state.request).toHaveBeenLastCalledWith("/api/users/me/profile", {
      method: "PATCH",
      body: { status_text: "会議中", status_emoji: "", status_expires_at: null },
    });
  });
});
