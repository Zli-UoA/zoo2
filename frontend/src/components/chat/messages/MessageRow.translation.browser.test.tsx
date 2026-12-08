import "../../../styles.css";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { LocaleProvider } from "../../i18n/LocaleProvider";
import { EncryptedChannelContext } from "../../../lib/e2ee/messageDecryption";
import { MessageRow, type MessageRowProps } from "./MessageRow";
import type { MessageItem } from "./messageGrouping";

const labs = vi.hoisted(() => ({ messageTranslation: false }));
vi.mock("../../../lib/labs", () => ({
  useLabFeature: (key: "messageTranslation") => labs[key],
}));

const translate = vi.hoisted(() => ({ calls: [] as unknown[] }));
vi.mock("../../../lib/api/messageTranslation", () => ({
  translateMessageWithConfig: async (_config: unknown, request: unknown) => {
    translate.calls.push(request);
    return "**Hello** from the translation";
  },
}));

function buildItem(overrides: Partial<MessageItem["message"]> = {}): MessageItem {
  return {
    message: {
      id: "message-1",
      channel_id: "channel-1",
      user_id: "user-1",
      content: "こんにちは",
      created_at: "2026-01-02 00:00:00.000",
      parent_id: null,
      user_name: "alice",
      display_name: "Alice",
      ...overrides,
    },
    isGroupStart: true,
    isGroupEnd: true,
    showDateSeparator: false,
  };
}

function noop() {}

function rowElement({
  encrypted = false,
  ...props
}: Partial<MessageRowProps> & { encrypted?: boolean } = {}) {
  return (
    <LocaleProvider>
      <EncryptedChannelContext.Provider value={encrypted}>
        <MessageRow
          item={buildItem()}
          isOwn={false}
          isEditing={false}
          editingText=""
          onEditingTextChange={noop}
          onStartEdit={noop}
          onCancelEdit={noop}
          onSaveEdit={noop}
          onRequestDelete={noop}
          reactions={[]}
          kitchenCatalog={null}
          canReact={false}
          onReaction={noop}
          onPickReaction={noop}
          {...props}
        />
      </EncryptedChannelContext.Provider>
    </LocaleProvider>
  );
}

function renderRow(props: Partial<MessageRowProps> & { encrypted?: boolean } = {}) {
  return render(rowElement(props));
}

async function menuItems() {
  screen.getByRole("button", { name: "その他の操作" }).focus();
  await userEvent.keyboard("{Enter}");
  await screen.findByRole("menu");
  return screen.getAllByRole("menuitem").map((item) => item.textContent);
}

beforeEach(() => {
  labs.messageTranslation = false;
  translate.calls = [];
});

describe("message translation in MessageRow", () => {
  it("is hidden while the Labs flag is off", async () => {
    renderRow();
    expect(await menuItems()).not.toContain("翻訳");
  });

  it("is hidden in encrypted channels even with the Labs flag on", async () => {
    labs.messageTranslation = true;
    renderRow({ encrypted: true });
    expect(await menuItems()).not.toContain("翻訳");
  });

  it("shows Translate right after Forward in the menu", async () => {
    labs.messageTranslation = true;
    renderRow({ onForward: noop });
    const items = await menuItems();
    expect(items.indexOf("翻訳")).toBe(items.indexOf("メッセージを転送…") + 1);
  });

  it("shows the translation under the body with attribution and a toggle", async () => {
    labs.messageTranslation = true;
    renderRow();
    await menuItems();
    await userEvent.click(screen.getByRole("menuitem", { name: "翻訳" }));

    const panel = await screen.findByTestId("message-translation");
    await waitFor(() => expect(within(panel).getByText("Hello").tagName).toBe("STRONG"));
    expect(within(panel).getByText("PLaMo 3 Translate による翻訳")).toBeTruthy();
    expect(translate.calls).toEqual([{ messageId: "message-1", version: undefined, target: "ja" }]);
    // 原文はそのまま残す。
    expect(screen.getByText("こんにちは")).toBeTruthy();

    await userEvent.click(within(panel).getByRole("button", { name: "原文を表示" }));
    expect(screen.queryByText("PLaMo 3 Translate による翻訳")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "翻訳を表示" }));
    expect(await screen.findByText("PLaMo 3 Translate による翻訳")).toBeTruthy();
    // 表示を切り替えても取り直さない。
    expect(translate.calls).toHaveLength(1);
  });

  it("keeps a collapsed translation closed after an edit and fetches the new version on demand", async () => {
    labs.messageTranslation = true;
    const view = renderRow();
    await menuItems();
    await userEvent.click(screen.getByRole("menuitem", { name: "翻訳" }));
    await userEvent.click(await screen.findByRole("button", { name: "原文を表示" }));

    view.rerender(rowElement({ item: buildItem({ updated_at: "2026-01-03 00:00:00.000" }) }));
    // 畳んでいる間に編集されても、取り直さず、開かない。
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(translate.calls).toHaveLength(1);
    expect(screen.queryByText("PLaMo 3 Translate による翻訳")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "翻訳を表示" }));
    expect(await screen.findByText("PLaMo 3 Translate による翻訳")).toBeTruthy();
    expect(translate.calls).toEqual([
      { messageId: "message-1", version: undefined, target: "ja" },
      { messageId: "message-1", version: "2026-01-03 00:00:00.000", target: "ja" },
    ]);
  });

  it("stops re-translating edits once the Labs flag is turned off", async () => {
    labs.messageTranslation = true;
    const view = renderRow();
    await menuItems();
    await userEvent.click(screen.getByRole("menuitem", { name: "翻訳" }));
    expect(await screen.findByText("PLaMo 3 Translate による翻訳")).toBeTruthy();

    labs.messageTranslation = false;
    view.rerender(rowElement({ item: buildItem({ updated_at: "2026-01-03 00:00:00.000" }) }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByTestId("message-translation")).toBeNull();
    expect(translate.calls).toHaveLength(1);
  });

  describe("automatic suggestion", () => {
    const english = "The release meeting starts at ten tomorrow.";
    const suggestion = () => screen.queryByRole("button", { name: "翻訳する" });

    it("offers 翻訳する under a post in another language without translating it", async () => {
      labs.messageTranslation = true;
      renderRow({ item: buildItem({ content: english }) });
      expect(await screen.findByRole("button", { name: "翻訳する" })).toBeTruthy();
      expect(translate.calls).toHaveLength(0);

      await userEvent.click(screen.getByRole("button", { name: "翻訳する" }));
      expect(await screen.findByText("PLaMo 3 Translate による翻訳")).toBeTruthy();
      expect(translate.calls).toHaveLength(1);
      // 訳文を表示している間は出さない。
      expect(suggestion()).toBeNull();
    });

    it("does not offer it for a post in the UI language, short posts, or undecided text", () => {
      labs.messageTranslation = true;
      renderRow({ item: buildItem({ content: "明日のリリース会議は十時からです。" }) });
      renderRow({ item: buildItem({ id: "message-2", content: "ok thx" }) });
      renderRow({
        item: buildItem({
          id: "message-3",
          content: "`npm run build` https://example.com/very/long/path",
        }),
      });
      expect(suggestion()).toBeNull();
    });

    it("does not offer it while the lab is off or in an encrypted channel", () => {
      renderRow({ item: buildItem({ content: english }) });
      expect(suggestion()).toBeNull();
      labs.messageTranslation = true;
      renderRow({ item: buildItem({ id: "message-2", content: english }), encrypted: true });
      expect(suggestion()).toBeNull();
    });

    it("does not offer it for the user's own posts but keeps the menu item", async () => {
      labs.messageTranslation = true;
      renderRow({ item: buildItem({ content: english }), isOwn: true });
      expect(suggestion()).toBeNull();
      expect(await menuItems()).toContain("翻訳");
    });

    it("does not offer it for posts over the translation limit", () => {
      labs.messageTranslation = true;
      renderRow({ item: buildItem({ content: "word ".repeat(801) }) });
      expect(suggestion()).toBeNull();
    });

    it("does not offer it for card posts", () => {
      labs.messageTranslation = true;
      renderRow({
        item: buildItem({
          content: english,
          card: JSON.stringify({
            title: "Deploy complete",
            url: "https://example.com/deployments/42",
          }),
        }),
      });
      expect(suggestion()).toBeNull();
    });
  });
});
