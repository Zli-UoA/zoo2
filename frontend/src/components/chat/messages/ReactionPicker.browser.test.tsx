import "../../../styles.css";
import { http, HttpResponse } from "msw";
import { mockServer, startMockServer } from "../../../test/browser-setup";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps, ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { LocaleProvider } from "../../i18n/LocaleProvider";
import { RECENT_EMOJIS_STORAGE_KEY } from "../../../lib/emoji/recents";
import { ReactionPicker } from "./ReactionPicker";

vi.mock("frimousse", async () => {
  const { createContext, createElement: element, useContext } = await import("react");
  type Select = ((emoji: { emoji: string; label: string }) => void) | undefined;
  const SelectContext = createContext<Select>(undefined);
  function Root({
    children,
    onEmojiSelect,
    onKeyDown,
  }: {
    children?: ReactNode;
    onKeyDown?: ComponentProps<"div">["onKeyDown"];
    onEmojiSelect?: (emoji: { emoji: string; label: string }) => void;
  }) {
    return element(
      SelectContext.Provider,
      { value: onEmojiSelect },
      element("div", { onKeyDown }, children),
    );
  }
  // The grid only exists on the emoji panels, like the real frimousse viewport.
  function Viewport({ children }: { children?: ReactNode }) {
    const onEmojiSelect = useContext(SelectContext);
    return element(
      "div",
      null,
      element(
        "button",
        {
          type: "button",
          "data-testid": "mock-emoji",
          onClick: () => onEmojiSelect?.({ emoji: "😀", label: "grinning face" }),
        },
        "😀",
      ),
      children,
    );
  }
  return {
    defaultEmojiDataResolver: vi.fn(async () => ({
      locale: "ja",
      categories: [{ index: 0, label: "Smileys" }],
      skinTones: {},
      emojis: [
        { emoji: "🙂", category: 0, label: "smile face", version: 1, tags: [] },
        { emoji: "😄", category: 0, label: "big smile", version: 1, tags: [] },
        { emoji: "😀", category: 0, label: "smile", version: 1, tags: [] },
        { emoji: "🐱", category: 0, label: "cat", version: 1, tags: [] },
      ],
    })),
    useSkinTone: () => ["none", () => {}, []],
    EmojiPicker: {
      Root,
      Search: ({ value, onChange, placeholder, ...rest }: ComponentProps<"input">) =>
        element("input", {
          ...rest,
          "frimousse-search": "",
          type: "search",
          value,
          onChange,
          placeholder,
          "aria-label": placeholder,
        }),
      Viewport,
      Loading: () => null,
      Empty: () => null,
      List: () => null,
      SkinToneSelector: () => null,
    },
  };
});

vi.mock("../../../hooks/useKitchenCatalog", () => ({
  useKitchenCatalog: () => ({
    catalog: {
      emojis: [
        ["1f600", "😀", "grinning face"],
        ["1f431", "🐱", "cat face"],
      ],
      dates: ["20230301"],
      pairs: { "0_1": 0 },
    },
    error: false,
    retry: () => {},
  }),
}));

function renderPicker() {
  const onSelect = vi.fn();
  const onOpenChange = vi.fn();
  render(
    <LocaleProvider>
      <ReactionPicker open onOpenChange={onOpenChange} onSelect={onSelect} />
    </LocaleProvider>,
  );
  return { onSelect, onOpenChange };
}

describe("ReactionPicker", () => {
  async function searchSmiles() {
    await startMockServer();
    // 多言語の検索語を取得できない場合も、ローカライズ済みのデータで検索できる。
    mockServer.use(http.get("*/search-index.json", () => new HttpResponse(null, { status: 503 })));
    const { onSelect } = renderPicker();
    const input = screen.getByRole("searchbox", { name: "絵文字を検索" });
    await userEvent.type(input, "smile");
    const first = await screen.findByRole("gridcell", { name: "smile" });
    return { input, first, onSelect };
  }

  it("keeps Enter for the IME and points the search box at the active result", async () => {
    const { input, first, onSelect } = await searchSmiles();
    await waitFor(() => expect(input.getAttribute("aria-activedescendant")).toBe(first.id));
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("😀");
  });

  it("searches registered custom emoji by alias and selects its canonical name", async () => {
    await startMockServer();
    mockServer.use(
      http.get("*/api/emojis", () =>
        HttpResponse.json([
          {
            name: "party-parrot",
            url: "https://www.gstatic.com/party-parrot.png",
            category: "Greetings",
            aliases: ["挨拶"],
          },
          {
            name: "other",
            url: "https://www.gstatic.com/other.png",
            category: "Other",
            aliases: [],
          },
        ]),
      ),
    );
    const { onSelect, onOpenChange } = renderPicker();
    await userEvent.click(screen.getByRole("tab", { name: "カスタム絵文字" }));
    await screen.findByRole("button", { name: ":party-parrot:" });
    await userEvent.type(screen.getByRole("searchbox", { name: "絵文字を検索" }), "挨拶");
    expect(screen.getByText("Greetings")).toBeVisible();
    expect(screen.queryByRole("button", { name: ":other:" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: ":party-parrot:" }));
    expect(onSelect).toHaveBeenCalledExactlyOnceWith(":party-parrot:");
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(JSON.parse(localStorage.getItem(RECENT_EMOJIS_STORAGE_KEY)!)).toEqual([
      ":party-parrot:",
    ]);
  });

  it("keeps Emoji Kitchen working and selects a combination", async () => {
    const { onSelect, onOpenChange } = renderPicker();

    await userEvent.click(screen.getByRole("tab", { name: "Emoji Kitchen" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "😀" })).toBeNull());
    expect(await screen.findByText("1つ目の絵文字")).toBeVisible();

    fireEvent.load(screen.getByRole("img", { name: "組み合わせのプレビュー" }));

    const add = screen.getByRole("button", { name: "この組み合わせを追加" });
    expect(add.hasAttribute("disabled")).toBe(false);
    await userEvent.click(add);

    expect(onSelect).toHaveBeenCalledExactlyOnceWith("kitchen:1f431_1f600");
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(JSON.parse(localStorage.getItem(RECENT_EMOJIS_STORAGE_KEY)!)).toEqual([
      "kitchen:1f431_1f600",
    ]);
  });
});
