import type { Meta, StoryObj } from "@storybook/react-vite";
import { delay, http, HttpResponse } from "msw";
import { expect, userEvent, within } from "storybook/test";
import { ThemeTopicsProvider } from "../../hooks/useThemeTopics";
import { ThemeTopicsSettings } from "./ThemeTopicsSettings";

const path = "*/api/workspace/theme-topics";
const initial = { topics: [{ prefix: "z-", name: "デザイン" }] };
const load = http.get(path, () => HttpResponse.json(initial));

const meta = {
  title: "Features/Workspace/ThemeTopics",
  component: ThemeTopicsSettings,
  decorators: [
    (Story) => (
      <ThemeTopicsProvider>
        <Story />
      </ThemeTopicsProvider>
    ),
  ],
  parameters: { a11y: { test: "error" }, msw: { handlers: [load] } },
} satisfies Meta<typeof ThemeTopicsSettings>;
export default meta;
type Story = StoryObj<typeof meta>;

export const RegisterAndRename: Story = {
  parameters: {
    msw: {
      handlers: [
        load,
        http.patch(path, async ({ request }) => {
          const registry = await request.json();
          await expect(registry).toEqual({
            topics: [
              { prefix: "z-", name: "デザイン部" },
              { prefix: "z_", name: "プロジェクト" },
              { prefix: "z", name: "共通" },
            ],
          });
          return HttpResponse.json(registry);
        }),
      ],
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const name = await canvas.findByRole("textbox", { name: "表示名" });
    await userEvent.clear(name);
    await userEvent.type(name, "デザイン部");
    await userEvent.click(canvas.getByRole("button", { name: "追加" }));
    await userEvent.type(canvas.getAllByRole("textbox", { name: "プレフィックス" })[1]!, "z_");
    await userEvent.type(canvas.getAllByRole("textbox", { name: "表示名" })[1]!, "プロジェクト");
    await userEvent.click(canvas.getByRole("button", { name: "追加" }));
    const prefix = canvas.getAllByRole("textbox", { name: "プレフィックス" })[2]!;
    await userEvent.type(prefix, "z_");
    await userEvent.type(canvas.getAllByRole("textbox", { name: "表示名" })[2]!, "共通");
    await userEvent.click(canvas.getByRole("button", { name: "保存" }));
    await expect(await canvas.findByRole("alert")).toBeVisible();
    await userEvent.clear(prefix);
    await userEvent.type(prefix, "z");
    await userEvent.click(canvas.getByRole("button", { name: "保存" }));
    await expect(await canvas.findByRole("status")).toHaveTextContent(
      "テーマトピックを保存しました。",
    );
  },
};

export const Empty: Story = {
  parameters: { msw: { handlers: [http.get(path, () => HttpResponse.json({ topics: [] }))] } },
};

export const Loading: Story = {
  parameters: {
    msw: {
      handlers: [
        http.get(path, async () => {
          await delay("infinite");
        }),
      ],
    },
  },
};

export const LoadError: Story = {
  parameters: {
    msw: { handlers: [http.get(path, () => new HttpResponse(null, { status: 500 }))] },
  },
};

export const SaveError: Story = {
  parameters: {
    msw: { handlers: [load, http.patch(path, () => new HttpResponse(null, { status: 500 }))] },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const name = await canvas.findByRole("textbox", { name: "表示名" });
    await userEvent.clear(name);
    await userEvent.type(name, "デザイン部");
    await userEvent.click(canvas.getByRole("button", { name: "保存" }));
    await expect(await canvas.findByRole("alert")).toBeVisible();
    await expect(name).toHaveValue("デザイン部");
  },
};
