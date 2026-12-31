import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { HomePane } from "../AppView";
import type { StoredAuth } from "../src/auth";
import type { Session } from "../src/session";
import { normalizeHomePost, type HomePost, type User } from "../src/types";

type Timeline = "home" | "local" | "social";

async function fetchHomePosts(
  url: string,
  init?: RequestInit,
): Promise<{ ok: boolean; posts?: HomePost[]; error?: string }> {
  try {
    const response = await fetch(url, init);
    const raw: unknown = await response.json();
    const posts = Array.isArray(raw)
      ? raw
          .map(normalizeHomePost)
          .filter((post): post is HomePost => post !== null)
      : [];
    return { ok: true, posts };
  } catch (failure) {
    return {
      ok: false,
      error: failure instanceof Error ? failure.message : String(failure),
    };
  }
}

function HomeLiveFixture() {
  const notice = signal<string | null>(null);
  const me = signal<User | null>({
    id: "u1",
    user_name: "alice",
    display_name: "Alice",
    avatar_url: null,
    is_bot: false,
    is_guest: false,
    is_deactivated: false,
  });
  const users = signal<Record<string, User>>({});
  const auth = signal<StoredAuth | null>({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const emojiCatalogVersion = signal(0);
  const emojiAccountsVersion = signal(0);
  const liveActive = signal(0);
  const liveStarts = signal(0);
  const liveStops = signal(0);
  let liveRefresh: (() => void) | null = null;
  const status = () =>
    `active ${liveActive()} starts ${liveStarts()} stops ${liveStops()}`;
  const session = {
    notice,
    me,
    users,
    auth,
    emojiCatalogVersion,
    emojiAccountsVersion,
    workspaceEmoji: (_name: string) => null,
    resolveUrl: (url: string) => url,
    loadLinkPreview: async (_url: string) => null,
    analyzeChannelLinks: () => ({ embedded: [], bare: [], all: [], fetch: [] }),
    ensureChannelLinkTargets: () => {},
    parseChannelLinkHref: () => null,
    channelLinkInfo: () => ({ status: "loading" }),
    consumeChannelLink: () => {},
    clearNotice: () => notice.set(null),
    fetchHomeTimeline: (timeline: Timeline, before?: string | null) => {
      const params = new URLSearchParams({ timeline });
      if (before) params.set("before", before);
      return fetchHomePosts(`https://zoo.test/api/home?${params.toString()}`);
    },
    fetchHomeEntries: (entries: string[], timeline: Timeline) =>
      fetchHomePosts("https://zoo.test/api/home/entries", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ entries, timeline }),
      }),
    fetchHomeThread: (id: string) =>
      fetchHomePosts(`https://zoo.test/api/home/${encodeURIComponent(id)}/thread`),
    openHomeLive: (onRefresh: () => void) => {
      liveStarts.update((count) => count + 1);
      liveActive.update((count) => count + 1);
      liveRefresh = onRefresh;
      let stopped = false;
      return {
        stop: () => {
          if (stopped) return;
          stopped = true;
          liveStops.update((count) => count + 1);
          liveActive.update((count) => count - 1);
          if (liveRefresh === onRefresh) liveRefresh = null;
        },
      };
    },
    editHomePost: async () => ({ ok: true }),
    deleteHomePost: async () => ({ ok: true }),
    createHomePost: async () => ({ ok: true }),
    uploadHomeImage: async () => ({ ok: false }),
    discardHomeImage: async () => {},
    setHomeReaction: async () => ({ ok: true }),
    toggleHomeRepost: async () => ({ ok: true }),
    refreshApubNotifications: async () => {},
  } as unknown as Session;

  return (
    <View class="flex-1">
      <View class="flex-row items-center gap-2 border-b border-border px-2 py-1">
        <Text testID="live-status" class="flex-1 text-xs text-muted-foreground">
          {status()}
        </Text>
        <Button
          testID="live-trigger"
          onPress={() => liveRefresh?.()}
          class="rounded-lg bg-secondary px-2 py-1 active:opacity-80"
        >
          <Text class="text-xs font-medium text-secondary-foreground">trigger</Text>
        </Button>
      </View>
      <HomePane session={session} />
    </View>
  );
}

mount(() => <HomeLiveFixture />);
