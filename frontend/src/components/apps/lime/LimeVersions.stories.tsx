import type { Meta, StoryObj } from "@storybook/react-vite";
import { http, HttpResponse } from "msw";
import { expect, screen, userEvent, waitFor } from "storybook/test";
import { playForImplementation } from "../../../../.storybook/play-for-implementation";
import { createConfiguredApiClient } from "../../../lib/api/client";
import { useCollections } from "../../../lib/electric/collections-context";
import { type AppDetail } from "../console/model";
import { LimeVersions } from "./LimeVersions";

const detail: AppDetail = {
  id: "checklist",
  name: "作業前チェック",
  description: "",
  icon_url: null,
  bot_user_id: "bot",
  owner_id: "user-alice",
  status: "installed",
  revision: 1,
  updated_at: "",
  manifest: { scopes: ["ui:write"] },
};

function Versions() {
  const { config } = useCollections();
  return <LimeVersions detail={detail} client={createConfiguredApiClient(config)} isAdmin />;
}

const meta = {
  title: "Features/Apps/LimeVersions",
  component: Versions,
  parameters: {
    a11y: { test: "error" },
    msw: {
      handlers: [
        http.get("*/api/lime/checklist/versions/v2/manifest", () =>
          HttpResponse.json({
            scopes: ["network"],
            origins: ["https://example.org"],
            sha256: "a".repeat(64),
            bytes: 128,
          }),
        ),
        http.get("*/api/lime/checklist/versions", () =>
          HttpResponse.json({
            items: [
              { id: "v2", label: "2.0.0", status: "pending" },
              { id: "v1", label: "1.0.0", status: "approved", published: true },
            ],
          }),
        ),
      ],
    },
  },
} satisfies Meta<typeof Versions>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Review: Story = {
  play: playForImplementation(async () => {
    await expect(await screen.findByRole("button", { name: "公開を停止" })).toBeVisible();
    await expect(screen.queryByRole("button", { name: "承認" })).not.toBeInTheDocument();
    await userEvent.click((await screen.findAllByRole("button", { name: "プレビュー" }))[0]!);
    await waitFor(() => expect(screen.getByText("https://example.org")).toBeVisible());
    await expect(screen.getByText("確認済みの外部サービスと通信する")).toBeVisible();
    await expect(screen.getByRole("button", { name: "承認" })).toBeEnabled();
  }),
};
export const Preview: Story = {
  play: playForImplementation(async () => {
    await userEvent.click((await screen.findAllByRole("button", { name: "プレビュー" }))[0]!);
    await waitFor(async () => expect(screen.getByRole("dialog", { name: "2.0.0" })).toBeVisible());
    const link = screen.getByRole("link", { name: "Android / iOS アプリで開く" });
    await expect(link).toHaveAttribute("href", expect.stringContaining("preview%3Dv2"));
  }),
};
