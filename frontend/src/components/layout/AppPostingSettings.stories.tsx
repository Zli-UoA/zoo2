import type { Meta, StoryObj } from "@storybook/react-vite";
import { delay, http, HttpResponse } from "msw";
import { expect, screen, userEvent } from "storybook/test";
import { AppPostingSettings } from "./AppPostingSettings";

const load = (enabled: boolean) =>
  http.get("*/api/workspace/app-settings", () =>
    HttpResponse.json({ unjoined_posts_enabled: enabled }),
  );
const meta = {
  title: "Features/Workspace/AppPosting",
  component: AppPostingSettings,
  parameters: { a11y: { test: "error" }, msw: { handlers: [load(true)] } },
} satisfies Meta<typeof AppPostingSettings>;
export default meta;
type Story = StoryObj<typeof meta>;

export const TurnOff: Story = {
  parameters: {
    msw: {
      handlers: [
        load(true),
        http.patch("*/api/workspace/app-settings", async ({ request }) => {
          await expect(await request.json()).toEqual({ unjoined_posts_enabled: false });
          return HttpResponse.json({ unjoined_posts_enabled: false });
        }),
      ],
    },
  },
  play: async () => {
    const toggle = await screen.findByRole("switch", { name: "App の投稿を許可する" });
    await expect(toggle).toBeChecked();
    await userEvent.click(toggle);
    await expect(await screen.findByRole("status")).toHaveTextContent("保存しました。");
    await expect(screen.getByRole("switch", { name: "App の投稿を許可する" })).not.toBeChecked();
  },
};
export const Stopped: Story = {
  parameters: { msw: { handlers: [load(false)] } },
  play: async () => {
    await expect(
      await screen.findByRole("switch", { name: "App の投稿を許可する" }),
    ).not.toBeChecked();
  },
};
export const Loading: Story = {
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/workspace/app-settings", async () => {
          await delay("infinite");
        }),
      ],
    },
  },
};
export const LoadError: Story = {
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/workspace/app-settings", () => new HttpResponse(null, { status: 500 })),
      ],
    },
  },
  play: async () => {
    await expect(await screen.findByRole("alert")).toBeVisible();
  },
};
export const SaveError: Story = {
  parameters: {
    msw: {
      handlers: [
        load(true),
        http.patch("*/api/workspace/app-settings", () => new HttpResponse(null, { status: 500 })),
      ],
    },
  },
  play: async () => {
    await userEvent.click(await screen.findByRole("switch", { name: "App の投稿を許可する" }));
    await expect(await screen.findByRole("alert")).toBeVisible();
    await expect(screen.getByRole("switch", { name: "App の投稿を許可する" })).toBeChecked();
  },
};
