import { playForImplementation } from "../../../.storybook/play-for-implementation";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { delay, http, HttpResponse } from "msw";
import { expect, fn, screen, userEvent } from "storybook/test";
import { appHandlers } from "../../../.storybook/app-fixtures";
import { StoryShell } from "../../../.storybook/shell";
import { AppsPanel } from "./AppsDialog";
import { checklistHome } from "../../../../examples/mini-app-checklist/checklist";
import manifest from "../../../../examples/mini-app-checklist/manifest.example.json";
const meta = {
  title: "Features/Apps/Catalog",
  component: AppsPanel,
  parameters: { a11y: { test: "error" }, msw: { handlers: appHandlers } },
  decorators: [
    (Story) => (
      <StoryShell>
        <div className="mx-auto h-screen max-w-5xl p-4">
          <Story />
        </div>
      </StoryShell>
    ),
  ],
  args: { onClose: fn(), channelId: "00000000-0000-4000-8000-000000000001" },
} satisfies Meta<typeof AppsPanel>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Default: Story = {};
export const Empty: Story = {
  parameters: { msw: { handlers: [http.get("*/api/apps", () => HttpResponse.json([]))] } },
};
export const Loading: Story = {
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/apps", async () => {
          await delay("infinite");
          return HttpResponse.json([]);
        }),
      ],
    },
  },
};
export const LoadError: Story = {
  parameters: {
    msw: { handlers: [http.get("*/api/apps", () => new HttpResponse(null, { status: 500 }))] },
  },
};
export const SearchEmpty: Story = {
  play: playForImplementation(async () => {
    await screen.findByRole("button", { name: /Echo Bot/ });
    await userEvent.type(screen.getByRole("textbox", { name: "Appを検索" }), "nonexistent-app");
    await expect(screen.queryByRole("button", { name: /Echo Bot/ })).not.toBeInTheDocument();
  }),
};
export const Details: Story = {
  play: playForImplementation(async () => {
    await userEvent.click(await screen.findByRole("button", { name: /Echo Bot/ }));
    await expect(screen.getByRole("tab", { name: "管理・開発" })).toBeVisible();
  }),
};
export const OwnerManagement: Story = {
  play: playForImplementation(async (context) => {
    await Details.play?.(context);
    await userEvent.click(screen.getByRole("tab", { name: "管理・開発" }));
    await expect(screen.getByRole("button", { name: "App 管理画面を開く" })).toBeVisible();
  }),
};
export const OtherOwner: Story = {
  play: playForImplementation(async () => {
    await userEvent.click(await screen.findByRole("button", { name: /Meeting Notes/ }));
    await expect(screen.queryByRole("tab", { name: "管理・開発" })).not.toBeInTheDocument();
  }),
};
export const AppHomeChecklist: Story = {
  beforeEach: () => {
    checklistSurface = undefined;
  },
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/apps", () =>
          HttpResponse.json([
            {
              id: "checklist",
              name: "作業前チェック",
              description: "",
              owner_id: "user-alice",
              status: "installed",
              revision: 1,
              manifest: { ...manifest, events: ["app_home_opened", "action.invoked"] },
            },
          ]),
        ),
        http.get("*/api/apps/checklist/surfaces", () =>
          HttpResponse.json(checklistSurface ? [checklistSurface] : []),
        ),
        http.post("*/api/apps/checklist/invoke", async ({ request }) => {
          const { kind, action_id, surface_id } = (await request.json()) as {
            kind: string;
            action_id?: string;
            surface_id?: string;
          };
          const update = checklistHome({
            id: "checklist-event",
            version: 1,
            actor_id: "user-alice",
            type: kind === "home" ? "home.opened" : "action.invoked",
            data: { custom_id: action_id, surface_id },
          });
          if (!update) return new HttpResponse(null, { status: 400 });
          checklistSurface = { id: "checklist-home", kind: "home", document: update };
          return HttpResponse.json({});
        }),
      ],
    },
  },
  play: playForImplementation(async () => {
    await userEvent.click(await screen.findByRole("button", { name: /作業前チェック/ }));
    await expect(screen.queryByRole("region", { name: "Appホーム" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "ホームを開く" }));
    await userEvent.click(await screen.findByRole("button", { name: "確認手順を見る" }));
    await expect(await screen.findByText("確認手順", { exact: true })).toBeVisible();
    await expect(screen.queryByRole("button", { name: "確認済みにする" })).not.toBeInTheDocument();
    await userEvent.click(await screen.findByRole("button", { name: "チェックに戻る" }));
    await userEvent.click(await screen.findByRole("button", { name: "確認済みにする" }));
    await expect(await screen.findByText("作業前の確認が完了しました。")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "ホームを開く" }));
    await expect(await screen.findByRole("button", { name: "確認手順を見る" })).toBeVisible();
  }),
};
let checklistSurface:
  | { id: string; kind: string; document: NonNullable<ReturnType<typeof checklistHome>> }
  | undefined;

export const Mobile: Story = { ...Details, globals: { viewport: { value: "mobile" } } };
