/**
 * 映像タイルの拡大・パンの計算（docs/calls.md「Android」の拡大）。DOM に触れない純粋関数にして単体テストする。
 * 式は Web 版の拡大とそろえる: 倍率は 1.0〜8.0、「−」「＋」は ×1.25 / ÷1.25、スライダーは対数。
 *
 * 映像の要素はタイルいっぱいに置き、中心を原点に `translate(x, y) scale(zoom)` をかける。
 * パンは拡大した映像がタイルを覆う範囲（各軸 ±max(0, zoom × 映像の表示寸法 − タイルの大きさ) / 2）に収める。
 * 映像の表示寸法は、カメラ（cover）ならタイルと同じ、画面共有（contain）なら縦横比を保って収めた大きさ
 * （余白を含めないので、端までパンしても映像が画面外に出ない）。省略するとタイルと同じ大きさ。
 */

export const MIN_ZOOM = 1;
export const MAX_ZOOM = 8;
export const ZOOM_STEP = 1.25;

export interface ZoomState {
  zoom: number;
  x: number;
  y: number;
}

export const ZOOM_RESET: ZoomState = { zoom: MIN_ZOOM, x: 0, y: 0 };

export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return MIN_ZOOM;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

/** 「＋」: 現在の倍率 ×1.25。 */
export function zoomIn(zoom: number): number {
  return clampZoom(zoom * ZOOM_STEP);
}

/** 「−」: 現在の倍率 ÷1.25。 */
export function zoomOut(zoom: number): number {
  return clampZoom(zoom / ZOOM_STEP);
}

/** 倍率をスライダーの位置（0〜1、対数）にする。 */
export function zoomToSlider(zoom: number): number {
  return Math.log(clampZoom(zoom) / MIN_ZOOM) / Math.log(MAX_ZOOM / MIN_ZOOM);
}

/** スライダーの位置（0〜1、対数）を倍率にする。 */
export function sliderToZoom(position: number): number {
  const t = Number.isFinite(position) ? Math.min(1, Math.max(0, position)) : 0;
  return clampZoom(MIN_ZOOM * (MAX_ZOOM / MIN_ZOOM) ** t);
}

/** 縦横比 `videoWidth`:`videoHeight` を保って `width`×`height` に収めたときの表示寸法（contain）。 */
export function containSize(
  width: number,
  height: number,
  videoWidth: number,
  videoHeight: number,
): { width: number; height: number } {
  if (!(videoWidth > 0 && videoHeight > 0 && width > 0 && height > 0)) return { width, height };
  const scale = Math.min(width / videoWidth, height / videoHeight);
  return { width: videoWidth * scale, height: videoHeight * scale };
}

/** 拡大した映像がタイルを覆う範囲にパンを収める。`content` は映像の表示寸法（省略するとタイルと同じ）。 */
export function clampPan(
  state: ZoomState,
  width: number,
  height: number,
  content: { width: number; height: number } = { width, height },
): ZoomState {
  const zoom = clampZoom(state.zoom);
  const maxX = Math.max(0, zoom * Math.max(0, content.width) - Math.max(0, width)) / 2;
  const maxY = Math.max(0, zoom * Math.max(0, content.height) - Math.max(0, height)) / 2;
  const clamp = (v: number, max: number) =>
    Number.isFinite(v) ? Math.min(max, Math.max(-max, v)) : 0;
  // -0 を 0 にそろえる
  return { zoom, x: clamp(state.x, maxX) || 0, y: clamp(state.y, maxY) || 0 };
}

/**
 * 倍率を変える。`focusX`・`focusY` はタイルの中心からの位置（ピンチの中点など）で、その点の下の映像を中点の移動量 movement だけ動かす。
 * 省略すると中心（ボタン・スライダー）。
 */
export function zoomAt(
  state: ZoomState,
  zoom: number,
  width: number,
  height: number,
  focusX = 0,
  focusY = 0,
  content?: { width: number; height: number },
  movement = { x: 0, y: 0 },
): ZoomState {
  const next = clampZoom(zoom);
  const ratio = next / clampZoom(state.zoom);
  return clampPan(
    {
      zoom: next,
      x: focusX + movement.x - (focusX - state.x) * ratio,
      y: focusY + movement.y - (focusY - state.y) * ratio,
    },
    width,
    height,
    content,
  );
}

/** ドラッグでパンする。 */
export function panBy(
  state: ZoomState,
  dx: number,
  dy: number,
  width: number,
  height: number,
  content?: { width: number; height: number },
): ZoomState {
  return clampPan({ zoom: state.zoom, x: state.x + dx, y: state.y + dy }, width, height, content);
}

/** 表示用の百分率（100〜800）。 */
export function zoomPercent(zoom: number): number {
  return Math.round(clampZoom(zoom) * 100);
}
