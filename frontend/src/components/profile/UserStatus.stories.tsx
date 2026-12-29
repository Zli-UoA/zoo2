import type { Meta, StoryObj } from "@storybook/react-vite";
import { http, HttpResponse } from "msw";
import { useState } from "react";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";
import { storyUsers } from "../../../.storybook/fixtures";
import { customEmojiFixture } from "../../../.storybook/preference-fixtures";
import { AppShell } from "../layout/AppShell";
import { ZooSettings } from "../layout/ZooSettings";
import { ChannelScreen } from "../chat/ChannelScreen";
import { HomeScreen } from "../home/HomeScreen";
import { appHandlers } from "../../../.storybook/app-fixtures";
import { activityPubProfileInitial } from "../../../.storybook/preference-fixtures";
import {
  StatusConflictError,
  UserStatusProvider,
  useDeviceZone,
  type StatusMember,
} from "./UserStatus";
const channelId = "00000000-0000-4000-8000-000000000001";

const cat = {
  ...customEmojiFixture,
  name: "zoo_cat",
  width: 32,
  height: 32,
  url: "/api/activitypub/emoji-images/zoo-cat",
};
const now = Date.parse("2026-12-27T03:15:00Z");
/** Someone with no shared channel: not in the roster, read when the profile opens. */
const outsider = { id: "user-far", user_name: "dave", display_name: "Dave", remote: false };
const loadProfile = async () => ({
  status_text: "出張で福岡にいます",
  status_emoji: "🚄",
  status_expires_at: new Date(now + 3 * 3600000).toISOString(),
});
function Preview({
  manual = false,
  page = "channel",
  statusOnly = false,
  conflict = false,
  actor = "user-bob",
}: {
  /** The profile shown on the profile page. */
  actor?: string;
  manual?: boolean;
  page?: "channel" | "profile" | "settings";
  /** Only the parts the product ships today: status display and editing. */
  statusOnly?: boolean;
  /** The first save meets a status saved first on another device (409 `profile_conflict`). */
  conflict?: boolean;
}) {
  const [conflicted, setConflicted] = useState(false);
  const [pausedUntil, onPause] = useState<number | null>(null);
  const [manualZone, setManualZone] = useState<string | null>(null);
  const zone = useDeviceZone(manualZone);
  const [members, setMembers] = useState<StatusMember[]>(() =>
    storyUsers.map((user, index) => ({
      id: user.id,
      name: user.display_name,
      handle: user.user_name,
      presence: index === 1 || (index === 0 && manual) ? "away" : "active",
      emoji: ["🍱", "🌙", "📚", "", `:${cat.name}:`][index]!,
      text: ["お昼休み", "就寝中", "資料を読んでいます", "", "作業中"][index]!,
      timeZone: ["Asia/Tokyo", "America/Los_Angeles", "Europe/Paris", "Asia/Taipei", "Asia/Tokyo"][
        index
      ]!,
      expiresAt: index === 0 ? now + 45 * 60000 : null,
    })),
  );
  const shown = statusOnly
    ? members.map(({ presence: _presence, timeZone: _zone, ...m }) => m)
    : members.map((m, i) => (i === 0 ? { ...m, timeZone: zone } : m));
  return (
    <UserStatusProvider
      members={shown}
      selfId={members[0]!.id}
      zone={
        statusOnly
          ? undefined
          : { value: zone, manual: manualZone !== null, onChange: setManualZone }
      }
      now={now}
      clock={() => now}
      profileUrl="https://account.example/settings/profile"
      loadProfile={loadProfile}
      pausedUntil={pausedUntil}
      onPause={statusOnly ? undefined : onPause}
      onSave={async (next) => {
        if (conflict && !conflicted) {
          setConflicted(true);
          const saved = { emoji: "🚃", text: "移動中", expiresAt: now + 2 * 3600000 };
          setMembers((current) =>
            current.map((m, i) => (i === 0 ? { ...m, ...saved, rev: 2 } : m)),
          );
          throw new StatusConflictError(2, saved);
        }
        setMembers((current) => current.map((m) => (m.id === next.id ? { ...m, ...next } : m)));
      }}
      onManualAway={
        statusOnly
          ? undefined
          : (value) =>
              setMembers((current) =>
                current.map((m, i) =>
                  i === 0 ? { ...m, presence: value ? "away" : "active" } : m,
                ),
              )
      }
    >
      <AppShell>
        {page === "settings" ? (
          <ZooSettings />
        ) : page === "profile" ? (
          <HomeScreen actorId={actor} />
        ) : (
          <ChannelScreen channelId={channelId} />
        )}
      </AppShell>
    </UserStatusProvider>
  );
}

const meta = {
  title: "Pages/Profile/UserStatus",
  component: Preview,
  beforeEach: () => {
    localStorage.setItem("zoo:onboarding:v1:user-alice", "done");
  },
  parameters: {
    router: { initialEntries: [`/channels/${channelId}`] },
    msw: {
      handlers: [
        http.get("*/api/emojis", () => HttpResponse.json([cat])),
        http.get("*/api/home", () => HttpResponse.json([])),
        http.get("*/api/activitypub/accounts", () =>
          HttpResponse.json({ ...storyUsers[1], remote: false, summary: "写真と旅が好きです。" }),
        ),
        http.get("*/api/activitypub/profile", () =>
          HttpResponse.json({ ...activityPubProfileInitial, default_display_name: "Alice" }),
        ),
        ...appHandlers,
      ],
    },
    layout: "fullscreen",
    a11y: { test: "error" },
  },
} satisfies Meta<typeof Preview>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Default: Story = {};
export const AwayProfile: Story = {
  tags: ["capture"],
  args: { page: "profile" },
  parameters: { router: { initialEntries: ["/home/users/user-bob"] } },
  play: async () => {
    await screen.findByText(/America\/Los_Angeles/);
  },
};
export const OutsideProfile: Story = {
  tags: ["capture"],
  args: { page: "profile", actor: outsider.id },
  parameters: {
    router: { initialEntries: ["/home/users/user-far"] },
    msw: {
      handlers: [
        http.get("*/api/activitypub/accounts", () => HttpResponse.json(outsider)),
        ...meta.parameters.msw.handlers,
      ],
    },
  },
  play: async () => {
    await screen.findByText("出張で福岡にいます");
  },
};
export const Members: Story = {
  tags: ["capture"],
  play: async () => {
    await userEvent.click(await screen.findByRole("button", { name: /^メンバー / }));
    await screen.findByRole("dialog", { name: /メンバー/ });
  },
};
async function openMenu(canvasElement: HTMLElement) {
  await waitFor(async () => {
    await expect(
      screen.queryByRole("dialog", { name: "ステータスを編集", hidden: true }),
    ).toBeNull();
    await expect(screen.queryByRole("menu", { hidden: true })).toBeNull();
  });
  await userEvent.click(
    await within(canvasElement).findByRole("button", { name: "Alice のメニュー" }),
  );
  await waitFor(() =>
    expect(screen.getByRole("menuitem", { name: /ステータスを更新する/ })).toBeVisible(),
  );
}
async function openNotifications(canvasElement: HTMLElement) {
  await openMenu(canvasElement);
  await userEvent.hover(screen.getByRole("menuitem", { name: /通知/ }));
  await screen.findByRole("menuitem", { name: "30分" });
}
export const Menu: Story = {
  play: async ({ canvasElement }) => {
    await openMenu(canvasElement);
    await expect(screen.getByRole("menuitem", { name: "プロフィールを編集" })).toBeVisible();
  },
};
export const ManualAway: Story = {
  args: { manual: true },
  play: async ({ canvasElement }) => openMenu(canvasElement),
};
export const Notifications: Story = {
  tags: ["capture"],
  play: async ({ canvasElement }) => openNotifications(canvasElement),
};
export const Paused: Story = {
  play: async ({ canvasElement }) => {
    await openNotifications(canvasElement);
    await userEvent.click(screen.getByRole("menuitem", { name: "1時間" }));
    await openMenu(canvasElement);
    await expect(screen.getByRole("menuitem", { name: /通知.*オフ/ })).toBeVisible();
  },
};
export const Settings: Story = {
  tags: ["capture"],
  args: { page: "settings" },
  parameters: { router: { initialEntries: ["/settings?tab=account"] } },
};
export const ManualZone: Story = {
  tags: ["capture"],
  ...Settings,
  play: async () => {
    const toggle = await screen.findByRole("switch", { name: "自動で設定する" });
    await expect(toggle).toBeChecked();
    await expect(screen.queryByRole("combobox", { name: "タイムゾーン" })).toBeNull();
    await userEvent.click(toggle);
    const select = await screen.findByRole("combobox", { name: "タイムゾーン" });
    await userEvent.selectOptions(select, "Europe/Paris");
    await expect(select).toHaveValue("Europe/Paris");
  },
};
async function editStatus(canvasElement: HTMLElement) {
  await openMenu(canvasElement);
  await userEvent.click(screen.getByRole("menuitem", { name: /ステータスを更新する/ }));
  return within(await screen.findByRole("dialog", { name: "ステータスを編集" }));
}
export const EditStatus: Story = {
  tags: ["capture"],
  play: async ({ canvasElement }) => {
    await editStatus(canvasElement);
  },
};
export const Update: Story = {
  play: async ({ canvasElement }) => {
    await openMenu(canvasElement);
    await userEvent.click(screen.getByRole("menuitem", { name: /ログイン状態を/ }));
    const dialog = await editStatus(canvasElement);
    const field = dialog.getByRole("textbox", { name: "ステータス" });
    await userEvent.clear(field);
    await userEvent.type(field, "会議中");
    await userEvent.click(dialog.getByRole("button", { name: "保存" }));
    const saved = await editStatus(canvasElement);
    await expect(saved.getByRole("textbox", { name: "ステータス" })).toHaveValue("会議中");
    await userEvent.click(saved.getByRole("button", { name: "キャンセル" }));
    await openMenu(canvasElement);
    await userEvent.click(screen.getByRole("menuitem", { name: /アクティブ.*変更/ }));
    await openMenu(canvasElement);
    await expect(await screen.findByRole("menuitem", { name: /ログイン状態を/ })).toBeVisible();
  },
};

/** What the product shows before presence and time zones ship. */
export const StatusOnlyChannel: Story = {
  tags: ["capture"],
  args: { statusOnly: true },
};
export const StatusOnlyMenu: Story = {
  tags: ["capture"],
  args: { statusOnly: true },
  play: async ({ canvasElement }) => {
    await openMenu(canvasElement);
    await expect(screen.queryByRole("menuitem", { name: /ログイン状態を/ })).toBeNull();
    await expect(screen.queryByRole("menuitem", { name: /通知/ })).toBeNull();
  },
};
export const StatusOnlyEdit: Story = {
  tags: ["capture"],
  args: { statusOnly: true },
  play: async ({ canvasElement }) => {
    const dialog = await editStatus(canvasElement);
    const field = dialog.getByRole("textbox", { name: "ステータス" });
    await userEvent.clear(field);
    await userEvent.type(field, "会議中");
    await userEvent.click(dialog.getByRole("button", { name: "保存" }));
    await openMenu(canvasElement);
    await userEvent.click(screen.getByRole("menuitem", { name: /ステータスを更新する/ }));
    await expect(await screen.findByRole("textbox", { name: "ステータス" })).toHaveValue("会議中");
  },
};
/** Another device saved first: the kept input, the status saved now, and copying it in. */
export const StatusOnlyConflict: Story = {
  tags: ["capture"],
  args: { statusOnly: true, conflict: true },
  play: async ({ canvasElement }) => {
    const dialog = await editStatus(canvasElement);
    const field = dialog.getByRole("textbox", { name: "ステータス" });
    await userEvent.clear(field);
    await userEvent.type(field, "会議中");
    await userEvent.click(dialog.getByRole("button", { name: "保存" }));
    const saved = await dialog.findByRole("region", { name: "保存されている今のステータス" });
    await expect(saved).toHaveTextContent("移動中");
    await expect(field).toHaveValue("会議中");
  },
};
export const StatusOnlyConflictCopied: Story = {
  args: { statusOnly: true, conflict: true },
  play: async (context) => {
    await StatusOnlyConflict.play!(context);
    const dialog = within(screen.getByRole("dialog", { name: "ステータスを編集" }));
    await userEvent.click(dialog.getByRole("button", { name: "この内容を編集する" }));
    await expect(dialog.getByRole("textbox", { name: "ステータス" })).toHaveValue("移動中");
    await expect(dialog.getByRole("combobox", { name: "ステータスの解除" })).toHaveValue("keep");
  },
};
export const StatusOnlySettings: Story = {
  tags: ["capture"],
  args: { statusOnly: true, page: "settings" },
  parameters: { router: { initialEntries: ["/settings?tab=account"] } },
  play: async () => {
    await screen.findByRole("heading", { name: /アカウント/ });
    await expect(screen.queryByRole("switch", { name: "自動で設定する" })).toBeNull();
  },
};
