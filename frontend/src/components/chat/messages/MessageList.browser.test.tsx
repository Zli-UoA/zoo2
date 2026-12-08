import "../../../styles.css";
import { useLayoutEffect } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { http, HttpResponse } from "msw";

import { DEFAULT_CONFIG } from "../../../lib/config";
import type { LinkPreviewData } from "../../../lib/summaly";
import { mockServer, startMockServer } from "../../../test/browser-setup";
import { LocaleProvider } from "../../i18n/LocaleProvider";
import { MessageDecryptionsProvider } from "../../../lib/e2ee/messageDecryption";
import { MessageList } from "./MessageList";
import type { FeedMessage } from "./messageFormat";

const config = { ...DEFAULT_CONFIG, summalyUrl: "https://scroll.example/summaly" };
const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("../../../lib/summaly", () => ({ createSummalyClient: () => api }));
vi.mock("../../../lib/electric/collections-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/electric/collections-context")>()),
  useOptionalCollections: () => ({ config }),
}));

afterEach(() => api.get.mockReset());

it("shows a loading indicator without shifting messages while older messages are fetched", () => {
  const noop = () => {};
  const messages = [
    {
      id: "1",
      user_id: "other",
      display_name: "Alice",
      parent_id: null,
      created_at: "2026-01-02 00:00:00.000",
      content: "Message 1",
    },
  ];
  const pane = (isLoadingOlder: boolean) => (
    <LocaleProvider>
      <div className="flex h-[400px] w-[360px] flex-col">
        <MessageList
          messages={messages}
          isLoading={false}
          isError={false}
          isLoadingOlder={isLoadingOlder}
          currentUserId="me"
          editingId={null}
          editingText=""
          onEditingTextChange={noop}
          onStartEdit={noop}
          onCancelEdit={noop}
          onSaveEdit={noop}
          onRequestDelete={noop}
          reactions={new Map()}
          kitchenCatalog={null}
          canReact={false}
          onReaction={noop}
          onPickReaction={noop}
          onOpenThread={noop}
        />
      </div>
    </LocaleProvider>
  );
  const { rerender } = render(pane(true));
  expect(screen.getByTestId("loading-older-status")).toHaveTextContent(
    "古いメッセージを読み込み中…",
  );
  const before = screen
    .getByText("Message 1")
    .closest<HTMLElement>("[data-message-id]")!
    .getBoundingClientRect().top;

  // スピナーを消しても行の位置は変わらない (フローに高さを持たせない)。
  rerender(pane(false));
  expect(screen.getByTestId("loading-older-status")).toBeEmptyDOMElement();
  expect(
    screen.getByText("Message 1").closest<HTMLElement>("[data-message-id]")!.getBoundingClientRect()
      .top,
  ).toBe(before);
});

const nextFrame = () =>
  new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );

it.each(["bottom", "returned", "visible", "above"] as const)(
  "preserves card geometry and reading position while URL metadata and images load (%s)",
  async (position) => {
    await startMockServer();
    let resolveMetadata!: (data: LinkPreviewData) => void;
    const metadata = new Promise<LinkPreviewData>((resolve) => {
      resolveMetadata = resolve;
    });
    let resolveImage!: () => void;
    const image = new Promise<void>((resolve) => {
      resolveImage = resolve;
    });
    api.get.mockReturnValue(metadata);
    mockServer.use(
      http.get("*/summaly-endpoint", () => HttpResponse.text(config.summalyUrl)),
      http.get("*/media-proxy-endpoint", () => HttpResponse.text("https://scroll.example/media")),
      http.get("https://scroll.example/media", async () => {
        await image;
        return HttpResponse.text(
          '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630"/>',
          { headers: { "Content-Type": "image/svg+xml" } },
        );
      }),
    );
    const followsBottom = position === "bottom" || position === "returned";
    const previewIndex = followsBottom ? 19 : 1;
    const noop = () => {};
    render(
      <LocaleProvider>
        <div className="flex h-[400px] w-[360px] flex-col">
          <MessageList
            messages={Array.from({ length: 20 }, (_, index) => ({
              id: String(index),
              user_id: "other",
              display_name: "Alice",
              parent_id: null,
              created_at: "2026-01-02 00:00:00.000",
              content:
                index === previewIndex
                  ? `https://example.com/scroll-${position}`
                  : `Message ${index}\nLine one\nLine two\nLine three`,
            }))}
            isLoading={false}
            isError={false}
            currentUserId="me"
            editingId={null}
            editingText=""
            onEditingTextChange={noop}
            onStartEdit={noop}
            onCancelEdit={noop}
            onSaveEdit={noop}
            onRequestDelete={noop}
            reactions={new Map()}
            kitchenCatalog={null}
            canReact={false}
            onReaction={noop}
            onPickReaction={noop}
            onOpenThread={noop}
          />
        </div>
      </LocaleProvider>,
    );
    const scroller = screen.getByTestId("message-scroll");
    const distanceFromBottom = () =>
      scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
    await waitFor(() => expect(distanceFromBottom()).toBeLessThanOrEqual(1));
    await nextFrame();
    if (position === "returned") {
      scroller.scrollTop = 0;
      fireEvent.scroll(scroller);
      await nextFrame();
      scroller.scrollTop = scroller.scrollHeight;
      fireEvent.scroll(scroller);
      await nextFrame();
    } else if (!followsBottom) {
      scroller.scrollTop = 0;
      fireEvent.scroll(scroller);
      await nextFrame();
      const row = scroller.querySelector<HTMLElement>('[data-message-id="1"]')!;
      const bounds = row.getBoundingClientRect();
      scroller.scrollTop =
        scroller.scrollTop +
        (position === "above" ? bounds.bottom + 10 : bounds.top + 10) -
        scroller.getBoundingClientRect().top;
      fireEvent.scroll(scroller);
      await nextFrame();
    }
    const anchor = scroller.querySelector<HTMLElement>(
      `[data-message-id="${position === "above" ? 2 : previewIndex}"]`,
    )!;
    const before = anchor.getBoundingClientRect().top;
    const pendingCard = await screen.findByRole("link", {
      name: `https://example.com/scroll-${position} example.com`,
    });
    const initialCard = pendingCard.getBoundingClientRect();
    const expectPosition = async () => {
      await nextFrame();
      await waitFor(() => {
        if (followsBottom) expect(distanceFromBottom()).toBeLessThanOrEqual(1);
        else expect(Math.abs(anchor.getBoundingClientRect().top - before)).toBeLessThanOrEqual(1);
      });
    };
    await act(async () => {
      resolveMetadata({
        title: "Delayed URL card",
        description: "The card keeps its reserved size while metadata and a landscape image load.",
        image: "https://example.com/scroll.png",
      });
    });
    const card = await screen.findByRole("link", { name: /Delayed URL card/ });
    expect(card.getBoundingClientRect().height).toBe(initialCard.height);
    expect(card.getBoundingClientRect().width).toBe(initialCard.width);
    await expectPosition();
    resolveImage();
    await waitFor(() => expect(card.querySelector("img")?.naturalWidth).toBe(1200));
    expect(card.getBoundingClientRect().height).toBe(initialCard.height);
    expect(card.getBoundingClientRect().width).toBe(initialCard.width);
    await expectPosition();
    expect(screen.queryByRole("button", { name: "新着メッセージ" })).toBeNull();
  },
);

it("keeps an initial unread boundary without marking later messages read when the cursor arrives first", async () => {
  await startMockServer();
  const writes: unknown[] = [];
  const cursor = {
    channel_id: "initial-unread",
    last_read_at: "2026-01-02T00:00:09Z",
    has_unread: true,
  };
  mockServer.use(
    http.get("*/api/channels/initial-unread/read-state", () => HttpResponse.json(cursor)),
    http.post("*/api/channels/initial-unread/read-state", async ({ request }) => {
      writes.push(await request.json());
      return HttpResponse.json({
        data: { ...cursor, last_read_at: "2026-01-02T00:00:39Z" },
        txid: "1",
      });
    }),
  );
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const noop = () => {};
  const list = (messages: FeedMessage[]) => (
    <LocaleProvider>
      <div className="flex h-[400px] w-[360px] flex-col">
        <MessageList
          channelId="initial-unread"
          messages={messages}
          isLoading={false}
          isError={false}
          currentUserId="me"
          editingId={null}
          editingText=""
          onEditingTextChange={noop}
          onStartEdit={noop}
          onCancelEdit={noop}
          onSaveEdit={noop}
          onRequestDelete={noop}
          reactions={new Map()}
          kitchenCatalog={null}
          canReact={false}
          onReaction={noop}
          onPickReaction={noop}
          onOpenThread={noop}
        />
      </div>
    </LocaleProvider>
  );
  function Arrival({ messages }: { messages: FeedMessage[] }) {
    useLayoutEffect(() => {
      // A browser scroll event can arrive after this commit, before the queued
      // unread-position frame. Keep that ordering deterministic without setting scrollTop.
      if (messages.length) fireEvent.scroll(screen.getByTestId("message-scroll"));
    }, [messages]);
    return list(messages);
  }
  try {
    const view = render(<Arrival messages={[]} />);
    // The empty state appears only after the real read-state request has settled.
    await screen.findByText("まだメッセージがありません");
    view.rerender(
      <Arrival
        messages={Array.from({ length: 40 }, (_, index) => ({
          id: String(index),
          user_id: "other",
          display_name: "Alice",
          parent_id: null,
          created_at: `2026-01-02T00:00:${String(index).padStart(2, "0")}Z`,
          content: `Message ${index}`,
        }))}
      />,
    );
    const boundary = await screen.findByRole("separator", { name: "新着メッセージ" });
    const scroller = screen.getByTestId("message-scroll");
    await waitFor(() => {
      const viewport = scroller.getBoundingClientRect();
      const marker = boundary.getBoundingClientRect();
      expect(marker.top).toBeGreaterThanOrEqual(viewport.top - 1);
      expect(marker.bottom).toBeLessThanOrEqual(viewport.bottom + 1);
      expect(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop).toBeGreaterThan(
        48,
      );
    });
    await nextFrame();
    expect(writes).toEqual([]);
  } finally {
    focus.mockRestore();
    visibility.mockRestore();
  }
});

it("does not send a read update while cached rows await the initial network sync", async () => {
  await startMockServer();
  const writes: unknown[] = [];
  const cursor = {
    channel_id: "cached-sync",
    last_read_at: "2026-01-02T00:00:01Z",
    has_unread: false,
  };
  mockServer.use(
    http.get("*/api/channels/cached-sync/read-state", () => HttpResponse.json(cursor)),
    http.post("*/api/channels/cached-sync/read-state", async ({ request }) => {
      writes.push(await request.json());
      return HttpResponse.json({
        data: { ...cursor, last_read_at: "2026-01-02T00:00:30Z" },
        txid: "1",
      });
    }),
  );
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const noop = () => {};
  const messages: FeedMessage[] = ["1", "2"].map((id) => ({
    id,
    // 2 は自分の投稿なので未読区切りが入らず、既読更新だけを検証できる。
    user_id: id === "2" ? "me" : "other",
    display_name: "Alice",
    parent_id: null,
    created_at: `2026-01-02 00:00:0${id}.000`,
    content: `Message ${id}`,
  }));
  const list = (isInitialSyncLoading: boolean) => (
    <LocaleProvider>
      <div className="flex h-[400px] w-[360px] flex-col">
        <MessageList
          channelId="cached-sync"
          messages={messages}
          isLoading={false}
          isInitialSyncLoading={isInitialSyncLoading}
          isError={false}
          currentUserId="me"
          editingId={null}
          editingText=""
          onEditingTextChange={noop}
          onStartEdit={noop}
          onCancelEdit={noop}
          onSaveEdit={noop}
          onRequestDelete={noop}
          reactions={new Map()}
          kitchenCatalog={null}
          canReact={false}
          onReaction={noop}
          onPickReaction={noop}
          onOpenThread={noop}
        />
      </div>
    </LocaleProvider>
  );
  try {
    const view = render(list(true));
    await screen.findByText("Message 2");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(writes).toEqual([]);

    view.rerender(list(false));
    fireEvent.scroll(screen.getByTestId("message-scroll"));
    await waitFor(() => expect(writes).toHaveLength(1));
  } finally {
    focus.mockRestore();
    visibility.mockRestore();
  }
});

it("shows the boundary to encrypted messages and warns only about plaintext rows after them (#367)", async () => {
  const noop = () => {};
  const ciphertext = {
    algorithm: "m.megolm.v1.aes-sha2",
    sender_key: "sender",
    device_id: "device",
    session_id: "session",
    ciphertext: "AA",
  } as const;
  const base = {
    user_id: "other",
    display_name: "Alice",
    parent_id: null,
    created_at: "2026-01-02 00:00:00.000",
  };
  const messages: FeedMessage[] = [
    { ...base, id: "before-1", content: "平文のメッセージ 1" },
    { ...base, id: "before-2", content: "平文のメッセージ 2" },
    { ...base, id: "after-1", content: "", ciphertext, epoch: "1" },
    // 暗号化したメッセージより後ろの、暗号文も epoch もない行（正しいサーバーは作れない）。
    { ...base, id: "injected", content: "紛れ込んだ平文" },
  ];
  const list = (encrypted: boolean) => (
    <LocaleProvider>
      <MessageDecryptionsProvider
        decryptions={
          new Map([
            [
              "after-1",
              {
                status: "decrypted",
                body: "暗号化したメッセージ",
                kind: "message",
                mentions: { user_ids: [], channel: false, here: false },
                sender: "verified",
              },
            ],
          ])
        }
        mentionUserNames={new Map()}
        encrypted={encrypted}
      >
        <div className="flex h-[600px] w-[480px] flex-col">
          <MessageList
            messages={messages}
            isLoading={false}
            isError={false}
            currentUserId="me"
            editingId={null}
            editingText=""
            onEditingTextChange={noop}
            onStartEdit={noop}
            onCancelEdit={noop}
            onSaveEdit={noop}
            onRequestDelete={noop}
            reactions={new Map()}
            kitchenCatalog={null}
            canReact={false}
            onReaction={noop}
            onPickReaction={noop}
            onOpenThread={noop}
          />
        </div>
      </MessageDecryptionsProvider>
    </LocaleProvider>
  );

  const { rerender } = render(list(true));
  expect(await screen.findByText("平文のメッセージ 1")).toBeVisible();
  expect(screen.getByText("暗号化したメッセージ")).toBeVisible();
  expect(screen.getByText("紛れ込んだ平文")).toBeVisible();
  // 切り替える前のメッセージには印を付けず、後ろに紛れ込んだ行だけに警告を付ける。
  expect(screen.getAllByText("暗号化されていません")).toHaveLength(1);
  expect(
    within(
      screen.getByText("紛れ込んだ平文").closest('[role="listitem"]') as HTMLElement,
    ).getByText("暗号化されていません"),
  ).toBeVisible();
  // 区切りは、最初の暗号化したメッセージの前に 1 つだけ出す。
  expect(screen.getAllByRole("separator", { name: "ここから暗号化されています" })).toHaveLength(1);

  // 平文のチャンネルでは、印も区切りも出さない。
  rerender(list(false));
  await waitFor(() => expect(screen.queryByText("暗号化されていません")).toBeNull());
  expect(screen.queryByRole("separator", { name: "ここから暗号化されています" })).toBeNull();
});

it("does not trigger auto loadOlder while hidden behind the notes tab", async () => {
  const noop = () => {};
  const messages: FeedMessage[] = Array.from({ length: 30 }, (_, index) => ({
    id: `m-${index}`,
    user_id: "other",
    display_name: "Alice",
    parent_id: null,
    created_at: `2026-01-02 00:${String(index).padStart(2, "0")}:00.000`,
    content: `Hidden chat message ${index}`,
  }));
  const loadOlder = vi.fn();
  const renderList = (active: boolean) => (
    <LocaleProvider>
      <div hidden={!active} className={active ? "flex h-[320px] w-[360px] flex-col" : "hidden"}>
        <MessageList
          channelId="ch-hidden-load-older"
          messages={messages}
          isLoading={false}
          isError={false}
          hasOlder
          onLoadOlder={() => loadOlder()}
          isActive={active}
          currentUserId="me"
          editingId={null}
          editingText=""
          onEditingTextChange={noop}
          onStartEdit={noop}
          onCancelEdit={noop}
          onSaveEdit={noop}
          onRequestDelete={noop}
          reactions={new Map()}
          kitchenCatalog={null}
          canReact={false}
          onReaction={noop}
          onPickReaction={noop}
          onOpenThread={noop}
        />
      </div>
    </LocaleProvider>
  );

  const view = render(renderList(true));
  await screen.findByText("Hidden chat message 29");
  loadOlder.mockClear();

  // Switch to Notes (display:none) and re-render several times with fresh onLoadOlder closures
  view.rerender(renderList(false));
  view.rerender(renderList(false));
  await new Promise((resolve) => setTimeout(resolve, 50));

  expect(loadOlder).not.toHaveBeenCalled();
  view.unmount();
});

it("defers targetMessageId scroll and flash until an initially hidden MessageList becomes active", async () => {
  const noop = () => {};
  const messages: FeedMessage[] = Array.from({ length: 40 }, (_, index) => ({
    id: `t-${index}`,
    user_id: "other",
    display_name: "Alice",
    parent_id: null,
    created_at: `2026-01-02 00:${String(index).padStart(2, "0")}:00.000`,
    content: `Targetable message ${index}`,
  }));
  const renderList = (active: boolean) => (
    <LocaleProvider>
      <div hidden={!active} className={active ? "flex h-[240px] w-[360px] flex-col" : "hidden"}>
        <MessageList
          channelId="ch-hidden-target"
          targetMessageId="t-25"
          messages={messages}
          isLoading={false}
          isError={false}
          isActive={active}
          currentUserId="me"
          editingId={null}
          editingText=""
          onEditingTextChange={noop}
          onStartEdit={noop}
          onCancelEdit={noop}
          onSaveEdit={noop}
          onRequestDelete={noop}
          reactions={new Map()}
          kitchenCatalog={null}
          canReact={false}
          onReaction={noop}
          onPickReaction={noop}
          onOpenThread={noop}
        />
      </div>
    </LocaleProvider>
  );

  const view = render(renderList(false));
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(document.querySelector("[data-message-target-highlight]")).toBeNull();

  // Returning to Chat must scroll to t-25 (scrollTop > 0, row in viewport) and play its target highlight visibly
  view.rerender(renderList(true));
  await waitFor(() => {
    const container = screen.getByTestId("message-scroll");
    const row = document.querySelector<HTMLElement>('[data-message-id="t-25"]');
    expect(container.scrollTop).toBeGreaterThan(0);
    expect(row).not.toBeNull();
    const containerRect = container.getBoundingClientRect();
    const rowRect = row!.getBoundingClientRect();
    expect(rowRect.bottom).toBeGreaterThan(containerRect.top);
    expect(rowRect.top).toBeLessThan(containerRect.bottom);
    expect(row?.querySelector("[data-message-target-highlight]")).not.toBeNull();
  });
  view.unmount();
});

it("restores both mid-list and bottom scroll positions after returning from hidden notes tab", async () => {
  const noop = () => {};
  const messages: FeedMessage[] = Array.from({ length: 40 }, (_, index) => ({
    id: `r-${index}`,
    user_id: "other",
    display_name: "Alice",
    parent_id: null,
    created_at: `2026-01-02 00:${String(index).padStart(2, "0")}:00.000`,
    content: `Restorable message ${index}`,
  }));
  const renderList = (active: boolean) => (
    <LocaleProvider>
      <div hidden={!active} className={active ? "flex h-[240px] w-[360px] flex-col" : "hidden"}>
        <MessageList
          channelId="ch-restore-scroll"
          messages={messages}
          isLoading={false}
          isError={false}
          isActive={active}
          currentUserId="me"
          editingId={null}
          editingText=""
          onEditingTextChange={noop}
          onStartEdit={noop}
          onCancelEdit={noop}
          onSaveEdit={noop}
          onRequestDelete={noop}
          reactions={new Map()}
          kitchenCatalog={null}
          canReact={false}
          onReaction={noop}
          onPickReaction={noop}
          onOpenThread={noop}
        />
      </div>
    </LocaleProvider>
  );

  // Case A: at bottom -> hide -> show -> restored to bottom
  const view = render(renderList(true));
  await screen.findByText("Restorable message 39");
  const scrollEl = screen.getByTestId("message-scroll");
  await waitFor(() =>
    expect(scrollEl.scrollHeight - scrollEl.clientHeight - scrollEl.scrollTop).toBeLessThanOrEqual(
      16,
    ),
  );

  view.rerender(renderList(false));
  expect(scrollEl.clientHeight).toBe(0);

  view.rerender(renderList(true));
  await waitFor(() =>
    expect(scrollEl.scrollHeight - scrollEl.clientHeight - scrollEl.scrollTop).toBeLessThanOrEqual(
      16,
    ),
  );

  // Case B: scrolled to middle -> hide -> show -> restored near saved anchor (not reset to 0 or bottom)
  scrollEl.scrollTop = 450;
  fireEvent.scroll(scrollEl);
  await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
  const savedScrollTop = scrollEl.scrollTop;
  expect(savedScrollTop).toBeGreaterThan(200);
  expect(scrollEl.scrollHeight - scrollEl.clientHeight - savedScrollTop).toBeGreaterThan(200);

  view.rerender(renderList(false));
  view.rerender(renderList(true));
  await waitFor(() => {
    expect(scrollEl.scrollTop).toBeGreaterThan(200);
    expect(Math.abs(scrollEl.scrollTop - savedScrollTop)).toBeLessThan(80);
  });
  view.unmount();
});
