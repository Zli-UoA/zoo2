import "../../../styles.css";
import { useLayoutEffect, useState } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { http, HttpResponse } from "msw";

import { DEFAULT_CONFIG } from "../../../lib/config";
import { loadReadPosition, readPositionsNamespace } from "../../../lib/offline/readPositions";
import type { LinkPreviewData } from "../../../lib/summaly";
import { mockServer, startMockServer } from "../../../test/browser-setup";
import { LocaleProvider } from "../../i18n/LocaleProvider";
import { MessageDecryptionsProvider } from "../../../lib/e2ee/messageDecryption";
import { MessageList } from "./MessageList";
import { requestMessageJump } from "./messageLink";
import { clearChannelMeasurementCache } from "./messageScroll";
import type { FeedMessage } from "./messageFormat";

const config = { ...DEFAULT_CONFIG, summalyUrl: "https://scroll.example/summaly" };
const api = vi.hoisted(() => ({ get: vi.fn() }));
// 既読 POST の開始時点を、MSW が本文を読み終えた時点ではなくクライアントの
// 呼び出し時点で観測する。表示状態の取り違えをテスト側で隠さない。
const readStatePostProbe = vi.hoisted(() => ({
  isActive: false,
  onStart: null as null | ((path: string, isActive: boolean, body?: unknown) => void),
}));
const virtualizerProbe = vi.hoisted(() => ({
  calls: [] as {
    kind: "offset" | "scroll";
    index: number;
    align?: string;
    offset?: number;
    order: number;
  }[],
  sequence: 0,
}));
// 復帰コミットが未読のどの index を、どの align で要求したかを製品側の目印なしで見る。
vi.mock("@tanstack/react-virtual", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-virtual")>();
  const probed = new WeakSet<object>();
  return {
    ...actual,
    useVirtualizer: (...args: Parameters<typeof actual.useVirtualizer>) => {
      const instance = actual.useVirtualizer(...args);
      if (!probed.has(instance)) {
        probed.add(instance);
        const getOffsetForIndex = instance.getOffsetForIndex.bind(instance);
        instance.getOffsetForIndex = (index, align) => {
          const offset = getOffsetForIndex(index, align);
          virtualizerProbe.calls.push({
            kind: "offset",
            index,
            align,
            offset: offset?.[0],
            order: ++virtualizerProbe.sequence,
          });
          return offset;
        };
        const scrollToIndex = instance.scrollToIndex.bind(instance);
        instance.scrollToIndex = (index, options) => {
          virtualizerProbe.calls.push({
            kind: "scroll",
            index,
            align: options?.align,
            order: ++virtualizerProbe.sequence,
          });
          return scrollToIndex(index, options);
        };
      }
      return instance;
    },
  };
});
vi.mock("../../../lib/summaly", () => ({ createSummalyClient: () => api }));
vi.mock("../../../lib/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/api/client")>();
  return {
    ...actual,
    createConfiguredApiClient: (...args: Parameters<typeof actual.createConfiguredApiClient>) => {
      const client = actual.createConfiguredApiClient(...args);
      const post: typeof client.post = (path, body, options) => {
        if (path.endsWith("/read-state")) {
          readStatePostProbe.onStart?.(path, readStatePostProbe.isActive, body);
        }
        return client.post(path, body, options);
      };
      return { ...client, post };
    },
  };
});
vi.mock("../../../lib/electric/collections-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/electric/collections-context")>()),
  useOptionalCollections: () => ({ config }),
}));

afterEach(() => {
  api.get.mockReset();
  readStatePostProbe.isActive = false;
  readStatePostProbe.onStart = null;
  virtualizerProbe.calls.length = 0;
});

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

/**
 * 復帰後に計測補正が入っても、未読行が上端付近に残ることを確かめる。
 * 復帰コミットのスクロール要求そのものは、virtualizerProbe で index と align を確認する。
 */
function expectUnreadAtViewportStart(scroller: HTMLElement, id: string): void {
  const row = scroller.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
  expect(row).toBeTruthy();
  const offset = row!.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  // 日付・未読区切りの高さぶんの余裕だけを許し、末尾へ移動しただけの状態と区別する。
  expect(offset).toBeGreaterThanOrEqual(0);
  expect(offset).toBeLessThan(64);
}

/**
 * スクロール要素への実際の scrollTop 書き込みを、書き込み時点の到達可能な末尾とともに記録する。
 * getOffsetForIndex が位置を計算しただけの経路と、その位置を書いた経路を区別する。
 */
function captureScrollTopWrites(element: HTMLElement) {
  const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")!;
  const writes: { value: number; maxTop: number; order: number }[] = [];
  Object.defineProperty(element, "scrollTop", {
    configurable: true,
    get(this: HTMLElement) {
      return descriptor.get!.call(this);
    },
    set(this: HTMLElement, value: number) {
      writes.push({
        value,
        maxTop: Math.max(0, this.scrollHeight - this.clientHeight),
        order: ++virtualizerProbe.sequence,
      });
      descriptor.set!.call(this, value);
    },
  });
  return {
    writes,
    restore() {
      Reflect.deleteProperty(element, "scrollTop");
    },
  };
}

/** 復帰コミットの index の位置計算に続いて、その位置（到達可能な範囲）を実際に書いたか。 */
function expectUnreadPositionWritten(
  writes: { value: number; maxTop: number; order: number }[],
  index: number,
): void {
  const requests = virtualizerProbe.calls.filter(
    (call) =>
      call.kind === "offset" &&
      call.index === index &&
      call.align === "start" &&
      call.offset !== undefined,
  );
  expect(requests.length).toBeGreaterThan(0);
  expect(
    requests.some((request) =>
      writes.some(
        (write) =>
          write.order > request.order &&
          Math.abs(write.value - Math.max(0, Math.min(request.offset!, write.maxTop))) <= 1,
      ),
    ),
  ).toBe(true);
}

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

it("does not backfill older messages while hidden and resumes when active", async () => {
  const onLoadOlder = vi.fn();
  const noop = () => {};
  const message = (id: string): FeedMessage => ({
    id,
    user_id: "other",
    display_name: "Alice",
    parent_id: null,
    created_at: "2026-01-02 00:00:00.000",
    content: `Message ${id}`,
  });
  const list = (isActive: boolean, messages: FeedMessage[]) => (
    <LocaleProvider>
      <div style={{ display: isActive ? "block" : "none", height: 400, width: 360 }}>
        <MessageList
          messages={messages}
          isActive={isActive}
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
          onLoadOlder={onLoadOlder}
        />
      </div>
    </LocaleProvider>
  );

  const view = render(list(false, [message("1"), message("2")]));
  const scroller = screen.getByTestId("message-scroll");
  // 非表示中はスクロール領域が 0 になり、上端判定だけでは補填が走ってしまう。
  expect(scroller.scrollHeight).toBe(0);
  expect(scroller.clientHeight).toBe(0);
  expect(onLoadOlder).not.toHaveBeenCalled();

  view.rerender(list(false, [message("1"), message("2"), message("3")]));
  // 非表示のままメッセージが増えても、古いページを読み足さない。
  expect(scroller.scrollHeight).toBe(0);
  expect(onLoadOlder).not.toHaveBeenCalled();

  view.rerender(list(true, [message("1"), message("2"), message("3")]));
  await waitFor(() => expect(onLoadOlder).toHaveBeenCalledTimes(1));

  await waitFor(() => {
    onLoadOlder.mockClear();
    fireEvent.scroll(scroller);
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
  });
  onLoadOlder.mockClear();
  view.rerender(list(false, [message("1"), message("2"), message("3")]));
  expect(scroller.scrollTop).toBe(0);
  fireEvent.scroll(scroller);
  expect(onLoadOlder).not.toHaveBeenCalled();
});

function ReadStateProbe({
  channelId,
  messages,
  height,
}: {
  channelId: string;
  messages: FeedMessage[];
  height: number;
}) {
  const noop = () => {};
  return (
    <LocaleProvider>
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          height,
          width: 360,
        }}
      >
        <MessageList
          channelId={channelId}
          messages={messages}
          isActive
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
}

it("does not write read state while the channel notes view is active", async () => {
  await startMockServer();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  let readStateGets = 0;
  const readStatePosts: unknown[] = [];
  const postStarts: boolean[] = [];
  readStatePostProbe.isActive = false;
  readStatePostProbe.onStart = (_path, isActive) => postStarts.push(isActive);
  mockServer.use(
    http.get("*/api/channels/:channelId/read-state", () => {
      readStateGets += 1;
      return HttpResponse.json({ last_read_at: null });
    }),
    http.post("*/api/channels/:channelId/read-state", async ({ request }) => {
      readStatePosts.push(await request.json());
      return HttpResponse.json({
        data: { last_read_at: "2026-01-02T00:00:01.000" },
        txid: null,
      });
    }),
  );
  const noop = () => {};
  const messages: FeedMessage[] = [
    {
      id: "message-1",
      user_id: "other",
      display_name: "Alice",
      parent_id: null,
      created_at: "2026-01-02 00:00:00.000",
      content: "New message",
    },
  ];
  const list = (isActive: boolean) => (
    <LocaleProvider>
      <div className="flex h-[400px] w-[360px] flex-col">
        <MessageList
          channelId="channel-1"
          messages={messages}
          isActive={isActive}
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

  const view = render(list(false));
  await waitFor(() => expect(readStateGets).toBe(1));
  // GET の応答が一覧へ反映され、未読区切りが出るまで待つ。読取カーソルが
  // 未反映のままだと、非アクティブ側のガードがなくても POST されない。
  await screen.findByRole("separator", { name: "新着メッセージ" });
  const scroller = screen.getByTestId("message-scroll");
  fireEvent.scroll(scroller);
  window.dispatchEvent(new Event("focus"));
  document.dispatchEvent(new Event("visibilitychange"));
  await nextFrame();
  // 非表示中の呼び出しは、MSW が本文を読む前のクライアント境界でも 0 回。
  expect(postStarts).toEqual([]);
  expect(readStatePosts).toHaveLength(0);

  readStatePostProbe.isActive = true;
  view.rerender(list(true));
  fireEvent.scroll(scroller);
  window.dispatchEvent(new Event("focus"));
  document.dispatchEvent(new Event("visibilitychange"));
  await waitFor(() => expect(readStatePosts).toHaveLength(1), { timeout: 3_000 });
  // 復帰後に初めて開始され、その時点で表示中だったことを確認する。
  expect(postStarts).toEqual([true]);
});

const readStateMessages = (prefix: string, count: number): FeedMessage[] =>
  Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-${index}`,
    user_id: "me",
    display_name: "Me",
    parent_id: null,
    created_at: `2026-01-02 00:00:${String(10 + index).padStart(2, "0")}.000`,
    content: `Message ${index}`,
  }));

/** 書き込んだメッセージの時刻までカーソルを進める、通常の read-state 応答。 */
const acceptReadStateWrites =
  (posts: { message_id?: string }[], messages: FeedMessage[]) =>
  async ({ request }: { request: Request }) => {
    const body = (await request.json()) as { message_id?: string };
    posts.push(body);
    const message = messages.find((candidate) => candidate.id === body.message_id);
    return HttpResponse.json({
      data: {
        last_read_at: message ? `${message.created_at.replace(" ", "T")}Z` : "2026-01-02T00:00:00Z",
      },
      txid: null,
    });
  };

it("writes read state for hidden arrivals on reveal without another browser event", async () => {
  await startMockServer();
  const channelId = "reveal-hidden-arrivals";
  const allMessages = readStateMessages("reveal-hidden-arrivals", 3);
  allMessages[2] = { ...allMessages[2]!, user_id: "other", display_name: "Alice" };
  const messages = allMessages.slice(0, 2);
  const posts: { message_id?: string }[] = [];
  const postStarts: boolean[] = [];
  const namespace = readPositionsNamespace(config, "me");
  readStatePostProbe.isActive = true;
  readStatePostProbe.onStart = (_path, isActive) => postStarts.push(isActive);
  mockServer.use(
    http.get(`*/api/channels/${channelId}/read-state`, () =>
      HttpResponse.json({ last_read_at: "2026-01-02T00:00:10Z" }),
    ),
    http.post(`*/api/channels/${channelId}/read-state`, acceptReadStateWrites(posts, allMessages)),
  );
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const noop = () => {};
  const list = (isActive: boolean, rows = messages) => (
    <LocaleProvider>
      <div
        style={{
          display: isActive ? "flex" : "none",
          flexDirection: "column",
          height: 400,
          width: 360,
        }}
      >
        <MessageList
          channelId={channelId}
          messages={rows}
          isActive={isActive}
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
  try {
    const view = render(list(true));
    await waitFor(() => expect(posts).toHaveLength(1), { timeout: 3_000 });
    expect(posts[0]?.message_id).toBe(messages.at(-1)!.id);
    // 初回 POST の応答が保存済みカーソルへ反映されてから、表示状態を切り替える。
    await waitFor(() =>
      expect(loadReadPosition(namespace, channelId)?.lastReadAt).toBe(
        Date.parse("2026-01-02T00:00:11Z"),
      ),
    );
    posts.length = 0;
    postStarts.length = 0;

    readStatePostProbe.isActive = false;
    view.rerender(list(false));
    await nextFrame();
    expect(screen.getByTestId("message-scroll").clientHeight).toBe(0);
    view.rerender(list(false, allMessages));
    await nextFrame();
    await nextFrame();
    // 非表示中に開始した POST は、本文の読み取りが復帰後に終わっても数えない。
    expect(postStarts).toEqual([]);
    expect(posts).toEqual([]);

    // スクロール・focus・visibilitychange を送らず、タブ復帰だけで新着まで既読を進める。
    readStatePostProbe.isActive = true;
    view.rerender(list(true, allMessages));
    await waitFor(() => expect(posts).toHaveLength(1), { timeout: 3_000 });
    expect(posts[0]?.message_id).toBe(allMessages.at(-1)!.id);
    expect(postStarts).toEqual([true]);
    await nextFrame();
    await nextFrame();
    expect(posts).toHaveLength(1);
    expect(postStarts).toEqual([true]);
  } finally {
    focus.mockRestore();
    visibility.mockRestore();
  }
});

it("returns a hidden initial list with no unread to the bottom on reveal", async () => {
  await startMockServer();
  const channelId = "hidden-no-unread-bottom";
  const messages = readStateMessages("hidden-no-unread", 30);
  const posts: { message_id?: string }[] = [];
  mockServer.use(
    http.get(`*/api/channels/${channelId}/read-state`, () =>
      HttpResponse.json({ last_read_at: "2026-01-02T00:00:39Z", has_unread: false }),
    ),
    http.post(`*/api/channels/${channelId}/read-state`, acceptReadStateWrites(posts, messages)),
  );
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const noop = () => {};
  const list = (isActive: boolean) => (
    <LocaleProvider>
      <div
        style={{
          display: isActive ? "flex" : "none",
          flexDirection: "column",
          height: 400,
          width: 360,
        }}
      >
        <MessageList
          channelId={channelId}
          messages={messages}
          isActive={isActive}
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
  try {
    const namespace = readPositionsNamespace(config, "me");
    const view = render(list(false));
    // posts は空のままでも GET 前なので、保存済みカーソルが 39 秒へ反映されたことを待つ。
    // ここで待たないと、表示復帰後の通常の初期配置だけで末尾に付き、非表示中の
    // 「未読なし」確定→復帰の経路を検証できない。
    await waitFor(() =>
      expect(loadReadPosition(namespace, channelId)?.lastReadAt).toBe(
        Date.parse("2026-01-02T00:00:39Z"),
      ),
    );
    // カーソル反映に伴う React 更新を流してから、非表示の寸法を確認する。
    await act(async () => {});
    expect(posts).toHaveLength(0);
    const scroller = screen.getByTestId("message-scroll");
    expect(scroller.clientHeight).toBe(0);

    view.rerender(list(true));
    await waitFor(() => {
      const visible = screen.getByTestId("message-scroll");
      expect(visible.scrollHeight - visible.clientHeight - visible.scrollTop).toBeLessThanOrEqual(
        1,
      );
    });
  } finally {
    focus.mockRestore();
    visibility.mockRestore();
  }
});

it.each([{ accepted: true }, { accepted: false }])(
  "prioritizes the accepted same-message reveal over a hidden tail follow (accepted: $accepted)",
  async ({ accepted }) => {
    const noop = () => {};
    const message = (index: number): FeedMessage => ({
      id: `same-link-${index}`,
      user_id: "other",
      display_name: "Alice",
      parent_id: null,
      created_at: `2026-01-02 00:00:${String(index).padStart(2, "0")}.000`,
      content: `Message ${index}`,
    });
    const firstPage = Array.from({ length: 50 }, (_, index) => message(index + 10));
    const targetId = "same-link-40";
    const hiddenArrival = message(70);
    const list = (isActive: boolean, rows: FeedMessage[], revealJumpMessageId?: string) => (
      <LocaleProvider>
        <div
          style={{
            display: isActive ? "flex" : "none",
            flexDirection: "column",
            height: 400,
            width: 360,
          }}
        >
          <MessageList
            messages={rows}
            targetMessageId={targetId}
            revealJumpMessageId={revealJumpMessageId}
            isActive={isActive}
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

    const view = render(list(true, firstPage));
    const scroller = screen.getByTestId("message-scroll");
    const distanceFromBottom = () =>
      scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
    // 対象 T を一度表示し、スクロール済みの印を付ける。
    await waitFor(() =>
      expect(
        scroller.querySelector(`[data-message-id="${targetId}"] [data-message-target-highlight]`),
      ).toBeTruthy(),
    );
    await nextFrame();
    await nextFrame();

    // 末尾へ戻ってからノートを開く。対象 T は表示済みのまま。
    fireEvent.wheel(scroller);
    scroller.scrollTop = scroller.scrollHeight;
    fireEvent.scroll(scroller);
    await waitFor(() => expect(distanceFromBottom()).toBeLessThanOrEqual(1));

    view.rerender(list(false, firstPage));
    await nextFrame();
    // 非表示中に他者の投稿 O が届く。
    const withHiddenArrival = [...firstPage, hiddenArrival];
    view.rerender(list(false, withHiddenArrival));
    await nextFrame();
    await nextFrame();

    // 復帰コミット。受理済みの同じ T への移動では、末尾追従で O を消費しない。
    view.rerender(list(true, withHiddenArrival, accepted ? targetId : undefined));
    if (accepted) {
      expect(await screen.findByRole("button", { name: "新着メッセージ" })).toBeVisible();
      expect(
        screen.getByText(/Message 70/, {
          selector: '[role="status"][aria-live="polite"]',
        }),
      ).toBeInTheDocument();
      // 受理後、ChannelScreen が送る再スクロール要求で対象へ戻る。
      act(() => requestMessageJump(targetId));
      view.rerender(list(true, withHiddenArrival));
      await waitFor(() => {
        const target = scroller.querySelector<HTMLElement>(`[data-message-id="${targetId}"]`);
        expect(target?.querySelector("[data-message-target-highlight]")).toBeTruthy();
        const viewport = scroller.getBoundingClientRect();
        const bounds = target!.getBoundingClientRect();
        expect(bounds.top).toBeGreaterThanOrEqual(viewport.top - 1);
        expect(bounds.bottom).toBeLessThanOrEqual(viewport.bottom + 1);
      });
      expect(distanceFromBottom()).toBeGreaterThan(48);
    } else {
      // リンクを選ばずに戻っただけなら、従来どおり末尾へ追従し通知は出さない。
      await waitFor(() => expect(distanceFromBottom()).toBeLessThanOrEqual(2));
      await nextFrame();
      await nextFrame();
      expect(screen.queryByRole("button", { name: "新着メッセージ" })).toBeNull();
      expect(
        screen.queryByText(/Message 70/, {
          selector: '[role="status"][aria-live="polite"]',
        }),
      ).toBeNull();
    }
  },
);

it.each(["animation frame", "focus", "visibilitychange", "scroll"] as const)(
  "does not write read state from the %s path at zero height",
  async (trigger) => {
    await startMockServer();
    const slug = trigger.replace(" ", "-");
    const channelId = `zero-height-${slug}`;
    const messages = readStateMessages(`zero-${slug}`, 3);
    const posts: { message_id?: string }[] = [];
    mockServer.use(
      http.get(`*/api/channels/${channelId}/read-state`, () =>
        HttpResponse.json({
          channel_id: channelId,
          // 最初のメッセージ (10 秒) と同じ位置。未読の読み足しを挟まず、
          // 最新 (12 秒) へ既読を進められる。
          last_read_at: "2026-01-02T00:00:10Z",
          has_unread: false,
        }),
      ),
      http.post(`*/api/channels/${channelId}/read-state`, async ({ request }) => {
        posts.push((await request.json()) as { message_id?: string });
        return HttpResponse.json({
          data: { last_read_at: "2026-01-02T00:00:19Z" },
          txid: null,
        });
      }),
    );
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const namespace = readPositionsNamespace(config, "me");
    const postStarts: string[] = [];
    // MSW が本文を読み終えて posts に積む前の、クライアント境界での POST 開始を見る。
    readStatePostProbe.onStart = (path) => {
      if (path.includes(channelId)) postStarts.push(path);
    };
    try {
      render(<ReadStateProbe channelId={channelId} messages={messages} height={0} />);
      const scroller = await screen.findByTestId("message-scroll");
      // padding を含めない高さ0にして、レイアウト上の非表示と同じ寸法にする。
      scroller.style.paddingTop = "0";
      scroller.style.paddingBottom = "0";
      // GET ハンドラーに入ったことではなく、保存済みカーソルが画面へ反映されたことを待つ。
      // 高さ0では未読区切りが DOM にないため、ストレージの読取位置を確認に使う。
      await waitFor(() =>
        expect(loadReadPosition(namespace, channelId)?.lastReadAt).toBe(
          Date.parse("2026-01-02T00:00:10Z"),
        ),
      );
      await waitFor(() => expect(scroller.clientHeight).toBe(0));
      // カーソル反映後の React 更新を流してから、入口ごとの通知を起こす。
      await act(async () => {
        await Promise.resolve();
      });
      await nextFrame();
      if (trigger === "focus") window.dispatchEvent(new Event("focus"));
      else if (trigger === "visibilitychange")
        document.dispatchEvent(new Event("visibilitychange"));
      else if (trigger === "scroll") fireEvent.scroll(scroller);
      await nextFrame();
      await nextFrame();
      expect(postStarts).toEqual([]);
      expect(posts).toEqual([]);
    } finally {
      focus.mockRestore();
      visibility.mockRestore();
    }
  },
);

it("writes read state after zero height recovers at the bottom", async () => {
  await startMockServer();
  const channelId = "zero-recovery-bottom";
  const allMessages = readStateMessages("recovery-bottom", 3);
  const messages = allMessages.slice(0, 2);
  const posts: { message_id?: string }[] = [];
  const starts: { messageId?: string; height: number }[] = [];
  const namespace = readPositionsNamespace(config, "me");
  let gets = 0;
  mockServer.use(
    http.get(`*/api/channels/${channelId}/read-state`, () => {
      gets += 1;
      return HttpResponse.json({
        channel_id: channelId,
        // 最初のメッセージ (10 秒) と同じ位置。未読の読み足しを挟まない。
        last_read_at: "2026-01-02T00:00:10Z",
        has_unread: false,
      });
    }),
    http.post(`*/api/channels/${channelId}/read-state`, acceptReadStateWrites(posts, allMessages)),
  );
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const list = (height: number, rows: FeedMessage[]) => (
    <ReadStateProbe channelId={channelId} messages={rows} height={height} />
  );
  try {
    const view = render(list(400, messages));
    const scroller = await screen.findByTestId("message-scroll");
    await waitFor(() => expect(gets).toBe(1));
    // 可視の初期配置で、高さがあるときは既読を進める。
    await waitFor(() => expect(posts).toHaveLength(1), { timeout: 3_000 });
    expect(posts[0]?.message_id).toBe(messages.at(-1)!.id);
    // 最初の POST の応答が保存済みカーソルへ反映されてから、高さ0へ切り替える。
    await waitFor(() =>
      expect(loadReadPosition(namespace, channelId)?.lastReadAt).toBe(
        Date.parse("2026-01-02T00:00:11Z"),
      ),
    );
    await nextFrame();
    posts.length = 0;
    // MSW の応答完了ではなく、POST を開始した時点の表示寸法を記録する。
    readStatePostProbe.onStart = (_path, _isActive, body) => {
      const messageId = (body as { message_id?: string } | undefined)?.message_id;
      starts.push({ messageId, height: scroller.clientHeight });
    };

    // 高さ0でも isActive のまま。padding を含めない高さ0にして、レイアウト上の非表示と同じ寸法にする。
    scroller.style.paddingTop = "0";
    scroller.style.paddingBottom = "0";
    view.rerender(list(0, messages));
    await waitFor(() => expect(scroller.clientHeight).toBe(0));
    await nextFrame();
    expect(posts).toEqual([]);
    expect(starts).toEqual([]);

    // 非表示中に次のメッセージが届いても、高さ0では既読を進めない。
    view.rerender(list(0, allMessages));
    await nextFrame();
    expect(posts).toEqual([]);
    expect(starts).toEqual([]);

    // 短い一覧のまま末尾に戻る。ResizeObserver の回復で末尾を再評価して既読を進める。
    view.rerender(list(400, allMessages));
    await waitFor(() => expect(scroller.clientHeight).toBeGreaterThan(0));
    await waitFor(() => expect(posts).toHaveLength(1), { timeout: 3_000 });
    expect(posts[0]?.message_id).toBe(allMessages.at(-1)!.id);
    expect(starts).toHaveLength(1);
    expect(starts[0]!.messageId).toBe(allMessages.at(-1)!.id);
    expect(starts[0]!.height).toBeGreaterThan(0);
  } finally {
    focus.mockRestore();
    visibility.mockRestore();
  }
});

it("keeps the read position while zero height recovers in history and writes after returning to the bottom", async () => {
  await startMockServer();
  const channelId = "zero-recovery-middle";
  const allMessages = readStateMessages("recovery-middle", 41);
  // 非表示中に届く新着は他者の投稿。自分の投稿の末尾追従とは別に、履歴位置と
  // 内部の既読判定だけを検証する。
  allMessages[allMessages.length - 1] = {
    ...allMessages[allMessages.length - 1]!,
    user_id: "other",
    display_name: "Alice",
  };
  const messages = allMessages.slice(0, 40);
  const posts: { message_id?: string }[] = [];
  let gets = 0;
  mockServer.use(
    http.get(`*/api/channels/${channelId}/read-state`, () => {
      gets += 1;
      return HttpResponse.json({
        channel_id: channelId,
        // 最初のメッセージ (10 秒) と同じ位置。未読の読み足しを挟まない。
        last_read_at: "2026-01-02T00:00:10Z",
        has_unread: false,
      });
    }),
    http.post(`*/api/channels/${channelId}/read-state`, acceptReadStateWrites(posts, allMessages)),
  );
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const list = (height: number, rows: FeedMessage[]) => (
    <ReadStateProbe channelId={channelId} messages={rows} height={height} />
  );
  const scroller = () => screen.getByTestId("message-scroll");
  const distanceFromBottom = () => {
    const element = scroller();
    return element.scrollHeight - element.clientHeight - element.scrollTop;
  };
  try {
    const view = render(list(400, messages));
    const element = scroller();
    await waitFor(() => expect(gets).toBe(1));
    await waitFor(() => expect(distanceFromBottom()).toBeLessThanOrEqual(1));
    // 可視の初期配置で進んだ書き込みを終わらせてから、履歴の途中へ移る。
    await waitFor(() => expect(posts.length).toBeGreaterThan(0), { timeout: 3_000 });
    await nextFrame();
    fireEvent.wheel(element);
    await nextFrame();
    element.scrollTop = Math.round((element.scrollHeight - element.clientHeight) / 2);
    fireEvent.scroll(element);
    await nextFrame();
    posts.length = 0;
    expect(posts).toEqual([]);
    // 高さ0でも isActive のまま。padding を含めない高さ0にして、レイアウト上の非表示と同じ寸法にする。
    // 位置の基準をそろえるため、行を記録する前に padding を外しておく。
    element.style.paddingTop = "0";
    element.style.paddingBottom = "0";
    await nextFrame();
    const viewportBefore = element.getBoundingClientRect();
    const visibleBefore = Array.from(
      element.querySelectorAll<HTMLElement>("[data-message-id]"),
    ).find((row) => {
      const bounds = row.getBoundingClientRect();
      return bounds.bottom > viewportBefore.top && bounds.top < viewportBefore.bottom;
    });
    expect(visibleBefore).toBeDefined();
    const anchorId = visibleBefore!.dataset.messageId!;
    const anchorOffsetBefore = visibleBefore!.getBoundingClientRect().top - viewportBefore.top;

    view.rerender(list(0, messages));
    await waitFor(() => expect(element.clientHeight).toBe(0));
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
    await nextFrame();
    expect(posts).toEqual([]);

    // 非表示中に新しいメッセージが届いても、高さ0では既読を進めない。
    view.rerender(list(0, allMessages));
    await nextFrame();
    expect(posts).toEqual([]);

    // ResizeObserver が可視寸法の回復を通知しても、履歴の途中では既読を進めない。
    view.rerender(list(400, allMessages));
    await waitFor(() => expect(element.clientHeight).toBeGreaterThan(0));
    // distanceFromBottom だけでなく、非表示前に見えていた同じ行が同じ位置へ戻ることを確かめる。
    await waitFor(() => {
      const restored = element.querySelector<HTMLElement>(`[data-message-id="${anchorId}"]`);
      expect(restored).toBeTruthy();
      const offset = restored!.getBoundingClientRect().top - element.getBoundingClientRect().top;
      expect(Math.abs(offset - anchorOffsetBefore)).toBeLessThanOrEqual(2);
    });
    await nextFrame();
    await nextFrame();
    expect(distanceFromBottom()).toBeGreaterThan(48);
    expect(posts).toEqual([]);

    // 末尾へ戻ったときだけ既読を進める。
    element.scrollTop = element.scrollHeight;
    fireEvent.scroll(element);
    await waitFor(() => expect(posts).toHaveLength(1), { timeout: 3_000 });
    expect(posts[0]?.message_id).toBe(allMessages.at(-1)!.id);
  } finally {
    focus.mockRestore();
    visibility.mockRestore();
  }
});

it("keeps the initial unread position until the messages view is visible again (#825)", async () => {
  await startMockServer();
  const readStatePosts: unknown[] = [];
  let readStateGets = 0;
  mockServer.use(
    http.get("*/api/channels/hidden-initial-unread/read-state", () => {
      readStateGets += 1;
      return HttpResponse.json({
        channel_id: "hidden-initial-unread",
        last_read_at: "2026-01-02T00:00:10Z",
        has_unread: true,
      });
    }),
    http.post("*/api/channels/hidden-initial-unread/read-state", async ({ request }) => {
      readStatePosts.push(await request.json());
      return HttpResponse.json({
        data: { last_read_at: "2026-01-02T00:00:39Z" },
        txid: "1",
      });
    }),
  );
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const noop = () => {};
  const messages: FeedMessage[] = Array.from({ length: 40 }, (_, index) => ({
    id: `hidden-${index}`,
    user_id: "other",
    display_name: "Alice",
    parent_id: null,
    created_at: `2026-01-02 00:00:${String(index).padStart(2, "0")}.000`,
    content: `Message ${index}`,
  }));
  const list = (isActive: boolean, isInitialSyncLoading: boolean) => (
    <LocaleProvider>
      <div
        style={{
          display: isActive ? "flex" : "none",
          flexDirection: "column",
          height: 400,
          width: 360,
        }}
      >
        <MessageList
          channelId="hidden-initial-unread"
          messages={messages}
          isActive={isActive}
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
    const view = render(list(false, true));
    await waitFor(() => expect(readStateGets).toBe(1));
    // 初回同期の完了が、ノート表示で隠れたまま届く。
    view.rerender(list(false, false));
    // display:none leaves no virtual rows to inspect. The persisted cursor changes only
    // after the GET response is processed; flush React before revealing the viewport.
    await waitFor(() =>
      expect(
        loadReadPosition(readPositionsNamespace(config, "me"), "hidden-initial-unread")?.lastReadAt,
      ).toBe(Date.parse("2026-01-02T00:00:10Z")),
    );
    await act(async () => {});
    expect(readStatePosts).toHaveLength(0);
    const hiddenScroller = screen.getByTestId("message-scroll");
    expect(hiddenScroller.clientHeight).toBe(0);

    // 復帰コミットが未読行 (index 11) を start で要求し、その位置を実際に書いたことを見る。
    virtualizerProbe.calls.length = 0;
    const writeProbe = captureScrollTopWrites(hiddenScroller);
    try {
      view.rerender(list(true, false));
    } finally {
      writeProbe.restore();
    }
    // 表示に戻った同じコミットで、未読位置へ一度だけ移動する。次のフレーム任せにしない。
    const visibleScroller = screen.getByTestId("message-scroll");
    expect(visibleScroller).toBe(hiddenScroller);
    expect(visibleScroller.clientHeight).toBeGreaterThan(0);
    expect(visibleScroller.scrollTop).toBeGreaterThan(50);
    expect(virtualizerProbe.calls).toContainEqual(
      expect.objectContaining({ kind: "offset", index: 11, align: "start" }),
    );
    expectUnreadPositionWritten(writeProbe.writes, 11);
    await waitFor(() => {
      const scroller = screen.getByTestId("message-scroll");
      const unreadRow = scroller.querySelector<HTMLElement>('[data-message-id="hidden-11"]');
      expect(unreadRow).toBeTruthy();
      expectUnreadAtViewportStart(scroller, "hidden-11");
      const viewport = scroller.getBoundingClientRect();
      const row = unreadRow!.getBoundingClientRect();
      expect(row.bottom).toBeGreaterThan(viewport.top + 1);
      expect(row.top).toBeLessThan(viewport.bottom - 1);
      expect(scroller.scrollTop).toBeGreaterThan(50);
    });
    await nextFrame();
    // 未読位置へ移動しても、既読の書き込みは送らない。
    expect(readStatePosts).toHaveLength(0);
  } finally {
    focus.mockRestore();
    visibility.mockRestore();
  }
});

it("keeps a pending unread jump while older history arrives during the notes view", async () => {
  await startMockServer();
  const readStatePosts: unknown[] = [];
  mockServer.use(
    http.get("*/api/channels/hidden-older-unread/read-state", () =>
      HttpResponse.json({
        channel_id: "hidden-older-unread",
        last_read_at: "2026-01-02T00:00:10Z",
        has_unread: true,
      }),
    ),
    http.post("*/api/channels/hidden-older-unread/read-state", async ({ request }) => {
      readStatePosts.push(await request.json());
      return HttpResponse.json({
        data: { last_read_at: "2026-01-02T00:00:44Z" },
        txid: "1",
      });
    }),
  );
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const noop = () => {};
  const message = (index: number): FeedMessage => ({
    id: `older-${index}`,
    user_id: "other",
    display_name: "Alice",
    parent_id: null,
    created_at: `2026-01-02 00:00:${String(index).padStart(2, "0")}.000`,
    content: `Message ${index}`,
  });
  // 既読位置が最初のページより古いので、未読位置へ移る前に古い履歴を読む。
  const firstPage = Array.from({ length: 30 }, (_, index) => message(index + 15));
  const withOlderPage = Array.from({ length: 45 }, (_, index) => message(index));
  const onLoadOlder = vi.fn();
  const list = (isActive: boolean, messages: FeedMessage[], isLoadingOlder: boolean) => (
    <LocaleProvider>
      <div
        style={{
          display: isActive ? "flex" : "none",
          flexDirection: "column",
          height: 400,
          width: 360,
        }}
      >
        <MessageList
          channelId="hidden-older-unread"
          messages={messages}
          isActive={isActive}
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
          hasOlder
          isLoadingOlder={isLoadingOlder}
          onLoadOlder={onLoadOlder}
        />
      </div>
    </LocaleProvider>
  );

  try {
    const view = render(list(true, firstPage, false));
    await waitFor(() => expect(onLoadOlder).toHaveBeenCalled());

    // 古い履歴の取得待ちのままノートへ切り替え、隠れている間に次のページが届く。
    view.rerender(list(false, firstPage, true));
    view.rerender(list(false, withOlderPage, false));
    await nextFrame();
    await nextFrame();
    expect(readStatePosts).toHaveLength(0);

    // 復帰コミットが未読行 (index 11) を start で要求し、その位置を実際に書いたことを見る。
    const hiddenScroller = screen.getByTestId("message-scroll");
    virtualizerProbe.calls.length = 0;
    const writeProbe = captureScrollTopWrites(hiddenScroller);
    try {
      view.rerender(list(true, withOlderPage, false));
    } finally {
      writeProbe.restore();
    }
    // 古い履歴の取得待ちで保留した未読移動を、表示に戻った同じコミットで再開する。
    const visibleScroller = screen.getByTestId("message-scroll");
    expect(visibleScroller).toBe(hiddenScroller);
    expect(visibleScroller.clientHeight).toBeGreaterThan(0);
    expect(visibleScroller.scrollTop).toBeGreaterThan(50);
    expect(virtualizerProbe.calls).toContainEqual(
      expect.objectContaining({ kind: "offset", index: 11, align: "start" }),
    );
    expectUnreadPositionWritten(writeProbe.writes, 11);
    await waitFor(() => {
      const scroller = screen.getByTestId("message-scroll");
      const unreadRow = scroller.querySelector<HTMLElement>('[data-message-id="older-11"]');
      expect(unreadRow).toBeTruthy();
      expectUnreadAtViewportStart(scroller, "older-11");
      const viewport = scroller.getBoundingClientRect();
      const row = unreadRow!.getBoundingClientRect();
      expect(row.bottom).toBeGreaterThan(viewport.top + 1);
      expect(row.top).toBeLessThan(viewport.bottom - 1);
      expect(scroller.scrollTop).toBeGreaterThan(50);
    });
    await nextFrame();
    expect(readStatePosts).toHaveLength(0);
  } finally {
    focus.mockRestore();
    visibility.mockRestore();
  }
});

it.each([
  { update: "history only", withNewMessage: false },
  { update: "history and a new message", withNewMessage: true },
])("keeps the pending unread jump when receiving $update", async ({ withNewMessage }) => {
  await startMockServer();
  mockServer.use(
    http.get("*/api/channels/prepend-unread/read-state", () =>
      HttpResponse.json({
        channel_id: "prepend-unread",
        last_read_at: "2026-01-02T00:00:10Z",
        has_unread: true,
      }),
    ),
    http.post("*/api/channels/prepend-unread/read-state", () =>
      HttpResponse.json({
        data: { last_read_at: "2026-01-02T00:00:44Z" },
        txid: "1",
      }),
    ),
  );
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const noop = () => {};
  const message = (index: number): FeedMessage => ({
    id: `prepend-${index}`,
    user_id: "other",
    display_name: "Alice",
    parent_id: null,
    created_at: `2026-01-02 00:00:${String(index).padStart(2, "0")}.000`,
    content: `Message ${index}`,
  });
  // 最初のページは既読位置 (10 秒) より新しく、未読の先頭を含まない。
  const firstPage = Array.from({ length: 30 }, (_, index) => message(index + 15));
  const fullPage = Array.from({ length: withNewMessage ? 46 : 45 }, (_, index) => message(index));
  const onLoadOlder = vi.fn();
  const list = (messages: FeedMessage[]) => (
    <LocaleProvider>
      <div className="flex h-[400px] w-[360px] flex-col">
        <MessageList
          channelId="prepend-unread"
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
          hasOlder
          onLoadOlder={onLoadOlder}
        />
      </div>
    </LocaleProvider>
  );

  try {
    const view = render(list(firstPage));
    await waitFor(() => expect(onLoadOlder).toHaveBeenCalled());
    // 既読位置まで届いていないので、未読移動を保留したまま古いページを待っている。
    await screen.findByRole("separator", { name: "新着メッセージ" });
    await nextFrame();
    await nextFrame();

    // 未読の先頭を含むページが届くと、同じコミットで保留中の未読移動が再開する。
    // ここで以前のアンカー復元を始めると、遅れて戻す復元が未読位置を上書きする。
    view.rerender(list(fullPage));
    for (let frame = 0; frame < 8; frame++) await nextFrame();

    await waitFor(() => {
      const scroller = screen.getByTestId("message-scroll");
      const unreadRow = scroller.querySelector<HTMLElement>('[data-message-id="prepend-11"]');
      expect(unreadRow).toBeTruthy();
      const viewport = scroller.getBoundingClientRect();
      const row = unreadRow!.getBoundingClientRect();
      expect(row.top).toBeGreaterThanOrEqual(viewport.top - 4);
      expect(row.top).toBeLessThan(viewport.top + 48);
      expect(row.bottom).toBeGreaterThan(viewport.top + 1);
    });
  } finally {
    focus.mockRestore();
    visibility.mockRestore();
  }
});

it("preserves the reading anchor when a normal history page arrives while visible", async () => {
  const noop = () => {};
  const message = (index: number): FeedMessage => ({
    id: `anchor-${index}`,
    user_id: "other",
    display_name: "Alice",
    parent_id: null,
    created_at: `2026-01-02 00:00:${String(index).padStart(2, "0")}.000`,
    content: `Message ${index}\nLine one\nLine two`,
  });
  const firstPage = Array.from({ length: 50 }, (_, index) => message(index + 10));
  const fullPage = Array.from({ length: 60 }, (_, index) => message(index));
  const list = (messages: FeedMessage[]) => (
    <LocaleProvider>
      <div className="flex h-[400px] w-[360px] flex-col">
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
          hasOlder={false}
        />
      </div>
    </LocaleProvider>
  );

  const view = render(list(firstPage));
  const scroller = screen.getByTestId("message-scroll");
  await waitFor(() =>
    expect(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop).toBeLessThanOrEqual(
      1,
    ),
  );
  await nextFrame();
  await nextFrame();

  // 利用者が先頭まで戻る。通常の履歴追加では、この行の位置を保つ。
  scroller.scrollTop = 0;
  fireEvent.scroll(scroller);
  await waitFor(() => expect(scroller.querySelector('[data-message-id="anchor-10"]')).toBeTruthy());
  await nextFrame();
  const before = scroller
    .querySelector<HTMLElement>('[data-message-id="anchor-10"]')!
    .getBoundingClientRect().top;

  view.rerender(list(fullPage));
  await nextFrame();
  await nextFrame();

  await waitFor(() => {
    const anchor = scroller.querySelector<HTMLElement>('[data-message-id="anchor-10"]');
    expect(anchor).toBeTruthy();
    expect(Math.abs(anchor!.getBoundingClientRect().top - before)).toBeLessThanOrEqual(2);
  });
});

it.each([
  { scenario: "follows an own message when the old tail is deleted", ownTail: true },
  { scenario: "keeps the reading anchor when no own message arrives", ownTail: false },
  { scenario: "follows an own message before another arrival", ownTail: true, mixedArrivals: true },
  {
    scenario: "follows an own message after a completed link jump",
    ownTail: true,
    completedLink: true,
  },
  {
    scenario: "prioritizes a linked message over an own message",
    ownTail: true,
    targetId: "replace-tail-20",
  },
])(
  "$scenario with a prepared message list",
  async ({ ownTail, targetId, mixedArrivals, completedLink }) => {
    const noop = () => {};
    const message = (index: number, userId = "other"): FeedMessage => ({
      id: `replace-tail-${index}`,
      user_id: userId,
      display_name: userId === "me" ? "Me" : "Alice",
      parent_id: null,
      created_at: "2026-01-02 00:00:00.000",
      content: `Message ${index}\nLine one\nLine two`,
    });
    const firstPage = Array.from({ length: 50 }, (_, index) => message(index));
    // 古い履歴を先頭に足し、旧末尾を消し、末尾に新着を足す。先頭と末尾が
    // 同時に変わるため、位置復元では replace と分類される。
    const replacement = [
      message(-1),
      ...firstPage.slice(0, -1),
      ownTail ? message(50, "me") : message(50),
      ...(mixedArrivals ? [message(51)] : []),
    ];
    const list = (isActive: boolean, messages: FeedMessage[], target?: string) => (
      <LocaleProvider>
        <div
          style={{
            display: isActive ? "flex" : "none",
            flexDirection: "column",
            height: 400,
            width: 360,
          }}
        >
          <MessageList
            messages={messages}
            targetMessageId={target}
            isActive={isActive}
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
            hasOlder={false}
          />
        </div>
      </LocaleProvider>
    );

    const completedTarget = completedLink ? "replace-tail-20" : undefined;
    const view = render(list(true, firstPage, completedTarget));
    const scroller = screen.getByTestId("message-scroll");
    if (completedTarget) {
      await waitFor(() =>
        expect(
          scroller.querySelector(
            '[data-message-id="replace-tail-20"] [data-message-target-highlight]',
          ),
        ).toBeTruthy(),
      );
      view.rerender(list(true, [...firstPage, message(50, "me")], completedTarget));
      await waitFor(() => {
        expect(scroller.querySelector('[data-message-id="replace-tail-50"]')).toBeTruthy();
        expect(
          scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
        ).toBeLessThanOrEqual(2);
      });
      return;
    }
    await waitFor(() =>
      expect(
        scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
      ).toBeLessThanOrEqual(1),
    );
    await nextFrame();
    await nextFrame();

    fireEvent.wheel(scroller);
    scroller.scrollTop = Math.round(scroller.scrollHeight * 0.45);
    fireEvent.scroll(scroller);
    await nextFrame();

    const viewport = scroller.getBoundingClientRect();
    const anchor = Array.from(scroller.querySelectorAll<HTMLElement>("[data-message-id]")).find(
      (row) => {
        const bounds = row.getBoundingClientRect();
        return bounds.bottom > viewport.top && bounds.top < viewport.bottom;
      },
    );
    expect(anchor).toBeDefined();
    const anchorId = anchor!.dataset.messageId!;
    const before = anchor!.getBoundingClientRect().top - viewport.top;

    view.rerender(list(false, firstPage));
    await nextFrame();
    view.rerender(list(false, replacement));
    await nextFrame();
    await nextFrame();
    expect(scroller.clientHeight).toBe(0);

    view.rerender(list(true, replacement, targetId));
    if (targetId) {
      await waitFor(() => {
        const target = scroller.querySelector<HTMLElement>(`[data-message-id="${targetId}"]`);
        expect(target?.querySelector("[data-message-target-highlight]")).toBeTruthy();
        const bounds = target!.getBoundingClientRect();
        const visibleViewport = scroller.getBoundingClientRect();
        const viewportMid = (visibleViewport.top + visibleViewport.bottom) / 2;
        const targetMid = (bounds.top + bounds.bottom) / 2;
        expect(Math.abs(targetMid - viewportMid)).toBeLessThan(visibleViewport.height * 0.35);
      });
      return;
    }
    if (ownTail) {
      // 共有する行より後ろの自分の新着へ、表示復帰時に末尾追従する。
      await waitFor(() => {
        expect(scroller.querySelector('[data-message-id="replace-tail-50"]')).toBeTruthy();
        expect(
          scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
        ).toBeLessThanOrEqual(2);
      });
      expect(screen.queryByRole("button", { name: "新着メッセージ" })).toBeNull();
      return;
    }
    // 自分の新着がなければ、置換前の読書位置を復元し、新着を通知する。
    await waitFor(() => {
      const restored = scroller.querySelector<HTMLElement>(`[data-message-id="${anchorId}"]`);
      expect(restored).toBeTruthy();
      const offset = restored!.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      expect(Math.abs(offset - before)).toBeLessThanOrEqual(2);
    });
    expect(await screen.findByRole("button", { name: "新着メッセージ" })).toBeVisible();
  },
);

it("defers following an own message when the notes view opens before the frame", async () => {
  const noop = () => {};
  const message = (index: number, userId = "other"): FeedMessage => ({
    id: `deferred-frame-${index}`,
    user_id: userId,
    display_name: userId === "me" ? "Me" : "Alice",
    parent_id: null,
    created_at: `2026-01-02 00:00:${String(index).padStart(2, "0")}.000`,
    content: `Message ${index}\nLine one\nLine two`,
  });
  const firstPage = Array.from({ length: 50 }, (_, index) => message(index));
  const withOwnMessage = [...firstPage, message(50, "me")];
  const list = (isActive: boolean, messages: FeedMessage[]) => (
    <LocaleProvider>
      <div
        style={{
          // 非表示の判定は isActive。レイアウトを残して、末尾移動の呼び出し自体を観測する。
          display: "flex",
          flexDirection: "column",
          height: 400,
          width: 360,
        }}
      >
        <MessageList
          messages={messages}
          isActive={isActive}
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
          hasOlder={false}
        />
      </div>
    </LocaleProvider>
  );

  const view = render(list(true, firstPage));
  const scroller = screen.getByTestId("message-scroll");
  await waitFor(() =>
    expect(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop).toBeLessThanOrEqual(
      1,
    ),
  );
  await nextFrame();
  await nextFrame();

  // 履歴の途中を読んでいる状態で自分の新着が届き、そのフレームより先にノートへ移る。
  fireEvent.wheel(scroller);
  scroller.scrollTop = Math.round(scroller.scrollHeight * 0.45);
  fireEvent.scroll(scroller);
  await nextFrame();

  // scrollTop への書き込みを、末尾への移動だけに絞って数える。
  const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")!;
  const tailWrites: number[] = [];
  Object.defineProperty(scroller, "scrollTop", {
    configurable: true,
    get(this: HTMLElement) {
      return descriptor.get!.call(this);
    },
    set(this: HTMLElement, value: number) {
      const maxTop = Math.max(0, this.scrollHeight - this.clientHeight);
      if (Math.abs(value - maxTop) <= 0.5) tailWrites.push(value);
      descriptor.set!.call(this, value);
    },
  });
  try {
    view.rerender(list(true, withOwnMessage));
    // まだ履歴の途中にいるため、ここから末尾移動を呼べば必ず書き込みとして観測できる。
    expect(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop).toBeGreaterThan(48);
    tailWrites.length = 0;
    view.rerender(list(false, withOwnMessage));
    // 切り替え中の同期処理も、後続フレームも計測から除外しない。
    expect(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop).toBeGreaterThan(48);
    await nextFrame();
    await nextFrame();
    expect(scroller.clientHeight).toBeGreaterThan(0);
    expect(tailWrites).toEqual([]);
    expect(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop).toBeGreaterThan(48);

    // 予約済みの末尾移動を非表示中に実行せず、表示復帰時に一度だけ追従する。
    view.rerender(list(true, withOwnMessage));
    await waitFor(() => {
      expect(scroller.querySelector('[data-message-id="deferred-frame-50"]')).toBeTruthy();
      expect(
        scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
      ).toBeLessThanOrEqual(2);
    });
    expect(screen.queryByRole("button", { name: "新着メッセージ" })).toBeNull();
  } finally {
    Reflect.deleteProperty(scroller, "scrollTop");
  }
});

it("does not follow measured growth while inactive with a positive viewport", async () => {
  const noop = () => {};
  const message = (index: number): FeedMessage => ({
    id: `inactive-measure-${index}`,
    user_id: "other",
    display_name: "Alice",
    parent_id: null,
    created_at: new Date(Date.UTC(2026, 0, 2) + index * 1000).toISOString(),
    content: `Message ${index}\nLine one\nLine two`,
  });
  const initial = Array.from({ length: 60 }, (_, index) => message(index));
  const grown = [...initial, ...Array.from({ length: 10 }, (_, index) => message(60 + index))];
  const list = (isActive: boolean, messages: FeedMessage[], targetMessageId?: string) => (
    <LocaleProvider>
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          height: 400,
          width: 360,
          // display: none にせず、非表示中も正の高さが残るレイアウトを再現する。
          visibility: isActive ? "visible" : "hidden",
        }}
      >
        <MessageList
          messages={messages}
          targetMessageId={targetMessageId}
          isActive={isActive}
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
          hasOlder={false}
        />
      </div>
    </LocaleProvider>
  );

  const view = render(list(true, initial));
  const scroller = screen.getByTestId("message-scroll");
  const distanceFromBottom = () =>
    scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
  await waitFor(() => expect(distanceFromBottom()).toBeLessThanOrEqual(1));
  await nextFrame();
  await nextFrame();

  const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")!;
  const tailWrites: number[] = [];
  Object.defineProperty(scroller, "scrollTop", {
    configurable: true,
    get(this: HTMLElement) {
      return descriptor.get!.call(this);
    },
    set(this: HTMLElement, value: number) {
      const maxTop = Math.max(0, this.scrollHeight - this.clientHeight);
      if (Math.abs(value - maxTop) <= 0.5) tailWrites.push(value);
      descriptor.set!.call(this, value);
    },
  });
  try {
    view.rerender(list(false, initial));
    await nextFrame();
    expect(scroller.clientHeight).toBeGreaterThan(0);
    tailWrites.length = 0;

    // 非表示のまま行が増え、計測後の末尾再適用が走る状況でも scrollTop を書かない。
    view.rerender(list(false, grown));
    await nextFrame();
    await nextFrame();
    expect(tailWrites).toEqual([]);
    expect(distanceFromBottom()).toBeGreaterThan(48);

    // リンク先がなければ、表示復帰時は保留していた末尾追従を再開する。
    view.rerender(list(true, grown));
    await waitFor(() => expect(distanceFromBottom()).toBeLessThanOrEqual(2));
    expect(tailWrites.length).toBeGreaterThan(0);

    // 再び末尾から非表示にし、新着を足してリンク先も変える。
    tailWrites.length = 0;
    view.rerender(list(false, grown));
    const withTarget = [...grown, message(70)];
    view.rerender(list(false, withTarget, "inactive-measure-65"));
    await nextFrame();
    await nextFrame();
    expect(tailWrites).toEqual([]);

    // 復帰時は末尾ではなく、コミット済みのリンク先への移動を優先する。
    view.rerender(list(true, withTarget, "inactive-measure-65"));
    await waitFor(() => {
      const target = scroller.querySelector<HTMLElement>('[data-message-id="inactive-measure-65"]');
      expect(target?.querySelector("[data-message-target-highlight]")).toBeTruthy();
      const viewport = scroller.getBoundingClientRect();
      const bounds = target!.getBoundingClientRect();
      expect(bounds.bottom).toBeGreaterThan(viewport.top);
      expect(bounds.top).toBeLessThan(viewport.bottom);
    });
    expect(distanceFromBottom()).toBeGreaterThan(48);
  } finally {
    Reflect.deleteProperty(scroller, "scrollTop");
  }
});

it.each([
  {
    scenario: "with the list visible and another arrival",
    atBottom: false,
    hide: false,
    ownOnly: false,
    otherRemoved: false,
  },
  {
    scenario: "before the list is revealed with another arrival",
    atBottom: false,
    hide: true,
    ownOnly: false,
    otherRemoved: false,
  },
  {
    scenario: "after the other arrival was removed before the frame",
    atBottom: false,
    hide: false,
    ownOnly: false,
    otherRemoved: true,
  },
  {
    scenario: "when only the own message arrived",
    atBottom: false,
    hide: false,
    ownOnly: true,
    otherRemoved: false,
  },
  {
    scenario: "at the bottom before a visible target jump",
    atBottom: true,
    hide: false,
    ownOnly: false,
    otherRemoved: false,
  },
  {
    scenario: "at the bottom before a hidden target jump",
    atBottom: true,
    hide: true,
    ownOnly: false,
    otherRemoved: false,
  },
] as const)(
  "handles a target jump that outlives the own-message follow ($scenario)",
  async ({ hide, ownOnly, otherRemoved, atBottom }) => {
    const noop = () => {};
    const message = (index: number, userId = "other"): FeedMessage => ({
      id: `priority-follow-${index}`,
      user_id: userId,
      display_name: userId === "me" ? "Me" : "Alice",
      parent_id: null,
      created_at: `2026-01-02 00:00:${String(index).padStart(2, "0")}.000`,
      content: `Message ${index}`,
    });
    const firstPage = Array.from({ length: 50 }, (_, index) => message(index));
    const targetId = "priority-follow-20";
    // 自分と他者が同じ append で届く。他者が消えた場合と自分のみの場合も同じ経路で作る。
    const appended = ownOnly ? [message(50, "me")] : [message(50, "me"), message(51)];
    const renderedMessages = [...firstPage, ...appended];
    const ownMessageOnly = [...firstPage, message(50, "me")];
    const list = (isActive: boolean, messages: FeedMessage[]) => (
      <LocaleProvider>
        <div
          style={{
            display: isActive ? "flex" : "none",
            flexDirection: "column",
            height: 400,
            width: 360,
          }}
        >
          <MessageList
            messages={messages}
            targetMessageId={targetId}
            isActive={isActive}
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
            hasOlder={false}
          />
        </div>
      </LocaleProvider>
    );

    const view = render(list(true, firstPage));
    const scroller = screen.getByTestId("message-scroll");
    const targetInView = () => {
      const row = scroller.querySelector<HTMLElement>(`[data-message-id="${targetId}"]`);
      if (!row) return false;
      const viewport = scroller.getBoundingClientRect();
      const bounds = row.getBoundingClientRect();
      return bounds.bottom > viewport.top && bounds.top < viewport.bottom;
    };
    try {
      await waitFor(() =>
        expect(
          scroller.querySelector(`[data-message-id="${targetId}"] [data-message-target-highlight]`),
        ).toBeTruthy(),
      );
      await nextFrame();
      await nextFrame();

      if (atBottom) {
        await scrollToBottomAndSettle(scroller);
      } else {
        fireEvent.wheel(scroller);
        scroller.scrollTop = 0;
        fireEvent.scroll(scroller);
        await nextFrame();
        expect(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop).toBeGreaterThan(
          48,
        );
      }

      // 末尾追従のフレームを実行せずに保持し、その前に同じリンクの再クリックを届かせる。
      const frames = new Map<number, FrameRequestCallback>();
      let frameId = 0;
      const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
        frames.set(++frameId, callback);
        return frameId;
      });
      const cancel = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
        frames.delete(id);
      });
      const runFrames = async () => {
        for (let round = 0; round < 8; round++) {
          const batch = [...frames.keys()];
          if (batch.length === 0) return;
          await act(async () => {
            for (const id of batch) {
              const callback = frames.get(id);
              if (!callback) continue;
              frames.delete(id);
              callback(performance.now());
            }
          });
        }
      };
      try {
        view.rerender(list(true, renderedMessages));
        act(() => requestMessageJump(targetId));
        if (otherRemoved) {
          // 予約済みフレームの前に他者の 51 を消す。最初から存在しなかった ownOnly と区別する。
          view.rerender(list(true, ownMessageOnly));
        }
        if (hide) view.rerender(list(false, renderedMessages));
        await runFrames();
        if (hide) {
          raf.mockRestore();
          cancel.mockRestore();
          view.rerender(list(true, renderedMessages));
        }
      } finally {
        raf.mockRestore();
        cancel.mockRestore();
      }

      await waitFor(() => expect(targetInView()).toBe(true));
      await waitFor(() =>
        expect(
          scroller.querySelector(`[data-message-id="${targetId}"] [data-message-target-highlight]`),
        ).toBeTruthy(),
      );
      // 自分と他者の同時 append でも、リンク移動が勝った以上は末尾へ追従しない。
      expect(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop).toBeGreaterThan(
        48,
      );

      if (otherRemoved || ownOnly) {
        await nextFrame();
        await nextFrame();
        expect(screen.queryByRole("button", { name: "新着メッセージ" })).toBeNull();
        expect(
          screen.queryByText(/Message \d+/, {
            selector: '[role="status"][aria-live="polite"]',
          }),
        ).toBeNull();
        return;
      }

      expect(await screen.findByRole("button", { name: "新着メッセージ" })).toBeVisible();
      expect(
        screen.getByText(/Message 51/, {
          selector: '[role="status"][aria-live="polite"]',
        }),
      ).toBeInTheDocument();

      // 末尾へ実際に移った後は、同じ新着を二重に案内しない。
      await scrollToBottomAndSettle(scroller);
      await waitFor(() =>
        expect(screen.queryByRole("button", { name: "新着メッセージ" })).toBeNull(),
      );
      expect(
        screen.queryByText(/Message 51/, {
          selector: '[role="status"][aria-live="polite"]',
        }),
      ).toBeNull();
    } finally {
      view.unmount();
    }
  },
);

/** 新着ボタンと同じ末尾移動を、スクロールイベントとして再現する。 */
async function scrollToBottomAndSettle(scroller: HTMLElement) {
  await act(async () => {
    scroller.scrollTop = scroller.scrollHeight;
    fireEvent.scroll(scroller);
    await Promise.resolve();
  });
}

it.each([
  {
    scenario: "restores the pre-prepend anchor when both own messages disappear",
    keep: "none",
    target: false,
    zeroHeightHidden: false,
    hideBeforeFrame: false,
  },
  {
    scenario: "restores the pre-prepend anchor after a zero-height hidden period",
    keep: "none",
    target: false,
    zeroHeightHidden: true,
    hideBeforeFrame: false,
  },
  {
    scenario: "keeps the fallback anchor when the frame runs after hiding again",
    keep: "none",
    target: false,
    zeroHeightHidden: true,
    hideBeforeFrame: true,
  },
  {
    scenario: "keeps following when the inherited own message A remains",
    keep: "a",
    target: false,
    zeroHeightHidden: false,
    hideBeforeFrame: false,
  },
  {
    scenario: "keeps following when the new own message B remains",
    keep: "b",
    target: false,
    zeroHeightHidden: false,
    hideBeforeFrame: false,
  },
  {
    scenario: "gives a link target priority over the fallback anchor",
    keep: "none",
    target: true,
    zeroHeightHidden: false,
    hideBeforeFrame: false,
  },
] as const)(
  "inherits a deferred own message when another own message arrives on return ($scenario)",
  async ({ keep, target, zeroHeightHidden, hideBeforeFrame }) => {
    const noop = () => {};
    const message = (index: number, userId = "other"): FeedMessage => ({
      id: `inherited-own-${index}`,
      user_id: userId,
      display_name: userId === "me" ? "Me" : "Alice",
      parent_id: null,
      created_at: new Date(Date.UTC(2026, 0, 2) + index * 1000).toISOString(),
      content: `Message ${index}\nLine one\nLine two`,
    });
    const firstPage = Array.from({ length: 50 }, (_, index) => message(index + 20));
    const olderPage = Array.from({ length: 20 }, (_, index) => message(index));
    const ownA = message(70, "me");
    const ownB = message(71, "me");
    const targetId = "inherited-own-30";
    const list = (isActive: boolean, messages: FeedMessage[], targetMessageId?: string) => (
      <LocaleProvider>
        <div
          style={{
            // 既定では isActive だけで隠し、高さが残る経路も再現する。
            display: isActive || !zeroHeightHidden ? "flex" : "none",
            flexDirection: "column",
            height: 400,
            width: 360,
          }}
        >
          <MessageList
            messages={messages}
            targetMessageId={targetMessageId}
            isActive={isActive}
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
            hasOlder={false}
          />
        </div>
      </LocaleProvider>
    );

    const view = render(list(true, firstPage));
    const scroller = screen.getByTestId("message-scroll");
    await waitFor(() =>
      expect(
        scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
      ).toBeLessThanOrEqual(1),
    );
    await nextFrame();
    await nextFrame();

    // 履歴の途中を読んでいる状態でノートを開き、自分の投稿 A を非表示中に受け取る。
    fireEvent.wheel(scroller);
    scroller.scrollTop = Math.round(scroller.scrollHeight * 0.45);
    fireEvent.scroll(scroller);
    await nextFrame();
    const viewport = scroller.getBoundingClientRect();
    const anchor = Array.from(scroller.querySelectorAll<HTMLElement>("[data-message-id]")).find(
      (row) => {
        const bounds = row.getBoundingClientRect();
        return bounds.bottom > viewport.top && bounds.top < viewport.bottom;
      },
    );
    expect(anchor).toBeDefined();
    const anchorId = anchor!.dataset.messageId!;
    const before = anchor!.getBoundingClientRect().top - viewport.top;

    view.rerender(list(false, firstPage));
    await nextFrame();
    // 非表示中に古い履歴が先頭へ追加され、そのあとで自分の投稿 A が届く。
    view.rerender(list(false, [...olderPage, ...firstPage, ownA]));
    await nextFrame();
    if (zeroHeightHidden) expect(scroller.clientHeight).toBe(0);
    else expect(scroller.clientHeight).toBeGreaterThan(0);

    // 復帰と同じ描画で自分の投稿 B も届き、フレームより先に A と B が取り消される。
    const frames = new Map<number, FrameRequestCallback>();
    let frameId = 0;
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.set(++frameId, callback);
      return frameId;
    });
    const cancel = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      frames.delete(id);
    });
    const runFrames = async () => {
      for (let index = 0; index < 8; index++) {
        const batch = [...frames.keys()];
        await act(async () => {
          for (const id of batch) {
            const callback = frames.get(id);
            if (!callback) continue;
            frames.delete(id);
            callback(performance.now());
          }
        });
      }
    };
    const finalMessages =
      keep === "a"
        ? [...olderPage, ...firstPage, ownA]
        : keep === "b"
          ? [...olderPage, ...firstPage, ownB]
          : [...olderPage, ...firstPage];
    try {
      view.rerender(list(true, [...olderPage, ...firstPage, ownA, ownB]));
      if (hideBeforeFrame) {
        // 追従フレームより前に再び隠れ、その中で A と B が取り消される。
        view.rerender(list(false, [...olderPage, ...firstPage, ownA, ownB]));
        view.rerender(list(false, finalMessages));
        await runFrames();
        raf.mockRestore();
        cancel.mockRestore();
        view.rerender(list(true, finalMessages));
      } else {
        view.rerender(list(true, finalMessages, target ? targetId : undefined));
        await runFrames();
      }
    } finally {
      raf.mockRestore();
      cancel.mockRestore();
    }

    if (target) {
      // リンク先への移動が優先され、引き継いだフォールバックアンカーで打ち消さない。
      await waitFor(() => {
        const targetRow = scroller.querySelector<HTMLElement>(`[data-message-id="${targetId}"]`);
        expect(targetRow?.querySelector("[data-message-target-highlight]")).toBeTruthy();
        const bounds = targetRow!.getBoundingClientRect();
        const currentViewport = scroller.getBoundingClientRect();
        expect(bounds.bottom).toBeGreaterThan(currentViewport.top);
        expect(bounds.top).toBeLessThan(currentViewport.bottom);
      });
    } else if (keep === "none") {
      // 古い履歴が先頭へ追加される前の読書位置を、同じ行とオフセットで保つ。
      await waitFor(() => {
        const restored = scroller.querySelector<HTMLElement>(`[data-message-id="${anchorId}"]`);
        expect(restored).toBeTruthy();
        const offset = restored!.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
        expect(Math.abs(offset - before)).toBeLessThanOrEqual(2);
      });
      expect(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop).toBeGreaterThan(
        48,
      );
    } else {
      // 自分の投稿が 1 件でも残っている場合は、従来どおり末尾へ追従する。
      await waitFor(() => {
        expect(
          scroller.querySelector(`[data-message-id="${keep === "a" ? ownA.id : ownB.id}"]`),
        ).toBeTruthy();
        expect(
          scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
        ).toBeLessThanOrEqual(2);
      });
    }
  },
);

it.each([
  {
    scenario: "announces the newer surviving other message after the own follow is cancelled",
    keepOwn: false,
    otherB: true,
    hiddenAgain: false,
    expected: "newer",
  },
  {
    scenario: "suppresses announcements while the own message still follows the tail",
    keepOwn: true,
    otherB: true,
    hiddenAgain: false,
    expected: "none",
  },
  {
    scenario: "does not announce when every other arrival was deleted",
    keepOwn: false,
    otherB: false,
    hiddenAgain: false,
    expected: "none",
  },
  {
    scenario: "restores the latest arrival after hiding again before the frame",
    keepOwn: false,
    otherB: true,
    hiddenAgain: true,
    expected: "newer",
  },
] as const)(
  "keeps the latest surviving other-user arrival when a deferred follow is cancelled ($scenario)",
  async ({ keepOwn, otherB: includesOtherB, hiddenAgain, expected }) => {
    const noop = () => {};
    const message = (index: number, userId = "other", content?: string): FeedMessage => ({
      id: `pending-follow-${index}`,
      user_id: userId,
      display_name: userId === "me" ? "Me" : "Alice",
      parent_id: null,
      created_at: new Date(Date.UTC(2026, 0, 2) + index * 1000).toISOString(),
      content: content ?? `Message ${index}\nLine one\nLine two`,
    });
    const basePage = Array.from({ length: 50 }, (_, index) => message(index));
    const hiddenOtherA = message(50, "other", "Hidden other A");
    const ownM = message(51, "me", "My own follow");
    const otherB = message(52, "other", "New other B");
    const list = (isActive: boolean, messages: FeedMessage[]) => (
      <LocaleProvider>
        <div
          style={{
            display: isActive ? "flex" : "none",
            flexDirection: "column",
            height: 400,
            width: 360,
          }}
        >
          <MessageList
            messages={messages}
            isActive={isActive}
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
            hasOlder={false}
          />
        </div>
      </LocaleProvider>
    );
    const liveStatus = '[role="status"][aria-live="polite"]';

    const view = render(list(true, basePage));
    const scroller = screen.getByTestId("message-scroll");
    const distanceFromBottom = () =>
      scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
    await waitFor(() => expect(distanceFromBottom()).toBeLessThanOrEqual(1));
    await nextFrame();
    await nextFrame();

    // 履歴の途中を読んでいる状態でノートを開き、他者の投稿 A を非表示中に受け取る。
    fireEvent.wheel(scroller);
    scroller.scrollTop = Math.round(scroller.scrollHeight * 0.45);
    fireEvent.scroll(scroller);
    await nextFrame();
    expect(distanceFromBottom()).toBeGreaterThan(48);
    view.rerender(list(false, [...basePage, hiddenOtherA]));
    await nextFrame();
    expect(scroller.clientHeight).toBe(0);

    const frames = new Map<number, FrameRequestCallback>();
    let frameId = 0;
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.set(++frameId, callback);
      return frameId;
    });
    const cancel = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      frames.delete(id);
    });
    const runFrames = async () => {
      for (let round = 0; round < 8; round++) {
        const batch = [...frames.keys()];
        await act(async () => {
          for (const id of batch) {
            const callback = frames.get(id);
            if (!callback) continue;
            frames.delete(id);
            callback(performance.now());
          }
        });
      }
    };
    try {
      // 復帰と同じ描画で自分の投稿 M が届き、末尾追従のフレームを予約する。
      view.rerender(list(true, [...basePage, hiddenOtherA, ownM]));

      if (hiddenAgain) {
        // フレームより前に再び隠れ、M の削除と新しい他者の投稿 B が非表示中に届く。
        view.rerender(list(false, [...basePage, hiddenOtherA]));
        view.rerender(list(false, [...basePage, hiddenOtherA, otherB]));
        await runFrames();
        raf.mockRestore();
        cancel.mockRestore();
        expect(
          screen.queryByText(/Hidden other A|New other B/, { selector: liveStatus }),
        ).toBeNull();
        view.rerender(list(true, [...basePage, hiddenOtherA, otherB]));
      } else {
        const finalMessages = keepOwn
          ? [...basePage, hiddenOtherA, ownM, otherB]
          : includesOtherB
            ? [...basePage, hiddenOtherA, otherB]
            : basePage;
        // フレームより前に M が消え、A より新しい他者の投稿 B が通常の更新で届く。
        view.rerender(list(true, finalMessages));
        // 追従の確定前には、まだ何も読み上げず新着ボタンも出さない。
        expect(document.querySelector(liveStatus)).toBeEmptyDOMElement();
        expect(screen.queryByRole("button", { name: "新着メッセージ" })).toBeNull();
        await runFrames();
      }
    } finally {
      raf.mockRestore();
      cancel.mockRestore();
    }

    if (expected === "newer") {
      // フレーム確定後は A ではなく、現在の一覧に残る最新の B を案内する。
      await waitFor(() => {
        expect(screen.getByRole("button", { name: "新着メッセージ" })).toBeVisible();
        expect(screen.getByText(/New other B/, { selector: liveStatus })).toBeInTheDocument();
      });
      expect(screen.queryByText(/Hidden other A/, { selector: liveStatus })).toBeNull();
      expect(distanceFromBottom()).toBeGreaterThan(48);
    } else if (keepOwn) {
      // M が残って末尾へ移動する場合は、A も B も通知しない。
      await waitFor(() => {
        expect(scroller.querySelector(`[data-message-id="${ownM.id}"]`)).toBeTruthy();
        expect(distanceFromBottom()).toBeLessThanOrEqual(2);
      });
      await nextFrame();
      expect(screen.queryByRole("button", { name: "新着メッセージ" })).toBeNull();
      expect(document.querySelector(liveStatus)).toBeEmptyDOMElement();
    } else {
      // A も M も消えて残った新着がないため、通知も新着ボタンも出さない。
      await nextFrame();
      await nextFrame();
      expect(screen.queryByRole("button", { name: "新着メッセージ" })).toBeNull();
      expect(document.querySelector(liveStatus)).toBeEmptyDOMElement();
    }
  },
);

it("applies a target link when an active viewport recovers from zero height", async () => {
  const noop = () => {};
  const message = (index: number): FeedMessage => ({
    id: `height-target-${index}`,
    user_id: "other",
    display_name: "Alice",
    parent_id: null,
    created_at: `2026-01-02 00:00:${String(index).padStart(2, "0")}.000`,
    content: `Message ${index}\nLine one\nLine two`,
  });
  const messages = Array.from({ length: 60 }, (_, index) => message(index));
  const list = (isActive: boolean, isVisible: boolean) => (
    <LocaleProvider>
      <div
        className="flex w-[360px] flex-col"
        style={{ display: isVisible ? "flex" : "none", height: 400 }}
      >
        <MessageList
          messages={messages}
          targetMessageId="height-target-30"
          isActive={isActive}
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
          hasOlder={false}
        />
      </div>
    </LocaleProvider>
  );

  const view = render(list(false, false));
  const scroller = screen.getByTestId("message-scroll");
  expect(scroller.clientHeight).toBe(0);

  // 表示に戻ったコミットではまだ高さ0。その後に高さだけが回復する。
  view.rerender(list(true, false));
  await nextFrame();
  expect(scroller.clientHeight).toBe(0);

  view.rerender(list(true, true));
  await waitFor(() => {
    const target = scroller.querySelector<HTMLElement>('[data-message-id="height-target-30"]');
    expect(target?.querySelector("[data-message-target-highlight]")).toBeTruthy();
    const viewport = scroller.getBoundingClientRect();
    const bounds = target!.getBoundingClientRect();
    const viewportMid = (viewport.top + viewport.bottom) / 2;
    const targetMid = (bounds.top + bounds.bottom) / 2;
    expect(Math.abs(targetMid - viewportMid)).toBeLessThan(viewport.height * 0.35);
  });
});

it("does not align an initial target while the notes view is hidden", async () => {
  clearChannelMeasurementCache();
  const noop = () => {};
  const message = (index: number): FeedMessage => ({
    id: `inactive-target-${index}`,
    user_id: "other",
    display_name: "Alice",
    parent_id: null,
    created_at: `2026-01-02 00:00:${String(index).padStart(2, "0")}.000`,
    content: `Message ${index}\nLine one\nLine two`,
  });
  const messages = Array.from({ length: 60 }, (_, index) => message(index));
  const list = (isActive: boolean) => (
    <LocaleProvider>
      <div className="flex h-[400px] w-[360px] flex-col">
        <MessageList
          messages={messages}
          targetMessageId="inactive-target-30"
          isActive={isActive}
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
          hasOlder={false}
        />
      </div>
    </LocaleProvider>
  );

  const view = render(list(false));
  const scroller = screen.getByTestId("message-scroll");
  await nextFrame();
  await nextFrame();
  const target = scroller.querySelector<HTMLElement>('[data-message-id="inactive-target-30"]');
  expect(target).toBeTruthy();
  const inactiveViewport = scroller.getBoundingClientRect();
  const inactiveTarget = target!.getBoundingClientRect();
  // 非表示のまま中央寄せしない。推定位置のまま待ち、表示復帰時の効果で移動する。
  expect(
    (inactiveTarget.top + inactiveTarget.bottom) / 2 -
      (inactiveViewport.top + inactiveViewport.bottom) / 2,
  ).toBeGreaterThan(40);

  view.rerender(list(true));
  await waitFor(() => {
    const visible = scroller.querySelector<HTMLElement>('[data-message-id="inactive-target-30"]');
    expect(visible?.querySelector("[data-message-target-highlight]")).toBeTruthy();
    const viewport = scroller.getBoundingClientRect();
    const bounds = visible!.getBoundingClientRect();
    const viewportMid = (viewport.top + viewport.bottom) / 2;
    const targetMid = (bounds.top + bounds.bottom) / 2;
    expect(Math.abs(targetMid - viewportMid)).toBeLessThan(viewport.height * 0.35);
  });
});

it.each([
  { scenario: "keeps a tail replacement silent at the bottom", visibleReplacement: "bottom" },
  { scenario: "announces a tail replacement from history", visibleReplacement: "history" },
  { scenario: "restores the reading anchor", targetMessageId: undefined },
  { scenario: "prioritizes the linked message on reveal", targetMessageId: "hidden-anchor-10" },
  { scenario: "announces a new message while restoring the reading anchor", appendOnReveal: true },
  { scenario: "follows an own message received while hidden", ownAppendWhileHidden: true },
  { scenario: "announces an append when opening a link from the bottom", targetFromBottom: true },
  {
    scenario: "announces an earlier hidden append when a link overrides bottom following",
    ownAppendWhileHidden: true,
    targetOnReveal: "hidden-anchor-10",
    appendBeforeReveal: true,
  },
  {
    scenario: "uses the edited text of a deferred notification",
    ownAppendWhileHidden: true,
    targetOnReveal: "hidden-anchor-10",
    appendBeforeReveal: true,
    pendingChange: "edit",
  },
  {
    scenario: "omits notifications for deleted deferred messages",
    ownAppendWhileHidden: true,
    targetOnReveal: "hidden-anchor-10",
    appendBeforeReveal: true,
    pendingChange: "delete",
  },
  {
    scenario: "announces a replacement at the tail",
    ownAppendWhileHidden: true,
    targetOnReveal: "hidden-anchor-10",
    appendBeforeReveal: true,
    pendingChange: "replaceLatest",
  },
  {
    scenario: "announces a surviving deferred message",
    ownAppendWhileHidden: true,
    targetOnReveal: "hidden-anchor-10",
    appendBeforeReveal: true,
    pendingChange: "deleteLatest",
    separateAppends: true,
  },
  {
    scenario: "announces a surviving batched message",
    ownAppendWhileHidden: true,
    targetOnReveal: "hidden-anchor-10",
    appendBeforeReveal: true,
    pendingChange: "deleteLatest",
  },
  {
    scenario: "announces a new message when a link overrides deferred bottom following",
    ownAppendWhileHidden: true,
    targetOnReveal: "hidden-anchor-10",
  },
])(
  "$scenario when history arrives during the notes view",
  async ({
    visibleReplacement,
    targetMessageId,
    appendOnReveal,
    ownAppendWhileHidden,
    targetOnReveal,
    targetFromBottom,
    appendBeforeReveal,
    pendingChange,
    separateAppends,
  }) => {
    const noop = () => {};
    const message = (index: number): FeedMessage => ({
      id: `hidden-anchor-${index}`,
      user_id: "other",
      display_name: "Alice",
      parent_id: null,
      created_at: `2026-01-02 00:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(
        index % 60,
      ).padStart(2, "0")}.000`,
      content: `Message ${index}\nLine one\nLine two`,
    });
    const firstPage = Array.from({ length: 50 }, (_, index) => message(index + 30));
    const olderPageOne = Array.from({ length: 65 }, (_, index) => message(index + 15));
    const olderPageTwo = Array.from({ length: 80 }, (_, index) => message(index));
    const list = (isActive: boolean, messages: FeedMessage[], target?: string) => (
      <LocaleProvider>
        <div
          style={{
            display: isActive ? "flex" : "none",
            flexDirection: "column",
            height: 400,
            width: 360,
          }}
        >
          <MessageList
            messages={messages}
            targetMessageId={target}
            isActive={isActive}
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
            hasOlder={false}
          />
        </div>
      </LocaleProvider>
    );

    const view = render(list(true, firstPage));
    const scroller = screen.getByTestId("message-scroll");
    await waitFor(() =>
      expect(
        scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
      ).toBeLessThanOrEqual(1),
    );
    await nextFrame();
    await nextFrame();

    if (visibleReplacement) {
      fireEvent.wheel(scroller);
      if (visibleReplacement === "history") {
        scroller.scrollTop = Math.round(scroller.scrollHeight * 0.45);
        fireEvent.scroll(scroller);
        await nextFrame();
      }
      const replacement = [...firstPage.slice(0, -1), message(80)];
      view.rerender(list(true, replacement));
      const liveStatus = '[role="status"][aria-live="polite"]';
      if (visibleReplacement === "history") {
        expect(await screen.findByRole("button", { name: "新着メッセージ" })).toBeVisible();
        expect(screen.getByText(/Message 80/, { selector: liveStatus })).toBeInTheDocument();
      } else {
        await waitFor(() => {
          expect(scroller.querySelector('[data-message-id="hidden-anchor-80"]')).toBeTruthy();
          expect(
            scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
          ).toBeLessThanOrEqual(2);
          expect(screen.queryByRole("button", { name: "新着メッセージ" })).toBeNull();
          expect(screen.queryByText(/Message 80/, { selector: liveStatus })).toBeNull();
        });
      }
      return;
    }

    if (targetFromBottom) {
      view.rerender(list(true, [...firstPage, message(80)], "hidden-anchor-45"));
      await waitFor(() => {
        expect(
          scroller.querySelector(
            '[data-message-id="hidden-anchor-45"] [data-message-target-highlight]',
          ),
        ).toBeTruthy();
        expect(screen.getByRole("button", { name: "新着メッセージ" })).toBeVisible();
        expect(
          screen.getByText(/Message 80/, { selector: '[role="status"][aria-live="polite"]' }),
        ).toBeInTheDocument();
      });
      return;
    }

    // ユーザーがスクロールを始めると、初回表示の位置補正が終わる。
    fireEvent.wheel(scroller);
    scroller.scrollTop = Math.round(scroller.scrollHeight * 0.45);
    fireEvent.scroll(scroller);
    await nextFrame();

    // 一部だけ見えている行も含め、先頭の可視行と表示領域上端からの距離を記録する。
    const viewport = scroller.getBoundingClientRect();
    const anchor = Array.from(scroller.querySelectorAll<HTMLElement>("[data-message-id]")).find(
      (row) => {
        const bounds = row.getBoundingClientRect();
        return bounds.bottom > viewport.top && bounds.top < viewport.bottom;
      },
    );
    expect(anchor).toBeDefined();
    const anchorId = anchor!.dataset.messageId!;
    const before = anchor!.getBoundingClientRect().top - viewport.top;
    fireEvent.scroll(scroller);

    // ノート表示中に、通常の過去履歴ページが 2 回に分けて届く。
    view.rerender(list(false, olderPageOne));
    await nextFrame();
    if (targetMessageId) {
      // 表示復帰・過去ログの追加・リンク先の変更を同じ描画で反映する。
      view.rerender(list(true, olderPageTwo, targetMessageId));
      for (let frame = 0; frame < 8; frame++) await nextFrame();
      await waitFor(() => {
        const target = scroller.querySelector<HTMLElement>(
          `[data-message-id="${targetMessageId}"]`,
        );
        expect(target?.querySelector("[data-message-target-highlight]")).toBeTruthy();
        const viewport = scroller.getBoundingClientRect();
        const bounds = target!.getBoundingClientRect();
        expect(bounds.top).toBeGreaterThanOrEqual(viewport.top);
        expect(bounds.bottom).toBeLessThanOrEqual(viewport.bottom);
      });
      return;
    }
    view.rerender(list(false, olderPageTwo));
    await nextFrame();
    await nextFrame();
    expect(scroller.clientHeight).toBe(0);

    if (ownAppendWhileHidden) {
      const received = [...olderPageTwo, { ...message(80), user_id: "me" }];
      view.rerender(list(false, received));
      await nextFrame();
      if (targetOnReveal) {
        const firstAppend = [...received, message(81)];
        const latest =
          pendingChange === "deleteLatest" ? [...firstAppend, message(82)] : firstAppend;
        if (separateAppends) {
          view.rerender(list(false, firstAppend));
          await nextFrame();
        }
        if (appendBeforeReveal) {
          view.rerender(list(false, latest));
          await nextFrame();
        }
        const replaced = [...received, message(82)];
        if (pendingChange === "replaceLatest") {
          view.rerender(list(false, replaced));
          await nextFrame();
        }
        const revealed =
          pendingChange === "delete"
            ? received
            : pendingChange === "edit"
              ? [...received, { ...message(81), content: "Edited newest message" }]
              : pendingChange === "deleteLatest"
                ? firstAppend
                : pendingChange === "replaceLatest"
                  ? replaced
                  : latest;
        view.rerender(list(true, revealed, targetOnReveal));
        await waitFor(() => {
          const target = scroller.querySelector<HTMLElement>(
            `[data-message-id="${targetOnReveal}"]`,
          );
          expect(target?.querySelector("[data-message-target-highlight]")).toBeTruthy();
          const viewport = scroller.getBoundingClientRect();
          const bounds = target!.getBoundingClientRect();
          expect(bounds.top).toBeGreaterThanOrEqual(viewport.top);
          expect(bounds.bottom).toBeLessThanOrEqual(viewport.bottom);
        });
        const liveStatus = '[role="status"][aria-live="polite"]';
        if (pendingChange === "delete") {
          expect(screen.queryByRole("button", { name: "新着メッセージ" })).toBeNull();
          expect(screen.queryByText(/Message 81/, { selector: liveStatus })).toBeNull();
        } else {
          expect(screen.getByRole("button", { name: "新着メッセージ" })).toBeVisible();
          expect(
            screen.getByText(
              pendingChange === "edit"
                ? /Edited newest message/
                : pendingChange === "replaceLatest"
                  ? /Message 82/
                  : /Message 81/,
              { selector: liveStatus },
            ),
          ).toBeInTheDocument();
        }
        return;
      }
      view.rerender(list(true, received));
      await waitFor(() => {
        expect(
          scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
        ).toBeLessThanOrEqual(2);
        expect(scroller.querySelector('[data-message-id="hidden-anchor-80"]')).toBeTruthy();
      });
      return;
    }

    // 表示に戻したとき、記録した行が同じ画面座標に戻る。
    view.rerender(list(true, appendOnReveal ? [...olderPageTwo, message(80)] : olderPageTwo));
    await waitFor(() => {
      const restored = scroller.querySelector<HTMLElement>(`[data-message-id="${anchorId}"]`);
      expect(restored).toBeTruthy();
      const offset = restored!.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      expect(Math.abs(offset - before)).toBeLessThanOrEqual(2);
    });
    if (appendOnReveal) {
      expect(screen.getByRole("button", { name: "新着メッセージ" })).toBeVisible();
      expect(
        screen.getByText(/Message 80/, { selector: '[role="status"][aria-live="polite"]' }),
      ).toBeInTheDocument();
    }
  },
);

it.each([
  { scenario: "uses the edited body", pendingChange: "edit" },
  { scenario: "drops a deleted arrival", pendingChange: "delete" },
  { scenario: "uses the latest surviving arrival", pendingChange: "deleteLatest" },
  { scenario: "drops an arrival deleted with its batch", pendingChange: "deleteBatch" },
  { scenario: "uses a replacement at the tail", pendingChange: "replaceLatest" },
  { scenario: "uses the latest arrival in a batch", pendingChange: "batch" },
  {
    scenario: "uses the latest message when the whole hidden window is replaced",
    pendingChange: "replaceWindow",
  },
  {
    scenario: "ignores an older window that replaces the hidden list",
    pendingChange: "olderWindow",
  },
] as const)(
  "keeps new messages after returning from the notes view ($scenario)",
  async ({ pendingChange }) => {
    const noop = () => {};
    const message = (
      index: number,
      content = `Message ${index}\nLine one\nLine two`,
    ): FeedMessage => ({
      id: `hidden-arrival-${index}`,
      user_id: "other",
      display_name: "Alice",
      parent_id: null,
      created_at: new Date(Date.UTC(2026, 0, 2) + index * 1000).toISOString(),
      content,
    });
    const olderMessage = (index: number): FeedMessage => ({
      ...message(0),
      id: `hidden-arrival-old-${index}`,
      created_at: `2026-01-01 00:00:${String(index % 60).padStart(2, "0")}.000`,
      content: `Older message ${index}`,
    });
    const firstPage = Array.from({ length: 50 }, (_, index) => message(index));
    const list = (isActive: boolean, messages: FeedMessage[]) => (
      <LocaleProvider>
        <div
          style={{
            display: isActive ? "flex" : "none",
            flexDirection: "column",
            height: 400,
            width: 360,
          }}
        >
          <MessageList
            messages={messages}
            isActive={isActive}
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
            hasOlder={false}
          />
        </div>
      </LocaleProvider>
    );

    const view = render(list(true, firstPage));
    const scroller = screen.getByTestId("message-scroll");
    await waitFor(() =>
      expect(
        scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
      ).toBeLessThanOrEqual(1),
    );
    await nextFrame();
    await nextFrame();

    // 履歴の途中を読んでいる状態でノートを開く。末尾追従の予約はない。
    fireEvent.wheel(scroller);
    scroller.scrollTop = Math.round(scroller.scrollHeight * 0.45);
    fireEvent.scroll(scroller);
    await nextFrame();
    expect(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop).toBeGreaterThan(48);

    view.rerender(list(false, firstPage));
    await nextFrame();

    let hiddenMessages: FeedMessage[];
    if (pendingChange === "batch") {
      hiddenMessages = [...firstPage, message(50), message(51)];
    } else if (pendingChange === "replaceWindow") {
      hiddenMessages = Array.from({ length: 50 }, (_, index) => message(50 + index));
    } else if (pendingChange === "olderWindow") {
      hiddenMessages = Array.from({ length: 50 }, (_, index) => olderMessage(index));
    } else {
      hiddenMessages = [...firstPage, message(50)];
      view.rerender(list(false, hiddenMessages));
      await nextFrame();
      if (pendingChange === "edit") {
        hiddenMessages = [...firstPage, message(50, "Edited after the notes view opened")];
      } else if (pendingChange === "delete") {
        hiddenMessages = firstPage;
      } else if (pendingChange === "deleteLatest") {
        hiddenMessages = [...firstPage, message(50), message(51)];
        view.rerender(list(false, hiddenMessages));
        await nextFrame();
        hiddenMessages = [...firstPage, message(50)];
      } else if (pendingChange === "deleteBatch") {
        hiddenMessages = [...firstPage, message(50), message(51)];
        view.rerender(list(false, hiddenMessages));
        await nextFrame();
        hiddenMessages = firstPage;
      } else if (pendingChange === "replaceLatest") {
        hiddenMessages = [...firstPage, message(52)];
      }
    }
    view.rerender(list(false, hiddenMessages));
    await nextFrame();
    expect(scroller.clientHeight).toBe(0);
    const liveStatus = '[role="status"][aria-live="polite"]';
    // 非表示中に届いた本文（編集・置換を含む）は、その場で通知に確定しない。
    expect(document.querySelector(liveStatus)).toBeEmptyDOMElement();

    view.rerender(list(true, hiddenMessages));
    if (
      pendingChange === "delete" ||
      pendingChange === "deleteBatch" ||
      pendingChange === "olderWindow"
    ) {
      // 復帰時に予約されたフレーム（末尾追従の取り消しなど）を実行し終えてから、
      // 遅れて新着通知が出ていないことを確かめる。直後の waitFor だけでは、
      // ボタンがまだ無い時点で通過してしまう。
      await act(async () => {
        await nextFrame();
      });
      await nextFrame();
      expect(screen.queryByRole("button", { name: "新着メッセージ" })).toBeNull();
      expect(document.querySelector(liveStatus)).toBeEmptyDOMElement();
      expect(
        screen.queryByText(/Message 50|Message 51|Older message/, { selector: liveStatus }),
      ).toBeNull();
    } else {
      const expected =
        pendingChange === "edit"
          ? /Edited after the notes view opened/
          : pendingChange === "replaceLatest"
            ? /Message 52/
            : pendingChange === "replaceWindow"
              ? /Message 99/
              : pendingChange === "batch"
                ? /Message 51/
                : /Message 50/;
      await waitFor(() => {
        expect(screen.getByRole("button", { name: "新着メッセージ" })).toBeVisible();
        expect(screen.getByText(expected, { selector: liveStatus })).toBeInTheDocument();
      });
      if (pendingChange === "edit" || pendingChange === "replaceLatest") {
        expect(screen.queryByText(/Message 50/, { selector: liveStatus })).not.toBeInTheDocument();
      }
      if (pendingChange !== "batch") {
        expect(screen.queryByText(/Message 51/, { selector: liveStatus })).not.toBeInTheDocument();
      }
    }
    // 通知のために末尾へ移動していない。
    expect(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop).toBeGreaterThan(48);
  },
);

it.each([
  { scenario: "hidden", appendArrival: false },
  { scenario: "visible", appendArrival: false },
  { scenario: "hidden with a same-timestamp arrival", appendArrival: true },
] as const)(
  "does not announce a rolled-back deletion as a new message ($scenario)",
  async ({ scenario, appendArrival }) => {
    const hidden = scenario.startsWith("hidden");
    const noop = () => {};
    const message = (index: number, createdAt?: string): FeedMessage => ({
      id: `rollback-${index}`,
      user_id: "other",
      display_name: "Alice",
      parent_id: null,
      created_at: createdAt ?? new Date(Date.UTC(2026, 0, 2) + index * 1000).toISOString(),
      content: `Message ${index}\nLine one\nLine two`,
    });
    const base = Array.from({ length: 20 }, (_, index) => message(index));
    // B (18) を楽観削除したあと、同じ更新で B を戻し C (19) を削除する。
    const afterDelete = base.filter((row) => row.id !== "rollback-18");
    const finalRows = [
      ...base.slice(0, 18),
      message(18),
      ...(appendArrival ? [message(20, base[19]!.created_at)] : []),
    ];
    const list = (isActive: boolean, rows: FeedMessage[]) => (
      <LocaleProvider>
        <div
          style={{
            display: isActive ? "flex" : "none",
            flexDirection: "column",
            height: 400,
            width: 360,
          }}
        >
          <MessageList
            messages={rows}
            isActive={isActive}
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
            hasOlder={false}
          />
        </div>
      </LocaleProvider>
    );
    const view = render(list(true, base));
    const scroller = screen.getByTestId("message-scroll");
    const liveStatus = '[role="status"][aria-live="polite"]';
    const distanceFromBottom = () =>
      scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
    await waitFor(() => expect(distanceFromBottom()).toBeLessThanOrEqual(1));
    await nextFrame();
    await nextFrame();
    fireEvent.wheel(scroller);
    scroller.scrollTop = Math.round(scroller.scrollHeight * 0.45);
    fireEvent.scroll(scroller);
    await nextFrame();
    expect(distanceFromBottom()).toBeGreaterThan(48);

    view.rerender(list(hidden ? false : true, afterDelete));
    await nextFrame();
    if (hidden) {
      view.rerender(list(false, finalRows));
      await nextFrame();
      expect(scroller.clientHeight).toBe(0);
      view.rerender(list(true, finalRows));
    } else {
      view.rerender(list(true, finalRows));
    }

    if (appendArrival) {
      await waitFor(() => {
        expect(screen.getByRole("button", { name: "新着メッセージ" })).toBeVisible();
        expect(screen.getByText(/Message 20/, { selector: liveStatus })).toBeInTheDocument();
        // 戻った B は新着ではない。
        expect(screen.queryByText(/Message 18/, { selector: liveStatus })).toBeNull();
      });
    } else {
      // 復帰時に予約されたフレームを流してから、遅れて通知されないことを確かめる。
      await act(async () => {
        await nextFrame();
      });
      await nextFrame();
      expect(screen.queryByRole("button", { name: "新着メッセージ" })).toBeNull();
      expect(document.querySelector(liveStatus)).toBeEmptyDOMElement();
    }
  },
);

it.each([{ restored: true }, { restored: false }])(
  "announces a hidden arrival rolled back after another hidden arrival is deleted (restored: $restored)",
  async ({ restored }) => {
    const noop = () => {};
    const message = (index: number): FeedMessage => ({
      id: `hidden-rollback-${index}`,
      user_id: "other",
      display_name: "Alice",
      parent_id: null,
      created_at: `2026-01-02 00:00:${String(index).padStart(2, "0")}.000`,
      content:
        index === 30
          ? "Restored hidden arrival"
          : index === 31
            ? "Deleted hidden arrival"
            : `Message ${index}`,
    });
    const base = Array.from({ length: 30 }, (_, index) => message(index));
    const withB = [...base, message(30)];
    const withBC = [...withB, message(31)];
    const withoutB = [...base, message(31)];
    const list = (isActive: boolean, rows: FeedMessage[]) => (
      <LocaleProvider>
        <div
          style={{
            display: isActive ? "flex" : "none",
            flexDirection: "column",
            height: 400,
            width: 360,
          }}
        >
          <MessageList
            messages={rows}
            isActive={isActive}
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
            hasOlder={false}
          />
        </div>
      </LocaleProvider>
    );

    const view = render(list(true, base));
    const scroller = screen.getByTestId("message-scroll");
    const distanceFromBottom = () =>
      scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
    await waitFor(() => expect(distanceFromBottom()).toBeLessThanOrEqual(1));
    await nextFrame();
    await nextFrame();
    fireEvent.wheel(scroller);
    scroller.scrollTop = Math.round(scroller.scrollHeight * 0.45);
    fireEvent.scroll(scroller);
    await nextFrame();
    expect(distanceFromBottom()).toBeGreaterThan(48);

    // 履歴の途中でノートを開き、他者の新着 B, C を非表示中に受け取る。
    view.rerender(list(false, base));
    await nextFrame();
    view.rerender(list(false, withB));
    await nextFrame();
    view.rerender(list(false, withBC));
    await nextFrame();
    // B を楽観削除する。C が残るため、B は末尾の追加範囲に戻らない。
    view.rerender(list(false, withoutB));
    await nextFrame();
    if (restored) {
      // B の削除をロールバックし、そのあと C を削除する。
      view.rerender(list(false, withBC));
      await nextFrame();
      view.rerender(list(false, withB));
      await nextFrame();
    } else {
      // B は削除されたまま。C も削除して通知候補が残らないことを確かめる。
      view.rerender(list(false, base));
      await nextFrame();
    }
    expect(scroller.clientHeight).toBe(0);

    view.rerender(list(true, restored ? withB : base));
    if (restored) {
      await waitFor(() => {
        expect(screen.getByRole("button", { name: "新着メッセージ" })).toBeVisible();
        expect(
          screen.getByText(/Restored hidden arrival/, {
            selector: '[role="status"][aria-live="polite"]',
          }),
        ).toBeInTheDocument();
      });
      // 通知のために末尾へ移動しない。
      expect(distanceFromBottom()).toBeGreaterThan(48);
    } else {
      await act(async () => {
        await nextFrame();
      });
      await nextFrame();
      expect(screen.queryByRole("button", { name: "新着メッセージ" })).toBeNull();
      expect(document.querySelector('[role="status"][aria-live="polite"]')).toBeEmptyDOMElement();
    }
  },
);

it("moves and highlights a target row that arrives during the notes view", async () => {
  await startMockServer();
  mockServer.use(
    http.get("*/api/channels/hidden-target/read-state", () =>
      HttpResponse.json({
        channel_id: "hidden-target",
        last_read_at: "2026-01-02T00:00:10Z",
        has_unread: true,
      }),
    ),
    http.post("*/api/channels/hidden-target/read-state", () =>
      HttpResponse.json({
        data: { last_read_at: "2026-01-02T00:00:44Z" },
        txid: "1",
      }),
    ),
  );
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const noop = () => {};
  const message = (index: number): FeedMessage => ({
    id: `hidden-target-${index}`,
    user_id: "other",
    display_name: "Alice",
    parent_id: null,
    created_at: `2026-01-02 00:00:${String(index).padStart(2, "0")}.000`,
    content: `Message ${index}`,
  });
  const firstPage = Array.from({ length: 30 }, (_, index) => message(index + 15));
  const fullPage = Array.from({ length: 45 }, (_, index) =>
    index === 30 ? { ...message(index), id: "target-during-notes" } : message(index),
  );
  const onLoadOlder = vi.fn();
  const list = (isActive: boolean, messages: FeedMessage[]) => (
    <LocaleProvider>
      <div
        style={{
          display: isActive ? "flex" : "none",
          flexDirection: "column",
          height: 400,
          width: 360,
        }}
      >
        <MessageList
          channelId="hidden-target"
          targetMessageId="target-during-notes"
          messages={messages}
          isActive={isActive}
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
          hasOlder
          onLoadOlder={onLoadOlder}
        />
      </div>
    </LocaleProvider>
  );

  try {
    const view = render(list(true, firstPage));
    await waitFor(() => expect(onLoadOlder).toHaveBeenCalled());
    await nextFrame();
    await nextFrame();

    // 対象の行はノート表示中に届く。非表示のまま移動を完了すると、
    // 表示に戻ってもスクロール済みの印だけが残り、中央寄せと強調が動かない。
    view.rerender(list(false, fullPage));
    await nextFrame();
    await nextFrame();
    expect(screen.getByTestId("message-scroll").clientHeight).toBe(0);

    view.rerender(list(true, fullPage));
    await waitFor(() => {
      const scroller = screen.getByTestId("message-scroll");
      const target = scroller.querySelector<HTMLElement>('[data-message-id="target-during-notes"]');
      expect(target).toBeTruthy();
      expect(target!.querySelector("[data-message-target-highlight]")).toBeTruthy();
      const viewport = scroller.getBoundingClientRect();
      const bounds = target!.getBoundingClientRect();
      const viewportMid = (viewport.top + viewport.bottom) / 2;
      const targetMid = (bounds.top + bounds.bottom) / 2;
      // 明示した対象を中央に置き、未読の先頭への移動より優先する。
      expect(Math.abs(targetMid - viewportMid)).toBeLessThan(viewport.height * 0.35);
    });
  } finally {
    focus.mockRestore();
    visibility.mockRestore();
  }
});

it.each([{ hidden: false }, { hidden: true }])(
  "follows the bottom when one append batch contains an own message and another arrival (hidden: $hidden)",
  async ({ hidden }) => {
    const noop = () => {};
    const message = (index: number, userId = "other"): FeedMessage => ({
      id: `batch-own-${index}`,
      user_id: userId,
      display_name: userId === "me" ? "Me" : "Alice",
      parent_id: null,
      created_at: `2026-01-02 00:00:${String(index).padStart(2, "0")}.000`,
      content: `Message ${index}`,
    });
    const firstPage = Array.from({ length: 50 }, (_, index) => message(index));
    const batch = [...firstPage, message(50, "me"), message(51)];
    const list = (isActive: boolean, messages: FeedMessage[]) => (
      <LocaleProvider>
        <div
          style={{
            display: isActive ? "flex" : "none",
            flexDirection: "column",
            height: 400,
            width: 360,
          }}
        >
          <MessageList
            messages={messages}
            isActive={isActive}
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
            hasOlder={false}
          />
        </div>
      </LocaleProvider>
    );

    const view = render(list(true, firstPage));
    const scroller = screen.getByTestId("message-scroll");
    await waitFor(() =>
      expect(
        scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
      ).toBeLessThanOrEqual(1),
    );
    await nextFrame();
    await nextFrame();

    // 履歴の途中を読んでから、自分の投稿と他者の投稿を同じ append で受け取る。
    fireEvent.wheel(scroller);
    scroller.scrollTop = Math.round(scroller.scrollHeight * 0.45);
    fireEvent.scroll(scroller);
    await nextFrame();

    if (hidden) {
      view.rerender(list(false, firstPage));
      await nextFrame();
      view.rerender(list(false, batch));
      await nextFrame();
      await nextFrame();
      expect(scroller.clientHeight).toBe(0);
      view.rerender(list(true, batch));
    } else {
      view.rerender(list(true, batch));
    }

    await waitFor(() => {
      expect(scroller.querySelector('[data-message-id="batch-own-51"]')).toBeTruthy();
      expect(
        scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
      ).toBeLessThanOrEqual(2);
    });
    expect(screen.queryByRole("button", { name: "新着メッセージ" })).toBeNull();
  },
);

it.each([{ deleted: true }, { deleted: false }])(
  "cancels deferred own-message bottom following when the message is deleted while hidden (deleted: $deleted)",
  async ({ deleted }) => {
    const noop = () => {};
    const message = (index: number, userId = "other"): FeedMessage => ({
      id: `deferred-own-${index}`,
      user_id: userId,
      display_name: userId === "me" ? "Me" : "Alice",
      parent_id: null,
      created_at: `2026-01-02 00:00:${String(index).padStart(2, "0")}.000`,
      content: `Message ${index}`,
    });
    const firstPage = Array.from({ length: 50 }, (_, index) => message(index));
    const withOwnMessage = [...firstPage, message(50, "me")];
    const list = (isActive: boolean, messages: FeedMessage[]) => (
      <LocaleProvider>
        <div
          style={{
            display: isActive ? "flex" : "none",
            flexDirection: "column",
            height: 400,
            width: 360,
          }}
        >
          <MessageList
            messages={messages}
            isActive={isActive}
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
            hasOlder={false}
          />
        </div>
      </LocaleProvider>
    );

    const view = render(list(true, firstPage));
    const scroller = screen.getByTestId("message-scroll");
    await waitFor(() =>
      expect(
        scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
      ).toBeLessThanOrEqual(1),
    );
    await nextFrame();
    await nextFrame();

    fireEvent.wheel(scroller);
    scroller.scrollTop = Math.round(scroller.scrollHeight * 0.45);
    fireEvent.scroll(scroller);
    await nextFrame();
    const viewport = scroller.getBoundingClientRect();
    const anchor = Array.from(scroller.querySelectorAll<HTMLElement>("[data-message-id]")).find(
      (row) => {
        const bounds = row.getBoundingClientRect();
        return bounds.bottom > viewport.top && bounds.top < viewport.bottom;
      },
    );
    expect(anchor).toBeDefined();
    const anchorId = anchor!.dataset.messageId!;
    const before = anchor!.getBoundingClientRect().top - viewport.top;

    view.rerender(list(false, firstPage));
    await nextFrame();
    view.rerender(list(false, withOwnMessage));
    await nextFrame();
    if (deleted) {
      view.rerender(list(false, firstPage));
      await nextFrame();
    }
    await nextFrame();
    expect(scroller.clientHeight).toBe(0);

    view.rerender(list(true, deleted ? firstPage : withOwnMessage));
    if (deleted) {
      // 自分の投稿が消えたら末尾へは動かず、非表示前の読書位置へ戻る。
      await waitFor(() => {
        const restored = scroller.querySelector<HTMLElement>(`[data-message-id="${anchorId}"]`);
        expect(restored).toBeTruthy();
        const offset = restored!.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
        expect(Math.abs(offset - before)).toBeLessThanOrEqual(2);
      });
      expect(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop).toBeGreaterThan(
        48,
      );
    } else {
      await waitFor(() => {
        expect(scroller.querySelector('[data-message-id="deferred-own-50"]')).toBeTruthy();
        expect(
          scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
        ).toBeLessThanOrEqual(2);
      });
    }
  },
);

it("resumes an unfinished anchor restoration after the notes view opens mid-restore", async () => {
  const noop = () => {};
  const message = (index: number): FeedMessage => ({
    id: `unfinished-anchor-${index}`,
    user_id: "other",
    display_name: "Alice",
    parent_id: null,
    created_at: `2026-01-02 00:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(
      index % 60,
    ).padStart(2, "0")}.000`,
    content: `Message ${index}\nLine one\nLine two`,
  });
  const firstPage = Array.from({ length: 50 }, (_, index) => message(index + 20));
  const older = Array.from({ length: 20 }, (_, index) => message(index));
  const fullPage = [...older, ...firstPage];
  const list = (isActive: boolean, messages: FeedMessage[]) => (
    <LocaleProvider>
      <div
        style={{
          display: isActive ? "flex" : "none",
          flexDirection: "column",
          height: 400,
          width: 360,
        }}
      >
        <MessageList
          messages={messages}
          isActive={isActive}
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
          hasOlder={false}
        />
      </div>
    </LocaleProvider>
  );

  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  let scrollerElement: HTMLElement | null = null;
  let setActive!: (active: boolean) => void;
  let hideOnNextCommit = false;
  let reservation = { restoreFrames: 0, scrollTop: 0 };
  function Harness({ messages }: { messages: FeedMessage[] }) {
    const [active, setActiveState] = useState(true);
    setActive = setActiveState;
    useLayoutEffect(() => {
      if (!hideOnNextCommit) return;
      hideOnNextCommit = false;
      // MessageList のレイアウト効果の後、同じコミットで復元開始と予約を観測してから隠す。
      reservation = {
        restoreFrames: Array.from(frames.values()).filter((callback) => callback.name === "restore")
          .length,
        scrollTop: scrollerElement?.scrollTop ?? 0,
      };
      setActiveState(false);
    });
    return list(active, messages);
  }

  const view = render(<Harness messages={firstPage} />);
  const scroller = screen.getByTestId("message-scroll");
  scrollerElement = scroller;
  await waitFor(() =>
    expect(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop).toBeLessThanOrEqual(
      1,
    ),
  );
  await nextFrame();
  await nextFrame();
  // 初期配置の収束が終わるまで待ち、その後のスクロールをアンカーとして記録させる。
  for (let frame = 0; frame < 8; frame++) await nextFrame();

  fireEvent.wheel(scroller);
  scroller.scrollTop = Math.round(scroller.scrollHeight * 0.45);
  fireEvent.scroll(scroller);
  await nextFrame();
  const viewport = scroller.getBoundingClientRect();
  const anchor = Array.from(scroller.querySelectorAll<HTMLElement>("[data-message-id]")).find(
    (row) => {
      const bounds = row.getBoundingClientRect();
      return bounds.bottom > viewport.top && bounds.top < viewport.bottom;
    },
  );
  expect(anchor).toBeDefined();
  const anchorId = anchor!.dataset.messageId!;
  const before = anchor!.getBoundingClientRect().top - viewport.top;
  const scrollTopBeforePrepend = scroller.scrollTop;

  // 古い履歴の追加でアンカー復元が始まった直後、rAF が収束する前にノートへ移る。
  const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    frames.set(++frameId, callback);
    return frameId;
  });
  const cancel = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    frames.delete(id);
  });
  try {
    hideOnNextCommit = true;
    view.rerender(<Harness messages={fullPage} />);
    // 汎用のフレーム待ちではなく、復元関数そのものが予約され、実行前に隠れたことを見る。
    expect(reservation.restoreFrames).toBeGreaterThan(0);
    expect(reservation.scrollTop).toBeGreaterThan(scrollTopBeforePrepend);
    expect(scroller.clientHeight).toBe(0);
    expect(
      Array.from(frames.values()).filter((callback) => callback.name === "restore").length,
    ).toBe(0);
  } finally {
    raf.mockRestore();
    cancel.mockRestore();
  }
  await nextFrame();
  await nextFrame();

  await act(async () => {
    setActive(true);
  });
  await waitFor(() => {
    const restored = scroller.querySelector<HTMLElement>(`[data-message-id="${anchorId}"]`);
    expect(restored).toBeTruthy();
    const offset = restored!.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    expect(Math.abs(offset - before)).toBeLessThanOrEqual(2);
  });
});

it("stops a reveal anchor restoration when the same target link is applied", async () => {
  const noop = () => {};
  const message = (index: number): FeedMessage => ({
    id: `target-anchor-${index}`,
    user_id: "other",
    display_name: "Alice",
    parent_id: null,
    created_at: `2026-01-02 00:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(
      index % 60,
    ).padStart(2, "0")}.000`,
    content: `Message ${index}\nLine one\nLine two`,
  });
  const firstPage = Array.from({ length: 50 }, (_, index) => message(index + 20));
  const older = Array.from({ length: 20 }, (_, index) => message(index));
  const fullPage = [...older, ...firstPage];
  const targetId = "target-anchor-50";
  const list = (isActive: boolean, rows: FeedMessage[]) => (
    <LocaleProvider>
      <div
        style={{
          display: isActive ? "flex" : "none",
          flexDirection: "column",
          height: 400,
          width: 360,
        }}
      >
        <MessageList
          messages={rows}
          targetMessageId={targetId}
          isActive={isActive}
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
          hasOlder={false}
        />
      </div>
    </LocaleProvider>
  );

  const view = render(list(true, firstPage));
  const scroller = screen.getByTestId("message-scroll");
  await waitFor(() =>
    expect(
      scroller.querySelector(`[data-message-id="${targetId}"] [data-message-target-highlight]`),
    ).toBeTruthy(),
  );
  await nextFrame();
  await nextFrame();

  // 対象を一度表示したあと、別の行 A まで戻ってノートを開く。
  fireEvent.wheel(scroller);
  scroller.scrollTop = 0;
  fireEvent.scroll(scroller);
  await nextFrame();
  await nextFrame();
  const viewportBefore = scroller.getBoundingClientRect();
  const anchor = Array.from(scroller.querySelectorAll<HTMLElement>("[data-message-id]")).find(
    (row) => {
      const bounds = row.getBoundingClientRect();
      return bounds.bottom > viewportBefore.top && bounds.top < viewportBefore.bottom;
    },
  );
  expect(anchor).toBeDefined();

  view.rerender(list(false, firstPage));
  await nextFrame();
  // 非表示中に古い履歴が届き、復帰時のアンカー復元が A を対象に始まる。
  view.rerender(list(false, fullPage));
  await nextFrame();
  await nextFrame();
  expect(scroller.clientHeight).toBe(0);

  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    frames.set(++frameId, callback);
    return frameId;
  });
  const cancel = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    frames.delete(id);
  });
  try {
    view.rerender(list(true, fullPage));
    expect(
      Array.from(frames.values()).filter((callback) => callback.name === "restore").length,
    ).toBeGreaterThan(0);
    // ノート内から同じ対象のリンクを選び直したとき、ChannelScreen が復帰後に送る要求。
    act(() => requestMessageJump(targetId));
    for (let round = 0; round < 8; round++) {
      const batch = [...frames.keys()];
      if (batch.length === 0) break;
      await act(async () => {
        for (const id of batch) {
          const callback = frames.get(id);
          if (!callback) continue;
          frames.delete(id);
          callback(performance.now());
        }
      });
    }
  } finally {
    raf.mockRestore();
    cancel.mockRestore();
  }
  await nextFrame();
  await nextFrame();

  await waitFor(() => {
    const target = scroller.querySelector<HTMLElement>(`[data-message-id="${targetId}"]`);
    expect(target).toBeTruthy();
    expect(target!.querySelector("[data-message-target-highlight]")).toBeTruthy();
    const viewport = scroller.getBoundingClientRect();
    const bounds = target!.getBoundingClientRect();
    const viewportMid = (viewport.top + viewport.bottom) / 2;
    const targetMid = (bounds.top + bounds.bottom) / 2;
    // 復帰時に始まった A の復元フレームが、同じ対象への移動を打ち消していない。
    expect(Math.abs(targetMid - viewportMid)).toBeLessThan(viewport.height * 0.35);
  });
});

it("keeps the reveal anchor restoration while the target row is not in the list", async () => {
  const noop = () => {};
  const message = (index: number): FeedMessage => ({
    id: `target-anchor-${index}`,
    user_id: "other",
    display_name: "Alice",
    parent_id: null,
    created_at: `2026-01-02 00:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(
      index % 60,
    ).padStart(2, "0")}.000`,
    content: `Message ${index}\nLine one\nLine two`,
  });
  const firstPage = Array.from({ length: 50 }, (_, index) => message(index + 20));
  const older = Array.from({ length: 20 }, (_, index) => message(index));
  const fullPage = [...older, ...firstPage];
  const list = (isActive: boolean, rows: FeedMessage[]) => (
    <LocaleProvider>
      <div
        style={{
          display: isActive ? "flex" : "none",
          flexDirection: "column",
          height: 400,
          width: 360,
        }}
      >
        <MessageList
          messages={rows}
          targetMessageId="target-anchor-late"
          isActive={isActive}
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
          hasOlder={false}
        />
      </div>
    </LocaleProvider>
  );

  const view = render(list(true, firstPage));
  const scroller = screen.getByTestId("message-scroll");
  await waitFor(() =>
    expect(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop).toBeLessThanOrEqual(
      1,
    ),
  );
  await nextFrame();
  await nextFrame();
  fireEvent.wheel(scroller);
  scroller.scrollTop = 0;
  fireEvent.scroll(scroller);
  await nextFrame();
  await nextFrame();
  const viewportBefore = scroller.getBoundingClientRect();
  const anchor = Array.from(scroller.querySelectorAll<HTMLElement>("[data-message-id]")).find(
    (row) => {
      const bounds = row.getBoundingClientRect();
      return bounds.bottom > viewportBefore.top && bounds.top < viewportBefore.bottom;
    },
  );
  expect(anchor).toBeDefined();
  const anchorId = anchor!.dataset.messageId!;
  const anchorOffsetBefore = anchor!.getBoundingClientRect().top - viewportBefore.top;

  view.rerender(list(false, firstPage));
  await nextFrame();
  view.rerender(list(false, fullPage));
  await nextFrame();
  await nextFrame();
  expect(scroller.clientHeight).toBe(0);

  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    frames.set(++frameId, callback);
    return frameId;
  });
  const cancel = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    frames.delete(id);
  });
  try {
    view.rerender(list(true, fullPage));
    expect(
      Array.from(frames.values()).filter((callback) => callback.name === "restore").length,
    ).toBeGreaterThan(0);
    // 対象行がまだ一覧にない。復元を止めず、対象が届くまで A を保つ。
    act(() => requestMessageJump("target-anchor-late"));
    for (let round = 0; round < 8; round++) {
      const batch = [...frames.keys()];
      if (batch.length === 0) break;
      await act(async () => {
        for (const id of batch) {
          const callback = frames.get(id);
          if (!callback) continue;
          frames.delete(id);
          callback(performance.now());
        }
      });
    }
  } finally {
    raf.mockRestore();
    cancel.mockRestore();
  }
  await nextFrame();
  await nextFrame();

  await waitFor(() => {
    const restored = scroller.querySelector<HTMLElement>(`[data-message-id="${anchorId}"]`);
    expect(restored).toBeTruthy();
    const offset = restored!.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    expect(Math.abs(offset - anchorOffsetBefore)).toBeLessThanOrEqual(2);
  });
  expect(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop).toBeGreaterThan(48);
});

it("keeps the anchor when an active viewport becomes zero height before the restore frame", async () => {
  const noop = () => {};
  const message = (index: number): FeedMessage => ({
    id: `zero-anchor-${index}`,
    user_id: "other",
    display_name: "Alice",
    parent_id: null,
    created_at: `2026-01-02 00:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(
      index % 60,
    ).padStart(2, "0")}.000`,
    content: `Message ${index}\nLine one\nLine two`,
  });
  const firstPage = Array.from({ length: 50 }, (_, index) => message(index + 20));
  const older = Array.from({ length: 20 }, (_, index) => message(index));
  const fullPage = [...older, ...firstPage];
  const list = (messages: FeedMessage[], visible: boolean) => (
    <LocaleProvider>
      <div
        style={{
          display: visible ? "flex" : "none",
          flexDirection: "column",
          height: 400,
          width: 360,
        }}
      >
        <MessageList
          messages={messages}
          isActive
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
          hasOlder={false}
        />
      </div>
    </LocaleProvider>
  );
  function Harness({ messages, visible }: { messages: FeedMessage[]; visible: boolean }) {
    return list(messages, visible);
  }

  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  const view = render(<Harness messages={firstPage} visible />);
  const wrapper = view.container.firstElementChild as HTMLDivElement;
  const scroller = screen.getByTestId("message-scroll");
  await waitFor(() =>
    expect(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop).toBeLessThanOrEqual(
      1,
    ),
  );
  for (let frame = 0; frame < 8; frame++) await nextFrame();

  fireEvent.wheel(scroller);
  scroller.scrollTop = Math.round(scroller.scrollHeight * 0.45);
  fireEvent.scroll(scroller);
  await nextFrame();
  const viewport = scroller.getBoundingClientRect();
  const anchor = Array.from(scroller.querySelectorAll<HTMLElement>("[data-message-id]")).find(
    (row) => {
      const bounds = row.getBoundingClientRect();
      return bounds.bottom > viewport.top && bounds.top < viewport.bottom;
    },
  );
  expect(anchor).toBeDefined();
  const anchorId = anchor!.dataset.messageId!;
  const before = anchor!.getBoundingClientRect().top - viewport.top;

  // 既に予約済みの実フレームの取消しと、これから記録するフレームのIDを衝突させない。
  frameId = requestAnimationFrame(noop);
  cancelAnimationFrame(frameId);
  const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    frames.set(++frameId, callback);
    return frameId;
  });
  const cancel = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    frames.delete(id);
  });
  try {
    // 古い履歴の追加で復元フレームを予約する。
    view.rerender(<Harness messages={fullPage} visible />);
    const restoreFrame = [...frames.entries()].find(([, callback]) => callback.name === "restore");
    expect(restoreFrame).toBeDefined();

    // isActive は true のまま、React の更新を挟まず高さだけを失う。予約したフレームは
    // 取り消されずに残るので、予約が生きていることを確かめてから実行する。
    wrapper.style.display = "none";
    expect(scroller.clientHeight).toBe(0);
    const [id] = restoreFrame!;
    const queued = frames.get(id);
    expect(queued).toBeDefined();
    frames.delete(id);
    act(() => queued!(performance.now()));
    // 高さ0のフレームはアンカーを消費せず、次の復元も予約しない。
    expect([...frames.values()].filter((frame) => frame.name === "restore")).toHaveLength(0);
  } finally {
    raf.mockRestore();
    cancel.mockRestore();
  }

  // 高さの回復を ResizeObserver が通知したら、同じ行と距離へ復元を再開する。
  wrapper.style.display = "flex";
  await waitFor(() => {
    const restored = scroller.querySelector<HTMLElement>(`[data-message-id="${anchorId}"]`);
    expect(restored).toBeTruthy();
    const offset = restored!.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    expect(Math.abs(offset - before)).toBeLessThanOrEqual(2);
  });
});

it("waits for a nonzero viewport before auto-backfilling a short list", async () => {
  const noop = () => {};
  const onLoadOlder = vi.fn();
  const message = (index: number): FeedMessage => ({
    id: `backfill-${index}`,
    user_id: "other",
    display_name: "Alice",
    parent_id: null,
    created_at: `2026-01-02 00:00:${String(index).padStart(2, "0")}.000`,
    content: `Message ${index}`,
  });
  const short = [message(0), message(1)];
  const long = Array.from({ length: 60 }, (_, index) => message(index));
  const list = (messages: FeedMessage[], visible: boolean) => (
    <LocaleProvider>
      <div
        className="flex w-[360px] flex-col"
        style={{ display: visible ? "flex" : "none", height: 400 }}
      >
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
          hasOlder
          onLoadOlder={onLoadOlder}
        />
      </div>
    </LocaleProvider>
  );

  const view = render(list(short, false));
  const scroller = screen.getByTestId("message-scroll");
  expect(scroller.clientHeight).toBe(0);
  await nextFrame();
  await nextFrame();
  expect(onLoadOlder).not.toHaveBeenCalled();

  view.rerender(list(short, true));
  await waitFor(() => expect(scroller.clientHeight).toBeGreaterThan(0));
  await waitFor(() => expect(onLoadOlder).toHaveBeenCalledTimes(1));

  view.unmount();
  onLoadOlder.mockClear();
  const longView = render(list(long, false));
  const longScroller = screen.getByTestId("message-scroll");
  expect(longScroller.clientHeight).toBe(0);
  await nextFrame();
  await nextFrame();
  expect(onLoadOlder).not.toHaveBeenCalled();

  longView.rerender(list(long, true));
  await waitFor(() => expect(longScroller.clientHeight).toBeGreaterThan(0));
  await nextFrame();
  await nextFrame();
  expect(onLoadOlder).not.toHaveBeenCalled();
});

it("preserves the reading anchor when older history prepends and a hidden own message is deleted before reveal", async () => {
  const noop = () => {};
  const message = (index: number, userId = "other"): FeedMessage => ({
    id: `hidden-prepend-own-${index}`,
    user_id: userId,
    display_name: userId === "me" ? "Me" : "Alice",
    parent_id: null,
    created_at: `2026-01-02 00:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(
      index % 60,
    ).padStart(2, "0")}.000`,
    content: `Message ${index}`,
  });
  const basePage = Array.from({ length: 50 }, (_, index) => message(index + 20));
  const ownMsg = message(70, "me");
  const older = Array.from({ length: 20 }, (_, index) => message(index));
  const list = (isActive: boolean, messages: FeedMessage[]) => (
    <LocaleProvider>
      <div
        style={{
          display: isActive ? "flex" : "none",
          flexDirection: "column",
          height: 400,
          width: 360,
        }}
      >
        <MessageList
          messages={messages}
          isActive={isActive}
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
          hasOlder={false}
        />
      </div>
    </LocaleProvider>
  );

  const view = render(list(true, basePage));
  const scroller = screen.getByTestId("message-scroll");
  await waitFor(() =>
    expect(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop).toBeLessThanOrEqual(
      1,
    ),
  );
  await nextFrame();
  await nextFrame();

  fireEvent.wheel(scroller);
  scroller.scrollTop = Math.round(scroller.scrollHeight * 0.45);
  fireEvent.scroll(scroller);
  await nextFrame();
  const viewport = scroller.getBoundingClientRect();
  const anchor = Array.from(scroller.querySelectorAll<HTMLElement>("[data-message-id]")).find(
    (row) => {
      const bounds = row.getBoundingClientRect();
      return bounds.bottom > viewport.top && bounds.top < viewport.bottom;
    },
  );
  expect(anchor).toBeDefined();
  const anchorId = anchor!.dataset.messageId!;
  const before = anchor!.getBoundingClientRect().top - viewport.top;

  view.rerender(list(false, basePage));
  await nextFrame();
  view.rerender(list(false, [...basePage, ownMsg]));
  await nextFrame();
  // 先頭へ古い履歴が追加されたあとで自分の投稿が消えても、元の読書アンカーを保つ。
  view.rerender(list(false, [...older, ...basePage, ownMsg]));
  await nextFrame();
  view.rerender(list(false, [...older, ...basePage]));
  await nextFrame();

  view.rerender(list(true, [...older, ...basePage]));
  await waitFor(() => {
    const restored = scroller.querySelector<HTMLElement>(`[data-message-id="${anchorId}"]`);
    expect(restored).toBeTruthy();
    const offset = restored!.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    expect(Math.abs(offset - before)).toBeLessThanOrEqual(2);
  });
  expect(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop).toBeGreaterThan(48);
});

it("cancels a scheduled visible bottom follow when the own message is deleted before the animation frame", async () => {
  const noop = () => {};
  const message = (index: number, userId = "other"): FeedMessage => ({
    id: `visible-cancel-own-${index}`,
    user_id: userId,
    display_name: userId === "me" ? "Me" : "Alice",
    parent_id: null,
    created_at: `2026-01-02 00:00:${String(index).padStart(2, "0")}.000`,
    content: `Message ${index}`,
  });
  const basePage = Array.from({ length: 50 }, (_, index) => message(index));
  const withOwn = [...basePage, message(50, "me")];
  const list = (messages: FeedMessage[]) => (
    <LocaleProvider>
      <div style={{ display: "flex", flexDirection: "column", height: 400, width: 360 }}>
        <MessageList
          messages={messages}
          isActive={true}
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
          hasOlder={false}
        />
      </div>
    </LocaleProvider>
  );

  const view = render(list(basePage));
  const scroller = screen.getByTestId("message-scroll");
  await waitFor(() =>
    expect(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop).toBeLessThanOrEqual(
      1,
    ),
  );
  await nextFrame();
  await nextFrame();

  fireEvent.wheel(scroller);
  scroller.scrollTop = Math.round(scroller.scrollHeight * 0.45);
  fireEvent.scroll(scroller);
  await nextFrame();
  await nextFrame();
  const viewport = scroller.getBoundingClientRect();
  const anchor = Array.from(scroller.querySelectorAll<HTMLElement>("[data-message-id]")).find(
    (row) => {
      const bounds = row.getBoundingClientRect();
      return bounds.bottom > viewport.top && bounds.top < viewport.bottom;
    },
  );
  expect(anchor).toBeDefined();
  const anchorId = anchor!.dataset.messageId!;
  const before = anchor!.getBoundingClientRect().top - viewport.top;

  // 同一フレーム内で自分の投稿が追加されてすぐ消えた場合、末尾へ飛ばさず読書位置を保つ。
  view.rerender(list(withOwn));
  view.rerender(list(basePage));
  await nextFrame();
  await nextFrame();
  const stayed = scroller.querySelector<HTMLElement>(`[data-message-id="${anchorId}"]`);
  expect(stayed).toBeTruthy();
  const offset = stayed!.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  expect(Math.abs(offset - before)).toBeLessThanOrEqual(2);
  expect(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop).toBeGreaterThan(48);
});

it("announces surviving other-user arrivals when a visible own-message bottom follow is cancelled before the frame", async () => {
  const noop = () => {};
  const message = (index: number, userId = "other", content = `Message ${index}`): FeedMessage => ({
    id: `visible-cancel-other-${index}`,
    user_id: userId,
    display_name: userId === "me" ? "Me" : "Alice",
    parent_id: null,
    created_at: `2026-01-02 00:00:${String(index).padStart(2, "0")}.000`,
    content,
  });
  const basePage = Array.from({ length: 50 }, (_, index) => message(index));
  const ownMsg = message(50, "me", "My ephemeral post");
  const otherMsg = message(51, "other", "Other arrival that survives");
  const list = (messages: FeedMessage[]) => (
    <LocaleProvider>
      <div style={{ display: "flex", flexDirection: "column", height: 400, width: 360 }}>
        <MessageList
          messages={messages}
          isActive={true}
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
          hasOlder={false}
        />
      </div>
    </LocaleProvider>
  );

  const view = render(list(basePage));
  const scroller = screen.getByTestId("message-scroll");
  await waitFor(() =>
    expect(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop).toBeLessThanOrEqual(
      1,
    ),
  );
  await nextFrame();
  await nextFrame();

  fireEvent.wheel(scroller);
  scroller.scrollTop = Math.round(scroller.scrollHeight * 0.45);
  fireEvent.scroll(scroller);
  await nextFrame();
  await nextFrame();

  // 同一フレーム内で自分の投稿 M と他者の投稿 O が届き、直後に M だけが消えた場合:
  // 末尾へは飛ばず、残った O の新着ボタンとライブ読み上げを出す。
  view.rerender(list([...basePage, ownMsg, otherMsg]));
  view.rerender(list([...basePage, otherMsg]));
  await waitFor(() => expect(screen.getByRole("button", { name: "新着メッセージ" })).toBeVisible());
  expect(
    screen.getByText(/Other arrival that survives/, {
      selector: '[role="status"][aria-live="polite"]',
    }),
  ).toBeTruthy();
  expect(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop).toBeGreaterThan(48);
});

it.each([true, false])(
  "preserves pending own-message follows across separate updates (survives: %s)",
  async (survives) => {
    const noop = () => {};
    const message = (index: number, userId = "other"): FeedMessage => ({
      id: `visible-cancel-own-${index}`,
      user_id: userId,
      display_name: userId === "me" ? "Me" : "Alice",
      parent_id: null,
      created_at: `2026-01-02 00:00:${String(index).padStart(2, "0")}.000`,
      content: `Message ${index}`,
    });
    const basePage = Array.from({ length: 50 }, (_, index) => message(index));
    const firstOwn = message(50, "me");
    const secondOwn = message(51, "me");
    const list = (messages: FeedMessage[]) => (
      <LocaleProvider>
        <div style={{ display: "flex", flexDirection: "column", height: 400, width: 360 }}>
          <MessageList
            messages={messages}
            isActive={true}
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
            hasOlder={false}
          />
        </div>
      </LocaleProvider>
    );

    const view = render(list(basePage));
    const scroller = screen.getByTestId("message-scroll");
    await waitFor(() =>
      expect(
        scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
      ).toBeLessThanOrEqual(1),
    );
    await nextFrame();
    await nextFrame();

    fireEvent.wheel(scroller);
    scroller.scrollTop = Math.round(scroller.scrollHeight * 0.45);
    fireEvent.scroll(scroller);
    await nextFrame();
    await nextFrame();
    const viewport = scroller.getBoundingClientRect();
    const anchor = Array.from(scroller.querySelectorAll<HTMLElement>("[data-message-id]")).find(
      (row) => {
        const bounds = row.getBoundingClientRect();
        return bounds.bottom > viewport.top && bounds.top < viewport.bottom;
      },
    );
    expect(anchor).toBeDefined();
    const anchorId = anchor!.dataset.messageId!;
    const before = anchor!.getBoundingClientRect().top - viewport.top;

    // 別々の更新が同一フレームに届き、最後の投稿だけがロールバックする。
    view.rerender(list([...basePage, firstOwn]));
    view.rerender(list([...basePage, firstOwn, secondOwn]));
    view.rerender(list(survives ? [...basePage, firstOwn] : basePage));
    await nextFrame();
    await nextFrame();
    if (survives) {
      await waitFor(() =>
        expect(
          scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
        ).toBeLessThanOrEqual(2),
      );
    } else {
      const stayed = scroller.querySelector<HTMLElement>(`[data-message-id="${anchorId}"]`);
      expect(stayed).toBeTruthy();
      const offset = stayed!.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      expect(Math.abs(offset - before)).toBeLessThanOrEqual(2);
      expect(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop).toBeGreaterThan(
        48,
      );
    }
  },
);

it("gives a late unread cursor priority over an unfinished anchor restoration", async () => {
  await startMockServer();
  let releaseCursor!: () => void;
  const cursorReady = new Promise<void>((resolve) => {
    releaseCursor = resolve;
  });
  mockServer.use(
    http.get("*/api/channels/prepend-unread/read-state", async () => {
      await cursorReady;
      return HttpResponse.json({
        channel_id: "prepend-unread",
        last_read_at: "2026-01-02T00:00:10Z",
        has_unread: true,
      });
    }),
    http.post("*/api/channels/prepend-unread/read-state", () =>
      HttpResponse.json({
        data: { last_read_at: "2026-01-02T00:00:44Z" },
        txid: "1",
      }),
    ),
  );
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const noop = () => {};
  const message = (index: number): FeedMessage => ({
    id: `prepend-${index}`,
    user_id: "other",
    display_name: "Alice",
    parent_id: null,
    created_at: `2026-01-02 00:00:${String(index).padStart(2, "0")}.000`,
    content: `Message ${index}`,
  });
  // 最初のページは既読位置 (10 秒) より新しく、未読の先頭を含まない。
  const firstPage = Array.from({ length: 30 }, (_, index) => message(index + 15));
  const fullPage = Array.from({ length: 45 }, (_, index) => message(index));
  const onLoadOlder = vi.fn();
  const list = (messages: FeedMessage[]) => (
    <LocaleProvider>
      <div className="flex h-[400px] w-[360px] flex-col">
        <MessageList
          channelId="prepend-unread"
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
          hasOlder
          onLoadOlder={onLoadOlder}
        />
      </div>
    </LocaleProvider>
  );

  try {
    const view = render(list(firstPage));
    const scroller = screen.getByTestId("message-scroll");
    await nextFrame();
    await nextFrame();
    fireEvent.scroll(scroller);
    // Freeze only frame delivery: HTTP and React still run against the real DOM.
    const frames = new Map<number, FrameRequestCallback>();
    let frameId = 0;
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.set(++frameId, callback);
      return frameId;
    });
    const cancel = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      frames.delete(id);
    });
    try {
      const scrollTopBeforePrepend = scroller.scrollTop;
      const anchorBefore = Array.from(
        scroller.querySelectorAll<HTMLElement>("[data-message-id]"),
      ).find((row) => {
        const bounds = row.getBoundingClientRect();
        const viewport = scroller.getBoundingClientRect();
        return bounds.bottom > viewport.top && bounds.top < viewport.bottom;
      });
      expect(anchorBefore).toBeDefined();
      const anchorId = anchorBefore!.dataset.messageId!;
      const anchorOffsetBefore =
        anchorBefore!.getBoundingClientRect().top - scroller.getBoundingClientRect().top;

      view.rerender(list(fullPage));
      // アンカー復元は同期的に位置を補正し、収束まで専用のフレームを予約する。
      // 他の rAF と区別するため、復元関数の予約と実際のスクロール移動を見る。
      expect(
        Array.from(frames.values()).filter((callback) => callback.name === "restore").length,
      ).toBeGreaterThan(0);
      expect(scroller.scrollTop).toBeGreaterThan(scrollTopBeforePrepend);
      const anchorAfter = scroller.querySelector<HTMLElement>(`[data-message-id="${anchorId}"]`);
      expect(anchorAfter).toBeTruthy();
      expect(
        Math.abs(
          anchorAfter!.getBoundingClientRect().top -
            scroller.getBoundingClientRect().top -
            anchorOffsetBefore,
        ),
      ).toBeLessThanOrEqual(2);
      releaseCursor();
      await waitFor(() =>
        expect(
          scroller.querySelector('[role="separator"][aria-label="新着メッセージ"]'),
        ).toBeTruthy(),
      );
      for (let index = 0; index < 8; index++) {
        const batch = [...frames.keys()];
        await act(async () => {
          for (const id of batch) {
            const callback = frames.get(id);
            if (!callback) continue;
            frames.delete(id);
            callback(performance.now());
          }
        });
      }
    } finally {
      raf.mockRestore();
      cancel.mockRestore();
    }

    await waitFor(() => {
      const scroller = screen.getByTestId("message-scroll");
      const unreadRow = scroller.querySelector<HTMLElement>('[data-message-id="prepend-11"]');
      expect(unreadRow).toBeTruthy();
      const viewport = scroller.getBoundingClientRect();
      const row = unreadRow!.getBoundingClientRect();
      expect(row.top).toBeGreaterThanOrEqual(viewport.top - 4);
      expect(row.top).toBeLessThan(viewport.top + 48);
      expect(row.bottom).toBeGreaterThan(viewport.top + 1);
    });
  } finally {
    releaseCursor();
    focus.mockRestore();
    visibility.mockRestore();
  }
});
