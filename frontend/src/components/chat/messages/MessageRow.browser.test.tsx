import "../../../styles.css";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { cdp, page } from "vite-plus/test/browser/context";

import { LocaleProvider } from "../../i18n/LocaleProvider";
import { EmojiHistoryFixture, RECENT_EMOJIS_STORAGE_KEY } from "../../../test/emojiHistoryFixture";

vi.mock("../../../hooks/useAttachments", () => ({
  useAttachmentUrl: () => ({
    url: "/media/image.png",
    status: "ready",
    expiresAt: null,
    reload: () => {},
    getFreshUrl: () => Promise.resolve("/media/image.png"),
  }),
}));

vi.mock("../../ui/media-preview", async () => {
  const { useState } = await import("react");
  const { createPortal } = await import("react-dom");
  return {
    MediaPreview: () => {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <button type="button" onClick={() => setOpen(true)}>
            プレビューを開く
          </button>
          {open ? createPortal(<div>プレビュー内</div>, document.body) : null}
        </div>
      );
    },
  };
});

vi.mock("../../../lib/emoji/workspace", () => ({
  useWorkspaceEmojis: () => ({
    emojis: [
      {
        name: "party-parrot",
        url: "/api/emoji-images/party-parrot",
        aliases: [],
        category: "custom",
      },
    ],
    imageUrl: (url: string) => url,
    loading: false,
    failed: false,
    retry: () => {},
  }),
}));
import { MessageRow, type MessageRowProps } from "./MessageRow";
import { MESSAGE_TARGET_FLASH_MS } from "./messageTarget";
import { enableAnimations } from "../../../test/browser-setup";
import { MentionUserNamesContext } from "../../../lib/e2ee/messageDecryption";
import type { MessageItem } from "./messageGrouping";

function buildItem(overrides: Partial<MessageItem["message"]> = {}): MessageItem {
  return {
    message: {
      id: "message-1",
      user_id: "user-1",
      content: "hello",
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

function expectHitArea(button: HTMLElement) {
  expect(button.className).toContain("[@media(hover:none)]:min-h-11");
  expect(button.className).toContain("[@media(hover:none)]:min-w-11");
}

let touchEmulated = false;

/** CSS の `(hover: hover)` を無効にしてタッチ端末のメディアクエリを実際に効かせる。 */
async function emulateTouch() {
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  touchEmulated = true;
}

function tapTouch(element: Element) {
  fireEvent.pointerDown(element, { pointerType: "touch", clientX: 10, clientY: 10 });
  fireEvent.click(element, { clientX: 10, clientY: 10 });
}

function expectChipHitArea(button: HTMLElement) {
  expect(button.className).toContain("[@media(hover:none)]:after:absolute");
  expect(button.className).toContain("relative");
}

afterEach(async () => {
  if (!touchEmulated) return;
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
  touchEmulated = false;
});

function renderRow(item: MessageItem, isOwn = false, props: Partial<MessageRowProps> = {}) {
  const element = (overrides: Partial<MessageRowProps>) => (
    <LocaleProvider>
      <EmojiHistoryFixture>
        <MessageRow
          item={item}
          isOwn={isOwn}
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
          {...overrides}
        />
      </EmojiHistoryFixture>
    </LocaleProvider>
  );
  const result = render(element(props));
  return {
    ...result,
    update: (next: Partial<MessageRowProps>) => result.rerender(element({ ...props, ...next })),
  };
}

describe("MessageRow", () => {
  it("refreshes historical times after switching zones with identical winter offsets", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-26T12:00:00Z"));
    try {
      await cdp().send("Emulation.setTimezoneOverride", { timezoneId: "America/Denver" });
      renderRow(buildItem({ created_at: "2026-07-01T12:00:00Z" }));
      expect(screen.getByText("07/01 06:00")).toBeInTheDocument();
      await cdp().send("Emulation.setTimezoneOverride", { timezoneId: "America/Phoenix" });
      fireEvent.focus(window);
      expect(screen.getByText("07/01 05:00")).toBeInTheDocument();
    } finally {
      await cdp().send("Emulation.setTimezoneOverride", { timezoneId: "" });
      vi.useRealTimers();
    }
  });

  it("refreshes visible timestamps when the zone changes without a focus event", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date("2026-10-19T14:30:00Z"));
    try {
      await cdp().send("Emulation.setTimezoneOverride", { timezoneId: "Asia/Tokyo" });
      const { unmount } = renderRow(buildItem({ created_at: "2026-10-19T12:00:00Z" }));
      expect(screen.getByText("21:00")).toBeInTheDocument();
      await cdp().send("Emulation.setTimezoneOverride", { timezoneId: "Pacific/Noumea" });
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(screen.getByText("10/19 23:00")).toBeInTheDocument();
      unmount();
    } finally {
      await cdp().send("Emulation.setTimezoneOverride", { timezoneId: "" });
      vi.useRealTimers();
    }
  });

  it("moves a grouped timestamp from the gutter to the header at local New Year", async () => {
    const now = new Date(2026, 11, 31, 23, 59, 59);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(now);
    try {
      const { container, unmount } = renderRow({
        ...buildItem({ created_at: now.toISOString() }),
        isGroupStart: false,
        showDateSeparator: true,
      });
      const gutterTime = screen.getByText("23:59");
      expect(container.querySelectorAll("time")).toHaveLength(1);
      expect(getComputedStyle(gutterTime).opacity).toBe("0");
      expect(screen.getByRole("separator")).toHaveTextContent("今日");
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(gutterTime).not.toBeInTheDocument();
      const headerTime = screen.getByText("2026/12/31 23:59");
      expect(getComputedStyle(headerTime).opacity).toBe("1");
      expect(screen.getByRole("separator")).toHaveTextContent("昨日");
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows one visible timestamp alongside the badge on a grouped federated message", () => {
    const { container } = renderRow({
      ...buildItem({ apub: true, created_at: new Date().toISOString() }),
      isGroupStart: false,
    });
    const timestamps = container.querySelectorAll("time");
    expect(timestamps).toHaveLength(1);
    expect(getComputedStyle(timestamps[0]!).opacity).toBe("1");
  });

  it("keeps touch hit areas on the primary message actions", async () => {
    await page.viewport(390, 844);
    renderRow(buildItem(), false, {
      reactions: [
        { emoji: "👍", count: 1, ownId: null, userIds: ["u1"], userNames: { u1: "Alice" } },
      ],
      canReact: true,
      replyCount: 1,
      onOpenThread: () => {},
    });
    // アイコンの見た目は変えず、(hover: none) のときだけ 44×44px の当たり判定を足す。
    expectChipHitArea(screen.getByRole("button", { name: "1 件の返信（スレッドを開く）" }));
    expectHitArea(screen.getByRole("button", { name: "スレッドを開く" }));
    for (const button of screen.getAllByRole("button", { name: "リアクションを追加" })) {
      expectHitArea(button);
    }
    expectHitArea(screen.getByRole("button", { name: "その他の操作" }));
  });

  it("measures touch targets in a real (hover: none) environment", async () => {
    await page.viewport(390, 844);
    await emulateTouch();
    renderRow(buildItem(), true, {
      canReact: true,
      canDelete: true,
      replyCount: 1,
      onOpenThread: () => {},
    });

    // 返信チップは見た目の高さを保ったまま、疑似要素だけで当たり判定を広げる。
    const chip = screen.getByRole("button", { name: "1 件の返信（スレッドを開く）" });
    expect(chip.getBoundingClientRect().height).toBeLessThan(30);
    expect(parseFloat(getComputedStyle(chip, "::after").height)).toBeGreaterThanOrEqual(44);

    // タッチでは本文タップでシートが開き、操作はシート内のボタンから行う。
    tapTouch(screen.getByText("hello"));
    const sheet = await screen.findByRole("dialog", { name: "メッセージを操作" });

    for (const name of ["リアクションを追加", "スレッドを開く", "メッセージを編集", "削除"]) {
      const item = within(sheet).getByRole("button", { name });
      // シートは出現アニメーションで一時的に scale されるため、落ち着くまで待つ。
      await waitFor(() => {
        const { width, height } = item.getBoundingClientRect();
        expect(width).toBeGreaterThanOrEqual(44);
        expect(height).toBeGreaterThanOrEqual(44);
      });
    }
  });

  it("closes the list when its last reaction disappears and stays closed if it returns", async () => {
    await page.viewport(390, 844);
    const reaction = {
      emoji: "👍",
      count: 1,
      ownId: null,
      userIds: ["u1"],
      userNames: { u1: "Alice" },
    };
    const view = renderRow(buildItem(), false, { reactions: [reaction] });
    await userEvent.click(screen.getByRole("button", { name: "リアクションしたユーザーを表示" }));
    expect(screen.getByRole("dialog")).toBeTruthy();
    view.update({ reactions: [] });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    view.update({ reactions: [reaction] });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("shows an unresolved users message only once", async () => {
    await page.viewport(390, 844);
    renderRow(buildItem(), false, {
      reactions: [{ emoji: "👍", count: 2, ownId: null, userIds: ["u1", "u2"], userNames: {} }],
    });
    await userEvent.click(screen.getByRole("button", { name: "リアクションしたユーザーを表示" }));
    expect(screen.getAllByText("ユーザーを表示できません")).toHaveLength(1);
  });
  it("shows the loading message once alongside resolved users", async () => {
    await page.viewport(390, 844);
    renderRow(buildItem(), false, {
      reactions: [
        {
          emoji: "👍",
          count: 3,
          ownId: null,
          userIds: ["u1", "u2", "u3"],
          userNames: { u1: "Alice" },
          usersLoading: true,
        },
      ],
    });
    await userEvent.click(screen.getByRole("button", { name: "リアクションしたユーザーを表示" }));
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByText("Alice")).toBeTruthy();
    expect(dialog.getAllByText("ユーザーを読み込み中")).toHaveLength(1);
  });
  it("shows one mobile participant button for all reactions and keeps emoji groups inspectable", async () => {
    await page.viewport(390, 844);
    renderRow(buildItem(), false, {
      reactions: [
        {
          emoji: "👍",
          count: 2,
          ownId: null,
          userIds: ["u1", "u2"],
          userNames: { u1: "Alice", u2: "Bob" },
        },
        { emoji: "🎉", count: 1, ownId: null, userIds: ["u3"], userNames: { u3: "Carol" } },
      ],
    });

    expect(
      screen.queryByRole("button", { name: "👍 にリアクションしたユーザーを表示" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "🎉 にリアクションしたユーザーを表示" }),
    ).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "リアクションしたユーザーを表示" }));

    const dialog = within(screen.getByRole("dialog"));
    expect(
      [...screen.getByRole("dialog").querySelectorAll("h3")].map((heading) => heading.innerText),
    ).toEqual(["👍", "🎉"]);
    expect(screen.getByRole("heading", { name: "👍" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "🎉" })).toBeTruthy();
    expect(dialog.getByText("Alice")).toBeTruthy();
    expect(dialog.getByText("Bob")).toBeTruthy();
    expect(dialog.getByText("Carol")).toBeTruthy();
  });
  it("wraps a missing custom emoji name without duplicating it", async () => {
    await page.viewport(280, 844);
    const emoji = `:${"a".repeat(64)}:`;
    renderRow(buildItem(), false, {
      reactions: [{ emoji, count: 1, ownId: null, userIds: [], userNames: {} }],
    });
    await userEvent.click(screen.getByRole("button", { name: "リアクションしたユーザーを表示" }));
    const heading = screen.getByRole("heading", { name: emoji });
    expect(heading.innerText).toBe(emoji);
    expect(heading.scrollWidth).toBeLessThanOrEqual(heading.clientWidth);
    await page.viewport(390, 844);
  });
  it("keeps the mobile participant button rightmost after wrapping and the add button", async () => {
    await page.viewport(280, 844);
    renderRow(buildItem(), false, {
      reactions: ["👍", "🎉", "❤️", "😂", "🚀", "👀"].map((emoji) => ({
        emoji,
        count: 1,
        ownId: null,
        userIds: [],
        userNames: {},
      })),
    });

    const participantButton = screen.getByRole("button", {
      name: "リアクションしたユーザーを表示",
    });
    const group = participantButton.closest('[role="group"]');
    const addButton = within(group as HTMLElement).getByRole("button", {
      name: "リアクションを追加",
    });
    expect(group?.lastElementChild).toBe(participantButton);

    const visibleButtons = [...(group?.querySelectorAll("button") ?? [])].filter(
      (button) => button.getBoundingClientRect().width > 0,
    );
    const participantRect = participantButton.getBoundingClientRect();
    const participantRowButtons = visibleButtons.filter(
      (button) => Math.abs(button.getBoundingClientRect().top - participantRect.top) < 1,
    );
    expect(participantRect.top).toBeGreaterThan(visibleButtons[0]!.getBoundingClientRect().top);
    expect(
      Math.max(...participantRowButtons.map((button) => button.getBoundingClientRect().right)),
    ).toBe(participantRect.right);
    const addRect = addButton.getBoundingClientRect();
    expect(participantRect.top + participantRect.height / 2).toBeGreaterThanOrEqual(
      addRect.top + addRect.height / 2,
    );
    await page.viewport(390, 844);
  });
  it("allows keyboard users to open the full reaction list on desktop", async () => {
    await page.viewport(1024, 768);
    renderRow(buildItem(), false, {
      canReact: true,
      reactions: [
        { emoji: "👍", count: 1, ownId: null, userIds: ["u1"], userNames: { u1: "Alice" } },
      ],
    });
    const chip = screen.getByRole("button", { name: "👍 1 件" });
    chip.focus();
    await userEvent.keyboard("{Tab}");
    const listButton = screen.getByRole("button", { name: "👍 にリアクションしたユーザーを表示" });
    expect(document.activeElement).toBe(listButton);
    await userEvent.keyboard("{Enter}");
    expect(screen.getByRole("dialog").textContent).toContain("Alice");
    await page.viewport(390, 844);
  });
  it("shows reaction users on hover without toggling the reaction", async () => {
    await page.viewport(1024, 768);
    const onReaction = vi.fn();
    renderRow(buildItem(), false, {
      canReact: true,
      onReaction,
      reactions: [
        {
          emoji: "👍",
          count: 2,
          ownId: null,
          userIds: ["u1", "u2"],
          userNames: { u1: "Alice", u2: "Bob" },
        },
      ],
    });
    await userEvent.hover(screen.getByRole("button", { name: "👍 2 件" }));
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip.textContent).toContain("Alice");
    expect(tooltip.textContent).toContain("Bob");
    expect(onReaction).not.toHaveBeenCalled();
    await userEvent.unhover(screen.getByRole("button", { name: "👍 2 件" }));
    screen.getByRole("button", { name: "👍 2 件" }).focus();
    expect((await screen.findByRole("tooltip")).textContent).toContain("Alice");
    await page.viewport(390, 844);
  });
  it("shows all reaction users without toggling the reaction", async () => {
    const onReaction = vi.fn();
    renderRow(buildItem(), false, {
      canReact: true,
      onReaction,
      reactions: [
        {
          emoji: "👍",
          count: 2,
          ownId: null,
          userIds: ["u1", "u2"],
          userNames: { u1: "Alice", u2: "Bob" },
        },
      ],
    });
    await userEvent.click(screen.getByRole("button", { name: "リアクションしたユーザーを表示" }));
    expect(screen.getByRole("dialog").textContent).toContain("Alice");
    expect(screen.getByRole("dialog").textContent).toContain("Bob");
    expect(onReaction).not.toHaveBeenCalled();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await userEvent.click(screen.getByRole("button", { name: "👍 2 件" }));
    expect(onReaction).toHaveBeenCalledWith("👍");
  });

  it("shows unavailable users when their information cannot be resolved", async () => {
    renderRow(buildItem(), false, {
      reactions: [{ emoji: "👍", count: 1, ownId: null, userIds: ["missing"], userNames: {} }],
    });
    await userEvent.click(screen.getByRole("button", { name: "リアクションしたユーザーを表示" }));
    expect(screen.getByRole("dialog").textContent).toContain("ユーザーを表示できません");
  });
  it("hides the reaction strip until a reaction exists", () => {
    const { container } = renderRow(buildItem(), false, { canReact: true });
    expect(container.querySelector('[role="group"]')).toBeNull();
  });

  it.each([false, true])(
    "opens App message actions from the menu with reactions=%s",
    async (hasReactions) => {
      const opened = vi.fn();
      window.addEventListener("zoo:message-actions", opened);
      try {
        const { container } = renderRow(buildItem(), false, {
          canReact: true,
          reactions: hasReactions ? [{ emoji: "👍", count: 1, ownId: null }] : [],
        });
        const group = container.querySelector('[role="group"]');
        expect(group?.querySelector('[aria-label="リアクションを追加"]') != null).toBe(
          hasReactions,
        );
        expect(screen.queryByRole("button", { name: "Appでメッセージを操作" })).toBeNull();
        screen.getByRole("button", { name: "その他の操作" }).focus();
        await userEvent.keyboard("{Enter}");
        await userEvent.click(screen.getByRole("menuitem", { name: "Appでメッセージを操作" }));
        expect(opened).toHaveBeenCalledOnce();
        expect((opened.mock.calls[0]![0] as CustomEvent<string>).detail).toBe("message-1");
      } finally {
        window.removeEventListener("zoo:message-actions", opened);
      }
    },
  );

  it("opens the action sheet on a tap and adds the first reaction", async () => {
    const onPickReaction = vi.fn();
    renderRow(buildItem(), false, { canReact: true, onPickReaction });
    tapTouch(screen.getByText("hello"));
    const sheet = await screen.findByRole("dialog", { name: "メッセージを操作" });
    await userEvent.click(within(sheet).getByRole("button", { name: "リアクションを追加" }));
    expect(onPickReaction).toHaveBeenCalledOnce();
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "メッセージを操作" })).toBeNull(),
    );
  });

  it("opens App message actions from the tap action sheet", async () => {
    const opened = vi.fn();
    window.addEventListener("zoo:message-actions", opened);
    try {
      renderRow(buildItem());
      tapTouch(screen.getByText("hello"));
      const sheet = await screen.findByRole("dialog", { name: "メッセージを操作" });
      await userEvent.click(within(sheet).getByRole("button", { name: "Appでメッセージを操作" }));
      expect(opened).toHaveBeenCalledOnce();
      expect((opened.mock.calls[0]![0] as CustomEvent<string>).detail).toBe("message-1");
    } finally {
      window.removeEventListener("zoo:message-actions", opened);
    }
  });

  it("does not open the sheet when a link is tapped", () => {
    renderRow(buildItem({ content: "hello https://example.com" }));
    const link = screen.getByRole("link", { name: "example.com" });
    let preventedByApp: boolean | null = null;
    // 外部リンク（target="_blank"）の既定動作で新規タブが開くと、テスト用タブが背景へ回り
    // 後続のブラウザーテストで rAF やタイマーが抑制されるため、ナビゲーションだけを止める。
    const preventNavigation = (event: MouseEvent) => {
      preventedByApp = event.defaultPrevented;
      event.preventDefault();
    };
    document.addEventListener("click", preventNavigation);
    try {
      tapTouch(link);
      expect(preventedByApp).toBe(false);
      expect(screen.queryByRole("dialog", { name: "メッセージを操作" })).toBeNull();
    } finally {
      document.removeEventListener("click", preventNavigation);
    }
  });

  it("does not open the sheet on a mouse click", async () => {
    renderRow(buildItem());
    await userEvent.click(screen.getByText("hello"));
    expect(screen.queryByRole("dialog", { name: "メッセージを操作" })).toBeNull();
  });

  it("does not open the sheet when an existing menu item is tapped", async () => {
    const onStartEdit = vi.fn();
    renderRow(buildItem(), true, { onStartEdit });
    screen.getByRole("button", { name: "その他の操作" }).focus();
    await userEvent.keyboard("{Enter}");
    const item = screen.getByRole("menuitem", { name: "メッセージを編集" });
    // タッチの pointerDown の後に項目をactivateしても、操作シートは開かない。
    fireEvent.pointerDown(item, { pointerType: "touch", clientX: 10, clientY: 10 });
    await userEvent.click(item);
    expect(onStartEdit).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog", { name: "メッセージを操作" })).toBeNull();
  });

  it("shows recent reactions of all kinds in the touch sheet", async () => {
    localStorage.setItem(
      RECENT_EMOJIS_STORAGE_KEY,
      JSON.stringify([
        "🎉",
        ":party-parrot:",
        "kitchen:1f431_1f600",
        `apub:${"a".repeat(64)}::remote:`,
      ]),
    );
    try {
      renderRow(buildItem(), false, { canReact: true });
      tapTouch(screen.getByText("hello"));
      const sheet = await screen.findByRole("dialog", { name: "メッセージを操作" });
      const group = within(sheet).getByRole("group", { name: "最近使った絵文字" });
      expect(within(group).getByRole("button", { name: "🎉" })).toBeTruthy();
      expect(within(group).getByRole("button", { name: ":party-parrot:" })).toBeTruthy();
      expect(within(group).getByRole("button", { name: "🐱 + 😀" })).toBeTruthy();
      // 画像付きリアクションはチャット API で扱えないので出さない。
      expect(within(group).queryByRole("button", { name: ":remote:" })).toBeNull();

      // 先頭以外を選ぶと、その値が先頭へ移動し既存の順序が保たれることを検証する。
      await userEvent.click(within(group).getByRole("button", { name: ":party-parrot:" }));
      expect(JSON.parse(localStorage.getItem(RECENT_EMOJIS_STORAGE_KEY)!)).toEqual([
        ":party-parrot:",
        "🎉",
        "kitchen:1f431_1f600",
        `apub:${"a".repeat(64)}::remote:`,
      ]);
    } finally {
      localStorage.removeItem(RECENT_EMOJIS_STORAGE_KEY);
    }
  });

  it("does not open the sheet while the message is being edited", () => {
    const { container } = renderRow(buildItem(), false, { isEditing: true });
    tapTouch(container.querySelector("div.group\\/row")!);
    expect(screen.queryByRole("dialog", { name: "メッセージを操作" })).toBeNull();
  });

  it("does not open the sheet when a blurred span is tapped to reveal it", async () => {
    const { container } = renderRow(buildItem({ content: "$[blur secret]" }));
    const blur = container.querySelector(".mfm-blur");
    expect(blur).not.toBeNull();
    tapTouch(blur!);
    expect(screen.queryByRole("dialog", { name: "メッセージを操作" })).toBeNull();
  });

  it("does not open the sheet when tapping inside a portaled preview", async () => {
    renderRow(buildItem(), false, {
      attachments: [
        {
          id: "attachment-1",
          file_name: "image.png",
          content_type: "image/png",
        } as never,
      ],
    });
    await userEvent.click(screen.getByRole("button", { name: "プレビューを開く" }));
    // タッチでポータル内をタップする。contains チェックがないと裏のシートが開いてしまう。
    tapTouch(screen.getByText("プレビュー内"));
    expect(screen.queryByRole("dialog", { name: "メッセージを操作" })).toBeNull();
  });

  it("leaves the native context menu available for text selection", () => {
    const { container } = renderRow(buildItem({ content: "hello https://example.com" }));
    const row = container.querySelector("div.group\\/row")!;
    expect(fireEvent.contextMenu(row)).toBe(true);
    expect(screen.queryByRole("dialog", { name: "メッセージを操作" })).toBeNull();
  });

  it("offers the long-press menu as a keyboard fallback", async () => {
    const onStartEdit = vi.fn();
    renderRow(buildItem(), true, { onStartEdit });
    const trigger = screen.getByRole("button", { name: "その他の操作" });
    trigger.focus();
    expect(document.activeElement).toBe(trigger);
    await userEvent.keyboard("{Enter}");
    const edit = screen.getByRole("menuitem", { name: "メッセージを編集" });
    edit.focus();
    await userEvent.keyboard("{Enter}");
    expect(onStartEdit).toHaveBeenCalledOnce();
  });

  it("saves the edit with the platform send shortcut but not on a plain Enter or empty text", async () => {
    const onSaveEdit = vi.fn();
    const view = renderRow(buildItem(), true, {
      isEditing: true,
      editingText: "更新後",
      onSaveEdit,
    });
    const box = screen.getByRole("textbox", { name: "メッセージを編集" });
    box.focus();
    await userEvent.keyboard("{Enter}");
    expect(onSaveEdit).not.toHaveBeenCalled();
    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    await userEvent.keyboard("{Meta>}{Enter}{/Meta}");
    expect(onSaveEdit).toHaveBeenCalledOnce();
    view.update({ editingText: "  " });
    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    await userEvent.keyboard("{Meta>}{Enter}{/Meta}");
    expect(onSaveEdit).toHaveBeenCalledOnce();
  });

  it("renders URLs as safe external links", () => {
    renderRow(buildItem({ content: "詳細は https://example.com/docs を参照" }));

    const link = screen.getByRole("link", { name: "example.com/docs" });
    expect(link.getAttribute("href")).toBe("https://example.com/docs");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(document.body.textContent).toContain("詳細は ");
    expect(document.body.textContent).toContain(" を参照");
  });

  it("escapes markup in the URL and the surrounding text", () => {
    const { container } = renderRow(
      buildItem({ content: 'https://example.com/"><script>alert(1)</script>' }),
    );

    const link = screen.getByRole("link", { name: "example.com/" });
    expect(link.getAttribute("href")).toBe("https://example.com/");
    expect(container.querySelector("script")).toBeNull();
    expect(container.textContent).toContain("<script>alert(1)</script>");
  });

  it("renders reaction chips with counts and the current user's highlight", async () => {
    const onReaction = vi.fn();
    renderRow(buildItem(), false, {
      reactions: [
        { emoji: "👍", count: 3, ownId: "r1" },
        { emoji: "🎉", count: 1, ownId: null },
      ],
      canReact: true,
      onReaction,
    });

    const mine = screen.getByRole("button", {
      name: "👍 3 件（自分もリアクション済み）",
    });
    expect(mine.getAttribute("aria-pressed")).toBe("true");
    expect(mine.className).toContain("border-brand/40");

    const other = screen.getByRole("button", { name: "🎉 1 件" });
    expect(other.getAttribute("aria-pressed")).toBe("false");
    expect(other.className).not.toContain("border-brand/40");

    await userEvent.click(other);
    expect(onReaction).toHaveBeenCalledWith("🎉");
  });

  it("renders the reply count only for a root message", async () => {
    const onOpenThread = vi.fn();
    renderRow(buildItem(), false, { replyCount: 4, onOpenThread });

    const reply = screen.getByRole("button", { name: "4 件の返信（スレッドを開く）" });
    expect(reply.textContent).toContain("4 件の返信");
    await userEvent.click(reply);
    expect(onOpenThread).toHaveBeenCalledOnce();
  });

  it("groups the overflow menu and quick actions within one toolbar", () => {
    renderRow(buildItem(), true);
    const toolbar = document.querySelector("[data-message-toolbar]")!;
    expect(toolbar.contains(screen.getByLabelText("メッセージを編集"))).toBe(true);
    expect(toolbar.contains(screen.getByLabelText("その他の操作"))).toBe(true);
    expect(getComputedStyle(toolbar).pointerEvents).toBe("none");
    screen.getByLabelText("その他の操作").focus();
    expect(getComputedStyle(toolbar).pointerEvents).toBe("auto");
  });

  it("allows moderators to delete another author's message without editing it", async () => {
    const onRequestDelete = vi.fn();
    renderRow(buildItem(), false, { canDelete: true, onRequestDelete });
    screen.getByRole("button", { name: "その他の操作" }).focus();
    await userEvent.keyboard("{Enter}");
    expect(screen.queryByRole("menuitem", { name: "メッセージを編集" })).toBeNull();
    await userEvent.click(screen.getByRole("menuitem", { name: "削除" }));
    expect(onRequestDelete).toHaveBeenCalledOnce();
  });
});

describe("trusted card metadata", () => {
  it("never turns a user's message body into a card", () => {
    for (const content of [
      'zoo:github:v1\n{"title":"Fake"}',
      '{"title":"Fake","source":"GitHub"}',
    ]) {
      const { unmount } = renderRow(buildItem({ content }));
      expect(document.querySelector("article")).toBeNull();
      unmount();
    }
  });

  it("renders integration-neutral metadata independently of the message body", () => {
    renderRow(
      buildItem({
        content: "fallback",
        card: JSON.stringify({ title: "Deploy complete", source: "Deployment service" }),
      }),
    );

    const article = document.querySelector("article");
    expect(article).not.toBeNull();
    expect(article?.textContent).toContain("Deploy complete");
    expect(article?.textContent).toContain("Deployment service");
    expect(article?.textContent).not.toContain("GitHub");
  });
});

it("shows an app identity and opens its profile without treating it as a person", async () => {
  const opened = vi.fn();
  window.addEventListener("zoo:open-app", opened);
  try {
    renderRow(buildItem({ is_bot: true, app_id: "github-app", display_name: "GitHub" }));
    expect(screen.getByText("APP")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "GitHub" }));
    expect(opened).toHaveBeenCalledOnce();
    expect((opened.mock.calls[0]![0] as CustomEvent<string>).detail).toBe("github-app");
  } finally {
    window.removeEventListener("zoo:open-app", opened);
  }
});

describe("copy original message", () => {
  const raw = "  **太字** と [リンク](https://example.com/path?a=1)\n\n:smile: $[spin 原文]  ";
  it.each([null, "thread-root"])(
    "copies unformatted content from a read-only message with parent=%s",
    async (parent_id) => {
      const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
      const success = vi.spyOn(toast, "success").mockReturnValue("copy-success");
      try {
        renderRow(buildItem({ content: raw, parent_id }));
        screen.getByRole("button", { name: "その他の操作" }).focus();
        await userEvent.keyboard("{Enter}");
        await userEvent.click(screen.getByRole("menuitem", { name: "原文をコピー" }));
        await waitFor(() => expect(copy).toHaveBeenCalledWith(raw));
        expect(copy).toHaveBeenCalledOnce();
        await waitFor(() => expect(success).toHaveBeenCalledWith("原文をコピーしました"));
      } finally {
        copy.mockRestore();
        success.mockRestore();
      }
    },
  );
  it("reports a denied clipboard write without reporting success", async () => {
    const copy = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockRejectedValue(new DOMException("Denied", "NotAllowedError"));
    const error = vi.spyOn(toast, "error").mockReturnValue("copy-error");
    const success = vi.spyOn(toast, "success").mockReturnValue("copy-success");
    try {
      renderRow(buildItem({ content: raw }));
      screen.getByRole("button", { name: "その他の操作" }).focus();
      await userEvent.keyboard("{Enter}");
      await userEvent.click(screen.getByRole("menuitem", { name: "原文をコピー" }));
      await waitFor(() => expect(error).toHaveBeenCalledWith("原文をコピーできませんでした"));
      expect(success).not.toHaveBeenCalled();
    } finally {
      copy.mockRestore();
      error.mockRestore();
      success.mockRestore();
    }
  });
});

describe("copy message link", () => {
  const channel_id = "channel-1";
  async function openMenu() {
    screen.getByRole("button", { name: "その他の操作" }).focus();
    await userEvent.keyboard("{Enter}");
  }

  it("copies a link to a top-level message from the menu", async () => {
    const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const success = vi.spyOn(toast, "success").mockReturnValue("link-success");
    try {
      renderRow(buildItem({ channel_id }));
      await openMenu();
      await userEvent.click(screen.getByRole("menuitem", { name: "メッセージリンクをコピー" }));
      await waitFor(() =>
        expect(copy).toHaveBeenCalledWith(
          `${window.location.origin}/channels/channel-1?message=message-1`,
        ),
      );
      expect(copy).toHaveBeenCalledOnce();
      await waitFor(() => expect(success).toHaveBeenCalledWith("メッセージリンクをコピーしました"));
    } finally {
      copy.mockRestore();
      success.mockRestore();
    }
  });

  it("links a thread reply together with the thread it belongs to", async () => {
    const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const success = vi.spyOn(toast, "success").mockReturnValue("link-success");
    try {
      renderRow(buildItem({ channel_id, parent_id: "thread-root" }));
      await openMenu();
      await userEvent.click(screen.getByRole("menuitem", { name: "メッセージリンクをコピー" }));
      await waitFor(() =>
        expect(copy).toHaveBeenCalledWith(
          `${window.location.origin}/channels/channel-1?thread=thread-root&message=message-1`,
        ),
      );
    } finally {
      copy.mockRestore();
      success.mockRestore();
    }
  });

  it("sits next to the original-text copy and does not copy the body", async () => {
    const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const success = vi.spyOn(toast, "success").mockReturnValue("link-success");
    try {
      renderRow(buildItem({ channel_id, content: "secret body" }));
      await openMenu();
      const names = screen.getAllByRole("menuitem").map((item) => item.textContent);
      expect(names.indexOf("メッセージリンクをコピー")).toBe(names.indexOf("原文をコピー") + 1);
      await userEvent.click(screen.getByRole("menuitem", { name: "メッセージリンクをコピー" }));
      await waitFor(() => expect(copy).toHaveBeenCalledOnce());
      expect(copy.mock.calls[0]![0]).not.toContain("secret body");
    } finally {
      copy.mockRestore();
      success.mockRestore();
    }
  });

  it("copies the same link from the touch action sheet", async () => {
    const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const success = vi.spyOn(toast, "success").mockReturnValue("link-success");
    try {
      renderRow(buildItem({ channel_id }));
      tapTouch(screen.getByText("hello"));
      const sheet = await screen.findByRole("dialog", { name: "メッセージを操作" });
      await userEvent.click(
        within(sheet).getByRole("button", { name: "メッセージリンクをコピー" }),
      );
      await waitFor(() =>
        expect(copy).toHaveBeenCalledWith(
          `${window.location.origin}/channels/channel-1?message=message-1`,
        ),
      );
      await waitFor(() => expect(success).toHaveBeenCalledWith("メッセージリンクをコピーしました"));
      await waitFor(() =>
        expect(screen.queryByRole("dialog", { name: "メッセージを操作" })).toBeNull(),
      );
    } finally {
      copy.mockRestore();
      success.mockRestore();
    }
  });

  it("reports a denied clipboard write without reporting success", async () => {
    const copy = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockRejectedValue(new DOMException("Denied", "NotAllowedError"));
    const error = vi.spyOn(toast, "error").mockReturnValue("link-error");
    const success = vi.spyOn(toast, "success").mockReturnValue("link-success");
    try {
      renderRow(buildItem({ channel_id }));
      await openMenu();
      await userEvent.click(screen.getByRole("menuitem", { name: "メッセージリンクをコピー" }));
      await waitFor(() =>
        expect(error).toHaveBeenCalledWith("メッセージリンクをコピーできませんでした"),
      );
      expect(success).not.toHaveBeenCalled();
    } finally {
      copy.mockRestore();
      error.mockRestore();
      success.mockRestore();
    }
  });

  it("hides the action when the row does not know its channel", async () => {
    renderRow(buildItem());
    await openMenu();
    expect(screen.getByRole("menuitem", { name: "原文をコピー" })).toBeVisible();
    expect(screen.queryByRole("menuitem", { name: "メッセージリンクをコピー" })).toBeNull();
  });
});

/** 「…」メニューと操作シートに並ぶ項目。出る条件がそろったときの順序。 */
const MENU_LABELS = [
  "リアクションを追加",
  "スレッドを開く",
  "メッセージを編集",
  "原文をコピー",
  "メッセージリンクをコピー",
  "Appでメッセージを操作",
  "削除",
] as const;

describe("link target highlight", () => {
  const overlay = () => document.querySelector<HTMLElement>("[data-message-target-highlight]");

  /** 重ね層のアニメーションを止めて、指定した時刻（ms）の不透明度を読む。実時間を待たない。 */
  async function opacityAt(element: HTMLElement, ms: number) {
    await waitFor(() => expect(element.getAnimations()).toHaveLength(1));
    const animation = element.getAnimations()[0]!;
    animation.pause();
    animation.currentTime = ms;
    return Number(getComputedStyle(element).opacity);
  }

  // テスト全体の「アニメーション停止」を外して、実際のアニメーションを検証する。
  let restoreAnimations = () => {};
  beforeEach(() => {
    restoreAnimations = enableAnimations();
  });
  afterEach(async () => {
    restoreAnimations();
    await cdp().send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
    });
  });

  it("shows nothing unless a run is given", () => {
    renderRow(buildItem());
    expect(overlay()).toBeNull();
  });

  it("blinks three times in 0.5s, stays lit for 1.5s, then fades out in 0.5s", async () => {
    renderRow(buildItem(), false, { highlightRun: 1 });
    const element = overlay()!;
    await waitFor(() => expect(element.getAnimations()).toHaveLength(1));
    const timing = element.getAnimations()[0]!.effect!.getTiming();
    // 全体は 2.5 秒。JS の MESSAGE_TARGET_FLASH_MS と同じ値。
    expect(timing.duration).toBe(MESSAGE_TARGET_FLASH_MS);

    // 0〜0.5 秒: 点灯・消灯を 3 回（点灯 83ms・消灯 83ms）。
    for (const [ms, opacity] of [
      [40, 1],
      [120, 0],
      [200, 1],
      [290, 0],
      [370, 1],
      [450, 0],
    ] as const) {
      expect(await opacityAt(element, ms)).toBe(opacity);
    }
    // 0.5〜2.0 秒: 点灯を保つ。
    for (const ms of [520, 1000, 1990]) expect(await opacityAt(element, ms)).toBe(1);
    // 2.0〜2.5 秒: フェードアウトして、最後は消える。
    const fading = await opacityAt(element, 2250);
    expect(fading).toBeGreaterThan(0.3);
    expect(fading).toBeLessThan(0.7);
    expect(await opacityAt(element, 2500)).toBe(0);
  });

  it("restarts from the beginning each time the run changes", async () => {
    const { update } = renderRow(buildItem(), false, { highlightRun: 1 });
    const first = overlay()!;
    expect(await opacityAt(first, 1500)).toBe(1);
    update({ highlightRun: 2 });
    await waitFor(() => expect(overlay()).not.toBe(first));
    const second = overlay()!;
    await waitFor(() => expect(second.getAnimations()).toHaveLength(1));
    expect(Number(second.getAnimations()[0]!.currentTime)).toBeLessThan(500);
    expect(second.getAnimations()[0]!.playState).toBe("running");
  });

  it("is a blue layer over the mention highlight, which stays after it fades out", async () => {
    render(
      <MentionUserNamesContext.Provider value={new Map([["user-viewer", "amesyu"]])}>
        <LocaleProvider>
          <MessageRow
            item={buildItem({ user_id: "user-viewer", content: "@amesyu 確認をお願いします。" })}
            isOwn
            mentionUserId="user-viewer"
            highlightRun={1}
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
          />
        </LocaleProvider>
      </MentionUserNamesContext.Provider>,
    );
    const element = overlay()!;
    const row = element.closest<HTMLElement>(".group\\/row")!;
    // メンションの強調と同じ領域に重なり、同じ形式（背景と左端の 3px のアクセント）を持つ。
    expect(row.className).toContain("bg-mention/[0.08]");
    expect(element.parentElement).toBe(row);
    expect(getComputedStyle(element, "::before").width).toBe("3px");
    expect(getComputedStyle(element).backgroundColor).not.toBe(
      getComputedStyle(row).backgroundColor,
    );
    expect(
      getComputedStyle(document.documentElement).getPropertyValue("--message-target").trim(),
    ).toBe("#3b82f6");
    // 点滅の間もメンションの強調はそのまま残り、フェードアウトのあとはメンションだけになる。
    expect(await opacityAt(element, 120)).toBe(0);
    expect(row.className).toContain("bg-mention/[0.08]");
    expect(await opacityAt(element, 2500)).toBe(0);
    expect(row.className).toContain("bg-mention/[0.08]");
  });

  it("does not blink under reduced motion, but still stays lit for 2s and fades out in 0.5s", async () => {
    await cdp().send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    renderRow(buildItem(), false, { highlightRun: 1 });
    const element = overlay()!;
    await waitFor(() => expect(element.getAnimations()).toHaveLength(1));
    // サイト全体の「ほぼ 0 秒」の設定に負けず、2.5 秒を保つ。
    expect(getComputedStyle(element).animationName).toBe("message-target-steady");
    expect(element.getAnimations()[0]!.effect!.getTiming().duration).toBe(MESSAGE_TARGET_FLASH_MS);
    for (const ms of [40, 120, 450, 1000, 1990]) expect(await opacityAt(element, ms)).toBe(1);
    const fading = await opacityAt(element, 2250);
    expect(fading).toBeGreaterThan(0.3);
    expect(fading).toBeLessThan(0.7);
    expect(await opacityAt(element, 2500)).toBe(0);
  });
});

describe("more menu order", () => {
  async function menuLabels() {
    screen.getByRole("button", { name: "その他の操作" }).focus();
    await userEvent.keyboard("{Enter}");
    await screen.findByRole("menu");
    return screen.getAllByRole("menuitem").map((menuItem) => menuItem.textContent);
  }

  it("lists reaction, thread, edit, copy, link, App and delete in that order", async () => {
    renderRow(buildItem({ channel_id: "channel-1" }), true, {
      canReact: true,
      canDelete: true,
      onOpenThread: () => {},
    });
    expect(await menuLabels()).toEqual([...MENU_LABELS]);
  });

  /** 操作シートの項目名を、画面上の並びのまま取る（最近使った絵文字と閉じるボタンは除く）。 */
  async function sheetLabels() {
    tapTouch(screen.getByText("hello"));
    const sheet = await screen.findByRole("dialog", { name: "メッセージを操作" });
    const known = new Set<string>(MENU_LABELS);
    return within(sheet)
      .getAllByRole("button")
      .map((button) => button.textContent?.trim() ?? "")
      .filter((label) => known.has(label));
  }

  it("lists the same items in the same order in the touch action sheet", async () => {
    renderRow(buildItem({ channel_id: "channel-1" }), true, {
      canReact: true,
      canDelete: true,
      onOpenThread: () => {},
    });
    expect(await sheetLabels()).toEqual([...MENU_LABELS]);
  });

  it("keeps the touch action sheet order when items the viewer cannot use are left out", async () => {
    renderRow(buildItem({ channel_id: "channel-1" }));
    expect(await sheetLabels()).toEqual([
      "原文をコピー",
      "メッセージリンクをコピー",
      "Appでメッセージを操作",
    ]);
  });

  it("keeps the order when items the viewer cannot use are left out", async () => {
    renderRow(buildItem({ channel_id: "channel-1" }));
    expect(await menuLabels()).toEqual([
      "リアクションを追加",
      "原文をコピー",
      "メッセージリンクをコピー",
      "Appでメッセージを操作",
    ]);
  });
});

it.each([null, "thread-root"])(
  "places an edited marker after the final inline link (parent=%s)",
  async (parent_id) => {
    renderRow(
      buildItem({
        content: "Updated [link](https://example.com)",
        parent_id,
        updated_at: "2026-01-02 00:10:00.000",
      }),
    );
    const marker = screen.getByRole("img", { name: "編集済み" });
    const link = screen.getByRole("link", { name: "link" });
    expect(marker.getBoundingClientRect().left).toBeGreaterThanOrEqual(
      link.getBoundingClientRect().right,
    );
    expect(
      Math.abs(marker.getBoundingClientRect().top - link.getBoundingClientRect().top),
    ).toBeLessThan(10);
    await userEvent.hover(marker);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip.textContent).toContain("編集済み");
    expect(tooltip.querySelector("time")).toHaveAttribute("datetime", "2026-01-02T00:10:00.000Z");
  },
);

it("shows the last edit time when the marker receives keyboard focus", async () => {
  renderRow(
    buildItem({
      content: "Updated [link](https://example.com)",
      updated_at: "2026-01-02 00:10:00.000",
    }),
  );
  screen.getByRole("link", { name: "link" }).focus();
  await userEvent.keyboard("{Tab}");
  expect(screen.getByRole("img", { name: "編集済み" })).toHaveFocus();
  expect((await screen.findByRole("tooltip")).textContent).toContain("編集済み");
});

describe("message forwarding UI in MessageRow", () => {
  it("places Forward below Open thread and above Edit message in desktop menu and touch sheet", async () => {
    const onForward = vi.fn();
    renderRow(buildItem({ channel_id: "channel-1" }), true, {
      canReact: true,
      canDelete: true,
      onOpenThread: () => {},
      onForward,
    });

    const expectedWithForward = [
      "リアクションを追加",
      "スレッドを開く",
      "メッセージを転送…",
      "メッセージを編集",
      "原文をコピー",
      "メッセージリンクをコピー",
      "Appでメッセージを操作",
      "削除",
    ];

    screen.getByRole("button", { name: "その他の操作" }).focus();
    await userEvent.keyboard("{Enter}");
    await screen.findByRole("menu");
    const menuItems = screen.getAllByRole("menuitem").map((el) => el.textContent);
    expect(menuItems).toEqual(expectedWithForward);

    await userEvent.click(screen.getByRole("menuitem", { name: "メッセージを転送…" }));
    expect(onForward).toHaveBeenCalledTimes(1);

    tapTouch(screen.getByText("hello"));
    const sheet = await screen.findByRole("dialog", { name: "メッセージを操作" });
    const known = new Set(expectedWithForward);
    const sheetButtons = within(sheet)
      .getAllByRole("button")
      .map((b) => b.textContent?.trim() ?? "")
      .filter((label) => known.has(label));
    expect(sheetButtons).toEqual(expectedWithForward);
  });

  it("allows saving empty text while editing a message with forwarded_message_ids", async () => {
    const onSaveEdit = vi.fn();
    renderRow(buildItem({ content: "", forwarded_message_ids: ["fwd-1"] }), true, {
      isEditing: true,
      editingText: "",
      onSaveEdit,
    });

    const saveBtn = screen.getByRole("button", { name: "保存" });
    expect(saveBtn).toBeEnabled();
    await userEvent.click(saveBtn);
    expect(onSaveEdit).toHaveBeenCalledTimes(1);
  });
});
