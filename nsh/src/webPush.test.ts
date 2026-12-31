import { expect, test } from "nsh/test";
import {
  normalizeWebPushHostStatus,
  normalizeWebPushSubscription,
  readWebPushClickDestination,
  readWebPushPublicKey,
} from "./webPush";

const subscription = {
  endpoint: "https://push.example/subscription-1",
  keys: { p256dh: "p256dh-key", auth: "auth-key" },
};

test("validates Web Push subscriptions, host status and server keys", () => {
  expect(normalizeWebPushSubscription(subscription)).toEqual(subscription);
  expect(
    normalizeWebPushSubscription({
      endpoint: "http://push.example/subscription-1",
      keys: { p256dh: "p256dh-key", auth: "auth-key" },
    }),
  ).toBeNull();
  expect(
    normalizeWebPushSubscription({
      endpoint: "https://push.example/subscription-1",
      keys: { p256dh: "", auth: "auth-key" },
    }),
  ).toBeNull();
  expect(
    normalizeWebPushHostStatus({
      supported: true,
      permission: "granted",
      subscription,
    }),
  ).toEqual({ supported: true, permission: "granted", subscription });
  expect(
    normalizeWebPushHostStatus({ supported: false, permission: "unknown" }),
  ).toEqual({ supported: false, permission: "unavailable", subscription: null });
  expect(readWebPushPublicKey({ publicKey: "  server-key  " })).toBe("server-key");
  expect(readWebPushPublicKey({ publicKey: null })).toBeNull();
  expect(readWebPushPublicKey({ publicKey: 42 })).toBeUndefined();
});

test("reads Web Push click destinations and notification IDs", () => {
  expect(
    readWebPushClickDestination({
      url: "/channels/c1?message=m1",
      tag: "zoo-notification-1",
      notificationType: "mention",
    }),
  ).toEqual({
    target: { channelId: "c1", messageId: "m1", threadId: null },
    notificationId: "notification-1",
  });
  expect(
    readWebPushClickDestination({
      url: "https://zoo.example/channels/c2?thread=t2",
      tag: "other-tag",
    }),
  ).toEqual({
    target: { channelId: "c2", messageId: null, threadId: "t2" },
    notificationId: null,
  });
  expect(
    readWebPushClickDestination({ url: "/channels/c3", tag: "zoo-n3" }),
  ).toEqual({
    target: { channelId: "c3", messageId: null, threadId: null },
    notificationId: "n3",
  });
  expect(readWebPushClickDestination({ url: "/api/users/me", tag: "zoo-n1" })).toBeNull();
  expect(readWebPushClickDestination({ url: "/channels/", tag: "zoo-n1" })).toBeNull();
  expect(readWebPushClickDestination({ url: "/channels/c1%2Fbad", tag: "zoo-n1" })).toBeNull();
});
