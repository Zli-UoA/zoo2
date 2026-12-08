import { expect, it } from "vite-plus/test";
import { storyChannels } from "../../../.storybook/fixtures";
import { themeTopicFolders } from "./themeTopicFolders";

it("groups existing channels by the longest case-sensitive registered prefix before a hyphen", () => {
  const names = [
    "開発-api",
    "開発",
    "開発-api-client",
    "開発-",
    "開発_資料",
    "開発-web",
    "Design-system",
    "unused-a",
    "開発-api-",
  ];
  const channels = names.map((channel_name) => ({
    ...storyChannels[0],
    id: channel_name,
    channel_name,
  }));
  const development = { prefix: "開発", name: "開発部" };
  const api = { prefix: "開発-api", name: "API" };
  expect(
    themeTopicFolders(channels, [development, api, { prefix: "design", name: "Design" }]),
  ).toEqual([
    { topic: development, channels: [channels[0], channels[3], channels[5]] },
    { channel: channels[1] },
    { topic: api, channels: [channels[2], channels[8]] },
    ...[4, 6, 7].map((index) => ({ channel: channels[index] })),
  ]);
  expect(themeTopicFolders(channels, [])).toEqual(channels.map((channel) => ({ channel })));
});
