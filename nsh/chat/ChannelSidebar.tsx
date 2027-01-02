import { effect, Scroll, signal, Storage, Text, View } from "nsh";
import { t } from "nsh/i18n";
import {
  buildChannelSections,
  entryHasUnread,
  isChannelUnread,
  regularChannelCount,
  type ChannelListFilter,
  type ThemeTopicEntry,
} from "../src/channelList";
import type { Session } from "../src/session";
import type { Channel, ThreadSummary } from "../src/types";
import { ChannelBrowserSheet } from "./ChannelBrowserSheet";
import {
  paneHeaderClass,
  SegmentedTabs,
  UiButton,
} from "../ui/controls";
import { ChannelRow } from "./ChannelRow";
import { CreateSheet } from "./CreateSheet";

const SIDEBAR_UI_KEY = "zoo.nsh.channelSidebar.v1";
function parseFilter(value: unknown): ChannelListFilter | null {
  return value === "all" || value === "unread" || value === "threads" ? value : null;
}

function parseBoolRecord(value: unknown): Record<string, boolean> {
  const result: Record<string, boolean> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return result;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry === true) result[key] = true;
  }
  return result;
}

function SectionHeader(props: {
  testID: string;
  title: string;
  open: boolean;
  count: number;
  unread: boolean;
  onToggle: () => void;
}) {
  return (
    <UiButton
      testID={props.testID}
      variant="ghost"
      size="sm"
      class="w-full justify-between px-2"
      onPress={props.onToggle}
      accessibilityLabel={props.title}
      accessibilityState={{ expanded: props.open }}
    >
      <View class="flex-row items-center gap-2">
        <Text class="text-xs text-muted-foreground">{props.open ? "▾" : "▸"}</Text>
        <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {props.title}
        </Text>
        <If when={props.unread}>
          <View class="size-2 rounded-full bg-primary" />
        </If>
      </View>
      <Text class="text-xs text-muted-foreground">{String(props.count)}</Text>
    </UiButton>
  );
}

function ChannelEntryView(props: {
  entry: () => ThemeTopicEntry<Channel>;
  session: Session;
  filterUnread: () => boolean;
  collapsedFolders: () => Record<string, boolean>;
  toggleFolder: (prefix: string) => void;
}) {
  const single = () => {
    const entry = props.entry();
    return "channel" in entry ? entry.channel : null;
  };
  const folder = () => {
    const entry = props.entry();
    return "topic" in entry ? entry : null;
  };
  return (
    <View>
      <If when={single()}>
        {(channel) => <ChannelRow channel={channel} session={props.session} />}
      </If>
      <If when={folder()}>
        {(current) => (
          <View class="gap-0.5">
            <UiButton
              testID={`sidebar-folder-${current().topic.prefix}`}
              variant="ghost"
              size="sm"
              class="w-full justify-between px-2"
              onPress={() => props.toggleFolder(current().topic.prefix)}
              accessibilityLabel={current().topic.name}
              accessibilityState={{
                expanded:
                  props.filterUnread() ||
                  props.collapsedFolders()[current().topic.prefix] !== true,
              }}
            >
              <View class="min-w-0 flex-1 flex-row items-center gap-2">
                <Text class="text-xs text-muted-foreground">
                  {props.filterUnread() ||
                  props.collapsedFolders()[current().topic.prefix] !== true
                    ? "▾"
                    : "▸"}
                </Text>
                <Text class="text-sm font-medium text-foreground line-clamp-1">
                  {current().topic.name}
                </Text>
                <If when={entryHasUnread(props.session.readStates(), current().channels)}>
                  <View class="size-2 rounded-full bg-primary" />
                </If>
              </View>
              <Text class="text-xs text-muted-foreground">
                {String(current().channels.length)}
              </Text>
            </UiButton>
            <If
              when={
                props.filterUnread() ||
                props.collapsedFolders()[current().topic.prefix] !== true
              }
            >
              <View class="gap-1 pl-2">
                <Each of={current().channels} key={(channel) => channel.id}>
                  {(channel) => <ChannelRow channel={channel} session={props.session} />}
                </Each>
              </View>
            </If>
          </View>
        )}
      </If>
    </View>
  );
}

function ThreadsList(props: { session: Session }) {
  const session = props.session;
  const threads = signal<ThreadSummary[]>([]);
  const cursor = signal<string | null>(null);
  const loading = signal(false);
  const loaded = signal(false);
  const error = signal<string | null>(null);
  const load = async (append: boolean) => {
    if (loading()) return;
    loading.set(true);
    error.set(null);
    const result = await session.listThreads({
      before: append ? cursor() : null,
      limit: 100,
    });
    loading.set(false);
    if (!result.ok || !result.page) {
      error.set(result.error ?? t("channels.threadsLoadError"));
      return;
    }
    loaded.set(true);
    threads.set(append ? [...threads(), ...result.page.items] : result.page.items);
    cursor.set(result.page.next_cursor);
  };
  let started = false;
  effect(() => {
    if (started) return;
    started = true;
    void Promise.resolve().then(() => load(false));
  });
  const channelTitle = (channelId: string) => {
    const channel = session.channels().find((entry) => entry.id === channelId);
    return channel ? session.channelTitle(channel) : t("notifications.channel");
  };
  return (
    <View class="gap-1">
      <If when={loading() && threads().length === 0}>
        <View class="items-center gap-2 px-4 py-8">
          <Text class="text-sm text-muted-foreground">
            {t("channels.threadsLoading")}
          </Text>
        </View>
      </If>
      <If when={error() !== null}>
        <View role="alert" class="gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2">
          <Text testID="sidebar-threads-error" class="text-xs text-destructive">
            {`${t("channels.threadsLoadError")} ${error() ?? ""}`.trim()}
          </Text>
          <UiButton
            testID="sidebar-threads-retry"
            variant="secondary"
            size="sm"
            class="self-start"
            onPress={() => void load(false)}
            disabled={loading()}
          >
            <Text class="text-xs font-medium text-secondary-foreground">
              {t("common.retry")}
            </Text>
          </UiButton>
        </View>
      </If>
      <If when={loaded() && !loading() && threads().length === 0 && error() === null}>
        <View class="items-center gap-2 px-4 py-8">
          <Text testID="sidebar-threads-empty" class="text-sm text-muted-foreground">
            {t("channels.threadsEmpty")}
          </Text>
        </View>
      </If>
      <Each of={threads()} key={(thread) => thread.id}>
        {(thread) => (
          <View
            testID={`sidebar-thread-${thread().id}`}
            onPress={() => {
              session.selectChannel(thread().channel_id);
              session.openThread(thread().id);
            }}
            role="button"
            class="gap-0.5 rounded-xl px-3 py-2 active:bg-accent"
          >
            <Text class="text-xs text-muted-foreground line-clamp-1">
              {channelTitle(thread().channel_id)}
            </Text>
            <Text class="text-sm text-foreground line-clamp-2">
              {thread().content.trim() === "" ? "…" : thread().content.trim()}
            </Text>
            <Text class="text-xs text-muted-foreground">
              {t("channels.threadReplies", { count: thread().reply_count })}
            </Text>
          </View>
        )}
      </Each>
      <If when={cursor() !== null}>
        <UiButton
          testID="sidebar-threads-more"
          variant="secondary"
          size="sm"
          class="w-full"
          onPress={() => void load(true)}
          disabled={loading()}
        >
          <Text class="text-xs font-medium text-secondary-foreground">
            {loading() ? t("chat.loading") : t("channels.threadsLoadMore")}
          </Text>
        </UiButton>
      </If>
    </View>
  );
}

export function ChannelSidebar(props: { session: Session }) {
  const session = props.session;
  const createOpen = signal(false);
  const browserOpen = signal(false);
  const filter = signal<ChannelListFilter>("all");
  let filterSelected = false;
  let uiStateLoaded = false;
  let persistAfterLoad = false;
  const collapsedSections = signal<Record<string, boolean>>({});
  const collapsedFolders = signal<Record<string, boolean>>({});

  const writeUiState = (
    filterValue: ChannelListFilter,
    sections: Record<string, boolean>,
    folders: Record<string, boolean>,
  ) => {
    void Storage.setItem(
      SIDEBAR_UI_KEY,
      JSON.stringify({
        filter: filterValue,
        sections,
        folders,
      }),
    ).catch(() => {});
  };
  const persistUiState = () => {
    if (!uiStateLoaded) {
      persistAfterLoad = true;
      return;
    }
    writeUiState(filter(), collapsedSections(), collapsedFolders());
  };

  effect(() => {
    let alive = true;
    const applyLoadedUiState = (raw: string | null) => {
      let sections: Record<string, boolean> = {};
      let folders: Record<string, boolean> = {};
      let savedFilter: ChannelListFilter | null = null;
      if (raw) {
        try {
          const object = JSON.parse(raw) as Record<string, unknown>;
          sections = parseBoolRecord(object.sections);
          folders = parseBoolRecord(object.folders);
          savedFilter = parseFilter(object.filter);
        } catch {
          // Unreadable layout preferences fall back to everything expanded.
        }
      }
      const mergedSections = { ...sections, ...collapsedSections() };
      const mergedFolders = { ...folders, ...collapsedFolders() };
      if (!alive) {
        // 狭い画面でチャンネルを開くとアンマウントされる。保留中の操作は
        // 読み込んだ折りたたみ状態と合わせて保存する。
        if (persistAfterLoad) {
          persistAfterLoad = false;
          writeUiState(
            filterSelected ? filter() : (savedFilter ?? filter()),
            mergedSections,
            mergedFolders,
          );
        }
        return;
      }
      if (!filterSelected && savedFilter) filter.set(savedFilter);
      collapsedSections.set(mergedSections);
      collapsedFolders.set(mergedFolders);
      uiStateLoaded = true;
      if (persistAfterLoad) {
        persistAfterLoad = false;
        writeUiState(filter(), mergedSections, mergedFolders);
      }
    };
    void Storage.getItem(SIDEBAR_UI_KEY)
      .then((raw) => applyLoadedUiState(raw))
      .catch(() => applyLoadedUiState(null));
    return () => {
      alive = false;
    };
  });

  const toggleSection = (key: string) => {
    collapsedSections.update((current) => ({
      ...current,
      [key]: current[key] !== true,
    }));
    persistUiState();
  };
  const toggleFolder = (prefix: string) => {
    collapsedFolders.update((current) => ({
      ...current,
      [prefix]: current[prefix] !== true,
    }));
    persistUiState();
  };
  const selectFilter = (value: ChannelListFilter) => {
    filterSelected = true;
    filter.set(value);
    persistUiState();
  };

  const loaded = () => session.channelsUpToDate() && session.channelUsersUpToDate();
  const sections = () =>
    buildChannelSections({
      channels: session.channels(),
      memberships: session.memberships(),
      currentUserId: session.me()?.id ?? null,
      pinnedChannels: session.pinnedChannels(),
      readStates: session.readStates(),
      themeTopics: session.themeTopics(),
      filter: filter() === "unread" ? "unread" : "all",
      titleOf: (channel) => session.channelTitle(channel),
    });
  const sectionHasUnread = (channels: readonly Channel[]) =>
    channels.some((channel) => isChannelUnread(session.readStates(), channel.id));
  const entriesHaveUnread = (entries: readonly ThemeTopicEntry<Channel>[]) =>
    entries.some((entry) =>
      "channel" in entry
        ? isChannelUnread(session.readStates(), entry.channel.id)
        : entryHasUnread(session.readStates(), entry.channels),
    );
  const hasVisibleChannels = () =>
    sections().pinned.length > 0 ||
    regularChannelCount(sections().entries) > 0 ||
    sections().dms.length > 0;

  return (
    <View class="flex-1 border-r border-border bg-background">
      <View testID="sidebar-header" class={`${paneHeaderClass} justify-between`}>
        <Text class="text-base font-semibold text-foreground">{t("chat.title")}</Text>
        <View class="flex-row items-center gap-1.5">
          <UiButton
            testID="sidebar-browse"
            variant="ghost"
            size="sm"
            onPress={() => browserOpen.set(true)}
            accessibilityLabel={t("channels.browseTitle")}
          >
            <Text class="text-xs font-medium text-muted-foreground">
              {t("channels.browseShort")}
            </Text>
          </UiButton>
          <UiButton
            testID="sidebar-create"
            variant="secondary"
            size="iconSm"
            onPress={() => createOpen.set(true)}
            accessibilityLabel={t("create.open")}
          >
            <Text class="text-lg font-medium text-secondary-foreground">+</Text>
          </UiButton>
        </View>
      </View>
      <View class="px-2 py-2">
        <SegmentedTabs
          value={filter()}
          onChange={selectFilter}
          accessibilityLabel={t("chat.title")}
          options={[
            { value: "all", label: t("channels.filterAll"), testID: "sidebar-filter-all" },
            { value: "unread", label: t("channels.filterUnread"), testID: "sidebar-filter-unread" },
            { value: "threads", label: t("channels.filterThreads"), testID: "sidebar-filter-threads" },
          ]}
        />
      </View>
      <Scroll class="flex-1" contentClass="gap-1 px-2 pb-4">
        <If when={filter() === "threads"}>
          <ThreadsList session={session} />
        </If>
        <If when={filter() !== "threads"}>
          <If when={!loaded()}>
            <View class="items-center gap-2 px-4 py-8">
              <Text class="text-sm text-muted-foreground">{t("chat.loadingChannels")}</Text>
            </View>
          </If>
          <If when={loaded()}>
            <If when={sections().totalJoined === 0}>
              <View class="items-center gap-2 px-4 py-8">
                <Text class="text-sm text-muted-foreground">{t("chat.emptyChannels")}</Text>
                <UiButton
                  testID="sidebar-empty-browse"
                  variant="secondary"
                  size="sm"
                  onPress={() => browserOpen.set(true)}
                >
                  <Text class="text-xs font-medium text-secondary-foreground">
                    {t("channels.browseTitle")}
                  </Text>
                </UiButton>
              </View>
            </If>
            <If when={sections().totalJoined > 0 && !hasVisibleChannels()}>
              <View class="items-center gap-2 px-4 py-8">
                <Text testID="sidebar-unread-empty" class="text-sm text-muted-foreground">
                  {t("channels.noUnreadChannels")}
                </Text>
              </View>
            </If>
            <If when={sections().pinned.length > 0}>
              <SectionHeader
                testID="sidebar-section-pinned"
                title={t("channels.pinned")}
                open={collapsedSections().pinned !== true}
                count={sections().pinned.length}
                unread={sectionHasUnread(sections().pinned)}
                onToggle={() => toggleSection("pinned")}
              />
              <If when={collapsedSections().pinned !== true}>
                <View class="gap-1">
                  <Each of={sections().pinned} key={(channel) => channel.id}>
                    {(channel) => <ChannelRow channel={channel} session={session} />}
                  </Each>
                </View>
              </If>
            </If>
            <If when={sections().entries.length > 0}>
              <SectionHeader
                testID="sidebar-section-channels"
                title={t("channels.joined")}
                open={collapsedSections().channels !== true}
                count={regularChannelCount(sections().entries)}
                unread={entriesHaveUnread(sections().entries)}
                onToggle={() => toggleSection("channels")}
              />
              <If when={collapsedSections().channels !== true}>
                <View class="gap-1">
                  <Each
                    of={sections().entries}
                    key={(entry) =>
                      "channel" in entry
                        ? `channel:${entry.channel.id}`
                        : `topic:${entry.topic.prefix}`
                    }
                  >
                    {(entry) => (
                      <ChannelEntryView
                        entry={entry}
                        session={session}
                        filterUnread={() => filter() === "unread"}
                        collapsedFolders={collapsedFolders}
                        toggleFolder={toggleFolder}
                      />
                    )}
                  </Each>
                </View>
              </If>
            </If>
            <If when={sections().dms.length > 0}>
              <SectionHeader
                testID="sidebar-section-dms"
                title={t("channels.dms")}
                open={collapsedSections().dms !== true}
                count={sections().dms.length}
                unread={sectionHasUnread(sections().dms)}
                onToggle={() => toggleSection("dms")}
              />
              <If when={collapsedSections().dms !== true}>
                <View class="gap-1">
                  <Each of={sections().dms} key={(channel) => channel.id}>
                    {(channel) => <ChannelRow channel={channel} session={session} />}
                  </Each>
                </View>
              </If>
            </If>
          </If>
        </If>
      </Scroll>
      <ChannelBrowserSheet session={session} open={browserOpen} />
      <CreateSheet session={session} open={createOpen} />
    </View>
  );
}
