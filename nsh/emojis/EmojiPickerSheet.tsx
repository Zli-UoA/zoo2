import { effect, Image, linkedSignal, List, Scroll, signal, Text, token, View, windowSize, type Signal } from "nsh";
import { Button, EmojiPicker, Sheet } from "nsh/base";
import { t } from "nsh/i18n";
import {
  filterKitchenEmojis,
  kitchenEmojis,
  kitchenImageUrl,
  kitchenLabel,
  kitchenShortcode,
  kitchenValue,
  type KitchenEmoji,
} from "../src/kitchen";
import {
  kitchenCatalog,
  kitchenCatalogError,
  loadKitchenCatalog,
  retryKitchenCatalog,
} from "../src/kitchenCatalog";
import type { Session } from "../src/session";
import { isTerminal } from "../src/capabilities";
import type { WorkspaceEmoji } from "../src/types";
import {
  SegmentedTabs,
  SheetHeader,
  sheetPopupClass,
  sheetScrollMaxHeight,
  TextField,
  UiButton,
} from "../ui/controls";

function emojiGroupLabels() {
  return {
    recent: t("chat.emojiGroups.recent"),
    smileysEmotion: t("chat.emojiGroups.smileysEmotion"),
    peopleBody: t("chat.emojiGroups.peopleBody"),
    animalsNature: t("chat.emojiGroups.animalsNature"),
    foodDrink: t("chat.emojiGroups.foodDrink"),
    travelPlaces: t("chat.emojiGroups.travelPlaces"),
    activities: t("chat.emojiGroups.activities"),
    objects: t("chat.emojiGroups.objects"),
    symbols: t("chat.emojiGroups.symbols"),
    flags: t("chat.emojiGroups.flags"),
  };
}

const emojiSheetPopupClass = `${sheetPopupClass} max-w-[440px] self-center mx-auto`;

function customEmojiList(session: Session): WorkspaceEmoji[] {
  const map = session.workspaceEmojiCatalog();
  const seen = new Set<string>();
  const list: WorkspaceEmoji[] = [];
  for (const emoji of Object.values(map)) {
    if (seen.has(emoji.name)) continue;
    seen.add(emoji.name);
    list.push(emoji);
  }
  return list.sort((a, b) => a.name.localeCompare(b.name));
}

export function KitchenPicker(props: {
  onPick: (value: string) => void;
}) {
  const left = signal("1f600");
  const right = signal("1f431");
  const activeSlot = signal<"left" | "right">("left");
  const query = signal("");
  const catalog = () => kitchenCatalog();
  const catalogError = () => kitchenCatalogError();
  const failedUrl = linkedSignal<string | null>(() => {
    kitchenCatalog();
    left();
    right();
    return null;
  });
  effect(() => {
    if (!catalog()) {
      void Promise.resolve().then(() => loadKitchenCatalog());
    }
  });
  const emojis = () => {
    const current = catalog();
    return current ? kitchenEmojis(current) : [];
  };
  const emojiFor = (codepoint: string) =>
    emojis().find((emoji) => emoji.codepoint === codepoint) ?? null;
  const filtered = () => filterKitchenEmojis(emojis(), query());
  const value = () => kitchenValue(left(), right());
  const url = () => {
    const current = catalog();
    return current ? kitchenImageUrl(current, value()) : null;
  };
  const image = () => {
    const source = url();
    if (!source || failedUrl() === source) return null;
    return source;
  };
  const choose = (emoji: KitchenEmoji) => {
    if (activeSlot() === "left") left.set(emoji.codepoint);
    else right.set(emoji.codepoint);
  };
  const slotLabel = (emoji: KitchenEmoji | null) =>
    emoji ? `${emoji.emoji} ${emoji.name.replaceAll("_", " ")}` : "—";
  return (
    <View testID="kitchen-picker" class="gap-3">
      <Text class="text-xs text-muted-foreground">
        {t("chat.kitchenDescription")}
      </Text>
      <If when={catalog() === null}>
        <View class="gap-2 rounded-xl border border-border p-4">
          <If when={catalogError()}>
            <Text testID="kitchen-load-error" class="text-sm text-destructive">
              {t("chat.kitchenLoadError")}
            </Text>
          </If>
          <If when={!catalogError()}>
            <Text class="text-sm text-muted-foreground">
              {t("chat.kitchenLoading")}
            </Text>
          </If>
          <If when={catalogError()}>
            <UiButton
              variant="secondary"
              size="sm"
              class="self-start"
              testID="kitchen-retry"
              onPress={() => void retryKitchenCatalog()}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {t("common.retry")}
              </Text>
            </UiButton>
          </If>
        </View>
      </If>
      <If when={catalog() !== null}>
        <View class="flex-row gap-2">
          <Button
            testID="kitchen-slot-left"
            onPress={() => activeSlot.set("left")}
            accessibilityLabel={t("chat.kitchenFirst")}
            class={
              activeSlot() === "left"
                ? "min-w-0 flex-1 items-center justify-center gap-1 rounded-xl border border-primary bg-primary/10 px-2 py-2"
                : "min-w-0 flex-1 items-center justify-center gap-1 rounded-xl border border-border bg-secondary px-2 py-2"
            }
          >
            <Text class="text-[10px] font-medium text-muted-foreground">
              {t("chat.kitchenFirst")}
            </Text>
            <Text class="text-sm text-foreground line-clamp-1">
              {slotLabel(emojiFor(left()))}
            </Text>
          </Button>
          <Button
            testID="kitchen-slot-right"
            onPress={() => activeSlot.set("right")}
            accessibilityLabel={t("chat.kitchenSecond")}
            class={
              activeSlot() === "right"
                ? "min-w-0 flex-1 items-center justify-center gap-1 rounded-xl border border-primary bg-primary/10 px-2 py-2"
                : "min-w-0 flex-1 items-center justify-center gap-1 rounded-xl border border-border bg-secondary px-2 py-2"
            }
          >
            <Text class="text-[10px] font-medium text-muted-foreground">
              {t("chat.kitchenSecond")}
            </Text>
            <Text class="text-sm text-foreground line-clamp-1">
              {slotLabel(emojiFor(right()))}
            </Text>
          </Button>
        </View>
        <View class="items-center justify-center gap-2 rounded-xl border border-border p-3">
          <If when={image() !== null}>
            <Image
              testID="kitchen-preview-image"
              src={image()!}
              onError={() => failedUrl.set(url())}
              accessibilityLabel={t("chat.kitchenPreview")}
              style={{ width: 96, height: 96 }}
            />
          </If>
          <If when={image() === null}>
            <Text
              testID="kitchen-preview-fallback"
              style={{ fontSize: 28 }}
            >
              {kitchenLabel(value())}
            </Text>
          </If>
          <If when={url() === null}>
            <Text testID="kitchen-unsupported" class="text-xs text-destructive">
              {t("chat.kitchenUnsupported")}
            </Text>
          </If>
          <If when={url() !== null && failedUrl() === url()}>
            <Text testID="kitchen-preview-notice" class="text-xs text-muted-foreground">
              {t("chat.kitchenPreviewFallback")}
            </Text>
          </If>
        </View>
        <TextField
          testID="kitchen-search"
          value={query()}
          placeholder={t("chat.kitchenSearch")}
          autoCapitalize="none"
          autoCorrect={false}
          onChange={(event) => query.set(event.value)}
          class="rounded-xl border border-border bg-background px-3 py-2 text-sm text-foreground"
        />
        <List
          testID="kitchen-emoji-list"
          style={{ height: 140 }}
          each={filtered()}
          keyExtractor={(emoji) => emoji.codepoint}
          contentClass="gap-0"
          empty={
            <View class="items-center justify-center p-3">
              <Text class="text-xs text-muted-foreground">
                {t("chat.kitchenNoResults")}
              </Text>
            </View>
          }
        >
          {(emoji) => (
            <UiButton
              variant="ghost"
              size="sm"
              class="gap-2"
              testID={`kitchen-emoji-${emoji().codepoint}`}
              onPress={() => choose(emoji())}
              accessibilityLabel={`${emoji().emoji} ${emoji().name.replaceAll("_", " ")}`}
            >
              <Text class="text-xl leading-none">{emoji().emoji}</Text>
              <Text class="text-sm text-foreground">
                {emoji().name.replaceAll("_", " ")}
              </Text>
            </UiButton>
          )}
        </List>
        <UiButton
          variant="primary"
          size="md"
          testID="kitchen-add"
          disabled={!image() && url() === null}
          onPress={() => props.onPick(value())}
        >
          <Text class="text-sm font-semibold text-primary-foreground">
            {t("chat.kitchenAdd")}
          </Text>
        </UiButton>
        <Text class="text-xs text-muted-foreground">{t("chat.kitchenNotice")}</Text>
      </If>
    </View>
  );
}


export function EmojiPickerPanel(props: {
  session: Session;
  onPick: (value: string) => void;
  emojiTestIDPrefix?: string;
}) {
  const query = signal("");
  const prefix = props.emojiTestIDPrefix ?? "emoji-pick";
  const listHeight = () =>
    Math.max(96, Math.min(280, Math.round(windowSize().height * 0.35)));
  const customEmojis = () => {
    const needle = query().trim().toLowerCase().replace(/^:|:$/g, "");
    return customEmojiList(props.session).filter(
      (emoji) => needle === "" || emoji.name.toLowerCase().includes(needle),
    );
  };
  return (
    <View class="gap-3">
      <EmojiPicker
        query={query()}
        onQueryChange={({ query: next }) => query.set(next)}
        onSelect={({ emoji }) => props.onPick(emoji)}
        columns={8}
        accessibilityLabel={t("chat.emoji")}
        placeholder={t("chat.emojiSearch")}
        searchAccessibilityLabel={t("chat.emojiSearch")}
        groupLabels={emojiGroupLabels()}
        searchBarClass="flex-row items-center gap-2 h-10 rounded-xl border border-border bg-background px-3"
        searchClass="flex-1 border-0 bg-transparent px-0 text-sm text-foreground placeholder:text-muted-foreground"
        searchStyle={{
          height: 38,
          minHeight: 38,
          paddingTop: 0,
          paddingBottom: 0,
          textAlignVertical: "center",
          placeholderColor: token("muted-foreground"),
          caretColor: token("foreground"),
        }}
        listStyle={{ height: listHeight() }}
        rowClass="gap-1"
        itemClass="h-10 flex-1 items-center justify-center rounded-lg active:bg-accent focus:bg-accent hover:bg-accent"
        groupClass="px-1 pt-2 pb-1 text-xs font-medium text-muted-foreground"
        empty={
          <View
            style={{ height: listHeight() }}
            class="items-center justify-center"
          >
            <Text class="text-sm text-muted-foreground">
              {t("chat.emojiNoResults")}
            </Text>
          </View>
        }
        loading={
          <View
            style={{ height: listHeight() }}
            class="items-center justify-center"
          >
            <Text class="text-sm text-muted-foreground">
              {t("chat.loading")}
            </Text>
          </View>
        }
        renderItem={(entry) => (
          <View
            testID={`${prefix}-${entry.emoji}`}
            class="items-center justify-center"
            onPress={() => props.onPick(entry.emoji)}
          >
            <Text class="text-2xl">{entry.emoji}</Text>
          </View>
        )}
      />
      <If when={customEmojis().length > 0}>
        <View class="gap-1.5 border-t border-border pt-3">
          <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t("chat.customEmoji")}
          </Text>
          <Scroll style={{ maxHeight: Math.max(48, Math.min(104, Math.round(windowSize().height * 0.15))) }} contentClass="gap-1.5">
            <View class="flex-row flex-wrap gap-1.5">
              <Each of={customEmojis()} key={(emoji) => emoji.name}>
                {(emoji) => (
                  <UiButton
                    testID={`emoji-pick-custom-${emoji().name}`}
                    variant="outline"
                    size={isTerminal ? "sm" : "iconLg"}
                    onPress={() => props.onPick(`:${emoji().name}:`)}
                    accessibilityLabel={`:${emoji().name}:`}
                  >
                    <If when={isTerminal}>
                      <Text class="text-xs font-medium text-foreground">
                        {`:${emoji().name}:`}
                      </Text>
                    </If>
                    <If when={!isTerminal}>
                      <Image
                        src={props.session.resolveUrl(emoji().url)}
                        accessibilityLabel={`:${emoji().name}:`}
                        style={{ width: 26, height: 26 }}
                      />
                    </If>
                  </UiButton>
                )}
              </Each>
            </View>
          </Scroll>
        </View>
      </If>
    </View>
  );
}

export function EmojiPickerSheet(props: {
  session: Session;
  open: Signal<boolean>;
  onPick: (value: string) => void;
}) {
  const mode = signal<"emoji" | "kitchen">("emoji");
  const pick = (value: string) => {
    props.onPick(value);
    props.open.set(false);
  };
  return (
    <Sheet
      open={props.open()}
      onOpenChange={({ open }) => props.open.set(open)}
      accessibilityLabel={t("chat.emojiPicker")}
      popupClass={emojiSheetPopupClass}
      backdropClass="bg-black/30"
    >
      <SheetHeader
        title={t("chat.emojiPicker")}
        onClose={() => props.open.set(false)}
      />
      <SegmentedTabs
        value={mode()}
        onChange={(value) => mode.set(value)}
        accessibilityLabel={t("chat.emojiPicker")}
        options={[
          { value: "emoji", label: t("chat.emoji"), testID: "emoji-picker-tab-emoji" },
          { value: "kitchen", label: t("chat.kitchen"), testID: "emoji-picker-tab-kitchen" },
        ]}
      />
      <If when={mode() === "emoji"}>
        <EmojiPickerPanel session={props.session} onPick={pick} />
      </If>
      <If when={mode() === "kitchen"}>
        <Scroll style={{ maxHeight: sheetScrollMaxHeight(470) }} contentClass="gap-3">
          <KitchenPicker onPick={(value) => pick(kitchenShortcode(value))} />
        </Scroll>
      </If>
    </Sheet>
  );
}

export function ReactionPickerSheet(props: {
  session: Session;
  open: Signal<boolean>;
  tab: Signal<"emoji" | "kitchen">;
  title: string;
  testIDPrefix: string;
  onPick: (value: string) => void;
}) {
  const pick = (value: string) => {
    props.onPick(value);
    props.open.set(false);
  };
  return (
    <Sheet
      open={props.open()}
      onOpenChange={({ open }) => props.open.set(open)}
      accessibilityLabel={props.title}
      popupClass={emojiSheetPopupClass}
      backdropClass="bg-black/30"
    >
      <SheetHeader
        title={props.title}
        onClose={() => props.open.set(false)}
        closeTestID={`${props.testIDPrefix}-close`}
      />
      <SegmentedTabs
        value={props.tab()}
        onChange={(value) => props.tab.set(value)}
        accessibilityLabel={props.title}
        options={[
          {
            value: "emoji",
            label: t("chat.emoji"),
            testID: `${props.testIDPrefix}-tab-emoji`,
          },
          {
            value: "kitchen",
            label: t("chat.kitchen"),
            testID: `${props.testIDPrefix}-tab-kitchen`,
          },
        ]}
      />
      <If when={props.tab() === "emoji"}>
        <EmojiPickerPanel
          session={props.session}
          onPick={pick}
          emojiTestIDPrefix={`${props.testIDPrefix}-emoji`}
        />
      </If>
      <If when={props.tab() === "kitchen"}>
        <Scroll style={{ maxHeight: sheetScrollMaxHeight(450) }} contentClass="gap-3">
          <KitchenPicker onPick={pick} />
        </Scroll>
      </If>
    </Sheet>
  );
}
