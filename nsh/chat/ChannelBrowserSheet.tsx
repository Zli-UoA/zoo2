import { signal, Scroll, Text, View, type Signal } from "nsh";
import { Sheet } from "nsh/base";
import { t } from "nsh/i18n";
import {
  CHANNEL_SORTS,
  DEFAULT_CHANNEL_SORT,
  channelMemberCounts,
  filterDiscoverableChannels,
  isChannelJoinable,
  sortChannels,
  type ChannelSort,
} from "../src/channelList";
import type { Session } from "../src/session";
import { CheckboxField, SheetHeader, sheetPopupClass, TextField, UiButton } from "../ui/controls";

function sortLabel(sort: ChannelSort): string {
  switch (sort) {
    case "created-desc":
      return t("channels.sortCreatedDesc");
    case "created-asc":
      return t("channels.sortCreatedAsc");
    case "name-asc":
      return t("channels.sortNameAsc");
    case "name-desc":
      return t("channels.sortNameDesc");
    case "members-desc":
      return t("channels.sortMembersDesc");
    case "members-asc":
      return t("channels.sortMembersAsc");
  }
}

export function ChannelBrowserSheet(props: { session: Session; open: Signal<boolean> }) {
  const session = props.session;
  const query = signal("");
  const sort = signal<ChannelSort>(DEFAULT_CHANNEL_SORT);
  const includeArchived = signal(false);
  const joining = signal<string | null>(null);
  const joinError = signal<string | null>(null);
  const locallyJoined = signal<Record<string, true>>({});

  const memberCounts = () => channelMemberCounts(session.memberships());
  const joinedChannelIds = () => {
    const meId = session.me()?.id ?? null;
    const memberships = session.memberships();
    const ids = new Set<string>(Object.keys(locallyJoined()));
    if (meId) {
      for (const channel of session.channels()) {
        if (memberships[`${channel.id}:${meId}`] === true) ids.add(channel.id);
      }
    }
    return ids;
  };
  const discoverable = () =>
    sortChannels(
      filterDiscoverableChannels(session.channels(), joinedChannelIds(), query(), {
        includeArchived: includeArchived(),
      }),
      sort(),
      memberCounts(),
    );
  const changeOpen = (open: boolean) => {
    if (!open) {
      query.set("");
      joinError.set(null);
      includeArchived.set(false);
    }
    props.open.set(open);
  };
  const join = async (channelId: string) => {
    if (joining() !== null) return;
    joining.set(channelId);
    joinError.set(null);
    const result = await session.joinChannel(channelId);
    joining.set(null);
    if (!result.ok) {
      joinError.set(result.error ?? t("channels.joinError"));
      return;
    }
    locallyJoined.update((current) => ({ ...current, [channelId]: true }));
  };

  return (
    <Sheet
      open={props.open()}
      onOpenChange={({ open }) => changeOpen(open)}
      accessibilityLabel={t("channels.browseTitle")}
      popupClass={sheetPopupClass}
      backdropClass="bg-black/30"
    >
      <SheetHeader
        title={t("channels.browseTitle")}
        onClose={() => changeOpen(false)}
        closeTestID="channel-browser-close"
      />
      <Text class="text-xs text-muted-foreground">{t("channels.browseDescription")}</Text>

      <View class="flex-row items-center gap-2">
        <TextField
          testID="channel-browser-search"
          accessibilityLabel={t("channels.browseSearch")}
          value={query()}
          placeholder={t("channels.browseSearch")}
          autoCapitalize="none"
          autoCorrect={false}
          onChange={(event) => query.set(event.value)}
          class="flex-1"
        />
        <If when={query() !== ""}>
          <UiButton
            testID="channel-browser-clear"
            variant="secondary"
            size="iconLg"
            onPress={() => query.set("")}
            accessibilityLabel={t("channels.searchClear")}
          >
            <Text class="text-base font-medium text-secondary-foreground">×</Text>
          </UiButton>
        </If>
      </View>

      <View class="gap-1.5">
        <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {t("channels.sortLabel")}
        </Text>
        <View class="flex-row flex-wrap gap-1.5">
          <Each of={[...CHANNEL_SORTS]} key={(value) => value}>
            {(value) => (
              <UiButton
                testID={`channel-sort-${value()}`}
                variant={sort() === value() ? "primary" : "secondary"}
                size="sm"
                onPress={() => sort.set(value())}
              >
                <Text
                  class={
                    sort() === value()
                      ? "text-xs font-medium text-primary-foreground"
                      : "text-xs font-medium text-secondary-foreground"
                  }
                >
                  {sortLabel(value())}
                </Text>
              </UiButton>
            )}
          </Each>
        </View>
      </View>

      <CheckboxField
        testID="channel-browser-archived"
        inline
        label={t("channels.includeArchived")}
        checked={includeArchived()}
        onChange={(checked) => includeArchived.set(checked)}
      />

      <If when={joinError() !== null}>
        <View role="alert">
          <Text testID="channel-browser-error" class="text-sm text-destructive">
            {`${t("channels.joinError")} ${joinError() ?? ""}`.trim()}
          </Text>
        </View>
      </If>

      <Scroll style={{ maxHeight: 300 }} contentClass="gap-1">
        <If when={discoverable().length === 0}>
          <View class="items-center justify-center px-2 py-8">
            <Text testID="channel-browser-empty" class="text-sm text-muted-foreground">
              {query().trim() !== "" ? t("channels.searchEmpty") : t("channels.browseEmpty")}
            </Text>
          </View>
        </If>
        <Each of={discoverable()} key={(channel) => channel.id}>
          {(channel) => (
            <View
              testID={`channel-browser-row-${channel().id}`}
              class="flex-row items-center gap-3 rounded-lg px-2 py-2"
            >
              <View class="size-8 shrink-0 items-center justify-center rounded-full bg-secondary">
                <Text class="text-sm font-semibold text-secondary-foreground">#</Text>
              </View>
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="text-sm font-medium text-foreground line-clamp-1">
                  {channel().channel_name}
                </Text>
                <If when={(channel().description ?? "").trim() !== ""}>
                  <Text class="text-xs text-muted-foreground line-clamp-1">
                    {(channel().description ?? "").trim()}
                  </Text>
                </If>
                <View class="flex-row items-center gap-2">
                  <Text class="text-xs text-muted-foreground">
                    {(memberCounts()[channel().id] ?? 0) === 1
                      ? t("channels.memberCountOne", { count: 1 })
                      : t("channels.memberCount", {
                          count: memberCounts()[channel().id] ?? 0,
                        })}
                  </Text>
                  <If when={channel().archive_at !== null}>
                    <Text class="text-xs text-muted-foreground">
                      {t("channels.archived")}
                    </Text>
                  </If>
                </View>
              </View>
              <View class="flex-row items-center gap-1.5">
                <UiButton
                  testID={`channel-browser-open-${channel().id}`}
                  variant="secondary"
                  size="sm"
                  onPress={() => {
                    session.selectChannel(channel().id);
                    changeOpen(false);
                  }}
                  accessibilityLabel={t("channels.open")}
                >
                  <Text class="text-xs font-medium text-secondary-foreground">
                    {t("channels.open")}
                  </Text>
                </UiButton>
                <If when={isChannelJoinable(channel())}>
                  <UiButton
                    testID={`channel-browser-join-${channel().id}`}
                    variant="primary"
                    size="sm"
                    disabled={joining() !== null}
                    onPress={() => void join(channel().id)}
                  >
                    <Text class="text-xs font-semibold text-primary-foreground">
                      {joining() === channel().id
                        ? t("channels.joining")
                        : t("channels.join")}
                    </Text>
                  </UiButton>
                </If>
              </View>
            </View>
          )}
        </Each>
      </Scroll>
    </Sheet>
  );
}
