import type { Meta, StoryObj } from "@storybook/react-vite";
import { http, HttpResponse } from "msw";
import { useState } from "react";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";
import { storyUsers } from "../../../.storybook/fixtures";
import { customEmojiFixture } from "../../../.storybook/preference-fixtures";
import {
  RailNavigation,
  NotificationsRailLink,
  CatchUpRailLink,
  OnboardingRailButton,
} from "../layout/RailNavigation";
import { StatusMenu, UserStatus, type StatusMember } from "./UserStatus";

const cat = {
  ...customEmojiFixture,
  name: "zoo_cat",
  width: 32,
  height: 32,
  url: "/api/activitypub/emoji-images/zoo-cat",
};
const now = Date.parse("2026-12-27T03:15:00Z");
function Preview({
  manual = false,
  editing = false,
  profile = 0,
}: {
  manual?: boolean;
  editing?: boolean;
  profile?: number;
}) {
  const [pausedUntil, onPause] = useState<number | null>(null);
  const [editingStatus, onEdit] = useState(editing);
  const [selected, onSelect] = useState(storyUsers[profile]!.id);
  const [members, setMembers] = useState<StatusMember[]>(() =>
    storyUsers.slice(0, 4).map((user, index) => ({
      id: user.id,
      name: user.display_name,
      handle: user.user_name,
      presence: index === 1 || (index === 0 && manual) ? "away" : "active",
      emoji: ["🍱", "🌙", "📚", `:${cat.name}:`][index]!,
      text: ["お昼休み", "就寝中", "資料を読んでいます", "作業中"][index]!,
      timeZone: ["Asia/Tokyo", "America/Los_Angeles", "Europe/Paris", "Asia/Taipei"][index]!,
      expiresAt: index === 0 ? now + 45 * 60000 : null,
    })),
  );
  return (
    <div className="flex h-dvh bg-muted/30">
      <RailNavigation
        channelId={null}
        disabled
        notifications={<NotificationsRailLink />}
        catchUp={<CatchUpRailLink />}
        onboarding={<OnboardingRailButton />}
        account={
          <StatusMenu
            member={members[0]!}
            now={now}
            pausedUntil={pausedUntil}
            onPause={onPause}
            onEdit={() => {
              onSelect(members[0]!.id);
              onEdit(true);
            }}
            onManualAway={(value) =>
              setMembers((current) =>
                current.map((m, i) =>
                  i === 0 ? { ...m, presence: value ? "away" : "active" } : m,
                ),
              )
            }
          />
        }
      />
      <div className="min-w-0 flex-1 overflow-auto p-2 sm:p-8">
        <UserStatus
          members={members}
          selfId={members[0]!.id}
          selected={selected}
          onSelect={onSelect}
          editing={editingStatus}
          onEdit={onEdit}
          now={now}
          onSave={(next) =>
            setMembers((current) => current.map((m) => (m.id === next.id ? next : m)))
          }
        />
      </div>
    </div>
  );
}

const meta = {
  title: "Pages/Profile/UserStatus",
  component: Preview,
  parameters: {
    msw: { handlers: [http.get("*/api/emojis", () => HttpResponse.json([cat]))] },
    layout: "fullscreen",
    a11y: { test: "error" },
  },
} satisfies Meta<typeof Preview>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Default: Story = {};
export const AwayProfile: Story = { args: { profile: 1 } };
async function openMenu(canvasElement: HTMLElement) {
  await userEvent.click(within(canvasElement).getByRole("button", { name: "Alice のメニュー" }));
  await waitFor(() =>
    expect(screen.getByRole("menuitem", { name: /ステータスを更新する/ })).toBeVisible(),
  );
}
async function openNotifications(canvasElement: HTMLElement) {
  await openMenu(canvasElement);
  await userEvent.hover(screen.getByRole("menuitem", { name: /通知/ }));
  await screen.findByRole("menuitem", { name: "30分" });
}
export const Menu: Story = { play: async ({ canvasElement }) => openMenu(canvasElement) };
export const ManualAway: Story = {
  args: { manual: true },
  play: async ({ canvasElement }) => openMenu(canvasElement),
};
export const Notifications: Story = {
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
export const Settings: Story = { args: { editing: true } };
export const Update: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await openMenu(canvasElement);
    await userEvent.click(screen.getByRole("menuitem", { name: /ログイン状態を/ }));
    await openMenu(canvasElement);
    await userEvent.click(screen.getByRole("menuitem", { name: /ステータスを更新する/ }));
    const field = canvas.getByRole("textbox", { name: "ステータス" });
    await userEvent.clear(field);
    await userEvent.type(field, "会議中");
    await userEvent.click(canvas.getByRole("button", { name: "保存" }));
    await expect(canvas.getByText("会議中")).toBeVisible();
    await openMenu(canvasElement);
    await userEvent.click(screen.getByRole("menuitem", { name: /アクティブ.*変更/ }));
    await openMenu(canvasElement);
    await expect(screen.getByRole("menuitem", { name: /ログイン状態を/ })).toBeVisible();
  },
};
