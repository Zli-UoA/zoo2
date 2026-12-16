import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";

import {
  clampPaneWidth,
  parsePaneLayout,
  readRootFontSizePx,
  readStoredPaneLayoutRaw,
  resolvePaneKeyAction,
  shouldSnapCollapse,
  subscribePaneLayout,
  type PaneSide,
  type StoredPaneLayout,
} from "./paneResize";

export function useRootFontSize(enabled = true): number {
  const [fontSize, setFontSize] = useState<number>(() => readRootFontSizePx());

  useEffect(() => {
    if (!enabled) return;
    const sync = () => {
      const next = readRootFontSizePx();
      setFontSize((previous) => (previous === next ? previous : next));
    };
    sync();
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, [enabled]);

  return fontSize;
}

export function useStoredPaneLayout(): StoredPaneLayout {
  const raw = useSyncExternalStore(
    subscribePaneLayout,
    () => readStoredPaneLayoutRaw(),
    () => null,
  );
  return useMemo(() => parsePaneLayout(raw), [raw]);
}

/** 要素の `clientWidth` を `ResizeObserver` で追う。無効時は `null` を返す。 */
export function useContainerWidth(
  ref: RefObject<HTMLElement | null>,
  enabled = true,
): number | null {
  const [width, setWidth] = useState<number | null>(null);

  useEffect(() => {
    if (!enabled) {
      setWidth(null);
      return;
    }
    const element = ref.current;
    if (!element) return;
    const update = () => {
      const next = element.clientWidth;
      if (next > 0) {
        setWidth((previous) => (previous === next ? previous : next));
      }
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, enabled]);

  return width;
}

interface DragSession {
  pointerId: number;
  startX: number;
  startWidth: number;
  startedCollapsed: boolean;
  latestRawWidth: number;
  moved: boolean;
}

export interface UsePaneResizeOptions {
  side: PaneSide;
  enabled: boolean;
  /** 現在の表示幅（折りたたみ時は 0 ではなく展開時の幅または 0）。 */
  width: number;
  min: number;
  max: number;
  collapsible?: boolean;
  collapsed?: boolean;
  collapseSnapWidth?: number;
  /** 確定した幅を保存するコールバック。 */
  onCommitWidth: (width: number) => void;
  /** 折りたたみ状態の確定コールバック。 */
  onCommitCollapsed?: (collapsed: boolean) => void;
  /** ダブルクリックまたはリセット操作時のコールバック。 */
  onReset: () => void;
}

export interface UsePaneResizeResult {
  /** ドラッグ中はライブプレビュー幅、非ドラッグ時は props の `width`。 */
  liveWidth: number;
  /** ドラッグ中か。 */
  isDragging: boolean;
  /** ドラッグ中に折りたたみスナップ閾値を下回っているか。 */
  willSnapCollapse: boolean;
  /** 折りたたみ状態から右へドラッグして一時展開しているか。 */
  isPreviewExpanded: boolean;
  handleProps: {
    onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
    onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void;
    onPointerUp: (event: ReactPointerEvent<HTMLDivElement>) => void;
    onPointerCancel: (event: ReactPointerEvent<HTMLDivElement>) => void;
    onLostPointerCapture: (event: ReactPointerEvent<HTMLDivElement>) => void;
    onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
    onDoubleClick: () => void;
  };
}

function setDocumentResizing(active: boolean) {
  if (typeof document === "undefined") return;
  if (active) {
    document.documentElement.dataset.paneResizing = "true";
  } else {
    delete document.documentElement.dataset.paneResizing;
  }
}

/**
 * ドラッグ・キーボード・ダブルクリックによるペイン幅調整をまとめて扱うフック。
 *
 * ドラッグ中の描画更新は `requestAnimationFrame` に集約し、永続化はドラッグ完了時
 * またはキーボード／リセット操作時のみ行う。
 */
export function usePaneResize({
  side,
  enabled,
  width,
  min,
  max,
  collapsible = false,
  collapsed = false,
  collapseSnapWidth,
  onCommitWidth,
  onCommitCollapsed,
  onReset,
}: UsePaneResizeOptions): UsePaneResizeResult {
  const [dragState, setDragState] = useState<{
    width: number;
    willSnapCollapse: boolean;
    previewExpanded: boolean;
  } | null>(null);
  const sessionRef = useRef<DragSession | null>(null);
  const rafRef = useRef<number | null>(null);

  const cancelFrame = useCallback(() => {
    if (rafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const clearDrag = useCallback(() => {
    cancelFrame();
    sessionRef.current = null;
    setDragState(null);
    setDocumentResizing(false);
  }, [cancelFrame]);

  useEffect(() => {
    if (!enabled && sessionRef.current) {
      clearDrag();
    }
  }, [enabled, clearDrag]);

  useEffect(() => {
    return () => {
      cancelFrame();
      if (sessionRef.current) {
        sessionRef.current = null;
        setDocumentResizing(false);
      }
    };
  }, [cancelFrame]);

  // ドラッグ中に Escape を押したら変更を破棄して元の幅へ戻す。
  useEffect(() => {
    if (!dragState) return;
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        clearDrag();
      }
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [dragState, clearDrag]);

  const computeRawWidth = useCallback(
    (session: DragSession, clientX: number) => {
      const delta = side === "left" ? clientX - session.startX : session.startX - clientX;
      return session.startWidth + delta;
    },
    [side],
  );

  const flushPreview = useCallback(() => {
    rafRef.current = null;
    const session = sessionRef.current;
    if (!session) return;
    const raw = session.latestRawWidth;
    const snap = collapsible && shouldSnapCollapse(raw, collapseSnapWidth);
    const previewExpanded = session.startedCollapsed && !snap;
    const nextWidth = clampPaneWidth(raw, min, max);
    setDragState((previous) => {
      if (
        previous &&
        previous.width === nextWidth &&
        previous.willSnapCollapse === snap &&
        previous.previewExpanded === previewExpanded
      ) {
        return previous;
      }
      return { width: nextWidth, willSnapCollapse: snap, previewExpanded };
    });
  }, [collapsible, collapseSnapWidth, min, max]);

  const finishDrag = useCallback(
    (commit: boolean) => {
      const session = sessionRef.current;
      if (!session) return;
      const raw = session.latestRawWidth;
      const moved = session.moved;
      clearDrag();
      // クリックだけでポインターが動いていない場合は保存値を上書きしない。
      if (!commit || !moved) return;

      if (collapsible && shouldSnapCollapse(raw, collapseSnapWidth)) {
        if (!session.startedCollapsed) {
          onCommitCollapsed?.(true);
        }
        return;
      }
      const committed = clampPaneWidth(raw, min, max);
      if (session.startedCollapsed) {
        onCommitCollapsed?.(false);
        onCommitWidth(committed);
        return;
      }
      if (committed !== session.startWidth) {
        onCommitWidth(committed);
      }
    },
    [clearDrag, collapsible, collapseSnapWidth, min, max, onCommitCollapsed, onCommitWidth],
  );

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!enabled || event.button !== 0) return;
      event.preventDefault();
      event.currentTarget.focus({ preventScroll: true });
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic events in tests may not register an active pointer id.
      }
      const startWidth = collapsed ? 0 : width;
      sessionRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startWidth,
        startedCollapsed: collapsed,
        latestRawWidth: startWidth,
        moved: false,
      };
      setDocumentResizing(true);
      setDragState({
        width: clampPaneWidth(width, min, max),
        willSnapCollapse: collapsed,
        previewExpanded: false,
      });
    },
    [enabled, collapsed, width, min, max],
  );

  const onPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const session = sessionRef.current;
      if (!session || session.pointerId !== event.pointerId) return;
      if (event.clientX !== session.startX) {
        session.moved = true;
      }
      session.latestRawWidth = computeRawWidth(session, event.clientX);
      if (typeof requestAnimationFrame === "function") {
        if (rafRef.current === null) {
          rafRef.current = requestAnimationFrame(flushPreview);
        }
      } else {
        flushPreview();
      }
    },
    [computeRawWidth, flushPreview],
  );

  const onPointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const session = sessionRef.current;
      if (!session || session.pointerId !== event.pointerId) return;
      if (event.clientX !== session.startX) {
        session.moved = true;
      }
      session.latestRawWidth = computeRawWidth(session, event.clientX);
      try {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      } catch {
        // Ignore when capture was not active.
      }
      finishDrag(true);
    },
    [computeRawWidth, finishDrag],
  );

  const onPointerCancel = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const session = sessionRef.current;
      if (!session || session.pointerId !== event.pointerId) return;
      finishDrag(false);
    },
    [finishDrag],
  );

  const onLostPointerCapture = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const session = sessionRef.current;
      if (!session || session.pointerId !== event.pointerId) return;
      finishDrag(true);
    },
    [finishDrag],
  );

  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (!enabled) return;
      const result = resolvePaneKeyAction({
        key: event.key,
        shiftKey: event.shiftKey,
        side,
        currentWidth: width,
        min,
        max,
        collapsible,
        collapsed,
      });
      if (!result) return;
      event.preventDefault();
      if (result.action === "toggle-collapse") {
        onCommitCollapsed?.(!collapsed);
      } else if (result.action === "reset") {
        onReset();
      } else {
        if (collapsed) onCommitCollapsed?.(false);
        onCommitWidth(result.width);
      }
    },
    [
      enabled,
      side,
      width,
      min,
      max,
      collapsible,
      collapsed,
      onCommitCollapsed,
      onReset,
      onCommitWidth,
    ],
  );

  const onDoubleClick = useCallback(() => {
    if (!enabled) return;
    onReset();
  }, [enabled, onReset]);

  return {
    liveWidth: dragState ? dragState.width : width,
    isDragging: dragState !== null,
    willSnapCollapse: dragState?.willSnapCollapse ?? false,
    isPreviewExpanded: dragState?.previewExpanded ?? false,
    handleProps: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel,
      onLostPointerCapture,
      onKeyDown,
      onDoubleClick,
    },
  };
}
