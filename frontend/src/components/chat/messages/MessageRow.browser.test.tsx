import "../../../styles.css";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { cdp, page } from "vite-plus/test/browser/context";

import { LocaleProvider } from "../../i18n/LocaleProvider";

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
  useUnknownEmojiReporter: () => () => {},
}));
import { MessageRow, type MessageRowProps } from "./MessageRow";
import { MESSAGE_TARGET_FLASH_MS } from "./messageTarget";
import { enableAnimations } from "../../../test/browser-setup";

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

afterEach(async () => {
  if (!touchEmulated) return;
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
  touchEmulated = false;
});

function renderRow(item: MessageItem, isOwn = false, props: Partial<MessageRowProps> = {}) {
  const element = (overrides: Partial<MessageRowProps>) => (
    <LocaleProvider>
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
    </LocaleProvider>
  );
  const result = render(element(props));
  return {
    ...result,
    update: (next: Partial<MessageRowProps>) => result.rerender(element({ ...props, ...next })),
  };
}

describe("MessageRow", () => {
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

  it("keeps a grouped timestamp in the avatar column, shown only on hover or focus", async () => {
    // 今日ではない連投の続きでも、日時を常時は出さない。時刻だけをアバターの列に出す。
    const { container } = renderRow({
      ...buildItem({ created_at: "2025-01-02 09:04:00.000" }),
      isGroupStart: false,
    });
    const times = container.querySelectorAll("time");
    expect(times).toHaveLength(1);
    const time = times[0]!;
    expect(time.textContent).toMatch(/^\d{2}:\d{2}$/);
    expect(time).toHaveAttribute("title");
    expect(getComputedStyle(time).opacity).toBe("0");
    expect(time.closest("div.w-8")).not.toBeNull();
    screen.getByRole("button", { name: "その他の操作" }).focus();
    await waitFor(() => expect(getComputedStyle(time).opacity).toBe("1"));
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
      renderRow(buildItem({ channel_id, content: "secret body" }));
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
