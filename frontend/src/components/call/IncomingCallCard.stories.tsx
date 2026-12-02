import { playForImplementation } from "../../../.storybook/play-for-implementation";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, screen, userEvent, waitFor, within } from "storybook/test";
import { http, HttpResponse } from "msw";

import { storyCollections } from "../../../.storybook/fixtures";
import { StoryShell } from "../../../.storybook/shell";
import { CallContext, CallProvider, useCall } from "../../lib/call/call-context";
import { useCollections } from "../../lib/electric/collections-context";
import { IncomingCallCard } from "./IncomingCallCard";
import { IncomingCallDialog } from "./IncomingCallDialog";

const meta = {
  title: "Features/Calls/IncomingCall",
  component: IncomingCallCard,
  tags: ["autodocs"],
  parameters: { a11y: { test: "error" } },
  args: {
    inviterName: "Bob",
    channelLabel: "Bob",
    isDm: true,
    onAccept: fn(),
    onDecline: fn(),
  },
  decorators: [
    (Story) => (
      <StoryShell>
        <div className="relative h-40 w-full bg-background">
          <Story />
        </div>
      </StoryShell>
    ),
  ],
} satisfies Meta<typeof IncomingCallCard>;

export default meta;
type Story = StoryObj<typeof meta>;

/** DM の着信。応答と拒否の操作が、それぞれ呼ばれる。 */
export const DirectMessage: Story = {
  play: playForImplementation(async ({ args }) => {
    await expect(await screen.findByRole("alertdialog")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "応答" }));
    await expect(args.onAccept).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole("button", { name: "拒否" }));
    await expect(args.onDecline).toHaveBeenCalledTimes(1);
  }),
};

/** チャンネルの招待。チャンネル名を出す。 */
export const ChannelInvite: Story = {
  args: { inviterName: "Alice", channelLabel: "#general", isDm: false },
};

const inviteId = "story-invite";
const inviteChannelId = storyCollections.channels[0].id;

function StoryIncomingCallDialog() {
  const call = useCall();
  // Review the invite without requesting microphone access or joining a real call.
  return (
    <CallContext.Provider value={{ ...call, joinCall: async () => {} }}>
      <IncomingCallDialog />
    </CallContext.Provider>
  );
}

function ActiveCallInvite() {
  const { config } = useCollections();
  return (
    <CallProvider config={config}>
      <StoryIncomingCallDialog />
    </CallProvider>
  );
}

export const InviterWithoutUserRow: Story = {
  parameters: {
    collections: {
      ...storyCollections,
      users: [],
      channelUsers: [],
      callInvites: [
        {
          id: inviteId,
          channel_id: inviteChannelId,
          inviter_id: "user-bob",
          invitee_id: storyCollections.currentUserId,
          status: "pending",
          created_at: "2026-01-02T09:00:00Z",
          expires_at: "2026-01-02T09:00:30Z",
        },
      ],
    },
    msw: {
      handlers: [
        http.post(`*/api/call-invites/${inviteId}/accept`, () =>
          HttpResponse.json({ ok: true, channel_id: inviteChannelId }),
        ),
        http.post(
          `*/api/call-invites/${inviteId}/decline`,
          () => new HttpResponse(null, { status: 204 }),
        ),
        http.get("*/api/calls/active", () =>
          HttpResponse.json([
            {
              channel_id: inviteChannelId,
              participant_count: 1,
              participants: [
                {
                  user_id: "user-bob",
                  user_name: "bob",
                  display_name: "Bob",
                  is_muted: false,
                  joined_at: "2026-01-02T09:00:00Z",
                },
              ],
            },
          ]),
        ),
      ],
    },
  },
  render: () => <ActiveCallInvite />,
  play: playForImplementation(async () => {
    await expect(await screen.findByRole("alertdialog", { name: /Bob/ })).toBeVisible();
  }),
};

export const InviterWithoutUserRowDecline: Story = {
  ...InviterWithoutUserRow,
  play: playForImplementation(async () => {
    const dialog = await screen.findByRole("alertdialog", { name: /Bob/ });
    await userEvent.click(within(dialog).getByRole("button", { name: "拒否" }));
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
  }),
};

export const LongNames: Story = {
  args: {
    inviterName: "とても長い表示名のユーザーとても長い表示名のユーザー",
    channelLabel: "#とても長いチャンネル名とても長いチャンネル名とても長いチャンネル名",
    isDm: false,
  },
};

/** 応答中は、二重に押せない。 */
export const Busy: Story = {
  args: { busy: true },
  play: playForImplementation(async () => {
    await expect(await screen.findByRole("button", { name: "応答" })).toBeDisabled();
  }),
};

/** 応答しようとしたときに、もう終わっていた。 */
export const Ended: Story = {
  args: { error: "この着信はすでに終了しました" },
  play: playForImplementation(async () => {
    await expect(await screen.findByRole("alert")).toHaveTextContent("すでに終了");
  }),
};
