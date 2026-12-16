import { describe, expect, it } from "vite-plus/test";

import {
  clampPaneWidth,
  defaultSidebarWidthPx,
  defaultThreadWidthPx,
  isSidebarToggleShortcut,
  parsePaneLayout,
  resolvePaneKeyAction,
  resolveSidebarBounds,
  resolveThreadBounds,
  serializePaneLayout,
  shouldSnapCollapse,
  SIDEBAR_COLLAPSE_SNAP_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  THREAD_MAX_WIDTH,
  THREAD_MIN_WIDTH,
} from "./paneResize";

describe("parsePaneLayout / serializePaneLayout", () => {
  it("parses valid layout values and rounds finite positive numbers", () => {
    expect(
      parsePaneLayout(
        JSON.stringify({ sidebarWidth: 312.6, sidebarCollapsed: true, threadWidth: 420.2 }),
      ),
    ).toEqual({
      sidebarWidth: 313,
      sidebarCollapsed: true,
      threadWidth: 420,
    });
  });

  it("ignores broken JSON, wrong types, and non-positive values", () => {
    expect(parsePaneLayout(null)).toEqual({});
    expect(parsePaneLayout("{broken")).toEqual({});
    expect(parsePaneLayout("[]")).toEqual({});
    expect(
      parsePaneLayout(
        JSON.stringify({
          sidebarWidth: -50,
          sidebarCollapsed: "yes",
          threadWidth: "400",
        }),
      ),
    ).toEqual({});
  });

  it("omits false sidebarCollapsed when serializing", () => {
    expect(serializePaneLayout({ sidebarWidth: 300, sidebarCollapsed: false })).toBe(
      JSON.stringify({ sidebarWidth: 300 }),
    );
    expect(serializePaneLayout({ sidebarCollapsed: false })).toBe("{}");
  });
});

describe("bounds and clamping", () => {
  it("clamps pane width within [min, max] and guards against NaN", () => {
    expect(clampPaneWidth(150, 200, 480)).toBe(200);
    expect(clampPaneWidth(600, 200, 480)).toBe(480);
    expect(clampPaneWidth(Number.NaN, 200, 480)).toBe(200);
    expect(clampPaneWidth(350, 280, 220)).toBe(280);
  });

  it("caps sidebar max width dynamically to preserve left rail, main pane, and reserved thread width", () => {
    expect(resolveSidebarBounds(null)).toEqual({
      min: SIDEBAR_MIN_WIDTH,
      max: SIDEBAR_MAX_WIDTH,
    });
    expect(resolveSidebarBounds(1440, 0)).toEqual({
      min: SIDEBAR_MIN_WIDTH,
      max: SIDEBAR_MAX_WIDTH,
    });
    // 1100 - 64 - 360 - 280 = 396
    expect(resolveSidebarBounds(1100, THREAD_MIN_WIDTH)).toEqual({
      min: SIDEBAR_MIN_WIDTH,
      max: 396,
    });
    // 864 - 64 - 360 = 440
    expect(resolveSidebarBounds(864, 0)).toEqual({
      min: SIDEBAR_MIN_WIDTH,
      max: 440,
    });
    // Very narrow shell clamps max down to min without inverting bounds.
    expect(resolveSidebarBounds(600, THREAD_MIN_WIDTH)).toEqual({
      min: SIDEBAR_MIN_WIDTH,
      max: SIDEBAR_MIN_WIDTH,
    });
    // Larger root font size (20px) scales rem defaults and rail/main minimums.
    expect(defaultSidebarWidthPx(20)).toBe(360);
    expect(defaultThreadWidthPx(false, 20)).toBe(400);
    expect(defaultThreadWidthPx(true, 20)).toBe(480);
    // 1100 - 80(4rem) - 450(22.5rem) = 570 -> capped at 480
    expect(resolveSidebarBounds(1100, 0, 20)).toEqual({
      min: SIDEBAR_MIN_WIDTH,
      max: SIDEBAR_MAX_WIDTH,
    });
  });

  it("computes thread bounds and disables resize when MessagePane container is too narrow", () => {
    expect(resolveThreadBounds(1000)).toEqual({
      min: THREAD_MIN_WIDTH,
      max: 550,
      canResize: true,
    });
    expect(resolveThreadBounds(1400)).toEqual({
      min: THREAD_MIN_WIDTH,
      max: THREAD_MAX_WIDTH,
      canResize: true,
    });
    expect(resolveThreadBounds(639)).toEqual({
      min: THREAD_MIN_WIDTH,
      max: THREAD_MIN_WIDTH,
      canResize: false,
    });
  });

  it("detects drag snap-collapse threshold", () => {
    expect(shouldSnapCollapse(SIDEBAR_COLLAPSE_SNAP_WIDTH - 1)).toBe(true);
    expect(shouldSnapCollapse(SIDEBAR_COLLAPSE_SNAP_WIDTH)).toBe(false);
    expect(shouldSnapCollapse(Number.NaN)).toBe(false);
  });
});

describe("resolvePaneKeyAction", () => {
  it("moves left pane (sidebar) right to expand and left to shrink", () => {
    expect(
      resolvePaneKeyAction({
        key: "ArrowRight",
        shiftKey: false,
        side: "left",
        currentWidth: 288,
        min: 200,
        max: 480,
      }),
    ).toEqual({ action: "resize", width: 304 });
    expect(
      resolvePaneKeyAction({
        key: "ArrowLeft",
        shiftKey: true,
        side: "left",
        currentWidth: 288,
        min: 200,
        max: 480,
      }),
    ).toEqual({ action: "resize", width: 240 });
  });

  it("moves right pane (thread) left to expand and right to shrink", () => {
    expect(
      resolvePaneKeyAction({
        key: "ArrowLeft",
        shiftKey: false,
        side: "right",
        currentWidth: 320,
        min: 280,
        max: 640,
      }),
    ).toEqual({ action: "resize", width: 336 });
    expect(
      resolvePaneKeyAction({
        key: "ArrowRight",
        shiftKey: true,
        side: "right",
        currentWidth: 320,
        min: 280,
        max: 640,
      }),
    ).toEqual({ action: "resize", width: 280 });
  });

  it("supports Home, End, collapsed expansion, and Enter behavior", () => {
    expect(
      resolvePaneKeyAction({
        key: "Home",
        shiftKey: false,
        side: "left",
        currentWidth: 300,
        min: 200,
        max: 480,
      }),
    ).toEqual({ action: "resize", width: 200 });
    expect(
      resolvePaneKeyAction({
        key: "End",
        shiftKey: false,
        side: "left",
        currentWidth: 300,
        min: 200,
        max: 480,
      }),
    ).toEqual({ action: "resize", width: 480 });
    expect(
      resolvePaneKeyAction({
        key: "ArrowRight",
        shiftKey: false,
        side: "left",
        currentWidth: 288,
        min: 200,
        max: 480,
        collapsible: true,
        collapsed: true,
      }),
    ).toEqual({ action: "resize", width: 200 });
    expect(
      resolvePaneKeyAction({
        key: "ArrowLeft",
        shiftKey: false,
        side: "left",
        currentWidth: 288,
        min: 200,
        max: 480,
        collapsible: true,
        collapsed: true,
      }),
    ).toBeNull();
    expect(
      resolvePaneKeyAction({
        key: "Enter",
        shiftKey: false,
        side: "left",
        currentWidth: 288,
        min: 200,
        max: 480,
        collapsible: true,
      }),
    ).toEqual({ action: "toggle-collapse" });
    expect(
      resolvePaneKeyAction({
        key: "Enter",
        shiftKey: false,
        side: "right",
        currentWidth: 384,
        min: 280,
        max: 640,
        collapsible: false,
      }),
    ).toEqual({ action: "reset" });
  });
});

describe("isSidebarToggleShortcut", () => {
  it("matches Cmd+B on macOS and Ctrl+B on Linux/Windows", () => {
    const base = {
      key: "b",
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      isComposing: false,
    };
    expect(isSidebarToggleShortcut({ ...base, metaKey: true }, true)).toBe(true);
    expect(isSidebarToggleShortcut({ ...base, ctrlKey: true }, true)).toBe(false);
    expect(isSidebarToggleShortcut({ ...base, ctrlKey: true }, false)).toBe(true);
    expect(isSidebarToggleShortcut({ ...base, metaKey: true }, false)).toBe(false);
    expect(isSidebarToggleShortcut({ ...base, ctrlKey: true, shiftKey: true }, false)).toBe(false);
    expect(isSidebarToggleShortcut({ ...base, ctrlKey: true, isComposing: true }, false)).toBe(
      false,
    );
  });
});
