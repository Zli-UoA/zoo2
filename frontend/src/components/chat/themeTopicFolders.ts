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
  const topicsByPrefix = new Map(topics.map((topic) => [topic.prefix, topic]));
  const folders = new Map<string, ChannelRow[]>();
  const entries: ({ channel: ChannelRow } | { topic: ThemeTopic; channels: ChannelRow[] })[] = [];
  for (const channel of channels) {
    const name = channel.channel_name;
    let topic: ThemeTopic | undefined;
    // Search from the right so the longest registered prefix wins.
    for (
      let boundary = name.lastIndexOf("-");
      boundary > 0;
      boundary = name.lastIndexOf("-", boundary - 1)
    ) {
      topic = topicsByPrefix.get(name.slice(0, boundary));
      if (topic) break;
    }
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
