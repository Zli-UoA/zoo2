import type { Meta, StoryObj } from "@storybook/react-vite";
import { http, HttpResponse } from "msw";
import { expect, screen, userEvent } from "storybook/test";
import { playForImplementation } from "../../../../.storybook/play-for-implementation";
import { StoryShell } from "../../../../.storybook/shell";
import { CollectionsProvider, useCollections } from "../../../lib/electric/collections-context";
import { ZapHome } from "./ZapHome";
import { ZapRoute } from "./Zap";
const app = {
  id: "96f706ae-daa2-41b9-b35d-14eaf3c8c340",
  name: "会議の予算見積もり",
  description: "会場と参加人数から予算を見積もる",
  version: "1",
};
const meta = {
  title: "Pages/Zap",
  component: ZapRoute,
  parameters: {
    a11y: { test: "error" },
    router: { initialEntries: ["/zap"] },
    msw: {
      handlers: [
        http.get("*/api/zap", () => HttpResponse.json({ items: [app] })),
        http.get(`*/api/zap/${app.id}`, () => HttpResponse.json(app)),
      ],
    },
  },
  decorators: [
    (Story) => (
      <StoryShell>
        <main className="flex h-dvh min-h-0 flex-col">
          <Story />
        </main>
      </StoryShell>
    ),
  ],
} satisfies Meta<typeof ZapRoute>;

export default meta;
type Story = StoryObj<typeof meta>;

function SeparateApiOrigin({ children }: { children: React.ReactNode }) {
  const bundle = useCollections();
  return (
    <CollectionsProvider
      value={{ ...bundle, config: { ...bundle.config, apiBaseUrl: "https://api.zoo.test:8443" } }}
    >
      {children}
    </CollectionsProvider>
  );
}

export const Catalog: Story = {};
export const Empty: Story = {
  parameters: {
    msw: { handlers: [http.get("*/api/zap", () => HttpResponse.json({ items: [] }))] },
  },
};
export const LoadError: Story = {
  parameters: {
    msw: { handlers: [http.get("*/api/zap", () => new HttpResponse(null, { status: 500 }))] },
  },
};
export const OpenAndClose: Story = {
  play: playForImplementation(async () => {
    await userEvent.click(await screen.findByRole("button", { name: new RegExp(app.name) }));
    await expect(await screen.findByRole("heading", { name: app.name })).toBeVisible();
    const open = await screen.findByRole("link", { name: "Android / iOS アプリで開く" });
    await expect(open).toHaveAttribute("href", expect.stringMatching(/^zoo2-zap:\/\/open/));
    await expect(screen.getByRole("img", { name: "ミニアプリの起動 QR コード" })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "閉じる" }));
    await expect(await screen.findByRole("button", { name: new RegExp(app.name) })).toHaveFocus();
  }),
};
export const Mobile: Story = { ...OpenAndClose, globals: { viewport: { value: "mobile" } } };

export const MobileLaunch: Story = {
  decorators: [
    (Story) => (
      <SeparateApiOrigin>
        <Story />
      </SeparateApiOrigin>
    ),
  ],
  parameters: { router: { initialEntries: [`/zap/${app.id}?page=probe.html%3Fa%3D1`] } },
  play: playForImplementation(async () => {
    const link = await screen.findByRole<HTMLAnchorElement>("link", {
      name: "Android / iOS アプリで開く",
    });
    const destination = new URL(link.href).searchParams.get("url");
    await expect(destination).toBe(
      `https://api.zoo.test:8443/zap/${app.id}?page=probe.html%3Fa%3D1`,
    );
    await expect(screen.getByRole("img", { name: "ミニアプリの起動 QR コード" })).toBeVisible();
  }),
};

const longPage = `notes.html?title=${"会議".repeat(750)}`;
export const LaunchWithoutQr: Story = {
  parameters: {
    router: { initialEntries: [`/zap/${app.id}?page=${encodeURIComponent(longPage)}`] },
  },
  play: playForImplementation(async () => {
    const link = await screen.findByRole("link", { name: "Android / iOS アプリで開く" });
    const destination = new URL((link as HTMLAnchorElement).href).searchParams.get("url");
    await expect(destination && new URL(destination).searchParams.get("page")).toEqual(longPage);
    await expect(screen.getByText("この起動リンクの QR コードを作成できません。")).toBeVisible();
    await expect(
      screen.queryByRole("img", { name: "ミニアプリの起動 QR コード" }),
    ).not.toBeInTheDocument();
  }),
};

export const DesktopLaunch: Story = {
  render: () => (
    <SeparateApiOrigin>
      <ZapHome appId={app.id} page="probe.html#C + D" desktop />
    </SeparateApiOrigin>
  ),
  play: playForImplementation(async () => {
    await expect(screen.getByRole("textbox", { name: "起動リンク" })).toHaveValue(
      `${window.location.origin}/zap/${app.id}?page=probe.html%23C%20%2B%20D`,
    );
    await expect(screen.getByRole("button", { name: "起動リンクをコピー" })).toBeVisible();
    await expect(screen.getByRole("img", { name: "ミニアプリの起動 QR コード" })).toBeVisible();
  }),
};
