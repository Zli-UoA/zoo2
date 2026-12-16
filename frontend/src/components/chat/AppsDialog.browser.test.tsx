import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { LocaleProvider } from "../i18n/LocaleProvider";
import { AppsPanel } from "./AppsDialog";
import "../../styles.css";

const api = vi.hoisted(() => ({
  get: vi.fn(),
  request: vi.fn(),
  admin: true,
  selectedChannelId: "general" as string | null,
  navigate: vi.fn(),
  channels: [] as {
    id: string;
    channel_name: string;
    encrypted?: boolean;
    is_dm: boolean;
    archive_at: null;
  }[],
}));
vi.mock("../../lib/api/client", () => ({ createConfiguredApiClient: () => api }));
vi.mock("../../lib/electric/collections-context", () => ({
  useCollections: () => ({ config: {} }),
}));
vi.mock("../../hooks/useCurrentUser", () => ({
  useCurrentUser: () => ({ currentUserId: "me", isAdmin: api.admin }),
}));
vi.mock("../../hooks/useRealtime", () => ({
  useAllUsers: () => ({ data: [] }),
  useActiveChannels: () => ({ data: api.channels }),
}));
vi.mock("../layout/shell-context", () => ({
  useShell: () => ({ selectedChannelId: api.selectedChannelId }),
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => api.navigate }));
const apps = [
  {
    id: "alpha",
    name: "Alpha",
    description: "Installed integration",
    owner_id: "other",
    status: "installed",
    manifest: { scopes: ["messages:write"] },
    revision: 1,
  },
  {
    id: "draft",
    name: "Draft",
    description: "My integration",
    owner_id: "me",
    status: "draft",
    manifest: {},
    revision: 1,
  },
];
beforeEach(() => {
  api.admin = true;
  api.selectedChannelId = "general";
  api.channels = [];
  api.get
    .mockReset()
    .mockImplementation((path: string) => Promise.resolve(path === "/api/apps" ? apps : []));
  api.request.mockReset().mockResolvedValue({});
  api.navigate.mockReset();
});
function panel() {
  return render(
    <LocaleProvider>
      <div style={{ width: 900 }}>
        <AppsPanel onClose={() => {}} />
      </div>
    </LocaleProvider>,
  );
}

describe("Apps control panel", () => {
  it("searches and filters the app list and separates user actions from management", async () => {
    panel();
    await screen.findByRole("button", { name: /Alpha/ });
    await userEvent.type(screen.getByRole("textbox", { name: "Appを検索" }), "Draft");
    expect(screen.queryByRole("button", { name: /Alpha/ })).toBeNull();
    await userEvent.clear(screen.getByRole("textbox", { name: "Appを検索" }));
    await userEvent.selectOptions(
      screen.getByRole("combobox", { name: "Appの絞り込み" }),
      "installed",
    );
    expect(screen.queryByRole("button", { name: /Draft/ })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: /Alpha/ }));
    expect(screen.queryByRole("button", { name: "App 管理画面を開く" })).toBeNull();
    await userEvent.click(screen.getByRole("tab", { name: "管理・開発" }));
    expect(screen.getByRole("button", { name: "App 管理画面を開く" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "トークンを発行" })).toBeNull();
    // The exiting overview panel can coexist during the tab transition.
    const management = screen.getByRole("tabpanel", { name: "管理・開発" });
    await waitFor(() => expect(within(management).getByText("messages:write")).toBeVisible());
  });

  it("offers the console from the server's can_manage even when the cached admin flag is stale", async () => {
    api.admin = false;
    api.get.mockImplementation((path: string) =>
      Promise.resolve(
        path === "/api/apps"
          ? [
              { ...apps[0], can_manage: true },
              { ...apps[1], can_manage: true },
            ]
          : [],
      ),
    );
    panel();
    await userEvent.click(await screen.findByRole("button", { name: /Alpha/ }));
    await userEvent.click(screen.getByRole("tab", { name: "管理・開発" }));
    expect(screen.getByRole("button", { name: "App 管理画面を開く" })).toBeVisible();
  });

  it("fetches the list again when the administrator flag changes", async () => {
    api.admin = false;
    const view = panel();
    await screen.findByRole("button", { name: /Alpha/ });
    const lists = () => api.get.mock.calls.filter(([path]) => path === "/api/apps").length;
    const before = lists();
    api.admin = true;
    view.rerender(
      <LocaleProvider>
        <div style={{ width: 900 }}>
          <AppsPanel onClose={() => {}} />
        </div>
      </LocaleProvider>,
    );
    await waitFor(() => expect(lists()).toBeGreaterThan(before));
  });

  it("sends settings and creation to the app console", async () => {
    panel();
    await userEvent.click(await screen.findByRole("button", { name: "Appを作成" }));
    expect(api.navigate).toHaveBeenLastCalledWith({ to: "/apps" });
    await userEvent.click(screen.getByRole("button", { name: /Draft/ }));
    await userEvent.click(screen.getByRole("tab", { name: "管理・開発" }));
    await userEvent.click(screen.getByRole("button", { name: "App 管理画面を開く" }));
    expect(api.navigate).toHaveBeenLastCalledWith({
      to: "/apps/$appId",
      params: { appId: "draft" },
      search: { section: "basic" },
    });
    expect(api.request).not.toHaveBeenCalled();
  });

  it.each([
    {
      locale: "zh-Hant",
      search: "搜尋 App",
      manage: "管理與開發",
      console: "開啟 App 管理",
    },
    {
      locale: "zh-Hans",
      search: "搜索 App",
      manage: "管理与开发",
      console: "打开 App 管理",
    },
    {
      locale: "yue",
      search: "搜尋 App",
      manage: "管理同開發",
      console: "打開 App 管理",
    },
  ])("renders app management controls in $locale", async ({ locale, search, manage, console }) => {
    localStorage.setItem("zoo-locale", locale);
    panel();
    expect(screen.getByRole("textbox", { name: search })).toBeVisible();
    await userEvent.click(await screen.findByRole("button", { name: /Alpha/ }));
    await userEvent.click(screen.getByRole("tab", { name: manage }));
    expect(screen.getByRole("button", { name: console })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Open app management" })).toBeNull();
  });

  it.each([null, "general"])("invokes global shortcuts with channel=%s", async (channel) => {
    api.selectedChannelId = channel;
    api.get.mockImplementation((path: string) =>
      Promise.resolve(
        path === "/api/apps"
          ? [{ ...apps[0], manifest: { ...apps[0]!.manifest, shortcuts: ["Global shortcut"] } }]
          : [],
      ),
    );
    panel();
    await userEvent.click(await screen.findByRole("button", { name: /Alpha/ }));
    await userEvent.click(screen.getByRole("button", { name: "Global shortcut" }));
    await waitFor(() =>
      expect(api.request).toHaveBeenCalledWith(
        "/api/apps/alpha/invoke",
        expect.objectContaining({
          body: expect.objectContaining({ kind: "shortcut", channel_id: channel }),
        }),
      ),
    );
  });

  it("adds a bot to an encrypted channel only after explicit consent", async () => {
    api.selectedChannelId = "secret";
    api.channels = [
      { id: "secret", channel_name: "secret", encrypted: true, is_dm: false, archive_at: null },
    ];
    const bot = { ...apps[0]!, manifest: { scopes: ["messages:read", "e2ee:device"] } };
    api.get.mockImplementation((path: string) =>
      Promise.resolve(path === "/api/apps" ? [bot] : []),
    );
    api.request.mockRejectedValueOnce(
      Object.assign(new Error("conflict"), { body: { code: "E2EE_BOT_NOT_READY" } }),
    );
    panel();
    await userEvent.click(await screen.findByRole("button", { name: /Alpha/ }));
    await userEvent.click(screen.getByRole("button", { name: "暗号化チャンネルに追加" }));
    const dialog = await screen.findByRole("dialog", {
      name: /Alpha を暗号化チャンネル #secret に追加/,
    });
    const confirm = within(dialog).getByRole("button", { name: "許可して追加" });
    expect(confirm).toBeDisabled();
    expect(api.request).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole("checkbox"));
    await userEvent.click(confirm);
    expect((await within(dialog).findByRole("alert")).textContent).toContain("暗号化の準備");
    await userEvent.click(confirm);
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: /暗号化チャンネル/ })).toBeNull(),
    );
    expect(api.request).toHaveBeenLastCalledWith("/api/apps/alpha/channels/secret", {
      method: "POST",
      body: { e2ee_allowed: true },
    });
  });

  it("never carries a consent tick over a cancel or to another app", async () => {
    api.selectedChannelId = "secret";
    api.channels = [
      { id: "secret", channel_name: "secret", encrypted: true, is_dm: false, archive_at: null },
    ];
    const manifest = { scopes: ["messages:read", "e2ee:device"] };
    api.get.mockImplementation((path: string) =>
      Promise.resolve(
        path === "/api/apps"
          ? [
              { ...apps[0]!, manifest },
              { ...apps[0]!, id: "beta", name: "Beta", manifest },
            ]
          : [],
      ),
    );
    panel();
    await userEvent.click(await screen.findByRole("button", { name: /Alpha/ }));
    await userEvent.click(screen.getByRole("button", { name: "暗号化チャンネルに追加" }));
    let dialog = await screen.findByRole("dialog", { name: /Alpha を暗号化チャンネル/ });
    await userEvent.click(within(dialog).getByRole("checkbox"));
    await userEvent.click(within(dialog).getByRole("button", { name: "キャンセル" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /Alpha を/ })).toBeNull());
    // Reopening for the same app starts unchecked.
    await userEvent.click(screen.getByRole("button", { name: "暗号化チャンネルに追加" }));
    dialog = await screen.findByRole("dialog", { name: /Alpha を暗号化チャンネル/ });
    expect(within(dialog).getByRole("checkbox")).not.toBeChecked();
    await userEvent.click(within(dialog).getByRole("checkbox"));
    await userEvent.click(within(dialog).getByRole("button", { name: "キャンセル" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /Alpha を/ })).toBeNull());
    // And so does another app (on a narrow viewport, go back to the list first).
    const back = screen.queryByRole("button", { name: "App一覧に戻る" });
    if (back) await userEvent.click(back);
    await userEvent.click(await screen.findByRole("button", { name: /Beta/ }));
    await userEvent.click(await screen.findByRole("button", { name: "暗号化チャンネルに追加" }));
    dialog = await screen.findByRole("dialog", { name: /Beta を暗号化チャンネル/ });
    expect(within(dialog).getByRole("checkbox")).not.toBeChecked();
    expect(within(dialog).getByRole("button", { name: "許可して追加" })).toBeDisabled();
    expect(api.request).not.toHaveBeenCalled();
  });

  it("explains that an app without e2ee:device cannot join an encrypted channel", async () => {
    api.selectedChannelId = "secret";
    api.channels = [
      { id: "secret", channel_name: "secret", encrypted: true, is_dm: false, archive_at: null },
    ];
    panel();
    await userEvent.click(await screen.findByRole("button", { name: /Alpha/ }));
    await userEvent.click(screen.getByRole("button", { name: "暗号化チャンネルに追加" }));
    const dialog = await screen.findByRole("dialog", { name: /暗号化チャンネル/ });
    expect(within(dialog).getByText(/対応していません/)).toBeVisible();
    expect(within(dialog).queryByRole("button", { name: "許可して追加" })).toBeNull();
    expect(api.request).not.toHaveBeenCalled();
  });

  it("offers retry after loading the catalog fails", async () => {
    api.get.mockRejectedValueOnce(new Error("offline"));
    panel();
    await screen.findByRole("alert");
    await userEvent.click(screen.getByRole("button", { name: "再試行" }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Alpha/ })).toBeVisible());
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
