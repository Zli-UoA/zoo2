import { createCollection, localOnlyCollectionOptions } from "@tanstack/react-db";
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

it("Zoo 内だけの通知はバッジに数え、閲覧権限を失った初回同期の行も端末から除く", async () => {
  const old = { id: "old", notification_type: "mention" }; // 新しい列のない旧行
  const quiet = { id: "quiet", notification_type: "mention", in_app_only: true };
  const notifications = createCollection(
    localOnlyCollectionOptions<{ id: string; notification_type: string; in_app_only?: boolean }>({
      getKey: (row) => row.id,
      initialData: [old, quiet],
    }),
  );
  mocks.user = "reader";
  mocks.notifications.mockReturnValue(notifications);
  const view = render(
    <CallScreenProvider>
      <DesktopBridge channelId="other" />
    </CallScreenProvider>,
  );
  try {
    await vi.waitFor(() =>
      expect(desktopReportNotifications).toHaveBeenCalledWith({
        reset: true,
        up_to_date: true,
        changes: [{ op: "upsert", key: old.id, row: expect.objectContaining(old) }],
      }),
    );
    expect(desktopSetBadge).toHaveBeenLastCalledWith(2);

    // 退出時に Electric の move-out がコレクションの delete となって届く。
    notifications.delete(old.id);
    expect(desktopReportNotifications).toHaveBeenLastCalledWith({
      reset: false,
      up_to_date: true,
      changes: [{ op: "delete", key: old.id }],
    });

    const only = { id: "only", notification_type: "keyword", in_app_only: true };
    const both = { ...only, id: "both", in_app_only: false };
    notifications.insert([only, both]);
    expect(desktopReportNotifications).toHaveBeenLastCalledWith({
      reset: false,
      up_to_date: true,
      changes: [
        { op: "delete", key: only.id },
        { op: "upsert", key: both.id, row: expect.objectContaining(both) },
      ],
    });
  } finally {
    view.unmount();
    mocks.user = null;
    await notifications.cleanup();
  }
});
