import { playForImplementation } from "../../../.storybook/play-for-implementation";
import { http, HttpResponse } from "msw";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { storyCommands } from "../../../.storybook/app-fixtures";
import type { Meta, StoryObj } from "@storybook/react-vite";

import { StoryShell } from "../../../.storybook/shell";
import { storyAttachments } from "../../../.storybook/attachment-fixtures";
import { storyCollections } from "../../../.storybook/fixtures";
import { ChannelScreen } from "./ChannelScreen";

const meta = {
  title: "Pages/Channel",
  component: ChannelScreen,
  tags: ["autodocs"],
  parameters: { a11y: { test: "todo" } },
  args: {
    channelId: "00000000-0000-4000-8000-000000000001",
  },
  decorators: [
    (Story) => (
      <StoryShell selectedChannelId="00000000-0000-4000-8000-000000000001">
        <div className="h-[720px] min-w-0 flex-1 bg-background">
          <Story />
        </div>
      </StoryShell>
    ),
  ],
} satisfies Meta<typeof ChannelScreen>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const WarmMentionChoices: Story = {
  tags: ["capture"],
  play: playForImplementation(async ({ canvasElement }) => {
    const channel = within(canvasElement);
    const field = await channel.findByRole("textbox");
    await userEvent.type(field, "@bob @ca");
    await expect(
      await channel.findByRole("option", { name: /@carol.*温かいメンション/ }),
    ).toBeVisible();
  }),
};

export const PrivateChannel: Story = {
  args: {
    channelId: "channel-secret",
  },
};

export const Archived: Story = {
  args: {
    channelId: "channel-archive",
  },
};

export const Mobile: Story = {
  globals: { viewport: { value: "mobile" } },
  decorators: [
    (Story) => (
      <StoryShell selectedChannelId="00000000-0000-4000-8000-000000000001" initialPane="chat">
        <div className="h-[720px] min-w-0 flex-1 bg-background">
          <Story />
        </div>
      </StoryShell>
    ),
  ],
};

const commandLookup = fn();
const commandInvocation = fn();
export const CommandCompletion: Story = {
  parameters: {
    a11y: { test: "error" },
    msw: {
      handlers: [
        http.get("*/api/apps/commands", ({ request }) => {
          commandLookup(new URL(request.url).searchParams.get("channel_id"));
          return HttpResponse.json(storyCommands);
        }),
        http.post("*/api/apps/:id/invoke", async ({ params, request }) => {
          commandInvocation(params.id, await request.json());
          return HttpResponse.json({ event_id: "command-event" });
        }),
      ],
    },
  },
  beforeEach: () => {
    commandLookup.mockClear();
    commandInvocation.mockClear();
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = await canvas.findByRole("textbox");
    await userEvent.type(input, "/ec");
    await userEvent.click(await canvas.findByRole("option", { name: "/echo Meeting Notes" }));
    // Composer restores the caret on the next animation frame after completion.
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    await userEvent.type(input, "hello");
    await userEvent.click(canvas.getByRole("button", { name: "送信" }));
    await waitFor(() =>
      expect(commandInvocation).toHaveBeenCalledWith("notes", {
        kind: "command",
        name: "echo",
        channel_id: "00000000-0000-4000-8000-000000000001",
        values: { text: "hello" },
        // The app reads dates in the person's own zone and language (docs/apps.md).
        client_timezone: expect.any(String),
        client_locale: expect.any(String),
      }),
    );
    await expect(commandLookup).toHaveBeenCalledWith("00000000-0000-4000-8000-000000000001");
    await expect(input).toHaveValue("");
  }),
};

export const Nsfw: Story = {
  parameters: {
    a11y: { test: "error" },
    collections: {
      ...storyCollections,
      attachments: [{ ...storyAttachments[0], message_id: "message-hello", is_sensitive: true }],
      channels: storyCollections.channels.map((channel) => ({
        ...channel,
        is_nsfw: channel.id === "00000000-0000-4000-8000-000000000001",
      })),
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const reveal = await canvas.findByRole("button", { name: "画像を表示" });
    await expect(reveal.querySelector("canvas")).not.toBeNull();
    await expect(canvas.queryByRole("img", { name: "screenshot.png" })).not.toBeInTheDocument();
    await userEvent.click(reveal);
    await waitFor(() => expect(canvas.getByRole("img", { name: "screenshot.png" })).toBeVisible());
  }),
};
