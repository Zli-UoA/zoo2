import { describe, expect, it } from "vite-plus/test";

import { resolveConfig } from "../config";
import { buildShapeRequestUrl, resolveShapeUrl, shapeQueryParams } from "./query";

const directConfig = resolveConfig({ DEV: true, VITE_SHAPE_MODE: "direct" });
const proxyConfig = resolveConfig(
  { VITE_SHAPE_MODE: "proxy", VITE_API_BASE_URL: "http://localhost:8000" },
  {},
);

function paramsOf(url: string): URLSearchParams {
  return new URL(url).searchParams;
}

describe("shapeQueryParams", () => {
  it("uses the Electric subset where/params protocol in direct mode", () => {
    expect(shapeQueryParams("messages", directConfig, { channelId: "channel-1" })).toEqual({
      where: "channel_id = $1",
      "params[1]": "channel-1",
    });
    expect(shapeQueryParams("channelUsers", directConfig, { channelId: "channel-1" })).toEqual({
      where: "channel_id = $1",
      "params[1]": "channel-1",
    });
  });

  it("passes channel_id only in proxy mode (the proxy decides table/where)", () => {
    expect(shapeQueryParams("messages", proxyConfig, { channelId: "channel-1" })).toEqual({
      channel_id: "channel-1",
    });
    expect(shapeQueryParams("messages", proxyConfig)).toEqual({});
  });

  it("call invites: the user's own pending invites in direct mode, and nothing in proxy mode", () => {
    expect(shapeQueryParams("callInvites", directConfig, { userId: "user-1" })).toEqual({
      where: "(invitee_id = $1 OR inviter_id = $1) AND status = 'pending'",
      "params[1]": "user-1",
    });
    expect(() => shapeQueryParams("callInvites", directConfig)).toThrow();
    expect(shapeQueryParams("callInvites", proxyConfig, { userId: "user-1" })).toEqual({});
  });

  it("filters channel leaves by the current user in direct mode and by nothing in proxy mode", () => {
    expect(shapeQueryParams("channelLeaves", directConfig, { userId: "user-1" })).toEqual({
      where: "user_id = $1",
      "params[1]": "user-1",
    });
    expect(() => shapeQueryParams("channelLeaves", directConfig)).toThrow();
    // proxy ではバックエンドが認証ユーザーの行だけに絞る。
    expect(shapeQueryParams("channelLeaves", proxyConfig, { userId: "user-1" })).toEqual({});
  });

  it("filters pinned channels by the current user in direct mode and by nothing in proxy mode", () => {
    expect(shapeQueryParams("userPinnedChannels", directConfig, { userId: "user-1" })).toEqual({
      where: "user_id = $1",
      "params[1]": "user-1",
    });
    expect(() => shapeQueryParams("userPinnedChannels", directConfig)).toThrow(/user ID/);
    // proxy ではバックエンドが認証ユーザーの行だけに絞る。
    expect(shapeQueryParams("userPinnedChannels", proxyConfig, { userId: "user-1" })).toEqual({});
  });

  it("scopes channel notification settings to the current user in direct mode", () => {
    expect(
      shapeQueryParams("channelNotificationSettings", directConfig, { userId: "alice" }),
    ).toEqual({
      where: "user_id = $1",
      "params[1]": "alice",
    });
    expect(() => shapeQueryParams("channelNotificationSettings", directConfig)).toThrow(/user ID/);
    // 新しい実テーブルでも、列だけを参照する where / params はそのまま通る。
    const params = paramsOf(
      buildShapeRequestUrl("channelNotificationSettings", directConfig, { userId: "alice" }),
    );
    expect(params.get("table")).toBe("user_channel_notification_settings");
    expect(params.get("where")).toBe("user_id = $1");
    expect(params.get("params[1]")).toBe("alice");
  });

  it("routes proxy notification settings through their own path without extra params", () => {
    expect(
      buildShapeRequestUrl("channelNotificationSettings", proxyConfig, { userId: "alice" }),
    ).toBe("http://localhost:8000/api/shapes/channel_notification_settings");
  });

  it("adds no filter for whole-table shapes", () => {
    expect(shapeQueryParams("channels", directConfig, { channelId: "ignored" })).toEqual({});
    expect(shapeQueryParams("allUsers", proxyConfig)).toEqual({});
  });

  it("requests the shared-channel scope only for the Web users shape", () => {
    expect(shapeQueryParams("users", proxyConfig, { channelId: "ignored" })).toEqual({
      scope: "shared",
    });
  });
});

describe("buildShapeRequestUrl", () => {
  it("builds a direct Electric messages URL with table and where params", () => {
    const url = buildShapeRequestUrl("messages", directConfig, { channelId: "channel-1" });
    const params = paramsOf(url);
    expect(url.startsWith("http://localhost:3000/v1/shape?")).toBe(true);
    expect(params.get("table")).toBe("messages");
    expect(params.get("where")).toBe("channel_id = $1");
    expect(params.get("params[1]")).toBe("channel-1");
  });

  it("builds a direct Electric channels URL without a filter", () => {
    const params = paramsOf(buildShapeRequestUrl("channels", directConfig));
    expect(params.get("table")).toBe("channels");
    expect(params.get("where")).toBeNull();
  });

  it("builds a proxy messages URL with channel_id", () => {
    const url = buildShapeRequestUrl("messages", proxyConfig, { channelId: "channel-1" });
    expect(url).toBe("http://localhost:8000/api/shapes/messages?channel_id=channel-1");
    expect(paramsOf(url).get("where")).toBeNull();
  });

  it("builds a proxy channels URL without query parameters", () => {
    expect(buildShapeRequestUrl("channels", proxyConfig)).toBe(
      "http://localhost:8000/api/shapes/channels",
    );
  });
});

describe("resolveShapeUrl", () => {
  it("resolves same-origin proxy URLs against the page URL", () => {
    const config = resolveConfig({ VITE_SHAPE_MODE: "proxy", VITE_API_BASE_URL: "" });
    const url = buildShapeRequestUrl("messages", config, { channelId: "channel-1" });
    expect(resolveShapeUrl(url, "https://zoo.example/channels/channel-1")).toBe(
      "https://zoo.example/api/shapes/messages?channel_id=channel-1",
    );
  });

  it("keeps absolute URLs unchanged", () => {
    expect(resolveShapeUrl("http://localhost:8000/api/shapes/users", "https://zoo.example/")).toBe(
      "http://localhost:8000/api/shapes/users",
    );
  });
});

describe("reaction shapes", () => {
  it("requires the channel filter on the proxy and filters through messages in direct mode", () => {
    expect(buildShapeRequestUrl("messageReactions", proxyConfig, { channelId: "channel-1" })).toBe(
      "http://localhost:8000/api/shapes/message_reactions?channel_id=channel-1",
    );
    const params = paramsOf(
      buildShapeRequestUrl("messageReactions", directConfig, { channelId: "channel-1" }),
    );
    expect(params.get("table")).toBe("message_reactions");
    expect(params.get("where")).toBe(
      "message_id IN (SELECT id FROM messages WHERE channel_id = $1 AND deleted_at IS NULL)",
    );
    expect(params.get("params[1]")).toBe("channel-1");
  });
});

describe("attachment shapes", () => {
  it("scopes the proxy subscription by channel", () => {
    expect(buildShapeRequestUrl("attachments", proxyConfig, { channelId: "channel-1" })).toBe(
      "http://localhost:8000/api/shapes/attachments?channel_id=channel-1",
    );
  });

  it("filters linked attachments in direct mode", () => {
    const params = paramsOf(
      buildShapeRequestUrl("attachments", directConfig, { channelId: "channel-1" }),
    );
    expect(params.get("table")).toBe("attachments");
    expect(params.get("where")).toBe("channel_id = $1 AND message_id IS NOT NULL");
    expect(params.get("params[1]")).toBe("channel-1");
  });
});

describe("notification shapes", () => {
  it("scopes direct subscriptions to the current user and rejects unscoped access", () => {
    expect(shapeQueryParams("notifications", directConfig, { userId: "alice" })).toEqual({
      where: "user_id = $1",
      "params[1]": "alice",
    });
    expect(() => shapeQueryParams("notifications", directConfig)).toThrow(/user ID/);
  });
  it("lets the authenticated proxy determine notification ownership", () => {
    expect(buildShapeRequestUrl("notifications", proxyConfig, { userId: "ignored" })).toBe(
      "http://localhost:8000/api/shapes/notifications?include_in_app_only=true",
    );
  });
});
