import { playForImplementation } from "../../../.storybook/play-for-implementation";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { delay, http, HttpResponse } from "msw";
import { expect, fn, screen } from "storybook/test";
import { createI18n } from "../../lib/i18n";
import { isLocale } from "../../lib/i18n/locale";
import { AppShell } from "../layout/AppShell";
import { AppConsent } from "./AppConsent";
const app = {
  name: "Release Tracker",
  description: "リリース情報を共有します。",
  icon_url: null,
  owner_id: "user-alice",
  manifest: {
    scopes: ["messages:read", "messages:write"],
    redirect_uris: ["https://example.com/callback"],
  },
};
const meta = {
  title: "Pages/AppConsent",
  component: AppConsent,
  decorators: [
    (Story) => (
      <AppShell>
        <Story />
      </AppShell>
    ),
  ],
  parameters: {
    router: { initialEntries: ["/apps-authorize"] },
    a11y: { test: "error" },
    msw: { handlers: [http.get("*/api/apps/consent-story", () => HttpResponse.json(app))] },
  },
  beforeEach: () => {
    localStorage.setItem("zoo:onboarding:v1:user-alice", "done");
    const original = window.location.href;
    const url = new URL(original);
    const params = {
      app_id: "consent-story",
      scope: "messages:read messages:write",
      redirect_uri: "https://example.com/callback",
      code_challenge_method: "S256",
      state: "storybook-state",
      code_challenge: "storybook-challenge",
    };
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    window.history.replaceState(null, "", url);
    return () => {
      window.history.replaceState(null, "", original);
    };
  },
} satisfies Meta<typeof AppConsent>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Default: Story = {
  play: playForImplementation(async () => {
    await expect(await screen.findByRole("heading", { name: "Release Tracker" })).toBeVisible();
    await expect(screen.getAllByRole("checkbox")).toHaveLength(2);
    await expect(screen.getByLabelText("チャンネル", { selector: "aside" })).not.toBeVisible();
  }),
};
export const Loading: Story = {
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/apps/consent-story", async () => {
          await delay("infinite");
          return HttpResponse.json(app);
        }),
      ],
    },
  },
};
export const LoadError: Story = {
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/apps/consent-story", () => new HttpResponse(null, { status: 500 })),
      ],
    },
  },
  play: playForImplementation(async () => {
    await expect(await screen.findByRole("alert")).toBeVisible();
  }),
};
export const InvalidRequest: Story = {
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/apps/consent-story", () =>
          HttpResponse.json({ ...app, manifest: { scopes: [], redirect_uris: [] } }),
        ),
      ],
    },
  },
  play: playForImplementation(async () => {
    await expect(await screen.findByRole("alert")).toBeVisible();
  }),
};
export const Mobile: Story = { ...Default, globals: { viewport: { value: "mobile" } } };

export const McpOptionalWriteConsent: Story = {
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/mcp/oauth/consent", () =>
          HttpResponse.json({
            name: "MCP",
            scopes: ["messages:read", "messages:write"],
            redirect_uri: "https://example.com/callback",
          }),
        ),
      ],
    },
  },
  beforeEach: () => {
    const original = window.location.href;
    const url = new URL(original);
    url.searchParams.set("mcp", "1");
    url.searchParams.set("scope", "messages:read messages:write");
    window.history.replaceState(null, "", url);
    return () => {
      window.history.replaceState(null, "", original);
    };
  },
  play: playForImplementation(async ({ globals, userEvent }) => {
    await expect(await screen.findByRole("heading", { name: "MCP" })).toBeVisible();
    await expect(screen.getByText("https://example.com/callback")).toBeVisible();
    const i18n = createI18n(isLocale(globals.locale) ? globals.locale : undefined);
    const write = screen.getByRole("checkbox", { name: i18n.t("apps.mcpScopeWrite") });
    await expect(screen.getByRole("checkbox", { name: i18n.t("apps.mcpScopeRead") })).toBeChecked();
    await expect(write).not.toBeChecked();
    await expect(screen.getByRole("button", { name: i18n.t("apps.allow") })).toBeEnabled();
    await userEvent.click(write);
    await expect(write).toBeChecked();
  }),
};

const clientName = "<b>記録ツール</b>" + "Zooアシスタント".repeat(6);
const submitMcpConsent = fn();

export const McpSelfReportedName: Story = {
  ...McpOptionalWriteConsent,
  globals: { viewport: { value: "mobile" } },
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/mcp/oauth/consent", () =>
          HttpResponse.json({
            name: "MCP",
            self_reported_name: clientName,
            scopes: ["messages:read", "messages:write"],
            redirect_uri: "https://example.com/callback",
          }),
        ),
        http.post("*/api/mcp/oauth/consent", async ({ request }) => {
          submitMcpConsent(await request.json());
          return new HttpResponse(null, { status: 500 });
        }),
      ],
    },
  },
  play: playForImplementation(async ({ globals, userEvent }) => {
    submitMcpConsent.mockClear();
    const name = await screen.findByText(clientName);
    await expect(name).toBeVisible();
    await expect(name).not.toContainHTML("<b>記録ツール</b>");
    const i18n = createI18n(isLocale(globals.locale) ? globals.locale : undefined);
    await expect(
      screen.getByText(i18n.t("apps.mcpSelfReportedName"), { exact: false }),
    ).toBeVisible();
    const write = screen.getByRole("checkbox", { name: i18n.t("apps.mcpScopeWrite") });
    await expect(write).not.toBeChecked();
    await userEvent.click(write);
    await userEvent.click(screen.getByRole("button", { name: i18n.t("apps.allow") }));
    await expect(await screen.findByRole("alert")).toBeVisible();
    await expect(submitMcpConsent).toHaveBeenCalledWith(
      expect.objectContaining({ confirm_write: true, confirm_client_name: clientName }),
    );
  }),
};
