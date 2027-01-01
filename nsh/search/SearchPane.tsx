import { signal, Text, View, List, type Signal } from "nsh";
import { SegmentedTabs, TextField, UiButton } from "../ui/controls";
import { t } from "nsh/i18n";
import { type Session } from "../src/session";
import { formatTimestamp, isDmName, type SearchItem, type SearchKind } from "../src/types";
import { SEARCH_KINDS } from "../app/prelude";

export function SearchEmpty(props: { loading: Signal<boolean>; searched: Signal<boolean> }) {
  const message = () =>
    props.loading()
      ? t("search.searching")
      : props.searched()
        ? t("search.empty")
        : t("search.hint");
  return (
    <View class="items-center justify-center gap-2 px-6 py-12">
      <Text class="text-sm text-muted-foreground">{message()}</Text>
    </View>
  );
}

export function searchChannelLabel(item: SearchItem, session: Session): string {
  const channel = session.channels().find((entry) => entry.id === item.channel_id);
  if (channel) {
    const title = session.channelTitle(channel);
    return channel.is_dm ? title : `#${title}`;
  }
  if (item.is_dm || isDmName(item.channel_name)) {
    return item.channel_name && !isDmName(item.channel_name)
      ? item.channel_name
      : t("chat.dm");
  }
  return item.channel_name ? `#${item.channel_name}` : t("notifications.channel");
}

export function searchResultHeading(item: SearchItem): string {
  if (item.kind === "file") return t("search.file");
  if (item.kind === "note") return t("search.note");
  return t("search.messages");
}

export function SearchResultRow(props: {
  item: () => SearchItem;
  session: Session;
  onOpen: (item: SearchItem) => void;
}) {
  const session = props.session;
  const heading = () => searchResultHeading(props.item());
  return (
    <View
      testID={`search-result-${props.item().kind ?? "item"}-${props.item().id}`}
      onPress={() => props.onOpen(props.item())}
      role="button"
      class="gap-1 border-b border-border/60 px-4 py-3 active:bg-accent"
    >
      <View class="flex-row flex-wrap items-center gap-2">
        <Text class="text-xs font-semibold text-muted-foreground">{heading()}</Text>
        <Text class="text-sm font-medium text-primary">
          {searchChannelLabel(props.item(), session)}
        </Text>
        <Text class="text-xs text-muted-foreground">
          {formatTimestamp(props.item().created_at)}
        </Text>
      </View>
      <If when={props.item().author !== null}>
        <Text class="text-xs text-muted-foreground">{props.item().author ?? ""}</Text>
      </If>
      <If when={(props.item().file_name ?? props.item().title ?? "") !== ""}>
        <Text class="text-sm font-medium text-foreground">
          {props.item().file_name ?? props.item().title ?? ""}
        </Text>
      </If>
      <Text class="text-sm text-foreground line-clamp-3">{props.item().snippet}</Text>
    </View>
  );
}

export function SearchPane(props: { session: Session; close: () => void }) {
  const session = props.session;
  const query = signal("");
  const kind = signal<SearchKind>("all");
  const results = signal<SearchItem[]>([]);
  const cursor = signal<string | null>(null);
  const loading = signal(false);
  const searched = signal(false);
  const error = signal<string | null>(null);
  const run = async (append: boolean) => {
    const text = query().trim();
    if (!text || loading()) return;
    loading.set(true);
    error.set(null);
    const result = await session.search(kind(), text, append ? cursor() : null);
    loading.set(false);
    if (!result.ok || !result.page) {
      error.set(result.error ?? t("search.error"));
      return;
    }
    const page = result.page;
    results.set(append ? [...results(), ...page.items] : page.items);
    cursor.set(page.next_cursor);
    searched.set(true);
  };
  const chooseKind = (next: SearchKind) => {
    kind.set(next);
    if (query().trim() !== "") void run(false);
  };
  return (
    <View class="flex-1 bg-background">
      <View class="gap-2 border-b border-border px-4 py-3">
        <View class="flex-row items-center gap-2">
          <TextField
            testID="search-input"
            class="flex-1"
            value={query()}
            placeholder={t("search.placeholder")}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            onSubmit={() => void run(false)}
            onChange={(event) => query.set(event.value)}
          />
          <UiButton
            variant="primary"
            size="lg"
            testID="search-run"
            onPress={() => void run(false)}
            disabled={query().trim() === "" || loading()}
            accessibilityLabel={t("search.run")}
          >
            <Text class="text-sm font-semibold text-primary-foreground">
              {loading() ? t("search.searching") : t("search.run")}
            </Text>
          </UiButton>
        </View>
        <View>
          <SegmentedTabs
            value={kind()}
            onChange={(value) => chooseKind(value)}
            accessibilityLabel={t("search.title")}
            options={SEARCH_KINDS.map((value) => ({
              value,
              testID: `search-kind-${value}`,
              label:
                value === "all"
                  ? t("search.all")
                  : value === "messages"
                    ? t("search.messages")
                    : value === "files"
                      ? t("search.files")
                      : t("search.notes"),
            }))}
          />
        </View>
      </View>
      <If when={error() !== null}>
        <View class="px-4 py-2">
          <Text class="text-sm text-destructive">{error() ?? ""}</Text>
        </View>
      </If>
      <List
        testID="search-results"
        class="flex-1"
        each={results()}
        keyExtractor={(item) => `${item.kind ?? "item"}:${item.id}`}
        alignment="top"
        contentClass="py-1"
        empty={<SearchEmpty loading={loading} searched={searched} />}
      >
        {(item) => (
          <SearchResultRow
            item={item}
            session={session}
            onOpen={(target) => {
              session.selectChannel(target.channel_id);
              if (target.parent_id) session.openThread(target.parent_id);
              props.close();
            }}
          />
        )}
      </List>
      <If when={cursor() !== null}>
        <View class="border-t border-border p-3">
          <UiButton
            variant="secondary"
            size="md"
            onPress={() => void run(true)}
            disabled={loading()}
          >
            <Text class="text-sm font-medium text-secondary-foreground">
              {t("search.loadMore")}
            </Text>
          </UiButton>
        </View>
      </If>
    </View>
  );
}
