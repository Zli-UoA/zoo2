import { expect, it } from "vite-plus/test";
import { storyChannels } from "../../../.storybook/fixtures";
import { themeTopicFolders } from "./themeTopicFolders";

it("groups channels by the longest case-sensitive literal prefix and keeps their order", () => {
  const names = [
    "z-api",
    "z",
    "z-api-client",
    "z-",
    "z_資料",
    "z-web",
    "Z-system",
    "unused-a",
    "zebra",
    "z_api",
  ];
  const channels = names.map((channel_name) => ({
    ...storyChannels[0],
    id: channel_name,
    channel_name,
  }));
  const hyphen = { prefix: "z-", name: "ハイフン" };
  const underscore = { prefix: "z_", name: "アンダースコア" };
  const generic = { prefix: "z", name: "共通" };
  const api = { prefix: "z-api-", name: "API" };
  expect(themeTopicFolders(channels, [generic, hyphen, underscore, api])).toEqual([
    { topic: hyphen, channels: [channels[0], channels[3], channels[5]] },
    { topic: generic, channels: [channels[1], channels[8]] },
    { topic: api, channels: [channels[2]] },
    { topic: underscore, channels: [channels[4], channels[9]] },
    ...[6, 7].map((index) => ({ channel: channels[index] })),
  ]);
  expect(themeTopicFolders(channels, [])).toEqual(channels.map((channel) => ({ channel })));
});

it("also groups snapshot rows that only carry an id and a name", () => {
  const rows = [
    { channel_id: "1", channel_name: "dev-api" },
    { channel_id: "2", channel_name: "general" },
    { channel_id: "3", channel_name: "dev-web" },
  ];
  const topic = { prefix: "dev-", name: "開発" };
  expect(themeTopicFolders(rows, [topic])).toEqual([
    { topic, channels: [rows[0], rows[2]] },
    { channel: rows[1] },
  ]);
});
