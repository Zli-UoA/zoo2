import { kitchenShortcode } from "../../../lib/emoji/kitchen";
import { Tabs } from "@base-ui/react/tabs";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../../ui/dialog";
import { EmojiKitchenPicker } from "./EmojiKitchenPicker";
import {
  CustomEmojiMatches,
  CustomEmojiPicker,
  EmojiGrid,
  EmojiPickerRoot,
  EmojiSearchBar,
  useCustomEmojiSearch,
} from "./EmojiPicker";
import { MAX_TRACKED_EMOJIS, addRecentEmoji, loadFrequentEmojis } from "../../../lib/emoji/recents";
import { useKitchenCatalog } from "../../../hooks/useKitchenCatalog";
import { RecentReactions, useAvailableReactions } from "./RecentReactions";

type ReactionTab = "emoji" | "kitchen" | "custom";

const tabClassName =
  "flex-1 rounded-md px-3 py-1.5 text-sm font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 data-[active]:bg-background data-[active]:text-foreground data-[active]:shadow-sm";

export function ReactionPicker(props: {
  purpose?: "reaction" | "message";
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (emoji: string) => void;
}) {
  // 閉じているあいだは絵文字検索の初期化（カスタム絵文字の一覧化と並び替え）をしない。
  // チャンネル画面はコンポーザーとリアクション用に常時マウントするため、初回表示の
  // 描画にこの費用を入れない。開いたあとはタブや検索語の状態を閉じても保つ。
  const [everOpened, setEverOpened] = useState(props.open);
  if (props.open && !everOpened) setEverOpened(true);
  if (!everOpened) return null;
  return <ReactionPickerInner {...props} />;
}

function ReactionPickerInner({
  open,
  onOpenChange,
  onSelect,
  purpose = "reaction",
}: {
  purpose?: "reaction" | "message";
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (emoji: string) => void;
}) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<ReactionTab>("emoji");
  const select = (emoji: string) => {
    addRecentEmoji(emoji);
    onSelect(purpose === "message" ? kitchenShortcode(emoji) : emoji);
    onOpenChange(false);
  };

  const [query, setQuery] = useState("");
  const [frequent, setFrequent] = useState<string[]>([]);
  // Emoji Kitchen の組み合わせが頻出欄に入るときだけカタログを取得する（タブ側は開いたときに取得する）。
  // 実際に表示する8件で判定する（9位以下の Kitchen のために取得しない）。
  const shownFrequent = useAvailableReactions(frequent, 8);
  const { catalog: kitchenCatalog } = useKitchenCatalog(
    open && shownFrequent.some((emoji) => emoji.startsWith("kitchen:")),
  );
  useEffect(() => {
    if (!open) return;
    // チャットのリアクション API は画像付き（apub:）の値を受け付けないので除外する。
    // 表示できない値で上位が埋まらないよう、全件から選べるものを残し、件数制限は RecentReactions で行う。
    setFrequent(
      loadFrequentEmojis(MAX_TRACKED_EMOJIS).filter((emoji) => !emoji.startsWith("apub:")),
    );
  }, [open]);
  const [dialogElement, setDialogElement] = useState<HTMLDivElement | null>(null);
  const customEmojis = useCustomEmojiSearch(query);
  // While searching, emoji and custom emoji results are shown together.
  const searching = query.trim() !== "";
  const changeQuery = (value: string) => {
    setQuery(value);
    // Emoji Kitchen has no search; typing returns to the emoji results.
    if (value.trim() !== "" && tab === "kitchen") setTab("emoji");
  };
  const searchResults = (
    <EmojiGrid
      query={query}
      hideEmpty={searching && (customEmojis.filtered.length > 0 || customEmojis.failed)}
    >
      {searching ? <CustomEmojiMatches search={customEmojis} onSelect={select} /> : null}
    </EmojiGrid>
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        ref={setDialogElement}
        className="flex h-[min(36rem,calc(100dvh-2rem))] flex-col gap-3 overflow-hidden sm:max-w-md"
      >
        <DialogHeader className="shrink-0 pr-8">
          <DialogTitle>
            {t(purpose === "message" ? "reactions.tabEmoji" : "reactions.add")}
          </DialogTitle>
          {tab === "kitchen" ? (
            <DialogDescription>{t("reactions.kitchenDescription")}</DialogDescription>
          ) : null}
        </DialogHeader>
        <EmojiPickerRoot
          onSelect={select}
          className="flex-1 gap-3"
          gridVisible={tab === "emoji" || (tab === "custom" && searching)}
        >
          <EmojiSearchBar query={query} onQueryChange={changeQuery} />
          <Tabs.Root
            value={tab}
            onValueChange={(value) => {
              if (value === "emoji" || value === "kitchen" || value === "custom") setTab(value);
            }}
            className="flex min-h-0 flex-1 flex-col gap-3"
          >
            <Tabs.List
              aria-label={t("reactions.picker")}
              className="flex shrink-0 gap-1 rounded-lg bg-muted p-1"
            >
              <Tabs.Tab value="emoji" className={tabClassName}>
                {t("reactions.tabEmoji")}
              </Tabs.Tab>
              <Tabs.Tab value="custom" className={tabClassName}>
                {t("home.customEmojis")}
              </Tabs.Tab>
              <Tabs.Tab value="kitchen" className={tabClassName}>
                {t("reactions.tabKitchen")}
              </Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="emoji" className="flex min-h-0 flex-1 flex-col">
              {/* A panel that is leaving must not render a second copy of the results. */}
              {tab === "emoji" && !searching && shownFrequent.length > 0 ? (
                <div className="mb-3 shrink-0">
                  <RecentReactions
                    values={shownFrequent}
                    catalog={kitchenCatalog}
                    onSelect={select}
                    label={t("reactions.frequent")}
                    limit={8}
                  />
                </div>
              ) : null}
              {tab === "emoji" ? searchResults : null}
            </Tabs.Panel>
            <Tabs.Panel value="custom" className="min-h-0 flex-1">
              {tab !== "custom" ? null : searching ? (
                <div className="flex h-full min-h-0 flex-col">{searchResults}</div>
              ) : (
                <CustomEmojiPicker onSelect={select} search={customEmojis} />
              )}
            </Tabs.Panel>
            <Tabs.Panel value="kitchen" className="min-h-0 flex-1">
              <EmojiKitchenPicker
                active={open && tab === "kitchen"}
                onSelect={select}
                dialogElement={dialogElement}
              />
            </Tabs.Panel>
          </Tabs.Root>
        </EmojiPickerRoot>
      </DialogContent>
    </Dialog>
  );
}
