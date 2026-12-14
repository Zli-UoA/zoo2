import { AccountGlyph, useMfmAccounts } from "./MfmAccounts";
import { useWorkspaceEmojis } from "../../../lib/emoji/workspace";
import { Button } from "../../ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../ui/tooltip";
import { noAutofill } from "../../ui/autofill";
import { EmojiPicker as Frimousse, useSkinTone, type EmojiData } from "frimousse";
import { SearchIcon } from "lucide-react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MutableRefObject,
  type RefObject,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { cn } from "cn";

import { EMOJIBASE_DATA_URL, SUPPORTED_EMOJI_VERSION } from "../../../lib/emoji/data";
import { resolveEmojiDataLocale } from "../../../lib/emoji/locale";
import { MAX_TRACKED_EMOJIS, loadFrequentEmojis } from "../../../lib/emoji/recents";
import { rankStandardEmojis } from "../../../lib/emoji/rank";
import { isSearchIndexLoaded, resolveMultilingualEmojiData } from "../../../lib/emoji/resolver";
import { useLocale } from "../../i18n/LocaleProvider";
import { inputClassName } from "../../ui/input-styles";

const COLUMNS = 8;

const emojiButtonClassName =
  "flex min-w-0 flex-1 items-center justify-center rounded-md p-1 text-xl leading-none outline-none hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring/50";

const NAVIGATION_KEYS = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);
const SCROLL_CORRECTION_WINDOW_MS = 200;

/**
 * Frimousse is headless, so the picker, list and category headers are styled
 * here with the app's design tokens. Emojibase data is self-hosted under
 * `public/emojibase-data`; frimousse caches the active locale's data in
 * localStorage after the first load. `resolveMultilingualEmojiData` also loads
 * `search-index.json` once so every language (and pinyin) is searchable.
 */
const KeyboardNavigationContext = createContext<{ current: number }>({
  current: 0,
});

/**
 * 検索中の標準絵文字は frimousse の一覧ではなく自前の並び（完全一致 → 前方一致 → 部分一致）で
 * 出すため、ルートが選択処理とキー操作の受け口を共有する。
 */
const RankedPickerContext = createContext<{
  onSelect: (emoji: string) => void;
  keys: MutableRefObject<((event: KeyboardEvent<HTMLDivElement>) => boolean) | null>;
  /** 検索欄の aria-activedescendant に出す、選択中の候補の ID。 */
  activeId: string | undefined;
  setActiveId: (id: string | undefined) => void;
}>({ onSelect: () => {}, keys: { current: null }, activeId: undefined, setActiveId: () => {} });

/** Owns the frimousse state (search, skin tone, keyboard navigation) for its children. */
export function EmojiPickerRoot({
  onSelect,
  className,
  gridVisible = true,
  children,
}: {
  onSelect: (emoji: string) => void;
  className?: string;
  /** False while another tab is showing: keys must not pick a hidden emoji. */
  gridVisible?: boolean;
  children: ReactNode;
}) {
  const { locale } = useLocale();
  const keyboardNavigationAt = useRef(0);
  const rankedKeys = useRef<((event: KeyboardEvent<HTMLDivElement>) => boolean) | null>(null);
  const [activeId, setActiveId] = useState<string | undefined>();

  // Base UI Dialog stops arrow-key propagation at the popup, but frimousse
  // listens on document for grid navigation. Re-dispatch the key on document
  // so arrow keys still move through the emoji grid.
  const forwardNavigationKey = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      const navigation = NAVIGATION_KEYS.has(event.key);
      if (!navigation && event.key !== "Enter") return;
      // Only the shared search box and the grid navigate emoji; other inputs
      // inside the root (e.g. Emoji Kitchen) keep their caret/selection keys.
      if (
        !(event.target instanceof Element) ||
        !event.target.closest("[frimousse-search], [frimousse-viewport]")
      )
        return;
      // IME の変換中は矢印・Enter を変換に任せ、一覧の選択へ回さない。
      if (event.nativeEvent.isComposing || event.keyCode === 229) {
        event.stopPropagation();
        return;
      }
      // 検索中の自前の一覧が矢印・Enter を受ける（frimousse の一覧は表示していない）。
      // 検索欄からのキーだけを対象にし、一覧内のボタン（カスタム絵文字など）の Enter は奪わない。
      if (gridVisible && event.target.closest("[frimousse-search]") && rankedKeys.current?.(event))
        return;
      if (!gridVisible) {
        // frimousse listens on document; keep Enter/arrows from reaching it
        // so they cannot select an emoji that is not on screen.
        event.stopPropagation();
        return;
      }
      if (!navigation) return;
      const { key, code, location, ctrlKey, shiftKey, altKey, metaKey } = event;
      keyboardNavigationAt.current = performance.now();
      event.preventDefault();
      queueMicrotask(() => {
        document.dispatchEvent(
          new KeyboardEvent("keydown", {
            key,
            code,
            location,
            ctrlKey,
            shiftKey,
            altKey,
            metaKey,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
    },
    [keyboardNavigationAt, gridVisible],
  );
  const rankedContext = { onSelect, keys: rankedKeys, activeId, setActiveId };

  return (
    <KeyboardNavigationContext.Provider value={keyboardNavigationAt}>
      <RankedPickerContext.Provider value={rankedContext}>
        <Frimousse.Root
          locale={resolveEmojiDataLocale(locale)}
          columns={COLUMNS}
          emojibaseUrl={EMOJIBASE_DATA_URL}
          resolveEmojiData={resolveMultilingualEmojiData}
          emojiVersion={SUPPORTED_EMOJI_VERSION}
          onEmojiSelect={(emoji) => onSelect(emoji.emoji)}
          onKeyDown={forwardNavigationKey}
          className={cn("flex h-full min-h-0 flex-col gap-2", className)}
        >
          {children}
        </Frimousse.Root>
      </RankedPickerContext.Provider>
    </KeyboardNavigationContext.Provider>
  );
}

/** Search box (plus skin tone selector) driving the surrounding `EmojiPickerRoot`. */
export function EmojiSearchBar({
  query,
  onQueryChange,
}: {
  query: string;
  onQueryChange: (query: string) => void;
}) {
  const { t } = useTranslation();
  const { activeId } = useContext(RankedPickerContext);
  return (
    <div className="flex shrink-0 items-center gap-2">
      <div className="relative min-w-0 flex-1">
        <SearchIcon
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
        />
        <Frimousse.Search
          {...noAutofill}
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          className={cn(inputClassName(), "w-full pl-8")}
          placeholder={t("reactions.searchEmoji")}
          aria-label={t("reactions.searchEmoji")}
          aria-activedescendant={activeId}
          autoFocus
        />
      </div>
      <Frimousse.SkinToneSelector
        aria-label={t("reactions.skinTone")}
        className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-background text-lg leading-none outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50"
      />
    </div>
  );
}

/**
 * The emoji grid. `children` render after the grid inside the same scroller
 * (used to append custom emoji matches while searching); `hideEmpty` suppresses
 * the "no results" message when those extra matches exist.
 */
export function EmojiGrid({
  children,
  hideEmpty = false,
  query = "",
}: {
  children?: ReactNode;
  hideEmpty?: boolean;
  /** 空でなければ標準絵文字を一致の強い順に並べた一覧に切り替える。 */
  query?: string;
}) {
  const { t } = useTranslation();
  const keyboardNavigationAt = useContext(KeyboardNavigationContext);
  const viewportRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const observer = new MutationObserver(() => {
      if (performance.now() - keyboardNavigationAt.current > SCROLL_CORRECTION_WINDOW_MS) return;
      const active = viewport.querySelector<HTMLElement>('[role="gridcell"][data-active]');
      if (!active) return;
      if (active.getBoundingClientRect().bottom > viewport.getBoundingClientRect().bottom) {
        active.scrollIntoView({ block: "nearest" });
      }
    });
    observer.observe(viewport, {
      attributes: true,
      attributeFilter: ["data-active"],
      subtree: true,
    });
    return () => observer.disconnect();
  }, [keyboardNavigationAt]);

  return (
    <Frimousse.Viewport
      ref={viewportRef}
      className="min-h-0 flex-1 rounded-lg border border-border"
    >
      {query.trim() !== "" ? (
        <RankedEmojiList query={query} hideEmpty={hideEmpty} viewportRef={viewportRef} />
      ) : (
        <>
          <Frimousse.Loading className="block p-3 text-center text-xs text-muted-foreground">
            {t("reactions.emojiLoading")}
          </Frimousse.Loading>
          <Frimousse.Empty
            className={cn("block text-center text-xs text-muted-foreground", !hideEmpty && "p-3")}
          >
            {hideEmpty ? null : t("reactions.noSearchResults")}
          </Frimousse.Empty>
          <Frimousse.List
            components={{
              Row: ({ children, "aria-rowindex": ariaRowIndex, ...props }) => (
                <div
                  {...props}
                  aria-rowindex={ariaRowIndex === undefined ? undefined : Number(ariaRowIndex) + 1}
                  className="flex w-full gap-1 px-1"
                >
                  {children}
                </div>
              ),
              CategoryHeader: ({ category, ...props }) => (
                <div
                  {...props}
                  className="flex items-center bg-popover px-2 text-xs font-medium text-muted-foreground"
                >
                  {category.label}
                </div>
              ),
              Emoji: ({ emoji, "aria-colindex": ariaColIndex, ...props }) => (
                <button
                  {...props}
                  aria-colindex={ariaColIndex === undefined ? undefined : Number(ariaColIndex) + 1}
                  type="button"
                  className={cn(emojiButtonClassName, emoji.isActive && "bg-accent")}
                >
                  {emoji.emoji}
                </button>
              ),
            }}
          />
        </>
      )}
      {children}
    </Frimousse.Viewport>
  );
}

/** 取得済みの標準絵文字データ。検索を始め直すたびに読み込み中へ戻らないよう言語ごとに共有する。 */
const standardEmojiCache = new Map<string, EmojiData>();

/** ピッカーと同じ言語・絵文字バージョンの標準絵文字データ（多言語の検索語つき）。 */
function useStandardEmojiData() {
  const { locale } = useLocale();
  const emojiLocale = resolveEmojiDataLocale(locale);
  const [data, setData] = useState<EmojiData | null>(standardEmojiCache.get(emojiLocale) ?? null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const cached = standardEmojiCache.get(emojiLocale);
    if (cached) {
      setData(cached);
      return;
    }
    const controller = new AbortController();
    setFailed(false);
    void Promise.resolve(
      resolveMultilingualEmojiData(emojiLocale, {
        emojibaseUrl: EMOJIBASE_DATA_URL,
        emojiVersion: SUPPORTED_EMOJI_VERSION,
        signal: controller.signal,
      }),
    ).then(
      (value) => {
        if (controller.signal.aborted) return;
        // 多言語の検索語を取得できなかったデータは共有しない（次の検索で取得し直す）。
        if (isSearchIndexLoaded()) standardEmojiCache.set(emojiLocale, value);
        setData(value);
      },
      () => {
        if (!controller.signal.aborted) setFailed(true);
      },
    );
    return () => controller.abort();
  }, [emojiLocale, attempt]);
  return { data, failed, retry: () => setAttempt((value) => value + 1) };
}

const RANKED_ROW_HEIGHT_FALLBACK = 40;
const RANKED_OVERSCAN_ROWS = 4;
const RANKED_FALLBACK_VIEWPORT = 400;

/**
 * 検索中の標準絵文字。完全一致 → 前方一致 → 部分一致の順で、矢印キーと Enter で選べる。
 * 短い検索語では候補が千件を超えるため、表示範囲付近の行だけを描画する。
 */
function RankedEmojiList({
  query,
  hideEmpty,
  viewportRef,
}: {
  query: string;
  hideEmpty: boolean;
  viewportRef: RefObject<HTMLDivElement | null>;
}) {
  const { t } = useTranslation();
  const { data, failed, retry } = useStandardEmojiData();
  const [skinTone] = useSkinTone();
  const { onSelect, keys, setActiveId } = useContext(RankedPickerContext);
  const idPrefix = useId();
  const [active, setActive] = useState(0);
  const [scroll, setScroll] = useState({ top: 0, height: 0 });
  const [rowHeight, setRowHeight] = useState(RANKED_ROW_HEIGHT_FALLBACK);
  const firstRow = useRef<HTMLDivElement>(null);
  const results = useMemo(
    () => (data ? rankStandardEmojis(data.emojis, query) : []),
    [data, query],
  );
  const glyph = (entry: (typeof results)[number]) =>
    (skinTone !== "none" ? entry.skins?.[skinTone] : undefined) ?? entry.emoji;
  const rowCount = Math.ceil(results.length / COLUMNS);
  const resultCount = useRef(0);
  resultCount.current = results.length;

  useEffect(() => {
    // 検索語が変わったら、選択もスクロールも先頭へ戻す（前の位置の候補を確定しないように）。
    setActive(0);
    if (viewportRef.current) viewportRef.current.scrollTop = 0;
  }, [query, viewportRef]);
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const update = () => setScroll({ top: viewport.scrollTop, height: viewport.clientHeight });
    update();
    viewport.addEventListener("scroll", update, { passive: true });
    const observer = new ResizeObserver(update);
    observer.observe(viewport);
    return () => {
      viewport.removeEventListener("scroll", update);
      observer.disconnect();
    };
  }, [viewportRef]);
  useEffect(() => {
    const height = firstRow.current?.offsetHeight;
    if (height && height !== rowHeight) setRowHeight(height);
  });
  useEffect(() => {
    keys.current = (event) => {
      if (results.length === 0) return false;
      const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -COLUMNS, ArrowDown: COLUMNS }[
        event.key as "ArrowLeft"
      ];
      if (step !== undefined) {
        setActive((index) => Math.min(Math.max(index + step, 0), results.length - 1));
      } else if (event.key === "Enter") {
        const entry = results[Math.min(active, results.length - 1)];
        if (entry) onSelect(glyph(entry));
      } else {
        return false;
      }
      event.preventDefault();
      // frimousse は document で矢印・Enter を聞くので、そちらへ届けない。
      event.stopPropagation();
      return true;
    };
    return () => {
      keys.current = null;
    };
  });
  // 選択中の行が表示範囲から出たら、その行が見える位置までスクロールする。
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || results.length === 0) return;
    const rowTop = Math.floor(active / COLUMNS) * rowHeight;
    if (rowTop < viewport.scrollTop) viewport.scrollTop = rowTop;
    else if (rowTop + rowHeight > viewport.scrollTop + viewport.clientHeight)
      viewport.scrollTop = rowTop + rowHeight - viewport.clientHeight;
  }, [active, rowHeight, results.length, viewportRef]);
  // 手動スクロールで選択中の行が画面外に出たら、見えている行へ選択を移す（Enter が画面外の候補を
  // 確定しないように）。スクロール位置の変化でだけ動かし、検索語の変更直後の古い位置では動かさない。
  // カスタム候補だけが見える位置（一覧の末尾より下）では、現在の選択を保つ。
  useEffect(() => {
    if (scroll.height === 0) return;
    const topRow = Math.floor(scroll.top / rowHeight);
    if (topRow > rowCount - 1) return;
    const bottomRow = Math.min(
      rowCount - 1,
      Math.floor((scroll.top + scroll.height - 1) / rowHeight),
    );
    setActive((current) => {
      const row = Math.floor(current / COLUMNS);
      if (row >= topRow && row <= bottomRow) return current;
      const target = row < topRow ? topRow : bottomRow;
      return Math.min(target * COLUMNS + (current % COLUMNS), resultCount.current - 1);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- scroll.top の変化だけで動かす。
  }, [scroll.top]);
  const activeId = results.length > 0 ? `${idPrefix}-${active}` : undefined;
  useEffect(() => {
    setActiveId(activeId);
    return () => setActiveId(undefined);
  }, [activeId, setActiveId]);

  if (failed && !data) {
    return (
      <p role="alert" className="p-3 text-center text-xs text-destructive">
        {t("home.controlsError")} <Button onClick={retry}>{t("home.refresh")}</Button>
      </p>
    );
  }
  if (!data) {
    return (
      <span className="block p-3 text-center text-xs text-muted-foreground">
        {t("reactions.emojiLoading")}
      </span>
    );
  }
  if (results.length === 0) {
    return hideEmpty ? null : (
      <span className="block p-3 text-center text-xs text-muted-foreground">
        {t("reactions.noSearchResults")}
      </span>
    );
  }
  const viewportHeight = scroll.height || RANKED_FALLBACK_VIEWPORT;
  // スクロール位置にはこの一覧の後ろに続くカスタム絵文字の分も含まれるため、行数で打ち切る。
  // これで、描画する行と上下の余白の合計が、どこまでスクロールしても一覧の全高と一致する。
  const lastVisible = Math.min(
    rowCount - 1,
    Math.ceil((scroll.top + viewportHeight) / rowHeight) + RANKED_OVERSCAN_ROWS,
  );
  const firstVisible = Math.min(
    lastVisible,
    Math.max(0, Math.floor(scroll.top / rowHeight) - RANKED_OVERSCAN_ROWS),
  );
  const rows: number[] = [];
  for (let row = firstVisible; row <= lastVisible; row++) rows.push(row);
  // 選択中の行が描画範囲の外にあっても、検索欄の aria-activedescendant の参照先を DOM に残す。
  // 位置は本来の行と同じで、見えず操作もできない（レイアウトにも影響しない）。
  const activeRow = Math.floor(active / COLUMNS);
  const keepActiveRow = activeRow < firstVisible || activeRow > lastVisible;

  const renderRow = (row: number, hidden: boolean) => (
    <div
      key={hidden ? "active" : row}
      ref={!hidden && row === firstVisible ? firstRow : undefined}
      role="row"
      aria-rowindex={row + 1}
      className={cn(
        "grid grid-cols-8 gap-1 px-1",
        hidden && "pointer-events-none absolute inset-x-0 top-(--ranked-active-top) opacity-0",
      )}
    >
      {results.slice(row * COLUMNS, row * COLUMNS + COLUMNS).map((entry, column) => {
        const index = row * COLUMNS + column;
        return (
          <button
            key={entry.emoji}
            id={`${idPrefix}-${index}`}
            type="button"
            role="gridcell"
            tabIndex={-1}
            aria-label={entry.label}
            aria-colindex={column + 1}
            aria-selected={index === active || undefined}
            data-active={index === active ? "" : undefined}
            data-ranked-emoji=""
            className={cn(emojiButtonClassName, "flex-none", index === active && "bg-accent")}
            onPointerDown={(event) => event.preventDefault()}
            onPointerEnter={() => setActive(index)}
            onClick={() => onSelect(glyph(entry))}
          >
            {glyph(entry)}
          </button>
        );
      })}
    </div>
  );

  return (
    <div
      role="grid"
      aria-label={t("reactions.searchEmoji")}
      aria-rowcount={rowCount}
      aria-colcount={COLUMNS}
      className="relative pt-(--ranked-top) pb-(--ranked-bottom)"
      style={
        {
          "--ranked-top": `${firstVisible * rowHeight}px`,
          "--ranked-bottom": `${Math.max(0, rowCount - 1 - lastVisible) * rowHeight}px`,
          "--ranked-active-top": `${activeRow * rowHeight}px`,
        } as CSSProperties
      }
    >
      {rows.map((row) => renderRow(row, false))}
      {keepActiveRow ? renderRow(activeRow, true) : null}
    </div>
  );
}

/** 標準絵文字だけで構成した「よく使う」欄。画像やカスタム絵文字の値は含めない。 */
function FrequentStandardEmojis({ onSelect }: { onSelect: (emoji: string) => void }) {
  const { t } = useTranslation();
  const [values, setValues] = useState<string[]>([]);
  useEffect(() => {
    setValues(
      loadFrequentEmojis(MAX_TRACKED_EMOJIS)
        .filter((value) => !value.startsWith(":") && !value.includes(":"))
        .slice(0, 8),
    );
  }, []);
  if (values.length === 0) return null;
  return (
    <div role="group" aria-label={t("reactions.frequent")} className="shrink-0">
      <p className="mb-2 text-xs text-muted-foreground">{t("reactions.frequent")}</p>
      <div className="flex flex-wrap gap-1">
        {values.map((emoji) => (
          <button
            key={emoji}
            type="button"
            aria-label={emoji}
            className="flex size-11 items-center justify-center rounded-lg text-2xl leading-none outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50"
            onClick={() => onSelect(emoji)}
          >
            {emoji}
          </button>
        ))}
      </div>
    </div>
  );
}

/** Self-contained emoji picker (search + grid) for places without tabs. */
export function EmojiPicker({ onSelect }: { onSelect: (emoji: string) => void }) {
  const [query, setQuery] = useState("");
  return (
    <EmojiPickerRoot onSelect={onSelect}>
      <EmojiSearchBar query={query} onQueryChange={setQuery} />
      {query.trim() === "" ? <FrequentStandardEmojis onSelect={onSelect} /> : null}
      <EmojiGrid query={query} />
    </EmojiPickerRoot>
  );
}

export type CustomEmojiOption = {
  name: string;
  category: string;
  aliases: string[];
  url: string;
  width?: number | null;
  height?: number | null;
};

/**
 * Lower is better: 0 exact name, 1 name prefix, 2 name substring, then the same three
 * tiers (3 exact, 4 prefix, 5 substring) over aliases and category, which rank equally.
 * Null when nothing matches.
 */
function customEmojiRank(e: CustomEmojiOption, needle: string): number | null {
  const name = e.name.toLowerCase();
  const others = [...(e.aliases ?? []), e.category]
    .map((v) => v?.toLowerCase())
    .filter((v): v is string => Boolean(v));
  if (name === needle) return 0;
  if (name.startsWith(needle)) return 1;
  if (name.includes(needle)) return 2;
  if (others.includes(needle)) return 3;
  if (others.some((v) => v.startsWith(needle))) return 4;
  if (others.some((v) => v.includes(needle))) return 5;
  return null;
}

/** Exact matches first, then prefix, then substring; shorter names first within a rank. */
export function rankCustomEmojis(
  options: CustomEmojiOption[],
  needle: string,
): CustomEmojiOption[] {
  // No query: keep the registration order (every emoji would otherwise rank as a prefix match).
  if (needle === "") return options;
  return options
    .map((e, index) => ({ e, index, rank: customEmojiRank(e, needle) }))
    .filter((x): x is { e: CustomEmojiOption; index: number; rank: number } => x.rank !== null)
    .sort((a, b) => a.rank - b.rank || a.e.name.length - b.e.name.length || a.index - b.index)
    .map((x) => x.e);
}

/** Workspace custom emoji plus account avatars, filtered by `query`. */
export function useCustomEmojiSearch(query: string) {
  const { emojis, loading, failed, retry, imageUrl } = useWorkspaceEmojis();
  const accounts = useMfmAccounts();
  const options: CustomEmojiOption[] = [
    ...emojis,
    ...Array.from(accounts.values(), (account) => ({
      name: `@${account.username}`,
      category: "",
      aliases: [account.display_name],
      url: account.avatar_url ?? "",
    })),
  ];
  const needle = query.trim().toLowerCase();
  const filtered = rankCustomEmojis(options, needle);
  return { filtered, searching: needle !== "", loading, failed, retry, imageUrl };
}

type CustomEmojiSearch = ReturnType<typeof useCustomEmojiSearch>;

/**
 * Reserve picker image dimensions from metadata before decode while still letting the
 * decoded image's natural (post-EXIF) aspect ratio take over once loaded.
 */
function customEmojiAspectRatio(emoji: CustomEmojiOption): string | undefined {
  if (
    typeof emoji.width !== "number" ||
    !Number.isFinite(emoji.width) ||
    emoji.width <= 0 ||
    typeof emoji.height !== "number" ||
    !Number.isFinite(emoji.height) ||
    emoji.height <= 0
  ) {
    return undefined;
  }
  return `auto ${emoji.width} / ${emoji.height}`;
}

function CustomEmojiButton({
  emoji: e,
  imageUrl,
  onSelect,
}: {
  emoji: CustomEmojiOption;
  imageUrl: (url: string) => string;
  onSelect: (value: string) => void;
}) {
  const aspectRatio = customEmojiAspectRatio(e);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            aria-label={`:${e.name}:`}
            onClick={() => onSelect(`:${e.name}:`)}
          />
        }
      >
        {e.name.startsWith("@") ? (
          <AccountGlyph name={e.name.slice(1)} />
        ) : (
          <img
            src={imageUrl(e.url)}
            alt={`:${e.name}:`}
            className="h-7 aspect-(--emoji-aspect-ratio) w-auto max-w-40 object-contain"
            style={
              aspectRatio ? ({ "--emoji-aspect-ratio": aspectRatio } as CSSProperties) : undefined
            }
          />
        )}
      </TooltipTrigger>
      <TooltipContent>{`:${e.name}:`}</TooltipContent>
    </Tooltip>
  );
}

function CustomEmojiGroups({
  search,
  onSelect,
}: {
  search: CustomEmojiSearch;
  onSelect: (value: string) => void;
}) {
  const { t } = useTranslation();
  const { filtered, imageUrl, searching } = search;
  // While searching, keep the ranked order (exact matches first): split into runs
  // of consecutive same-category emoji instead of regrouping by category, which
  // would let a weaker match jump ahead of a stronger one.
  const groups: { category: string; emojis: CustomEmojiOption[] }[] = [];
  if (searching) {
    for (const e of filtered) {
      const category = e.category ?? "";
      const last = groups[groups.length - 1];
      if (last?.category === category) last.emojis.push(e);
      else groups.push({ category, emojis: [e] });
    }
  } else {
    for (const category of new Set(filtered.map((e) => e.category ?? ""))) {
      groups.push({ category, emojis: filtered.filter((e) => (e.category ?? "") === category) });
    }
  }
  return (
    <>
      {groups.map(({ category, emojis }, index) => (
        <section key={`${index}:${category}`}>
          <h3 className="text-sm text-muted-foreground">
            {category || t("customEmoji.uncategorized")}
          </h3>
          <div className="flex flex-wrap gap-2">
            {emojis.map((e) => (
              <CustomEmojiButton key={e.name} emoji={e} imageUrl={imageUrl} onSelect={onSelect} />
            ))}
          </div>
        </section>
      ))}
    </>
  );
}

/** Custom emoji matches shown below the emoji grid while searching. */
export function CustomEmojiMatches({
  search,
  onSelect,
}: {
  search: CustomEmojiSearch;
  onSelect: (value: string) => void;
}) {
  const { t } = useTranslation();
  if (!search.filtered.length && !search.failed) return null;
  return (
    <div
      role="region"
      aria-label={t("home.customEmojis")}
      className="space-y-3 border-t border-border px-2 py-2"
    >
      {search.failed ? (
        <p role="alert">
          {t("home.controlsError")} <Button onClick={search.retry}>{t("home.refresh")}</Button>
        </p>
      ) : null}
      <CustomEmojiGroups search={search} onSelect={onSelect} />
    </div>
  );
}

export function CustomEmojiPicker({
  onSelect,
  search,
}: {
  onSelect: (value: string) => void;
  search: CustomEmojiSearch;
}) {
  const { t } = useTranslation();
  const { filtered, loading, failed, retry } = search;
  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      {loading ? <p role="status">{t("home.loading")}</p> : null}
      {failed ? (
        <p role="alert">
          {t("home.controlsError")} <Button onClick={retry}>{t("home.refresh")}</Button>
        </p>
      ) : null}
      {!loading && !failed && !filtered.length ? <p>{t("home.noEmojis")}</p> : null}
      <div
        role="region"
        aria-label={t("home.customEmojis")}
        tabIndex={0}
        className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain"
      >
        <CustomEmojiGroups search={search} onSelect={onSelect} />
      </div>
    </div>
  );
}
