import "../../../styles.css";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser/context";

import { useLocalCalendar } from "../../../hooks/useLocalDay";
import { LocaleProvider } from "../../i18n/LocaleProvider";
import type { FeedMessage } from "./messageFormat";
import { ThreadPane, type ThreadPaneProps } from "./ThreadPane";

function message(overrides: Partial<FeedMessage> = {}): FeedMessage {
  return {
    id: "root-1",
    user_id: "user-1",
    content: "root content",
    created_at: "2026-01-02 00:00:00.000",
    parent_id: null,
    user_name: "alice",
    display_name: "Alice",
    ...overrides,
  };
}

function noop() {}

function paneProps(overrides: Partial<ThreadPaneProps> = {}): ThreadPaneProps {
  return {
    root: message(),
    replies: [],
    isLoading: false,
    isError: false,
    currentUserId: "user-1",
    reactions: new Map(),
    kitchenCatalog: null,
    canReact: false,
    onReaction: noop,
    onPickReaction: noop,
    editingId: null,
    editingText: "",
    onEditingTextChange: noop,
    onStartEdit: noop,
    onCancelEdit: noop,
    onSaveEdit: noop,
    onRequestDelete: noop,
    onSendReply: async () => true,
    onClose: noop,
    ...overrides,
  };
}

it.each([390, 1280])("幅 %ipx で親と返信を一緒にスクロールできる", async (width) => {
  await page.viewport(width, 640);
  const onLoadOlder = vi.fn();
  const root = message({ content: "親メッセージ\n".repeat(30) });
  const replies = Array.from({ length: 24 }, (_, i) =>
    message({ id: String(i), parent_id: root.id, content: `返信 ${i}` }),
  );
  const pane = (items: FeedMessage[]) => (
    <LocaleProvider>
      <div style={{ display: "flex", height: 640 }}>
        <ThreadPane {...paneProps({ root, replies: items, onLoadOlder })} />
      </div>
    </LocaleProvider>
  );
  const view = render(pane([]));
  const scroll = view.container.querySelector<HTMLElement>("[data-scroll-restoration-id]")!;
  const parent = within(scroll).getByRole("listitem");
  expect(scroll.scrollTop).toBe(0);
  expect(parent.getBoundingClientRect().height).toBeGreaterThan(scroll.clientHeight);

  view.rerender(pane(replies));
  const top = scroll.getBoundingClientRect().top;
  expect(parent.getBoundingClientRect().bottom).toBeLessThanOrEqual(top);
  fireEvent.scroll(scroll);
  expect(onLoadOlder).not.toHaveBeenCalled();
  const firstReply = scroll.querySelector<HTMLElement>('[data-message-id="0"]')!;
  scroll.scrollTop += firstReply.getBoundingClientRect().top - top + 24;
  fireEvent.scroll(scroll);
  expect(onLoadOlder).toHaveBeenCalledOnce();
  const before = firstReply.getBoundingClientRect().top;
  const older = message({ id: "older", parent_id: root.id });
  view.rerender(pane([older, ...replies]));
  expect(firstReply.getBoundingClientRect().top).toBeCloseTo(before, 0);

  scroll.scrollTop = 0;
  fireEvent.scroll(scroll);
  expect(parent.getBoundingClientRect().top).toBeGreaterThanOrEqual(top);
  view.rerender(pane([message({ id: "oldest", parent_id: root.id }), older, ...replies]));
  expect(scroll.scrollTop).toBe(0);
  scroll.scrollTop = scroll.scrollHeight;
  expect(parent.getBoundingClientRect().bottom).toBeLessThanOrEqual(top);
  expect(within(scroll).getByText("返信 23").getBoundingClientRect().bottom).toBeLessThanOrEqual(
    scroll.getBoundingClientRect().bottom,
  );
});

it.each(["返信リンク", "末尾"])(
  "%sから上にスクロールすると古い返信を一度だけ読み込み、親の末尾が見えていても返信の位置を保つ",
  async (start) => {
    await page.viewport(1280, 640);
    const root = message({ content: "親メッセージ\n".repeat(8) });
    const replies = Array.from({ length: 80 }, (_, i) =>
      message({ id: String(i), parent_id: root.id, content: `返信 ${i}` }),
    );
    const onLoadOlder = vi.fn();
    const targetMessageId = start === "返信リンク" ? "40" : undefined;
    const pane = (items: FeedMessage[]) => (
      <LocaleProvider>
        <div style={{ display: "flex", height: 640 }}>
          <ThreadPane {...paneProps({ root, replies: items, targetMessageId, onLoadOlder })} />
        </div>
      </LocaleProvider>
    );
    const view = render(pane(replies.slice(40)));
    const scroll = view.container.querySelector<HTMLElement>("[data-scroll-restoration-id]")!;
    const first = scroll.querySelector<HTMLElement>('[data-message-id="40"]')!;
    const offset = () => first.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
    // リンク先への位置合わせが終わるまで待つ。
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    fireEvent.scroll(scroll);
    if (targetMessageId) expect(Math.abs(offset())).toBeLessThanOrEqual(1);
    else expect(offset()).toBeLessThan(-48);
    expect(onLoadOlder).not.toHaveBeenCalled();

    scroll.scrollTop += offset() - 8;
    fireEvent.scroll(scroll);
    scroll.scrollTop -= 4;
    fireEvent.scroll(scroll);
    expect(onLoadOlder).toHaveBeenCalledOnce();
    const before = offset();
    expect(before).toBeGreaterThan(0);
    view.rerender(pane(replies));
    expect(Math.abs(offset() - before)).toBeLessThanOrEqual(0.5);
    fireEvent.scroll(scroll);
    expect(onLoadOlder).toHaveBeenCalledOnce();
  },
);

it.each(["bottom", "middle", "top", "top-near-bottom", "exact-fit", "middle-with-older"])(
  "preserves the %s scroll position when replies grow at midnight",
  async (position) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const now = new Date(2026, 9, 19, 23, 59, 59);
    vi.setSystemTime(now);
    try {
      const replies = Array.from({ length: 20 }, (_, i) =>
        message({ id: String(i), created_at: now.toISOString(), content: "reply " + i }),
      );
      const withOlder = [
        message({ id: "older", created_at: new Date(now.getTime() - 3600000).toISOString() }),
        ...replies,
      ];
      function CalendarPane({ newReply = false }: { newReply?: boolean }) {
        const { midnight } = useLocalCalendar();
        const afterMidnight = midnight > now.getTime();
        const loaded = position === "middle-with-older" && afterMidnight;
        // 連投の続きの日時は常時出さないので、日付の変わり目で行が伸びる代わりに本文を長くする。
        const grown = afterMidnight
          ? replies.map((reply) => ({ ...reply, content: `${reply.content}\n\nmore\nlines` }))
          : replies;
        const history = loaded ? [withOlder[0]!, ...grown] : grown;
        const updated = newReply
          ? [...history, message({ id: "new", created_at: new Date().toISOString() })]
          : history;
        return <ThreadPane {...paneProps({ replies: updated })} />;
      }
      const view = render(
        <LocaleProvider>
          <CalendarPane />
        </LocaleProvider>,
      );
      const scroll = view.container.querySelector<HTMLElement>("[data-scroll-restoration-id]")!;
      scroll.style.cssText = "height: 180px; flex: none; overflow-anchor: none";
      const height = scroll.scrollHeight;
      expect(height).toBeGreaterThan(scroll.clientHeight);
      if (position === "top-near-bottom" || position === "exact-fit") {
        scroll.style.height = height - (position === "top-near-bottom" ? 30 : 0) + "px";
        expect(scroll.scrollHeight - scroll.clientHeight).toBe(
          position === "top-near-bottom" ? 30 : 0,
        );
      }
      scroll.scrollTop = position === "bottom" ? height : 0;
      const middle = scroll.querySelector<HTMLElement>('[data-message-id="8"]')!;
      const offset = () => middle.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
      if (position.startsWith("middle")) scroll.scrollTop += offset() + 4;
      const before = offset();
      fireEvent.scroll(scroll);
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(scroll.scrollHeight).toBeGreaterThan(height);
      if (position === "middle-with-older")
        expect(scroll.querySelector('[data-message-id="older"]')).toBeInTheDocument();
      function expectReadingPosition() {
        if (position.startsWith("middle"))
          expect(Math.abs(offset() - before)).toBeLessThanOrEqual(0.5);
        else if (position === "bottom" || position === "exact-fit")
          expect(scroll.scrollTop).toBe(scroll.scrollHeight - scroll.clientHeight);
        else expect(scroll.scrollTop).toBe(0);
      }
      expectReadingPosition();
      view.rerender(
        <LocaleProvider>
          <CalendarPane newReply />
        </LocaleProvider>,
      );
      expect(scroll.querySelector('[data-message-id="new"]')).toBeInTheDocument();
      expectReadingPosition();
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  },
);

it("keeps bottom-follow off when a calendar change shrinks the remaining distance", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const today = new Date(2026, 9, 19, 12);
  vi.setSystemTime(today);
  try {
    const replies = Array.from({ length: 20 }, (_, i) =>
      message({ id: String(i), created_at: today.toISOString() }),
    );
    // 日付の変わり目で行が伸びる状況は、本文の長さで再現する（連投の続きの日時は常時出さない）。
    function CalendarPane({ items }: { items: FeedMessage[] }) {
      const { midnight } = useLocalCalendar();
      const grown =
        midnight > today.getTime()
          ? items.map((item) => ({ ...item, content: `${item.content}\n\nmore\nlines` }))
          : items;
      return <ThreadPane {...paneProps({ replies: grown })} />;
    }
    const pane = (items: FeedMessage[]) => (
      <LocaleProvider>
        <CalendarPane items={items} />
      </LocaleProvider>
    );
    const view = render(pane(replies));
    const scroll = view.container.querySelector<HTMLElement>("[data-scroll-restoration-id]")!;
    scroll.style.cssText = "height: 180px; flex: none; overflow-anchor: none";
    scroll.style.height = scroll.scrollHeight - 30 + "px";
    const changeDate = (date: Date) =>
      act(() => {
        vi.setSystemTime(date);
        window.dispatchEvent(new Event("focus"));
      });
    changeDate(new Date(2026, 9, 20, 12));
    scroll.scrollTop = 0;
    fireEvent.scroll(scroll);
    expect(scroll.scrollHeight - scroll.clientHeight).toBeGreaterThan(48);
    changeDate(today);
    expect(scroll.scrollHeight - scroll.clientHeight).toBe(30);
    fireEvent.scroll(scroll);
    const updated = [...replies, message({ id: "new", created_at: today.toISOString() })];
    view.rerender(pane(updated));
    expect(scroll.scrollTop).toBe(0);
    scroll.scrollTop = scroll.scrollHeight;
    fireEvent.scroll(scroll);
    view.rerender(pane([...updated, message({ id: "next", created_at: today.toISOString() })]));
    expect(scroll.scrollTop).toBe(scroll.scrollHeight - scroll.clientHeight);
    view.unmount();
  } finally {
    vi.useRealTimers();
  }
});

/** 呼び出し元のボタンを残したまま ThreadPane を開閉する。 */
function Harness({ onClose }: { onClose?: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <LocaleProvider>
      <button onClick={() => setOpen(true)}>スレッドを開く</button>
      {open ? (
        <ThreadPane
          {...paneProps({
            onClose: () => {
              onClose?.();
              setOpen(false);
            },
          })}
        />
      ) : null}
    </LocaleProvider>
  );
}

describe("ThreadPane のダイアログ挙動", () => {
  it("狭幅ではダイアログとして開き、Escape で閉じて呼び出し元へフォーカスを戻す", async () => {
    await page.viewport(390, 844);
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);

    const trigger = screen.getByRole("button", { name: "スレッドを開く" });
    await userEvent.click(trigger);

    const dialog = await screen.findByRole("dialog", { name: "スレッド" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    // 開いた直後のフォーカスはペイン内（Base UI の初期フォーカス）にある。
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));

    // Tab を繰り返しても呼び出し元（背後）へフォーカスが戻らない（フォーカストラップ）。
    for (let index = 0; index < 12; index += 1) {
      await userEvent.tab();
      expect(trigger).not.toHaveFocus();
    }

    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onClose).toHaveBeenCalledOnce();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("閉じるボタンでも呼び出し元へフォーカスを戻す", async () => {
    await page.viewport(390, 844);
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);

    const trigger = screen.getByRole("button", { name: "スレッドを開く" });
    await userEvent.click(trigger);
    await screen.findByRole("dialog", { name: "スレッド" });

    await userEvent.click(screen.getByRole("button", { name: "スレッドを閉じる" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onClose).toHaveBeenCalledOnce();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("keeps the in-progress reply when the viewport crosses the dialog breakpoint", async () => {
    await page.viewport(390, 844);
    render(<Harness />);
    await userEvent.click(screen.getByRole("button", { name: "スレッドを開く" }));
    const input = await screen.findByRole("textbox", { name: "返信を送信" });
    await userEvent.type(input, "下書きの途中");

    // 縦 → 横 → 縦で 640px をまたいでも、同じ要素ツリーなので下書きが残る。
    await page.viewport(844, 390);
    await waitFor(() =>
      expect(screen.getByRole("complementary", { name: "スレッド" })).toBeVisible(),
    );
    expect(screen.getByRole("textbox", { name: "返信を送信" })).toHaveValue("下書きの途中");

    await page.viewport(390, 844);
    await waitFor(() => expect(screen.getByRole("dialog", { name: "スレッド" })).toBeVisible());
    expect(screen.getByRole("textbox", { name: "返信を送信" })).toHaveValue("下書きの途中");
  });

  it("moves focus back into the dialog when switching from wide to narrow again", async () => {
    await page.viewport(390, 844);
    render(<Harness />);
    const trigger = screen.getByRole("button", { name: "スレッドを開く" });
    await userEvent.click(trigger);
    const dialog = await screen.findByRole("dialog", { name: "スレッド" });

    // 広幅にして背後のトリガーへフォーカスを移してから、狭幅へ戻す。
    await page.viewport(1280, 900);
    await waitFor(() => expect(dialog).toHaveAttribute("role", "complementary"));
    trigger.focus();
    expect(dialog.contains(document.activeElement)).toBe(false);

    await page.viewport(390, 844);
    await waitFor(() => expect(dialog).toHaveAttribute("role", "dialog"));
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
  });

  it("moves focus to the participants button and announces when joining from the header", async () => {
    await page.viewport(1200, 800);
    function JoinHarness() {
      const [membership, setMembership] = useState<"none" | "joined">("none");
      return (
        <LocaleProvider>
          <ThreadPane
            {...paneProps({
              membership,
              participantCount: membership === "joined" ? 1 : 0,
              onJoinThread: () => setMembership("joined"),
            })}
          />
        </LocaleProvider>
      );
    }
    render(<JoinHarness />);
    // 既定で通常入力欄が最初から表示・有効になっている。
    expect(screen.getByRole("textbox", { name: "返信を送信" })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: "参加する" }));
    const participantsButton = await screen.findByRole("button", { name: "参加者 1人" });
    await waitFor(() => expect(participantsButton).toHaveFocus());
    expect(screen.getByText("スレッドに参加しました。")).toHaveAttribute("role", "status");
    expect(screen.queryByRole("button", { name: "参加する" })).toBeNull();
  });

  it("moves focus and announces when reopening and joining an archived thread from the header", async () => {
    await page.viewport(390, 844);
    function ReopenAndJoinHarness() {
      const [archived, setArchived] = useState(true);
      const [membership, setMembership] = useState<"none" | "joined">("none");
      return (
        <LocaleProvider>
          <ThreadPane
            {...paneProps({
              isArchived: archived,
              membership,
              participantCount: membership === "joined" ? 1 : 0,
              onReopenAndJoinThread: () => {
                setArchived(false);
                setMembership("joined");
              },
            })}
          />
        </LocaleProvider>
      );
    }
    render(<ReopenAndJoinHarness />);
    const dialog = await screen.findByRole("dialog", { name: "スレッド" });
    expect(within(dialog).getByRole("textbox", { name: "返信を送信" })).toBeEnabled();
    expect(within(dialog).getByText("送信すると再Openして参加します。")).toBeVisible();
    await userEvent.click(within(dialog).getByRole("button", { name: "再Openして参加" }));
    const participantsButton = await within(dialog).findByRole("button", { name: "参加者 1人" });
    await waitFor(() => expect(participantsButton).toHaveFocus());
    expect(within(dialog).getByText("スレッドを再Openして参加しました。")).toHaveAttribute(
      "role",
      "status",
    );
    expect(
      within(dialog).queryByRole("button", { name: /^(再Open|参加する|再Openして参加)$/ }),
    ).toBeNull();
    expect(within(dialog).queryByText(/送信すると再Open/)).toBeNull();
  });

  // 多くのテストを同時に流す、負荷の高い環境でも安定するよう、ダイアログの開閉・フォーカス復帰を待つ時間を長めにする（既定は1秒）。
  const SLOW = { timeout: 5000 };
  describe("メンバーのダイアログ", () => {
    const participants = [
      { id: "user-1", user_name: "alice", display_name: "Alice", avatar_url: null },
      { id: "user-2", user_name: "bob", display_name: null, avatar_url: null },
      { id: "user-3", user_name: "carol", display_name: "Carol", avatar_url: null },
    ];
    function MembersHarness({
      onClose,
      onLeaveThread,
      participantCount = 53,
    }: {
      onClose?: () => void;
      onLeaveThread?: () => void;
      /** 一覧に載る人数（3）より多いと、「ほか N人」の注記が出る。既定は 53。 */
      participantCount?: number;
    }) {
      return (
        <LocaleProvider>
          <ThreadPane
            {...paneProps({
              // スレ主（親メッセージの投稿者）は bob、自分は alice (`currentUserId` は user-1)。
              root: message({ user_id: "user-2", user_name: "bob", display_name: null }),
              replies: [message({ id: "reply-1", parent_id: "root-1", content: "a reply" })],
              membership: "joined",
              participantCount,
              participants,
              onLeaveThread: onLeaveThread ?? noop,
              onClose: onClose ?? noop,
            })}
          />
        </LocaleProvider>
      );
    }

    it("画面の中央に出るダイアログに、スレ主・あなたの印、検索窓、退出ボタンを出す", async () => {
      await page.viewport(1280, 900);
      const onClose = vi.fn();
      const onLeaveThread = vi.fn();
      render(<MembersHarness onClose={onClose} onLeaveThread={onLeaveThread} />);
      const toggle = screen.getByRole("button", { name: "参加者 53人" });
      const reply = screen.getByText("a reply");
      const before = reply.getBoundingClientRect().top;

      await userEvent.click(toggle);
      const dialog = await screen.findByRole("dialog", { name: /メンバー/ }, SLOW);
      // ほかのポップアウトと同じ、画面の中央のダイアログ。ペインの中身は動かない。
      const rect = dialog.getBoundingClientRect();
      expect(Math.abs(rect.left + rect.width / 2 - window.innerWidth / 2)).toBeLessThan(2);
      expect(Math.abs(rect.top + rect.height / 2 - window.innerHeight / 2)).toBeLessThan(2);
      expect(reply.getBoundingClientRect().top).toBe(before);

      // 並びは、スレ主 (bob) が先頭、残りは名前順。印は、スレ主と自分。
      const rows = within(within(dialog).getByRole("list", { name: "参加者 53人" })).getAllByRole(
        "listitem",
      );
      expect(rows.map((row) => row.textContent)).toEqual([
        expect.stringMatching(/^.*bob.*スレ主$/),
        expect.stringMatching(/^.*Alice.*あなた$/),
        expect.stringMatching(/Carol/),
      ]);
      expect(within(dialog).getByText("ほか 50人")).toBeTruthy();

      // 名前で絞り込む。
      const search = within(dialog).getByRole("searchbox", { name: "名前で検索" });
      await userEvent.type(search, "car");
      expect(
        within(within(dialog).getByRole("list"))
          .getAllByRole("listitem")
          .map((row) => row.textContent),
      ).toEqual([expect.stringMatching(/Carol/)]);
      await userEvent.clear(search);

      // 参加状態と退出。
      expect(within(dialog).getByText("参加中")).toBeTruthy();
      await userEvent.click(within(dialog).getByRole("button", { name: "退出する" }));
      expect(onLeaveThread).toHaveBeenCalledOnce();

      await userEvent.keyboard("{Escape}");
      await waitFor(
        () => expect(screen.queryByRole("dialog", { name: /メンバー/ })).toBeNull(),
        SLOW,
      );
      await waitFor(() => expect(toggle).toHaveFocus(), SLOW);
      expect(onClose).not.toHaveBeenCalled();
    });

    // ダイアログには、ライブリージョンが 2 つある。検索結果（一覧の下。DOM の順で先）と、参加状態（フッター）。
    const searchStatus = (dialog: HTMLElement) => within(dialog).getAllByRole("status")[0]!;

    it("アーカイブ済み・読み取り専用で操作用の ID が null でも、閲覧者の ID で自分に「あなた」の印を付ける", async () => {
      await page.viewport(1280, 900);
      for (const extra of [
        { isArchived: true },
        { readOnly: true },
        { readOnly: true, isMember: false, mentionUserId: null },
      ]) {
        const { unmount } = render(
          <LocaleProvider>
            <ThreadPane
              {...paneProps({
                root: message({ user_id: "user-2", user_name: "bob", display_name: null }),
                replies: [message({ id: "reply-1", parent_id: "root-1", content: "a reply" })],
                membership: "joined",
                participantCount: participants.length,
                participants,
                // MessagePane と同じく、操作を止めるために currentUserId は null にする。
                currentUserId: null,
                viewerId: "user-1",
                ...extra,
              })}
            />
          </LocaleProvider>,
        );
        await userEvent.click(
          screen.getByRole("button", { name: `参加者 ${participants.length}人` }),
        );
        const dialog = await screen.findByRole("dialog", { name: /メンバー/ }, SLOW);
        const rows = within(
          within(dialog).getByRole("list", { name: `参加者 ${participants.length}人` }),
        ).getAllByRole("listitem");
        expect(rows.map((row) => row.textContent)).toEqual([
          expect.stringMatching(/^.*bob.*スレ主$/),
          expect.stringMatching(/^.*Alice.*あなた$/),
          expect.stringMatching(/Carol/),
        ]);
        unmount();
      }
    });

    it("検索結果の 0 件は、常設のライブリージョン（role=status）で伝え、入力欄のフォーカスは動かさない", async () => {
      await page.viewport(1280, 900);
      render(<MembersHarness />);
      await userEvent.click(screen.getByRole("button", { name: "参加者 53人" }));
      const dialog = await screen.findByRole("dialog", { name: /メンバー/ }, SLOW);
      // ライブリージョンは、変化の前から DOM にある（あとから現れる要素は、読み上げられないことがある）。
      const status = searchStatus(dialog);
      expect(status.textContent).toMatch(/ほか 50人/);

      const search = within(dialog).getByRole("searchbox", { name: "名前で検索" });
      await userEvent.type(search, "zzz");
      // 同じ要素の中身が更新される。
      expect(searchStatus(dialog)).toBe(status);
      expect(status.textContent).toMatch(/該当するユーザーがいません。/);
      expect(status.textContent).toMatch(/読み込んだ先頭3人の中から絞り込んでいます/);
      expect(document.activeElement).toBe(search);

      // 一致が戻ると、0 件のメッセージは消える（ライブリージョン自体は残る）。
      await userEvent.clear(search);
      expect(searchStatus(dialog)).toBe(status);
      expect(status.textContent).not.toMatch(/該当するユーザーがいません。/);
    });

    it("全員を読み込めているスレッドでも、ライブリージョンは検索の前から DOM にあり、0 件になっても同じ要素のまま", async () => {
      await page.viewport(1280, 900);
      // 人数（3）が一覧の人数（3）と同じなので、「ほか N人」の注記はない。リージョンの中身は、最初は空。
      render(<MembersHarness participantCount={3} />);
      await userEvent.click(screen.getByRole("button", { name: "参加者 3人" }));
      const dialog = await screen.findByRole("dialog", { name: /メンバー/ }, SLOW);
      const status = searchStatus(dialog);
      expect(status.textContent).toBe("");
      expect(within(dialog).queryByText(/ほか/)).toBeNull();

      const search = within(dialog).getByRole("searchbox", { name: "名前で検索" });
      await userEvent.type(search, "zzz");
      // 0 件のメッセージは、同じ要素の中身として入る（あとから現れる要素ではない）。
      expect(searchStatus(dialog)).toBe(status);
      expect(status.textContent).toBe("該当するユーザーがいません。");
      expect(document.activeElement).toBe(search);

      await userEvent.clear(search);
      expect(searchStatus(dialog)).toBe(status);
      expect(status.textContent).toBe("");
    });

    it("狭幅でも中央のダイアログで、Escape でスレッドのペインを閉じずにダイアログだけを閉じる", async () => {
      await page.viewport(390, 844);
      const onClose = vi.fn();
      render(<MembersHarness onClose={onClose} />);
      await userEvent.click(screen.getByRole("button", { name: "参加者 53人" }));
      const dialog = await screen.findByRole("dialog", { name: /メンバー/ }, SLOW);
      const rect = dialog.getBoundingClientRect();
      expect(rect.left).toBeGreaterThanOrEqual(0);
      expect(rect.right).toBeLessThanOrEqual(window.innerWidth);
      expect(Math.abs(rect.left + rect.width / 2 - window.innerWidth / 2)).toBeLessThan(2);

      await userEvent.keyboard("{Escape}");
      await waitFor(
        () => expect(screen.queryByRole("dialog", { name: /メンバー/ })).toBeNull(),
        SLOW,
      );
      expect(screen.getByRole("dialog", { name: "スレッド" })).toBeVisible();
      expect(onClose).not.toHaveBeenCalled();
    });

    it("ダイアログを描画しなくなったら、開いた状態も解除する（狭幅のペインの Escape が戻り、あとで勝手に開かない）", async () => {
      await page.viewport(390, 844);
      const onClose = vi.fn();
      const view = (extra: Partial<ThreadPaneProps>) => (
        <LocaleProvider>
          <ThreadPane
            {...paneProps({ membership: "joined", onLeaveThread: noop, onClose, ...extra })}
          />
        </LocaleProvider>
      );
      // 人数が未取得で、参加状態だけがあるので、メンバーのボタンが出る
      const { rerender } = render(view({}));
      await userEvent.click(screen.getByRole("button", { name: "メンバー" }));
      await screen.findByRole("dialog", { name: /メンバー/ }, SLOW);

      // メンバーでなくなると、ボタンもダイアログも描画されない
      rerender(view({ isMember: false }));
      await waitFor(
        () => expect(screen.queryByRole("dialog", { name: /メンバー/ })).toBeNull(),
        SLOW,
      );
      expect(screen.queryByRole("button", { name: "メンバー" })).toBeNull();

      // ダイアログが開いたままの状態が残らないので、狭幅のペインの Escape が、ペインを閉じる
      const pane = screen.getByRole("dialog", { name: "スレッド" });
      pane.focus();
      await userEvent.keyboard("{Escape}");
      expect(onClose).toHaveBeenCalledOnce();

      // メンバーに戻っても、ダイアログは勝手に開かない
      rerender(view({}));
      expect(await screen.findByRole("button", { name: "メンバー" })).toBeTruthy();
      expect(screen.queryByRole("dialog", { name: /メンバー/ })).toBeNull();
    });

    it("未参加では参加ボタンを出し、アーカイブ済みは再Openして参加する（投稿権限がなければ出さない）", async () => {
      await page.viewport(1280, 900);
      const onJoinThread = vi.fn();
      const onReopenAndJoinThread = vi.fn();
      const view = (extra: Partial<ThreadPaneProps>) => (
        <LocaleProvider>
          <ThreadPane
            {...paneProps({
              membership: "none",
              participantCount: 3,
              participants,
              onJoinThread,
              onReopenAndJoinThread,
              ...extra,
            })}
          />
        </LocaleProvider>
      );
      const { rerender } = render(view({}));
      await userEvent.click(screen.getByRole("button", { name: "参加者 3人" }));
      let dialog = await screen.findByRole("dialog", { name: /メンバー/ }, SLOW);
      expect(within(dialog).getByText("未参加")).toBeTruthy();
      await userEvent.click(within(dialog).getByRole("button", { name: "参加する" }));
      expect(onJoinThread).toHaveBeenCalledOnce();
      await userEvent.keyboard("{Escape}");
      await waitFor(
        () => expect(screen.queryByRole("dialog", { name: /メンバー/ })).toBeNull(),
        SLOW,
      );

      rerender(view({ isArchived: true }));
      await userEvent.click(screen.getByRole("button", { name: "参加者 3人" }));
      dialog = await screen.findByRole("dialog", { name: /メンバー/ }, SLOW);
      await userEvent.click(within(dialog).getByRole("button", { name: "再Openして参加する" }));
      expect(onReopenAndJoinThread).toHaveBeenCalledOnce();
      await userEvent.keyboard("{Escape}");
      await waitFor(
        () => expect(screen.queryByRole("dialog", { name: /メンバー/ })).toBeNull(),
        SLOW,
      );

      rerender(
        view({
          isArchived: true,
          postingForbidden: true,
          composeDisabledReason: "このチャンネルは管理者のみ投稿できます。",
        }),
      );
      await userEvent.click(screen.getByRole("button", { name: "参加者 3人" }));
      dialog = await screen.findByRole("dialog", { name: /メンバー/ }, SLOW);
      expect(within(dialog).queryByRole("button", { name: /参加/ })).toBeNull();
      expect(within(dialog).getByText("未参加")).toBeTruthy();
    });

    it("メンバーでない人や読み取り専用では、参加・退出の操作と、その失敗の表示を出さない", async () => {
      await page.viewport(1280, 900);
      const view = (extra: Partial<ThreadPaneProps>) => (
        <LocaleProvider>
          <ThreadPane
            {...paneProps({
              membership: "none",
              participantCount: 3,
              participants,
              onJoinThread: noop,
              onLeaveThread: noop,
              // 参加状態の取得に失敗したときにも、エラーは立つ。
              membershipError: true,
              onMembershipRetry: noop,
              ...extra,
            })}
          />
        </LocaleProvider>
      );
      const { rerender } = render(view({ isMember: false }));
      for (const extra of [{ isMember: false }, { readOnly: true }]) {
        rerender(view(extra));
        await userEvent.click(screen.getByRole("button", { name: "参加者 3人" }));
        const dialog = await screen.findByRole("dialog", { name: /メンバー/ }, SLOW);
        expect(within(dialog).queryByRole("button", { name: /参加|退出/ })).toBeNull();
        expect(within(dialog).queryByText("未参加")).toBeNull();
        // ペイン側の表示と同じ条件で、失敗と再試行も出さない。
        expect(within(dialog).queryByRole("alert")).toBeNull();
        expect(within(dialog).queryByRole("button", { name: "再試行" })).toBeNull();
        await userEvent.keyboard("{Escape}");
        await waitFor(
          () => expect(screen.queryByRole("dialog", { name: /メンバー/ })).toBeNull(),
          SLOW,
        );
      }
    });
  });
});

describe("ThreadPane の削除された親", () => {
  it("非表示中 (isActive=false) は対象返信のスクロールと強調を消費せず、表示に戻ったときに実行する", async () => {
    await page.viewport(1280, 800);
    const replies = Array.from({ length: 35 }, (_, index) =>
      message({
        id: `reply-${index}`,
        parent_id: "root-1",
        content: `Thread reply ${index}`,
        created_at: `2026-01-01 00:${String(index).padStart(2, "0")}:00.000`,
      }),
    );
    const renderPane = (active: boolean) => (
      <LocaleProvider>
        <div hidden={!active} className={active ? "flex h-[320px] w-[400px]" : "hidden"}>
          <ThreadPane
            {...paneProps({
              root: message({ id: "root-1", content: "Root message" }),
              replies,
              targetMessageId: "reply-25",
              isActive: active,
            })}
          />
        </div>
      </LocaleProvider>
    );

    const view = render(renderPane(false));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(document.querySelector("[data-message-target-highlight]")).toBeNull();

    view.rerender(renderPane(true));
    await waitFor(() => {
      const scroll = document.querySelector<HTMLElement>(
        '[data-scroll-restoration-id="thread-scroll:root-1"]',
      );
      const row = document.querySelector<HTMLElement>('[data-message-id="reply-25"]');
      expect(scroll).not.toBeNull();
      expect(scroll!.scrollTop).toBeGreaterThan(0);
      expect(row).not.toBeNull();
      const scrollRect = scroll!.getBoundingClientRect();
      const rowRect = row!.getBoundingClientRect();
      expect(rowRect.bottom).toBeGreaterThan(scrollRect.top);
      expect(rowRect.top).toBeLessThan(scrollRect.bottom);
      expect(row?.querySelector("[data-message-target-highlight]")).not.toBeNull();
    });
    view.unmount();
  });
});
