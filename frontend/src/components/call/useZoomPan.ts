import { type RefObject, useCallback, useEffect, useRef, useState } from "react";

/** 倍率の範囲。1 が今の見え方（カメラは object-cover のまま）。 */
export const MIN_ZOOM = 1;
export const MAX_ZOOM = 8;
/** 「−」「＋」1 回の倍率の比。 */
export const ZOOM_STEP = 1.25;
/** ドラッグとみなす移動量（px）。これ未満ならクリックとして扱う。 */
const DRAG_THRESHOLD = 4;

export interface ZoomState {
  scale: number;
  /** 拡大した映像の中心の、タイルの中心からのずれ（px）。 */
  x: number;
  y: number;
}

export const INITIAL_ZOOM: ZoomState = { scale: 1, x: 0, y: 0 };

export function clampScale(scale: number): number {
  if (!Number.isFinite(scale)) return MIN_ZOOM;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, scale));
}

/** スライダーの位置（0〜1）と倍率の変換。対数で並べ、どの倍率でも同じ動かし方で同じ比だけ変わる。 */
export function scaleToSlider(scale: number): number {
  return Math.log(clampScale(scale) / MIN_ZOOM) / Math.log(MAX_ZOOM / MIN_ZOOM);
}

export function sliderToScale(position: number): number {
  const p = Math.min(1, Math.max(0, position));
  return clampScale(MIN_ZOOM * (MAX_ZOOM / MIN_ZOOM) ** p);
}

export interface Size {
  width: number;
  height: number;
}

/**
 * 倍率 1 のときに映像が占める大きさ。`contain`（画面共有）は縦横比を保って収め、`cover`（カメラ）は
 * タイルいっぱいに切り抜く。映像の大きさが分からないときはタイルの大きさとみなす。
 */
export function contentSize(box: Size, video: Size | null, fit: "contain" | "cover"): Size {
  if (fit === "cover" || !video || video.width <= 0 || video.height <= 0) return box;
  const ratio = Math.min(box.width / video.width, box.height / video.height);
  return { width: video.width * ratio, height: video.height * ratio };
}

/** 映像の端がタイルの内側に入らないよう、ずれを抑える。映像がタイルより小さい向きは中央に置く。 */
export function clampPan(state: ZoomState, box: Size, content: Size): ZoomState {
  const scale = clampScale(state.scale);
  if (scale === MIN_ZOOM) return INITIAL_ZOOM;
  const limitX = Math.max(0, (content.width * scale - box.width) / 2);
  const limitY = Math.max(0, (content.height * scale - box.height) / 2);
  const clamp = (v: number, limit: number) =>
    limit === 0 ? 0 : Math.min(limit, Math.max(-limit, v));
  return { scale, x: clamp(state.x, limitX), y: clamp(state.y, limitY) };
}

/**
 * `point`（タイルの中心からの位置）の下にある映像の点を動かさずに、倍率を `nextScale` にする。
 * 中心を指すと、今の見ている場所のまま拡大・縮小する。
 */
export function zoomAt(
  state: ZoomState,
  nextScale: number,
  point: { x: number; y: number },
  box: Size,
  content: Size,
): ZoomState {
  const scale = clampScale(nextScale);
  const ratio = scale / state.scale;
  return clampPan(
    {
      scale,
      x: point.x - (point.x - state.x) * ratio,
      y: point.y - (point.y - state.y) * ratio,
    },
    box,
    content,
  );
}

/** ホイールの移動量から倍率の比を求める。行・ページ単位の移動量は px に直す。 */
export function wheelZoomFactor(deltaY: number, deltaMode: number): number {
  const px = deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 400 : deltaY;
  // トラックパッドのピンチは細かい値が続けて届き、マウスのホイールは 100 前後が 1 回で届く。
  // どちらも指数で変えると、往復して元の倍率に戻る
  return Math.exp(-px * 0.01);
}

/** `target` が `selector` に当たる要素の中か。別ウィンドウの要素でも使えるよう、`instanceof` は使わない。 */
export function isInside(target: EventTarget | null, selector: string): boolean {
  const el = target as Element | null;
  return typeof el?.closest === "function" && el.closest(selector) !== null;
}

export interface ZoomPan {
  state: ZoomState;
  zoomed: boolean;
  zoomIn: () => void;
  zoomOut: () => void;
  setScale: (scale: number) => void;
  reset: () => void;
  /** 見る位置を動かす（キーボード用。`dx`・`dy` は画面上の px。右・下が正）。 */
  panBy: (dx: number, dy: number) => void;
  /** ドラッグの直後か。直後のクリックでタイルの操作（大きく出す）をしない。 */
  consumeDrag: () => boolean;
}

/**
 * 映像タイルの拡大とパン。状態はタイルの中だけで持ち、タイルを作り直すと 100% に戻る。
 * `boxRef` はホイール・ドラッグを受ける要素（タイル）、`videoRef` は映像（縦横比を読む）。
 * `controlsSelector` に当たる要素（倍率の操作など）の上ではドラッグを始めない。
 */
export function useZoomPan(
  boxRef: RefObject<HTMLElement | null>,
  videoRef: RefObject<HTMLVideoElement | null>,
  {
    enabled,
    fit,
    wheelWithoutModifier,
    controlsSelector,
  }: {
    enabled: boolean;
    fit: "contain" | "cover";
    /** 修飾キーなしのホイールでも拡大・縮小する（全画面のとき。ページのスクロールが無い）。 */
    wheelWithoutModifier: boolean;
    controlsSelector: string;
  },
): ZoomPan {
  const [state, setState] = useState<ZoomState>(INITIAL_ZOOM);
  const stateRef = useRef(state);
  stateRef.current = state;
  const dragged = useRef(false);

  const measure = useCallback((): { box: Size; content: Size } | null => {
    const el = boxRef.current;
    if (!el) return null;
    const box = { width: el.clientWidth, height: el.clientHeight };
    const video = videoRef.current;
    const videoSize =
      video && video.videoWidth > 0 ? { width: video.videoWidth, height: video.videoHeight } : null;
    return { box, content: contentSize(box, videoSize, fit) };
  }, [boxRef, videoRef, fit]);

  const apply = useCallback(
    (next: (prev: ZoomState, m: { box: Size; content: Size }) => ZoomState) => {
      const m = measure();
      if (!m) return;
      setState((prev) => next(prev, m));
    },
    [measure],
  );

  const setScale = useCallback(
    (scale: number) =>
      apply((prev, { box, content }) => zoomAt(prev, scale, { x: 0, y: 0 }, box, content)),
    [apply],
  );
  const zoomIn = useCallback(
    () =>
      apply((prev, { box, content }) =>
        zoomAt(prev, prev.scale * ZOOM_STEP, { x: 0, y: 0 }, box, content),
      ),
    [apply],
  );
  const zoomOut = useCallback(
    () =>
      apply((prev, { box, content }) =>
        zoomAt(prev, prev.scale / ZOOM_STEP, { x: 0, y: 0 }, box, content),
      ),
    [apply],
  );
  const reset = useCallback(() => setState(INITIAL_ZOOM), []);
  // キーボードでのパン。動かした分だけ映像が動く向きではなく、見る位置を動かす向き（矢印の向きに見える）
  const panBy = useCallback(
    (dx: number, dy: number) =>
      apply((prev, { box, content }) =>
        prev.scale <= MIN_ZOOM
          ? prev
          : clampPan({ ...prev, x: prev.x - dx, y: prev.y - dy }, box, content),
      ),
    [apply],
  );
  const consumeDrag = useCallback(() => {
    const was = dragged.current;
    dragged.current = false;
    return was;
  }, []);

  // 倍率を切ったとき（拡大できない表示に替わったときなど）は 100% に戻す
  useEffect(() => {
    if (!enabled) setState(INITIAL_ZOOM);
  }, [enabled]);

  // タイルの大きさが変わったら（全画面の出入り・並べ方の変更）、はみ出さない範囲に収め直す
  useEffect(() => {
    const el = boxRef.current;
    if (!enabled || !el) return;
    const view = (el.ownerDocument.defaultView ?? window) as Window & typeof globalThis;
    if (typeof view.ResizeObserver === "undefined") return;
    const observer = new view.ResizeObserver(() =>
      apply((prev, { box, content }) => clampPan(prev, box, content)),
    );
    observer.observe(el);
    // 共有元のウィンドウの縦横比が変わったときは、タイルの大きさが同じでも映像の大きさが変わる
    const video = videoRef.current;
    const onVideoResize = () => apply((prev, { box, content }) => clampPan(prev, box, content));
    video?.addEventListener("resize", onVideoResize);
    video?.addEventListener("loadedmetadata", onVideoResize);
    return () => {
      observer.disconnect();
      video?.removeEventListener("resize", onVideoResize);
      video?.removeEventListener("loadedmetadata", onVideoResize);
    };
  }, [enabled, boxRef, videoRef, apply]);

  // ホイール。React の onWheel は passive で preventDefault できないので、直接登録する。
  // 修飾キーなしのホイールは、通常はページ（タイルの一覧）のスクロールに残す。タイルの上を通るたびに
  // スクロールが止まって拡大が始まると、一覧を読み進められない。拡大は Ctrl+ホイールで行い、
  // トラックパッドのピンチもブラウザーが Ctrl 付きのホイールとして届ける。全画面ではスクロールする
  // ものが無いので、修飾キーなしのホイールでも拡大・縮小する。
  useEffect(() => {
    const el = boxRef.current;
    if (!enabled || !el) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey && !wheelWithoutModifier) return;
      // Ctrl+ホイールでのページ全体の拡大をさせない
      event.preventDefault();
      const rect = el.getBoundingClientRect();
      const point = {
        x: event.clientX - rect.left - rect.width / 2,
        y: event.clientY - rect.top - rect.height / 2,
      };
      const factor = wheelZoomFactor(event.deltaY, event.deltaMode);
      apply((prev, { box, content }) => zoomAt(prev, prev.scale * factor, point, box, content));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [enabled, boxRef, apply, wheelWithoutModifier]);

  // ドラッグでパン（拡大しているときだけ）
  useEffect(() => {
    const el = boxRef.current;
    if (!enabled || !el) return;
    let start: { id: number; px: number; py: number; x: number; y: number } | null = null;
    let moving = false;
    const onDown = (event: PointerEvent) => {
      // ドラッグの直後だけ抑える。次の操作には持ち越さない（100% に戻したあとのクリックなど）
      dragged.current = false;
      if (event.button !== 0 || stateRef.current.scale <= MIN_ZOOM) return;
      if (isInside(event.target, controlsSelector)) return;
      start = {
        id: event.pointerId,
        px: event.clientX,
        py: event.clientY,
        x: stateRef.current.x,
        y: stateRef.current.y,
      };
      moving = false;
      dragged.current = false;
    };
    const onMove = (event: PointerEvent) => {
      if (!start || event.pointerId !== start.id) return;
      const dx = event.clientX - start.px;
      const dy = event.clientY - start.py;
      if (!moving) {
        if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
        moving = true;
        dragged.current = true;
        // 捕まえると、タイルの外まで動かしても追える。離したときのクリックはタイルに届き、
        // 中のボタン（大きく出す）には届かない
        el.setPointerCapture?.(event.pointerId);
      }
      const from = start;
      apply((prev, { box, content }) =>
        clampPan({ scale: prev.scale, x: from.x + dx, y: from.y + dy }, box, content),
      );
    };
    const onUp = (event: PointerEvent) => {
      if (!start || event.pointerId !== start.id) return;
      start = null;
      moving = false;
      // 離したあとに届くクリックの判定が終わったら消す（ポインターを捕まえていると、クリックが
      // 中のボタンに届かず、consumeDrag で消えないため）
      if (dragged.current) setTimeout(() => (dragged.current = false), 0);
    };
    el.addEventListener("pointerdown", onDown);
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", onUp);
    el.addEventListener("pointercancel", onUp);
    return () => {
      el.removeEventListener("pointerdown", onDown);
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerup", onUp);
      el.removeEventListener("pointercancel", onUp);
    };
  }, [enabled, boxRef, apply, controlsSelector]);

  return {
    state,
    zoomed: state.scale > MIN_ZOOM,
    zoomIn,
    zoomOut,
    setScale,
    reset,
    panBy,
    consumeDrag,
  };
}
