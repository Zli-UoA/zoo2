import type { Meta, StoryObj } from "@storybook/react-vite";
import { delay, http, HttpResponse } from "msw";
import { expect, screen, userEvent, waitFor } from "storybook/test";
import { playForImplementation } from "../../../../.storybook/play-for-implementation";
import { createConfiguredApiClient } from "../../../lib/api/client";
import { useCollections } from "../../../lib/electric/collections-context";
import { type AppDetail } from "../console/model";
import { ZapVersions } from "./ZapVersions";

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
  return <ZapVersions detail={detail} client={createConfiguredApiClient(config)} isAdmin />;
}

const meta = {
  title: "Features/Apps/ZapVersions",
  component: Versions,
  parameters: {
    a11y: { test: "error" },
    msw: {
      handlers: [
        http.get("*/api/zap/checklist/versions/v2/manifest", () =>
          HttpResponse.json({
            scopes: ["network"],
            origins: ["https://example.org"],
            sha256: "a".repeat(64),
            bytes: 128,
          }),
        ),
        http.get("*/api/zap/checklist/versions", () =>
          HttpResponse.json({
            items: [
              { id: "v2", label: "2.0.0", status: "pending" },
              {
                id: "v1",
                label: "1.0.0",
                status: "approved",
                published: true,
                release_id: "first-publication",
              },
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
    await expect(screen.getByText("アプリが宣言した外部サービスと通信する")).toBeVisible();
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

export const LoadError: Story = {
  parameters: {
    msw: {
      handlers: [http.get("*/api/zap/checklist/versions", () => HttpResponse.error())],
    },
  },
  play: playForImplementation(async () => {
    await expect(await screen.findByRole("alert")).toBeVisible();
    await expect(screen.getByRole("button", { name: "再試行" })).toBeEnabled();
  }),
};

export const RegistrationFailure: Story = {
  parameters: {
    msw: {
      handlers: [
        ...meta.parameters.msw.handlers,
        http.post("*/api/zap/checklist/versions", async () => {
          await delay(500);
          return HttpResponse.json(
            { error: "A ZAP App can store at most 64 versions" },
            { status: 409 },
          );
        }),
      ],
    },
  },
  play: playForImplementation(async () => {
    const button = screen.getByRole("button", { name: "版を登録" });
    const label = screen.getByRole("textbox", { name: "ラベル" });
    await userEvent.type(label, "3.0.0");
    const input = screen.getByRole("textbox", { name: "パッケージ（JSON）" });
    await userEvent.click(input);
    await userEvent.paste("{}");
    await userEvent.click(button);
    await expect(button).toBeDisabled();
    await expect(input).toBeDisabled();
    await expect(label).toBeDisabled();
    await expect(await screen.findByRole("alert")).toBeVisible();
    await expect(button).toBeEnabled();
    await expect(input).toBeEnabled();
    await expect(label).toBeEnabled();
    await expect(label).toHaveValue("3.0.0");
    await expect(input).toHaveValue("{}");
  }),
};
