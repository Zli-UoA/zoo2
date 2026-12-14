import type { ThemeTopic } from "../../hooks/useThemeTopics";
import type { ChannelRow } from "../../lib/electric/types";

export function themeTopicFolderStorageKey(
  apiBaseUrl: string,
  userId: string | null,
  prefix: string,
) {
  return `zoo-theme-topic-folder:v1:${JSON.stringify([apiBaseUrl, userId, prefix])}`;
}

export function themeTopicFolders(channels: ChannelRow[], topics: readonly ThemeTopic[]) {
  const longestFirst = [...topics].sort((a, b) => b.prefix.length - a.prefix.length);
  const folders = new Map<string, ChannelRow[]>();
  const entries: ({ channel: ChannelRow } | { topic: ThemeTopic; channels: ChannelRow[] })[] = [];
  for (const channel of channels) {
    const topic = longestFirst.find(({ prefix }) => channel.channel_name.startsWith(prefix));
    if (!topic) {
      entries.push({ channel });
      continue;
    }
    let children = folders.get(topic.prefix);
    if (!children) {
      children = [];
      folders.set(topic.prefix, children);
      entries.push({ topic, channels: children });
    }
    children.push(channel);
  }
  return entries;
}
