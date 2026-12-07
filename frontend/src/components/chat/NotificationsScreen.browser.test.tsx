import { render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import type { NotificationRow } from "../../lib/electric/types";
import { LocaleProvider } from "../i18n/LocaleProvider";
import { NotificationsScreen } from "./NotificationsScreen";

const fixture = vi.hoisted(() => ({
  syncError: false,
  loadingError: false,
  crashed: false,
  isLoading: false,
}));

vi.mock("../../hooks/useUnifiedNotifications", () => ({
  useUnifiedNotifications: () => {
    const row: NotificationRow = {
      id: "n1",
      user_id: "u1",
      channel_id: "general",
      message_id: "m1",
      notification_type: "mention",
      actor_id: "u1",
      is_read: false,
      created_at: "2026-01-01T00:00:00Z",
    };
    return {
      channel: {
        isLoadingError: fixture.loadingError,
        isCrashed: fixture.crashed,
        isSyncError: fixture.syncError,
        isLoading: fixture.isLoading,
        notifications: [row],
        markRead: vi.fn(async () => {}),
        unreadCount: 1,
      },
      activitypub: {
        loading: false,
        error: null,
        items: [],
        next_cursor: null,
        refresh: vi.fn(async () => {}),
        setVisible: vi.fn(),
        act: vi.fn(),
        markRead: vi.fn(async () => {}),
      },
      entries: [
        {
          source: "channel",
          key: "channel:notification:n1",
          created_at: row.created_at,
          group: {
            key: "notification:n1",
            latest: row,
            notifications: [row],
            actorIds: ["u1"],
          },
          mirrors: [],
        },
      ],
      markRead: vi.fn(async () => {}),
      unreadCount: 1,
    };
  },
}));
vi.mock("../../hooks/useRealtime", () => ({
  useActiveChannels: () => ({ data: [], isLoading: false }),
  useUsers: () => ({ data: [], isLoading: false }),
}));
vi.mock("@tanstack/react-db", () => ({
  useLiveQuery: () => ({ data: [], isLoading: false }),
}));
vi.mock("../../lib/electric/collections-context", () => ({
  useCollections: () => ({ channelUsers: {} }),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
vi.mock("./notifications/NotificationCard", () => ({
  NotificationCard: ({ group }: { group: { latest: { id: string } } }) => (
    <li data-testid="saved-notification">{group.latest.id}</li>
  ),
}));
vi.mock("../home/ActivityPubNotifications", () => ({
  ActivityPubNotificationCard: () => <li data-testid="apub-notification" />,
}));

afterEach(() => {
  fixture.syncError = false;
  fixture.loadingError = false;
  fixture.crashed = false;
  fixture.isLoading = false;
});

function view() {
  return render(createElement(LocaleProvider, null, createElement(NotificationsScreen)));
}

it("通信が切れても保存済みの通知をエラー表示に置き換えない", () => {
  fixture.syncError = true;
  view();
  expect(screen.getByTestId("saved-notification")).toBeTruthy();
  expect(screen.queryByText("通知を読み込めませんでした")).toBeNull();
});

it("取得失敗では読み込みエラーを表示する", () => {
  fixture.loadingError = true;
  view();
  expect(screen.getByText("通知を読み込めませんでした")).toBeTruthy();
});
