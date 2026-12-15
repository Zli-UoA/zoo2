import { describe, expect, it } from "vite-plus/test";

import {
  clampPan,
  clampScale,
  contentSize,
  INITIAL_ZOOM,
  isInside,
  MAX_ZOOM,
  scaleToSlider,
  sliderToScale,
  wheelZoomFactor,
  zoomAt,
} from "./useZoomPan";

const box = { width: 400, height: 300 };

describe("倍率", () => {
  it("100%〜800% に収める", () => {
    expect(clampScale(0.5)).toBe(1);
    expect(clampScale(20)).toBe(MAX_ZOOM);
    expect(clampScale(Number.NaN)).toBe(1);
  });

  it("スライダーは対数で、端が 100% と 800%、中央が約 283%", () => {
    expect(sliderToScale(0)).toBe(1);
    expect(sliderToScale(1)).toBeCloseTo(8);
    expect(sliderToScale(0.5)).toBeCloseTo(Math.sqrt(8));
    for (const scale of [1, 1.25, 2, 5, 8]) {
      expect(sliderToScale(scaleToSlider(scale))).toBeCloseTo(scale);
    }
  });

  it("ホイールは往復すると元の倍率に戻る", () => {
    expect(wheelZoomFactor(100, 0) * wheelZoomFactor(-100, 0)).toBeCloseTo(1);
    expect(wheelZoomFactor(-1, 1)).toBeGreaterThan(1);
    expect(wheelZoomFactor(3, 0)).toBeLessThan(1);
  });
});

describe("映像の大きさ", () => {
  it("cover はタイルいっぱい、contain は縦横比を保って収める", () => {
    expect(contentSize(box, { width: 1280, height: 720 }, "cover")).toEqual(box);
    expect(contentSize(box, { width: 1280, height: 720 }, "contain")).toEqual({
      width: 400,
      height: 225,
    });
    expect(contentSize(box, null, "contain")).toEqual(box);
  });
});

describe("パン", () => {
  it("映像の端がタイルの内側に入らないよう抑える", () => {
    expect(clampPan({ scale: 2, x: 1000, y: -1000 }, box, box)).toEqual({
      scale: 2,
      x: 200,
      y: -150,
    });
  });

  it("映像がタイルより小さい向きは中央に置く", () => {
    const content = { width: 400, height: 225 };
    // 縦は 225×1.2=270 < 300 なので動かせない
    expect(clampPan({ scale: 1.2, x: 30, y: 30 }, box, content)).toEqual({
      scale: 1.2,
      x: 30,
      y: 0,
    });
  });

  it("100% に戻るとパンも初期化する", () => {
    expect(clampPan({ scale: 1, x: 50, y: 50 }, box, box)).toEqual(INITIAL_ZOOM);
    expect(zoomAt({ scale: 2, x: 100, y: 50 }, 0.5, { x: 0, y: 0 }, box, box)).toEqual(
      INITIAL_ZOOM,
    );
  });

  it("指した点の下の映像を動かさずに拡大する", () => {
    const point = { x: 100, y: 50 };
    const next = zoomAt(INITIAL_ZOOM, 2, point, box, box);
    // 指した点は、拡大前は映像の (100, 50)、拡大後は (point - offset) / scale
    expect((point.x - next.x) / next.scale).toBeCloseTo(100);
    expect((point.y - next.y) / next.scale).toBeCloseTo(50);
  });
});

describe("isInside", () => {
  it("別ウィンドウ（別の Document）の要素でも、selector に当たるかを判定できる", () => {
    const other = document.implementation.createHTMLDocument("other");
    other.body.innerHTML =
      '<span data-zoom-controls=""><button id="b"></button></span><i id="i"></i>';
    expect(isInside(other.getElementById("b"), "[data-zoom-controls]")).toBe(true);
    expect(isInside(other.getElementById("i"), "[data-zoom-controls]")).toBe(false);
    expect(isInside(null, "[data-zoom-controls]")).toBe(false);
  });
});
