import { expect, test } from "nsh/test";
import type { Signal } from "nsh";
import { initialCallState } from "../call";
import type { Channel, Message, NotificationItem, PendingSend, ReadState, RecoveredSend, User } from "../types";
import { createCacheRuntime } from "./cacheRuntime";
import { createSessionMutableState } from "./state";

function fakeSignal<T>(initial: T): Signal<T> {
  let current = initial;
  const accessor = (() => current) as Signal<T>;
  accessor.set = (next) => {
    current = next;
  };
  accessor.update = (update) => {
    current = update(current);
  };
  return accessor;
}

test("keeps preserved DM inputs when reauth runs again before restoration", () => {
  const sessionState = createSessionMutableState(initialCallState);
  const drafts = fakeSignal<Record<string, string>>({
    dm1: "dm draft",
    c1: "waiting tab draft",
  });
  const pendingSends = fakeSignal<Record<string, PendingSend>>({
    p1: {
      id: "p1",
      channel_id: "dm1",
      thread_root_id: null,
      key: "dm1",
      text: "dm pending",
      created_at: "2026-12-30 01:02:03.000",
      status: "failed",
      attachments: [],
    },
  });
  const recoveredSends = fakeSignal<Record<string, RecoveredSend>>({
    dm1: { id: "r1", text: "dm recovered", attachment_ids: [] },
  });
  const composerAttachmentCounts = new Map<string, number>([["dm1", 2]]);
  const runtime = createCacheRuntime({
    activeChannelId: fakeSignal<string | null>(null),
    apiFetch: async () => ({}) as Response,
    auth: fakeSignal(null),
    channelMessages: new Map(),
    channelRows: new Map<string, Channel>([
      [
        "dm1",
        {
          id: "dm1",
          channel_name: "dm",
          description: null,
          created_user_id: "",
          is_private: true,
          is_dm: true,
          encrypted: false,
          membership_epoch: 1,
          archive_at: null,
          deleted_at: null,
          created_at: null,
        },
      ],
      [
        "c1",
        {
          id: "c1",
          channel_name: "general",
          description: null,
          created_user_id: "",
          is_private: false,
          is_dm: false,
          encrypted: false,
          membership_epoch: 1,
          archive_at: null,
          deleted_at: null,
          created_at: null,
        },
      ],
    ]),
    channelUsersUpToDate: fakeSignal(false),
    channels: fakeSignal<Channel[]>([]),
    closeAllDeviceNotifications: () => {},
    composerAttachmentCounts,
    drafts,
    isChannelEncrypted: (channel) => channel?.encrypted === true,
    isChannelEncryptedById: () => false,
    isCurrent: () => true,
    me: fakeSignal(null),
    memberships: fakeSignal<Record<string, true>>({}),
    messageRows: new Map(),
    messages: fakeSignal<Message[]>([]),
    messagesUpToDate: fakeSignal(false),
    notificationRows: new Map(),
    notifications: fakeSignal<NotificationItem[]>([]),
    optimisticIds: new Set(),
    pendingSends,
    pinnedChannels: fakeSignal<Record<string, number>>({}),
    readStates: fakeSignal<Record<string, ReadState>>({}),
    rebuildChannels: () => {},
    rebuildMemberships: () => {},
    rebuildMessages: () => {},
    rebuildNotifications: () => {},
    recoveredSends,
    sessionState,
    setDeviceBadge: () => {},
    themeTopics: fakeSignal<never[]>([]),
    userRows: new Map(),
    users: fakeSignal<Record<string, User>>({}),
  });

  expect(runtime.preserveReauthInputs("cache-key")).toBe(true);
  runtime.clearCachedState(false);
  expect(drafts()).toEqual({});
  expect(runtime.preserveReauthInputs("cache-key")).toBe(true);
  expect(sessionState.reauthInputs?.drafts.dm1).toBe("dm draft");
  expect(sessionState.reauthInputs?.drafts.c1).toBe("waiting tab draft");
  expect(sessionState.reauthInputs?.pendingSends.p1?.text).toBe("dm pending");

  expect(runtime.restoreReauthInputs("cache-key")).toBe(true);
  expect(drafts().dm1).toBe("dm draft");
  expect(drafts().c1).toBe("waiting tab draft");
  expect(pendingSends().p1?.text).toBe("dm pending");
  expect(recoveredSends().dm1?.text).toBe("dm recovered");
  expect(composerAttachmentCounts.get("dm1")).toBe(2);
});
