// @vitest-environment happy-dom
import { act, createElement, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { LocaleProvider } from "../../i18n/LocaleProvider";
import { RECENT_EMOJIS_STORAGE_KEY } from "../../../lib/emoji/recents";
import { ReactionPicker } from "./ReactionPicker";

vi.mock("../../../lib/emoji/workspace", () => ({
  useWorkspaceEmojis: () => ({
    emojis: [
      {
        name: "zoo_wave",
        url: "/api/emoji-images/fixture",
        category: "Greetings",
        aliases: ["挨拶"],
      },
      { name: "xkusa", url: "/api/emoji-images/x", category: "B", aliases: [] },
      { name: "kusa", url: "/api/emoji-images/k", category: "B", aliases: [] },
      { name: "kusaa", url: "/api/emoji-images/ka", category: "A", aliases: [] },
    ],
    loading: false,
    failed: false,
    retry: () => {},
    imageUrl: (url: string) => url,
  }),
  useUnknownEmojiReporter: () => () => {},
}));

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
    onEmojiSelect?: (emoji: { emoji: string; label: string }) => void;
    onKeyDown?: ComponentProps<"div">["onKeyDown"];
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

async function flush(action: () => unknown) {
  await act(async () => {
    action();
    await Promise.resolve();
  });
}

async function click(element: Element) {
  await flush(() =>
    element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })),
  );
}

function buttonWithText(text: string): HTMLButtonElement {
  const button = Array.from(document.querySelectorAll("button")).find(
    (candidate) => candidate.textContent === text,
  );
  if (!(button instanceof HTMLButtonElement)) throw new Error(`button not found: ${text}`);
  return button;
}

let root: Root;
let container: HTMLDivElement;
let selected: string[];
let openChanges: boolean[];

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // 多言語の検索語（search-index.json）は取得できない前提にして、ローカライズ済みデータだけで検索する。
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: false })),
  );
  localStorage.clear();
  localStorage.setItem("zoo-locale", "ja");
  selected = [];
  openChanges = [];
  const onSelect = (emoji: string) => {
    selected.push(emoji);
  };
  const onOpenChange = (open: boolean) => {
    openChanges.push(open);
  };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await flush(() =>
    root.render(
      createElement(LocaleProvider, {
        children: createElement(ReactionPicker, {
          open: true,
          onOpenChange,
          onSelect,
        }),
      }),
    ),
  );
});

afterEach(async () => {
  await flush(() => root.unmount());
  container.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("ReactionPicker", () => {
  it("searches custom emoji by alias and selects the canonical name", async () => {
    await click(buttonWithText("カスタム絵文字"));
    const input = document.querySelector<HTMLInputElement>('input[aria-label="絵文字を検索"]')!;
    await flush(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "挨拶",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(document.body.textContent).toContain("Greetings");
    await click(document.querySelector('button[aria-label=":zoo_wave:"]')!);
    expect(selected).toEqual([":zoo_wave:"]);
    expect(openChanges).toEqual([false]);
  });
  it("keeps ranked order for custom emoji search even when categories alternate", async () => {
    await click(buttonWithText("カスタム絵文字"));
    const input = document.querySelector<HTMLInputElement>('input[aria-label="絵文字を検索"]')!;
    await flush(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "kusa",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const shown = Array.from(
      document.querySelectorAll('[role="region"] button[aria-label^=":"]'),
    ).map((b) => b.getAttribute("aria-label"));
    expect(shown.slice(0, 3)).toEqual([":kusa:", ":kusaa:", ":xkusa:"]);
  });
  it("orders standard emoji search results exact, prefix, then substring", async () => {
    const input = document.querySelector<HTMLInputElement>('input[aria-label="絵文字を検索"]')!;
    await flush(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "smile",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    for (let i = 0; i < 5; i++) await flush(() => Promise.resolve());
    const shown = Array.from(document.querySelectorAll("[data-ranked-emoji]")).map((b) =>
      b.getAttribute("aria-label"),
    );
    expect(shown).toEqual(["smile", "smile face", "big smile"]);
    await click(document.querySelector("[data-ranked-emoji]")!);
    expect(selected).toEqual(["😀"]);
  });

  it("keeps Enter for the IME and points the search box at the active result", async () => {
    const input = document.querySelector<HTMLInputElement>('input[aria-label="絵文字を検索"]')!;
    await flush(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "smile",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    for (let i = 0; i < 5; i++) await flush(() => Promise.resolve());
    const first = document.querySelector("[data-ranked-emoji]")!;
    expect(input.getAttribute("aria-activedescendant")).toBe(first.id);
    // 変換を確定する Enter では選択しない。
    await flush(() =>
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
      ),
    );
    expect(selected).toEqual([]);
    await flush(() =>
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })),
    );
    expect(selected).toEqual(["😀"]);
  });

  it("shows frequently used emoji above the grid and selects them", async () => {
    await flush(() => root.unmount());
    localStorage.setItem("zoo-emoji-usage", JSON.stringify({ "👍": 3, "🎉": 2, "🔥": 1 }));
    root = createRoot(container);
    await flush(() =>
      root.render(
        createElement(LocaleProvider, {
          children: createElement(ReactionPicker, {
            open: true,
            onOpenChange: () => {},
            onSelect: (emoji: string) => selected.push(emoji),
          }),
        }),
      ),
    );
    const group = document.querySelector('[role="group"][aria-label="よく使う絵文字"]')!;
    expect(group).not.toBeNull();
    expect(
      Array.from(group.querySelectorAll("button")).map((b) => b.getAttribute("aria-label")),
    ).toHaveLength(3);
    await click(group.querySelector("button")!);
    expect(selected).toEqual(["👍"]);
  });

  it("shows all tabs and selects an emoji while recording it as recent", async () => {
    const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      "絵文字",
      "カスタム絵文字",
      "Emoji Kitchen",
    ]);

    await click(document.querySelector('[data-testid="mock-emoji"]')!);

    expect(selected).toEqual(["😀"]);
    expect(openChanges).toEqual([false]);
    expect(JSON.parse(localStorage.getItem(RECENT_EMOJIS_STORAGE_KEY)!)).toEqual(["😀"]);
    // ピッカー側には「最近」を出さない。
  });

  it("keeps Emoji Kitchen working and selects a combination", async () => {
    await click(buttonWithText("Emoji Kitchen"));
    expect(document.querySelector('[data-testid="mock-emoji"]')).toBeNull();
    expect(document.body.textContent).toContain("1つ目の絵文字");

    const image = document.querySelector("img")!;
    await flush(() => image.dispatchEvent(new Event("load")));

    const add = buttonWithText("この組み合わせを追加");
    expect(add.disabled).toBe(false);
    await click(add);

    expect(selected).toEqual(["kitchen:1f431_1f600"]);
    expect(openChanges).toEqual([false]);
  });

  it("switches back to the emoji tab", async () => {
    await click(buttonWithText("Emoji Kitchen"));
    await click(buttonWithText("絵文字"));
    expect(document.querySelector('[data-testid="mock-emoji"]')).not.toBeNull();
    expect(document.body.textContent).not.toContain("1つ目の絵文字");
  });
});
