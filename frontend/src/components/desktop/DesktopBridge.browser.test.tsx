import { act, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vite-plus/test";

import type { DesktopOpenTarget } from "../../lib/desktop";
import { CallScreenProvider, useCallScreen } from "../call/call-screen-context";
import { DesktopBridge } from "./DesktopBridge";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  open: null as ((target: DesktopOpenTarget) => void) | null,
}));

vi.mock("@tanstack/react-router", () => ({
  useRouter: () => ({ navigate: mocks.navigate }),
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
  useCurrentUser: () => ({ currentUserId: null }),
}));
vi.mock("../../hooks/useUnifiedNotifications", () => ({
  useUnifiedNotifications: () => ({ unreadCount: 0 }),
}));
vi.mock("../../lib/electric/collections-context", () => ({ useCollections: () => null }));
vi.mock("../../lib/call/call-invites", () => ({ requestAcceptCallInvite: vi.fn() }));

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
  expect(mocks.navigate).toHaveBeenCalledWith({
    to: "/channels/$channelId",
    params: { channelId: "ch-1" },
    search: { message: "msg-1" },
  });
});
