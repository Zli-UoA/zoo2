import { readStorageValue, subscribeStorage, writeStorageValue } from "../../lib/storage";

export const PANE_LAYOUT_STORAGE_KEY = "zoo-pane-layout";
const PANE_LAYOUT_CHANGE_EVENT = "zoo:pane-layout-change";

/** 左レール（`RailNavigation`）の `md` 以上での固定幅（`md:w-16`）。 */
export const LEFT_RAIL_DESKTOP_WIDTH = 64;
/** メインメッセージ列に常に残す最小幅。 */
export const MIN_MAIN_PANE_WIDTH = 320;

export const SIDEBAR_DEFAULT_WIDTH = 288;
export const SIDEBAR_MIN_WIDTH = 200;
export const SIDEBAR_MAX_WIDTH = 480;
/** ドラッグ中にこの幅未満まで引き込むと、離したときに折りたたみへスナップする。 */
export const SIDEBAR_COLLAPSE_SNAP_WIDTH = 120;

export const THREAD_DEFAULT_WIDTH_SM = 320;
export const THREAD_DEFAULT_WIDTH_XL = 384;
export const THREAD_MIN_WIDTH = 280;
export const THREAD_MAX_WIDTH = 640;
export const THREAD_MAX_RATIO = 0.55;
/** スレッドのリサイズを有効にする `MessagePane` の最小コンテナ幅。 */
export const THREAD_RESIZE_MIN_CONTAINER_WIDTH = MIN_MAIN_PANE_WIDTH + THREAD_MIN_WIDTH;

export const PANE_RESIZE_STEP = 16;
export const PANE_RESIZE_LARGE_STEP = 48;

export interface StoredPaneLayout {
  sidebarWidth?: number;
  sidebarCollapsed?: boolean;
  threadWidth?: number;
}

export type PaneSide = "left" | "right";

export type PaneKeyAction =
  | { action: "resize"; width: number }
  | { action: "toggle-collapse" }
  | { action: "reset" };

function parsePositiveInteger(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.round(value);
}

/**
 * localStorage に保存されたペインレイアウト JSON を安全にパースする。
 * 壊れた JSON・不正な型・非有限値は無視して既定値へフォールバックする。
 */
export function parsePaneLayout(raw: string | null): StoredPaneLayout {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  const record = parsed as Record<string, unknown>;
  const next: StoredPaneLayout = {};
  const sidebarWidth = parsePositiveInteger(record.sidebarWidth);
  if (sidebarWidth !== undefined) next.sidebarWidth = sidebarWidth;
  if (typeof record.sidebarCollapsed === "boolean") {
    next.sidebarCollapsed = record.sidebarCollapsed;
  }
  const threadWidth = parsePositiveInteger(record.threadWidth);
  if (threadWidth !== undefined) next.threadWidth = threadWidth;
  return next;
}

export function serializePaneLayout(layout: StoredPaneLayout): string {
  const next: StoredPaneLayout = {};
  const sidebarWidth = parsePositiveInteger(layout.sidebarWidth);
  if (sidebarWidth !== undefined) next.sidebarWidth = sidebarWidth;
  if (layout.sidebarCollapsed === true) next.sidebarCollapsed = true;
  const threadWidth = parsePositiveInteger(layout.threadWidth);
  if (threadWidth !== undefined) next.threadWidth = threadWidth;
  return JSON.stringify(next);
}

export function clampPaneWidth(width: number, min: number, max: number): number {
  const safeMax = Math.max(min, Math.floor(max));
  if (!Number.isFinite(width)) return min;
  return Math.min(safeMax, Math.max(min, Math.round(width)));
}

/** サイドバーの最小/最大幅を現在のシェル幅と右側の確保幅から求める。 */
export function resolveSidebarBounds(
  shellWidth: number | null,
  reservedRightWidth = 0,
): { min: number; max: number } {
  if (shellWidth === null || !Number.isFinite(shellWidth) || shellWidth <= 0) {
    return { min: SIDEBAR_MIN_WIDTH, max: SIDEBAR_MAX_WIDTH };
  }
  const available = Math.floor(
    shellWidth - LEFT_RAIL_DESKTOP_WIDTH - MIN_MAIN_PANE_WIDTH - Math.max(0, reservedRightWidth),
  );
  return {
    min: SIDEBAR_MIN_WIDTH,
    max: Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, available)),
  };
}

/** スレッドペインの最小/最大幅とリサイズ可否を `MessagePane` の実幅から求める。 */
export function resolveThreadBounds(containerWidth: number | null): {
  min: number;
  max: number;
  canResize: boolean;
} {
  if (containerWidth === null || !Number.isFinite(containerWidth) || containerWidth <= 0) {
    return { min: THREAD_MIN_WIDTH, max: THREAD_MAX_WIDTH, canResize: true };
  }
  const canResize = containerWidth >= THREAD_RESIZE_MIN_CONTAINER_WIDTH;
  const ratioMax = Math.floor(containerWidth * THREAD_MAX_RATIO);
  const mainPreservingMax = Math.floor(containerWidth - MIN_MAIN_PANE_WIDTH);
  const max = Math.max(THREAD_MIN_WIDTH, Math.min(THREAD_MAX_WIDTH, ratioMax, mainPreservingMax));
  return { min: THREAD_MIN_WIDTH, max, canResize };
}

export function shouldSnapCollapse(
  rawWidth: number,
  snapThreshold = SIDEBAR_COLLAPSE_SNAP_WIDTH,
): boolean {
  return Number.isFinite(rawWidth) && rawWidth < snapThreshold;
}

/**
 * Window Splitter パターンに従ったキーボード操作を解釈する。
 *
 * - 左ペイン（サイドバー）は `ArrowRight` で拡大、`ArrowLeft` で縮小。
 * - 右ペイン（スレッド）は `ArrowLeft` で拡大、`ArrowRight` で縮小。
 * - `Shift` 併用で大ステップ移動、`Home` で最小、`End` で最大。
 * - `Enter` は折りたたみ対応ペインなら開閉トグル、それ以外は既定幅リセット。
 */
export function resolvePaneKeyAction({
  key,
  shiftKey,
  side,
  currentWidth,
  min,
  max,
  collapsible = false,
  collapsed = false,
}: {
  key: string;
  shiftKey: boolean;
  side: PaneSide;
  currentWidth: number;
  min: number;
  max: number;
  collapsible?: boolean;
  collapsed?: boolean;
}): PaneKeyAction | null {
  const step = shiftKey ? PANE_RESIZE_LARGE_STEP : PANE_RESIZE_STEP;

  if (key === "ArrowLeft" || key === "ArrowRight") {
    const expands =
      (side === "left" && key === "ArrowRight") || (side === "right" && key === "ArrowLeft");
    if (collapsed) {
      return expands ? { action: "resize", width: min } : null;
    }
    const delta = expands ? step : -step;
    return { action: "resize", width: clampPaneWidth(currentWidth + delta, min, max) };
  }
  if (key === "Home") {
    return { action: "resize", width: min };
  }
  if (key === "End") {
    return { action: "resize", width: clampPaneWidth(max, min, max) };
  }
  if (key === "Enter") {
    return collapsible ? { action: "toggle-collapse" } : { action: "reset" };
  }
  return null;
}

export function isMacPlatform(platform?: string): boolean {
  const value =
    platform ?? (typeof navigator !== "undefined" ? navigator.platform || navigator.userAgent : "");
  return /Mac|iPhone|iPad|iPod/i.test(value);
}

/**
 * サイドバー開閉ショートカット（macOS: `⌘B`、Windows / Linux: `Ctrl+B`）の判定。
 * 変換中（IME）や修飾キーの併用時は発火させない。
 */
export function isSidebarToggleShortcut(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey" | "isComposing">,
  mac = isMacPlatform(),
): boolean {
  if (event.isComposing || event.altKey || event.shiftKey) return false;
  if (event.key.toLowerCase() !== "b") return false;
  return mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

export function sidebarShortcutLabel(mac = isMacPlatform()): string {
  return mac ? "⌘B" : "Ctrl+B";
}

// localStorage が使えない環境（プライベートブラウズ等）ではタブ内メモリにフォールバックする。
let memoryRaw: string | null = null;
let hasMemoryFallback = false;

export function readStoredPaneLayoutRaw(storage?: Pick<Storage, "getItem"> | null): string | null {
  if (storage !== undefined) {
    return readStorageValue(PANE_LAYOUT_STORAGE_KEY, storage);
  }
  if (hasMemoryFallback) return memoryRaw;
  return readStorageValue(PANE_LAYOUT_STORAGE_KEY);
}

export function readStoredPaneLayout(storage?: Pick<Storage, "getItem"> | null): StoredPaneLayout {
  return parsePaneLayout(readStoredPaneLayoutRaw(storage));
}

export function updateStoredPaneLayout(
  updater: (current: StoredPaneLayout) => StoredPaneLayout,
): StoredPaneLayout {
  const next = updater(readStoredPaneLayout());
  const serialized = serializePaneLayout(next);
  if (serialized === "{}") {
    hasMemoryFallback = false;
    memoryRaw = null;
    try {
      window.localStorage.removeItem(PANE_LAYOUT_STORAGE_KEY);
    } catch {
      hasMemoryFallback = true;
      memoryRaw = null;
    }
  } else {
    writeStorageValue(PANE_LAYOUT_STORAGE_KEY, serialized);
    if (readStorageValue(PANE_LAYOUT_STORAGE_KEY) === serialized) {
      hasMemoryFallback = false;
      memoryRaw = null;
    } else {
      hasMemoryFallback = true;
      memoryRaw = serialized;
    }
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(PANE_LAYOUT_CHANGE_EVENT));
  }
  return parsePaneLayout(serialized);
}

/** テスト・Storybook 間でペイン幅の保存状態を持ち越さないためのリセット。 */
export function clearStoredPaneLayout(): void {
  hasMemoryFallback = false;
  memoryRaw = null;
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(PANE_LAYOUT_STORAGE_KEY);
  } catch {
    // ストレージ不可環境ではメモリのみ掃除済み。
  }
  window.dispatchEvent(new Event(PANE_LAYOUT_CHANGE_EVENT));
}

export function subscribePaneLayout(onChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onLocal = () => onChange();
  window.addEventListener(PANE_LAYOUT_CHANGE_EVENT, onLocal);
  const unsubscribeStorage = subscribeStorage(PANE_LAYOUT_STORAGE_KEY, () => {
    hasMemoryFallback = false;
    memoryRaw = null;
    onChange();
  });
  return () => {
    window.removeEventListener(PANE_LAYOUT_CHANGE_EVENT, onLocal);
    unsubscribeStorage();
  };
}
