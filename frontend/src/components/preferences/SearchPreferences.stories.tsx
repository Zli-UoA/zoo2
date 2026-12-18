import { searchDemoQuery, longSearchDemoQuery } from "../../../.storybook/preference-fixtures";
import { preferenceSurfaces } from "../../../.storybook/preference-surfaces";
import { playForImplementation } from "../../../.storybook/play-for-implementation";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, waitFor } from "storybook/test";
import { http, HttpResponse } from "msw";
import { SearchPreferencesProvider } from "./SearchPreferences";
import { SearchEngineSelect } from "./SearchEngineSelect";
import { MfmContent } from "../chat/messages/MfmContent";
import { SEARCH_ENGINES } from "../../lib/searchEngine";

const meta = {
  title: "Features/Preferences/MfmSearch",
  component: SearchEngineSelect,
  parameters: { a11y: { test: "error" } },
  decorators: [
    (Story) => (
      <SearchPreferencesProvider>
        <div className={preferenceSurfaces["Features/Preferences/MfmSearch"]}>
          <Story />
          <div className="mfm-body text-sm">
            <MfmContent content={`${searchDemoQuery} 検索`} />
          </div>
        </div>
      </SearchPreferencesProvider>
    ),
  ],
} satisfies Meta<typeof SearchEngineSelect>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Google: Story = {};
export const ChangeEngine: Story = {
  play: playForImplementation(async () => {
    await waitFor(() => expect(screen.getByRole("combobox")).toBeEnabled());
    await userEvent.selectOptions(screen.getByRole("combobox"), "yandex");
    await waitFor(() =>
      expect(screen.getByRole("textbox").closest("form")!).toHaveAttribute(
        "action",
        SEARCH_ENGINES.yandex.action,
      ),
    );
    await expect(screen.getByRole("textbox")).toHaveAttribute("name", "text");
  }),
};
export const SaveError: Story = {
  parameters: {
    msw: {
      handlers: [
        http.patch("*/api/users/me/preferences", () => new HttpResponse(null, { status: 500 })),
      ],
    },
  },
  play: playForImplementation(async () => {
    await waitFor(() => expect(screen.getByRole("combobox")).toBeEnabled());
    await userEvent.selectOptions(screen.getByRole("combobox"), "baidu");
    await expect(await screen.findByRole("alert")).toHaveTextContent("保存できませんでした。");
    await expect(screen.getByRole("combobox")).toHaveValue("google");
    await expect(screen.getByRole("textbox").closest("form")!).toHaveAttribute(
      "action",
      SEARCH_ENGINES.google.action,
    );
  }),
};
export const LongQueryMobile: Story = {
  globals: { viewport: { value: "mobile" } },
  render: () => (
    <>
      <SearchEngineSelect />
      <div className="mfm-body text-sm">
        <MfmContent content={`${longSearchDemoQuery} 検索`} />
      </div>
    </>
  ),
};
