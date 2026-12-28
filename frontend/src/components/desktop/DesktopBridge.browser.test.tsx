import { act, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vite-plus/test";

import {
  desktopReportNotifications,
  desktopSetBadge,
  type DesktopOpenTarget,
} from "../../lib/desktop";
import { CallScreenProvider, useCallScreen } from "../call/call-screen-context";
import { DesktopBridge } from "./DesktopBridge";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  notifications: vi.fn(),
  user: null as string | null,
  href: "/channels/ch-0",
  open: null as ((target: DesktopOpenTarget) => void) | null,
}));

vi.mock("@tanstack/react-router", () => ({
  useRouter: () => ({
    navigate: mocks.navigate,
    state: {
      get location() {
        return { href: mocks.href };
      },
    },
    buildLocation: (to: { params: { channelId: string }; search: { message?: string } }) => ({
      href: hrefOf(to),
    }),
  }),
}));
vi.mock("../../lib/desktop", () => ({
  DESKTOP_CALL_ACCEPT_EVENT: "zoo://call-accept",
  isDesktopSession: () => true,
  desktopListen: async (event: string, handler: (payload: unknown) => void) => {
    if (event === "zoo://open") mocks.open = handler as (target: DesktopOpenTarget) => void;
    return () => {};
  },
  desktopReportNotifications: vi.fn(),
  desktopSetBadge: vi.fn(),
  desktopSetFocus: vi.fn(),
  desktopTakeCallAccept: vi.fn(async () => null),
}));
vi.mock("../../hooks/useCurrentUser", () => ({
  useCurrentUser: () => ({ currentUserId: mocks.user }),
}));
vi.mock("../../hooks/useUnifiedNotifications", () => ({
  useUnifiedNotifications: () => ({ unreadCount: mocks.user ? 2 : 0 }),
}));
vi.mock("../../lib/electric/collections-context", () => ({
  useCollections: () => ({ notifications: mocks.notifications }),
}));
vi.mock("../../lib/call/call-invites", () => ({ requestAcceptCallInvite: vi.fn() }));

function hrefOf(to: { params: { channelId: string }; search: { message?: string } }) {
  const query = to.search.message ? `?message=${to.search.message}` : "";
  return `/channels/${to.params.channelId}${query}`;
}

it("Zoo 内だけの未読はバッジに数え、初回同期と更新のどちらでも OS 通知の内容を渡さない", async () => {
  const quiet = { id: "q", notification_type: "mention", in_app_only: true };
  const ordinary = { id: "o" }; // 追加列のない旧行
  const subscribeChanges = vi.fn<
    (update: (changes: unknown[]) => void) => { unsubscribe: () => void }
  >(() => ({ unsubscribe: vi.fn() }));
  mocks.notifications.mockReturnValue({
    stateWhenReady: async () =>
      new Map([
        ["q", quiet],
        ["o", ordinary],
      ]),
    subscribeChanges,
  });
  mocks.user = "reader";
  const view = render(
    <CallScreenProvider>
      <DesktopBridge channelId="ch-1" />
    </CallScreenProvider>,
  );
  try {
    await vi.waitFor(() =>
      expect(desktopReportNotifications).toHaveBeenCalledWith({
        reset: true,
        up_to_date: true,
        changes: [{ op: "upsert", key: "o", row: ordinary }],
      }),
    );
    expect(desktopSetBadge).toHaveBeenLastCalledWith(2);
    const [update] = subscribeChanges.mock.calls[0]!;
    update([
      { type: "insert", key: "q", value: quiet },
      { type: "insert", key: "o", value: ordinary },
    ]);
    expect(desktopReportNotifications).toHaveBeenLastCalledWith({
      reset: false,
      up_to_date: true,
      changes: [
        { op: "delete", key: "q" },
        { op: "upsert", key: "o", row: ordinary },
      ],
    });
  } finally {
    view.unmount();
    mocks.user = null;
  }
});

function ChatState() {
  const { chatOpen, setChatOpen } = useCallScreen();
  return (
    <>
      <p>chat:{chatOpen ? "open" : "closed"}</p>
      <button type="button" onClick={() => setChatOpen(false)}>
        格納
      </button>
    </>
  );
}

it("通知を押したら、通話の画面が格納したチャットを開く（表示中のメッセージと同じ URL でも）", async () => {
  render(
    <CallScreenProvider>
      <DesktopBridge channelId="ch-1" />
      <ChatState />
    </CallScreenProvider>,
  );
  expect(screen.getByText("chat:closed")).toBeDefined();
  await vi.waitFor(() => expect(mocks.open).not.toBeNull());
  await act(async () => mocks.open?.({ channel_id: "ch-1", message_id: "msg-1" }));
  expect(screen.getByText("chat:open")).toBeDefined();
  // 押すたびに新しい移動先を履歴の状態に残す（同じ URL でも、チャットを開いた後にそのメッセージへ移る）
  const jumpOf = (call: number) => {
    const options = mocks.navigate.mock.calls[call]?.[0] as {
      to: string;
      params: unknown;
      replace: boolean;
      search: unknown;
      state: (prev: Record<string, unknown>) => {
        zooMessageJump?: { messageId: string; nonce: number };
      };
    };
    expect(options).toMatchObject({
      to: "/channels/$channelId",
      params: { channelId: "ch-1" },
      search: { message: "msg-1" },
    });
    return options.state({}).zooMessageJump;
  };
  const first = jumpOf(0);
  expect(first?.messageId).toBe("msg-1");
  // 別の画面からの移動は履歴に積む
  expect(mocks.navigate.mock.calls[0]?.[0]).toMatchObject({ replace: false });
  mocks.href = "/channels/ch-1?message=msg-1";
  await act(async () => mocks.open?.({ channel_id: "ch-1", message_id: "msg-1" }));
  expect(jumpOf(1)?.nonce).not.toBe(first?.nonce);
  // 表示中と同じ URL では置き換える（「戻る」1回で元の画面へ戻れる）
  expect(mocks.navigate.mock.calls[1]?.[0]).toMatchObject({ replace: true });
});
