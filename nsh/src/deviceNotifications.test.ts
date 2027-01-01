import { expect, test } from "nsh/test";
import type { NotificationItem } from "./types";
import {
  buildDeviceNotification,
  deviceNotificationShowId,
  notificationExcerpt,
  parseDeviceNotificationShowId,
  shouldShowDeviceNotification,
  type DeviceNotificationContext,
  type DeviceNotificationLookups,
} from "./deviceNotifications";

function item(overrides: Partial<NotificationItem> = {}): NotificationItem {
  return {
    id: "n1",
    user_id: "me",
    actor_id: "u2",
    channel_id: "c1",
    message_id: "m1",
    notification_type: "mention",
    in_app_only: false,
    is_read: false,
    created_at: "2026-12-30 01:02:03.000",
    display_data: {
      message: { id: "m1", user_id: "u2", content: "hello there" },
      channel: { id: "c1", channel_name: "general", is_dm: false, encrypted: false },
      actor: { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null },
    },
    ...overrides,
  };
}

function context(overrides: Partial<DeviceNotificationContext> = {}): DeviceNotificationContext {
  return {
    enabled: true,
    permission: "granted",
    notificationsSynced: true,
    contextReady: true,
    dndUntil: null,
    now: 1000,
    meId: "me",
    focusedChannelId: null,
    notificationLevel: () => "mentions",
    notificationSettingKnown: () => true,
    ...overrides,
  };
}

test("device notifications respect permission, sync, DND, focus, read and levels", () => {
  expect(shouldShowDeviceNotification(item(), context())).toBe(true);
  expect(shouldShowDeviceNotification(item(), context({ enabled: false }))).toBe(false);
  expect(shouldShowDeviceNotification(item(), context({ permission: "default" }))).toBe(false);
  expect(shouldShowDeviceNotification(item(), context({ permission: "denied" }))).toBe(false);
  expect(shouldShowDeviceNotification(item(), context({ permission: "unavailable" }))).toBe(false);
  expect(shouldShowDeviceNotification(item(), context({ notificationsSynced: false }))).toBe(false);
  expect(shouldShowDeviceNotification(item(), context({ contextReady: false }))).toBe(false);
  expect(shouldShowDeviceNotification(item({ in_app_only: true }), context())).toBe(false);
  expect(shouldShowDeviceNotification(item({ is_read: true }), context())).toBe(false);
  expect(shouldShowDeviceNotification(item({ actor_id: "me" }), context())).toBe(false);
  expect(shouldShowDeviceNotification(item(), context({ focusedChannelId: "c1" }))).toBe(false);
  expect(shouldShowDeviceNotification(item(), context({ dndUntil: 2000, now: 1000 }))).toBe(false);
  expect(shouldShowDeviceNotification(item(), context({ dndUntil: 1000, now: 1000 }))).toBe(true);

  const muted = context({ notificationLevel: () => "mute" });
  expect(shouldShowDeviceNotification(item({ notification_type: "reaction" }), muted)).toBe(false);
  expect(shouldShowDeviceNotification(item({ notification_type: "mention" }), muted)).toBe(true);
  expect(shouldShowDeviceNotification(item({ notification_type: "missed_call" }), muted)).toBe(true);

  const all = context({ notificationLevel: () => "all" });
  expect(shouldShowDeviceNotification(item({ notification_type: "channel_message" }), all)).toBe(true);
  expect(shouldShowDeviceNotification(item({ notification_type: "channel_message" }), context())).toBe(false);
  expect(
    shouldShowDeviceNotification(
      item({ notification_type: "channel_message" }),
      context({ notificationSettingKnown: () => false }),
    ),
  ).toBe(true);
});

test("device notification text matches the shared title, body and excerpt rules", () => {
  const lookups: DeviceNotificationLookups = {
    actorName: "Alice",
    channelName: "general",
    isDm: false,
    translate: (key, params) => `${key}:${params.actor}`,
  };
  const content = buildDeviceNotification(item(), lookups)!;
  expect(content.title).toBe("Alice · #general");
  expect(content.body).toBe("hello there");
  expect(content.id).toBe(deviceNotificationShowId(item()));
  expect(parseDeviceNotificationShowId(content.id)).toEqual({
    notificationId: "n1",
    channelId: "c1",
    messageId: "m1",
  });

  const dm = buildDeviceNotification(
    item({
      notification_type: "dm",
      display_data: {
        message: { id: "m1", user_id: "u2", content: "" },
        channel: { id: "dm1", channel_name: "dm:u1:u2", is_dm: true, encrypted: false },
        actor: { id: "u2", display_name: "Bob" },
      },
    }),
    { ...lookups, channelName: null, isDm: true },
  )!;
  expect(dm.title).toBe("Alice");
  expect(dm.body).toBe("notifications.device.body.dm:Alice");

  const reaction = buildDeviceNotification(
    item({
      notification_type: "reaction",
      display_data: {
        message: { id: "m1", user_id: "u2", content: "" },
        channel: { id: "c1", channel_name: "general", is_dm: false, encrypted: false },
        reactions: [{ emoji: "🎉" }],
      },
    }),
    { ...lookups, reactionEmoji: "🎉" },
  )!;
  expect(reaction.title).toBe("🎉 Alice · #general");
  expect(reaction.body).toBe("notifications.device.body.reaction:Alice");
  const hiddenReaction = buildDeviceNotification(
    item({
      notification_type: "reaction",
      display_data: {
        message: { id: "m1", user_id: "u2", content: "" },
        channel: { id: "c1", channel_name: "general", is_dm: false, encrypted: true },
        reactions: [{ emoji: "🎉" }],
      },
    }),
    { ...lookups, reactionEmoji: "🎉", reactionHidden: true },
  )!;
  expect(hiddenReaction.title).toBe("Alice · #general");

  const long = "あ".repeat(260);
  expect(notificationExcerpt(long)).toBe(`${"あ".repeat(240)}…`);
  expect(Array.from(notificationExcerpt(long)).length).toBe(241);
  expect(notificationExcerpt("short")).toBe("short");

  const special = item({ id: "id:with colon", channel_id: "c/1", message_id: null });
  const showId = deviceNotificationShowId(special);
  expect(parseDeviceNotificationShowId(showId)).toEqual({
    notificationId: "id:with colon",
    channelId: "c/1",
    messageId: null,
  });
  expect(parseDeviceNotificationShowId("not-a-device-id")).toBeNull();
});
