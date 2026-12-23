import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { LocaleProvider } from "../i18n/LocaleProvider";
import { VideoTile } from "./VideoTile";
import { isInside } from "./useZoomPan";

const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

/** 描き続ける canvas の映像。タイルが映像を出している状態にする。 */
function paintedTrack(): MediaStreamTrack {
  const canvas = document.createElement("canvas");
  canvas.width = 640;
  canvas.height = 360;
  const ctx = canvas.getContext("2d")!;
  const draw = () => {
    ctx.fillStyle = "teal";
    ctx.fillRect(0, 0, 640, 360);
  };
  draw();
  const track = canvas.captureStream(5).getVideoTracks()[0]!;
  const timer = window.setInterval(draw, 100);
  stops.push(() => {
    window.clearInterval(timer);
    track.stop();
  });
  return track;
}

function renderTile(props: Partial<Parameters<typeof VideoTile>[0]> = {}) {
  return render(
    <LocaleProvider>
      <div style={{ width: 480 }}>
        <VideoTile
          name="Bob"
          kind="screen"
          track={paintedTrack()}
          zoomable
          allowFullscreen
          {...props}
        />
      </div>
    </LocaleProvider>,
  );
}

const slider = () => screen.getByRole("slider", { name: "倍率" });
const zoomLayer = () =>
  screen.getByRole("figure").querySelector("video")!.parentElement as HTMLElement;

it("スライダーはキーボードでも動かせ、End で 800% にして＋を押せなくなる", async () => {
  renderTile();
  await screen.findByRole("button", { name: "拡大" });
  slider().focus();
  await userEvent.keyboard("{End}");
  expect(slider()).toHaveAttribute("aria-valuetext", "800%");
  expect(screen.getByRole("button", { name: "拡大" })).toBeDisabled();
  await userEvent.keyboard("{Home}");
  expect(slider()).toHaveAttribute("aria-valuetext", "100%");
});

it("Ctrl+ホイールで拡大し、修飾キーなしのホイールでは拡大しない", async () => {
  renderTile();
  await screen.findByRole("button", { name: "拡大" });
  const figure = screen.getByRole("figure");
  const plain = new WheelEvent("wheel", { deltaY: -100, cancelable: true, bubbles: true });
  figure.dispatchEvent(plain);
  expect(plain.defaultPrevented).toBe(false);
  expect(slider()).toHaveAttribute("aria-valuetext", "100%");
  const pinch = new WheelEvent("wheel", {
    deltaY: -100,
    ctrlKey: true,
    cancelable: true,
    bubbles: true,
  });
  await act(async () => figure.dispatchEvent(pinch));
  expect(pinch.defaultPrevented).toBe(true);
  expect(slider()).toHaveAttribute("aria-valuetext", "272%");
});

it("ドラッグした後のクリックでは、タイルを大きく出さない", async () => {
  const onActivate = vi.fn();
  renderTile({ onActivate, activateLabel: "大きく出す" });
  const activate = await screen.findByRole("button", { name: "大きく出す" });
  await userEvent.click(activate);
  expect(onActivate).toHaveBeenCalledTimes(1);
  await userEvent.click(screen.getByRole("button", { name: "拡大" }));
  // 拡大中のクリックでは、並べ方を変えない（変えるとタイルを作り直して倍率が戻る）
  await userEvent.click(activate);
  expect(onActivate).toHaveBeenCalledTimes(1);
  // キーボードの操作は通す
  activate.focus();
  await userEvent.keyboard("{Enter}");
  expect(onActivate).toHaveBeenCalledTimes(2);
});

it("全画面の間も操作でき、修飾キーなしのホイールでも拡大する", async () => {
  renderTile();
  await screen.findByRole("button", { name: "拡大" });
  const figure = screen.getByRole("figure");
  const fullscreen = vi.spyOn(document, "fullscreenElement", "get").mockReturnValue(figure);
  try {
    await act(async () => document.dispatchEvent(new Event("fullscreenchange")));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "全画面を終了" })).toBeInTheDocument(),
    );
    // 倍率の操作は全画面にする要素（タイル）の中にある
    expect(figure.contains(slider())).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "拡大" }));
    expect(slider()).toHaveAttribute("aria-valuetext", "125%");
    const wheel = new WheelEvent("wheel", { deltaY: -100, cancelable: true, bubbles: true });
    await act(async () => figure.dispatchEvent(wheel));
    expect(wheel.defaultPrevented).toBe(true);
    expect(slider()).toHaveAttribute("aria-valuetext", "340%");
  } finally {
    fullscreen.mockRestore();
    await act(async () => document.dispatchEvent(new Event("fullscreenchange")));
  }
});

it("拡大中は矢印キーで見る位置を動かせ、倍率の操作の中では動かさない", async () => {
  const onActivate = vi.fn();
  renderTile({ onActivate, activateLabel: "大きく出す" });
  const activate = await screen.findByRole("button", { name: "大きく出す" });
  const zoomIn = screen.getByRole("button", { name: "拡大" });
  await userEvent.click(zoomIn);
  await userEvent.click(zoomIn);
  const before = zoomLayer().style.getPropertyValue("--zoom-x");
  activate.focus();
  await userEvent.keyboard("{ArrowRight}");
  const after = zoomLayer().style.getPropertyValue("--zoom-x");
  expect(after).not.toBe(before);
  // スライダーの矢印キーはスライダーのもの（倍率が変わる）。パンの操作にはしない
  const level = Number(slider().getAttribute("aria-valuenow"));
  slider().focus();
  await userEvent.keyboard("{ArrowLeft}");
  expect(Number(slider().getAttribute("aria-valuenow"))).toBeLessThan(level);
});

it("別の Document の要素でも、倍率の操作の中かを判定できる", () => {
  const other = document.implementation.createHTMLDocument("other");
  other.body.innerHTML =
    '<span data-zoom-controls=""><button id="b"></button></span><i id="i"></i>';
  expect(isInside(other.getElementById("b"), "[data-zoom-controls]")).toBe(true);
  expect(isInside(other.getElementById("i"), "[data-zoom-controls]")).toBe(false);
  expect(isInside(null, "[data-zoom-controls]")).toBe(false);
});
