import { describe, expect, it } from "vite-plus/test";
import {
  MAX_ZOOM,
  MIN_ZOOM,
  ZOOM_RESET,
  clampPan,
  containSize,
  clampZoom,
  panBy,
  sliderToZoom,
  zoomAt,
  zoomIn,
  zoomOut,
  zoomPercent,
  zoomToSlider,
} from "./zoom";

describe("映像の拡大の倍率", () => {
  it("1.0〜8.0 に収める", () => {
    expect(clampZoom(0.5)).toBe(MIN_ZOOM);
    expect(clampZoom(20)).toBe(MAX_ZOOM);
    expect(clampZoom(Number.NaN)).toBe(MIN_ZOOM);
  });

  it("＋・− は現在の倍率の ×1.25・÷1.25", () => {
    expect(zoomIn(1)).toBeCloseTo(1.25);
    expect(zoomIn(2)).toBeCloseTo(2.5);
    expect(zoomOut(2.5)).toBeCloseTo(2);
    expect(zoomIn(7.5)).toBe(MAX_ZOOM);
    expect(zoomOut(1.1)).toBe(MIN_ZOOM);
  });

  it("スライダーは対数で往復できる", () => {
    expect(zoomToSlider(1)).toBe(0);
    expect(zoomToSlider(8)).toBeCloseTo(1);
    expect(zoomToSlider(2)).toBeCloseTo(1 / 3);
    expect(sliderToZoom(0.5)).toBeCloseTo(Math.sqrt(8));
    for (const z of [1, 1.25, 3, 6.4, 8]) expect(sliderToZoom(zoomToSlider(z))).toBeCloseTo(z);
    expect(sliderToZoom(-1)).toBe(1);
    expect(sliderToZoom(2)).toBe(8);
  });

  it("百分率", () => {
    expect(zoomPercent(1)).toBe(100);
    expect(zoomPercent(1.25)).toBe(125);
    expect(zoomPercent(9)).toBe(800);
  });
});

describe("映像のパン", () => {
  it("100% では動かさない", () => {
    expect(panBy(ZOOM_RESET, 50, -30, 400, 200)).toEqual({ zoom: 1, x: 0, y: 0 });
  });

  it("はみ出さない範囲に収める", () => {
    const state = { zoom: 2, x: 0, y: 0 };
    expect(panBy(state, 1000, -1000, 400, 200)).toEqual({ zoom: 2, x: 200, y: -100 });
    expect(panBy(state, 30, 20, 400, 200)).toEqual({ zoom: 2, x: 30, y: 20 });
  });

  it("縮めたらパンも範囲に戻す", () => {
    const state = { zoom: 4, x: 600, y: -300 };
    expect(zoomAt(state, 2, 400, 200)).toEqual({ zoom: 2, x: 200, y: -100 });
    expect(zoomAt(state, 1, 400, 200)).toEqual({ zoom: 1, x: 0, y: 0 });
  });

  it("ピンチの中点の下の映像を動かさない", () => {
    // 中心から (100, 50) の点を 2 倍にすると、その点は動かない: 映像上の点 (100, 50) が画面の (100, 50) に残る
    const next = zoomAt(ZOOM_RESET, 2, 400, 200, 100, 50);
    expect(next).toEqual({ zoom: 2, x: -100, y: -50 });
    // 画面上の点 p は映像上の (p − pan) / zoom。前後で一致する
    expect((100 - next.x) / next.zoom).toBeCloseTo(100);
  });

  it("中心の拡大ではパンをそのまま比例させる", () => {
    expect(zoomAt({ zoom: 2, x: 40, y: 10 }, 4, 400, 200)).toEqual({ zoom: 4, x: 80, y: 20 });
  });

  it("不正な値は 0 にする", () => {
    expect(clampPan({ zoom: 2, x: Number.NaN, y: Infinity }, 400, 200)).toEqual({
      zoom: 2,
      x: 0,
      y: 0,
    });
  });
});

describe("映像の表示寸法（contain の余白を含めない）", () => {
  it("縦横比を保ってタイルに収めた大きさを求める", () => {
    expect(containSize(800, 360, 4, 3)).toEqual({ width: 480, height: 360 });
    expect(containSize(400, 400, 16, 9)).toEqual({ width: 400, height: 225 });
    // 映像の大きさが分からないうちはタイルと同じ
    expect(containSize(400, 200, 0, 0)).toEqual({ width: 400, height: 200 });
  });

  it("パンの上限は拡大した映像とタイルの差で決め、端までパンしても映像が画面外に出ない", () => {
    const content = containSize(800, 360, 4, 3); // 480×360
    const edge = clampPan({ zoom: 8, x: 99999, y: 0 }, 800, 360, content);
    // 映像の幅は 3840。タイルを覆う範囲は ±(3840 − 800) / 2 = ±1520
    expect(edge.x).toBe(1520);
    // 余白を含めた大きさで数えると ±2800 まで動いてしまう（映像が見えなくなる）
    expect(clampPan({ zoom: 8, x: 99999, y: 0 }, 800, 360).x).toBe(2800);
  });

  it("映像がタイルより小さい間は動かせない", () => {
    expect(clampPan({ zoom: 1, x: 50, y: 50 }, 800, 360, { width: 480, height: 360 })).toEqual({
      zoom: 1,
      x: 0,
      y: 0,
    });
  });

  it("パンしたあとに倍率を変えても、中央にある内容が動かない", () => {
    // 200% で 100px パンした状態から 250% にすると、中央の内容は 125px の位置に来る
    const next = zoomAt({ zoom: 2, x: 100, y: 0 }, 2.5, 800, 360);
    expect(next).toEqual({ zoom: 2.5, x: 125, y: 0 });
  });
});

it("端で縮小するときは中点の移動を含めてからパンを制限する", () => {
  const start = { zoom: 2, x: 50, y: -50 };
  const next = zoomAt(start, 1.5, 100, 100, 0, 0, undefined, { x: -5, y: 5 });
  expect(next).toEqual({ zoom: 1.5, x: 25, y: -25 });
});
