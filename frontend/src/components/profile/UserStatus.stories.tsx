import type { Meta, StoryObj } from "@storybook/react-vite";
import { http, HttpResponse } from "msw";
import { useState } from "react";
import { expect, userEvent, within } from "storybook/test";
import { storyUsers } from "../../../.storybook/fixtures";
import { customEmojiFixture } from "../../../.storybook/preference-fixtures";
import { UserStatus, type StatusMember } from "./UserStatus";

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
  const [away, setAway] = useState(manual);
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
    <div className="p-4 sm:p-10">
      <UserStatus
        members={members}
        selfId={members[0]!.id}
        initialId={members[profile]!.id}
        initiallyEditing={editing}
        now={now}
        manualAway={away}
        onSave={(next) =>
          setMembers((current) => current.map((m) => (m.id === next.id ? next : m)))
        }
        onManualAway={(value) => {
          setAway(value);
          setMembers((current) =>
            current.map((m, i) => (i === 0 ? { ...m, presence: value ? "away" : "active" } : m)),
          );
        }}
      />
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
export const ManualAway: Story = { args: { manual: true } };
export const Settings: Story = { args: { editing: true } };
export const Update: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "離席にする" }));
    await userEvent.click(canvas.getByRole("button", { name: "ステータスとタイムゾーンを編集" }));
    const field = canvas.getByRole("textbox", { name: "ステータス" });
    await userEvent.clear(field);
    await userEvent.type(field, "会議中");
    await userEvent.click(canvas.getByRole("button", { name: "保存" }));
    await expect(canvas.getByText("会議中")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "アクティブに戻る" }));
    await expect(canvas.getByRole("button", { name: "離席にする" })).toBeVisible();
  },
};
