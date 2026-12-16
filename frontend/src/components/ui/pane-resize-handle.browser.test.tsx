import "../../styles.css";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  SIDEBAR_COLLAPSE_SNAP_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
} from "../layout/paneResize";
import { usePaneResize } from "../layout/usePaneLayout";
import { PaneResizeHandle } from "./pane-resize-handle";

function TestHarness({
  initialWidth = SIDEBAR_DEFAULT_WIDTH,
  initialCollapsed = false,
  side = "left",
  collapsible = true,
  onCommitWidthSpy,
  onCommitCollapsedSpy,
}: {
  initialWidth?: number;
  initialCollapsed?: boolean;
  side?: "left" | "right";
  collapsible?: boolean;
  onCommitWidthSpy?: (width: number) => void;
  onCommitCollapsedSpy?: (collapsed: boolean) => void;
}) {
  const [width, setWidth] = useState(initialWidth);
  const [collapsed, setCollapsed] = useState(initialCollapsed);
  const resize = usePaneResize({
    side,
    enabled: true,
    width,
    min: SIDEBAR_MIN_WIDTH,
    max: SIDEBAR_MAX_WIDTH,
    collapsible,
    collapsed,
    collapseSnapWidth: SIDEBAR_COLLAPSE_SNAP_WIDTH,
    onCommitWidth: (next) => {
      onCommitWidthSpy?.(next);
      setCollapsed(false);
      setWidth(next);
    },
    onCommitCollapsed: (next) => {
      onCommitCollapsedSpy?.(next);
      setCollapsed(next);
    },
    onReset: () => {
      setCollapsed(false);
      setWidth(SIDEBAR_DEFAULT_WIDTH);
    },
  });
  const shown = !collapsed || resize.isPreviewExpanded;

  return (
    <div className="flex h-40 w-[800px]">
      <div data-testid="pane-state" data-width={width} data-collapsed={String(collapsed)} />
      <PaneResizeHandle
        label="チャンネル一覧の幅を調整"
        value={shown ? resize.liveWidth : 0}
        min={collapsible ? 0 : SIDEBAR_MIN_WIDTH}
        max={SIDEBAR_MAX_WIDTH}
        collapsed={!shown}
        dragging={resize.isDragging}
        snapCollapse={resize.isDragging && resize.willSnapCollapse}
        {...resize.handleProps}
      />
    </div>
  );
}

describe("PaneResizeHandle", () => {
  it("resizes via pointer drag, collapses on snap threshold, and resets on double-click", async () => {
    render(<TestHarness />);
    const handle = screen.getByRole("separator", { name: "チャンネル一覧の幅を調整" });
    const state = screen.getByTestId("pane-state");

    // 288 + 80 = 368
    fireEvent.pointerDown(handle, { pointerId: 1, button: 0, clientX: 288 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 368 });
    fireEvent.pointerUp(handle, { pointerId: 1, clientX: 368 });
    await waitFor(() => expect(state).toHaveAttribute("data-width", "368"));
    expect(handle).toHaveAttribute("aria-valuenow", "368");

    // Drag past collapse threshold: 368 - 270 = 98 (< 120) -> collapses
    fireEvent.pointerDown(handle, { pointerId: 2, button: 0, clientX: 368 });
    fireEvent.pointerMove(handle, { pointerId: 2, clientX: 98 });
    await waitFor(() => expect(handle).toHaveAttribute("data-snap-collapse", "true"));
    fireEvent.pointerUp(handle, { pointerId: 2, clientX: 98 });
    await waitFor(() => expect(state).toHaveAttribute("data-collapsed", "true"));
    expect(handle).toHaveAttribute("aria-valuenow", "0");

    // Double-click expands and resets to default width (288)
    await userEvent.dblClick(handle);
    await waitFor(() => {
      expect(state).toHaveAttribute("data-collapsed", "false");
      expect(state).toHaveAttribute("data-width", String(SIDEBAR_DEFAULT_WIDTH));
    });
  });

  it("supports keyboard resizing, Home/End, Enter toggle, and Escape cancel during drag", async () => {
    render(<TestHarness />);
    const handle = screen.getByRole("separator", { name: "チャンネル一覧の幅を調整" });
    const state = screen.getByTestId("pane-state");

    handle.focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(state).toHaveAttribute("data-width", String(SIDEBAR_DEFAULT_WIDTH + 16));

    await userEvent.keyboard("{Shift>}{ArrowLeft}{/Shift}");
    expect(state).toHaveAttribute("data-width", String(SIDEBAR_DEFAULT_WIDTH - 32));

    await userEvent.keyboard("{End}");
    expect(state).toHaveAttribute("data-width", String(SIDEBAR_MAX_WIDTH));

    await userEvent.keyboard("{Home}");
    expect(state).toHaveAttribute("data-width", String(SIDEBAR_MIN_WIDTH));

    await userEvent.keyboard("{Enter}");
    expect(state).toHaveAttribute("data-collapsed", "true");
    await userEvent.keyboard("{Enter}");
    expect(state).toHaveAttribute("data-collapsed", "false");

    // Escape cancels an in-progress drag without committing.
    fireEvent.pointerDown(handle, { pointerId: 3, button: 0, clientX: 200 });
    fireEvent.pointerMove(handle, { pointerId: 3, clientX: 400 });
    await userEvent.keyboard("{Escape}");
    expect(state).toHaveAttribute("data-width", String(SIDEBAR_MIN_WIDTH));
    expect(handle).not.toHaveAttribute("data-dragging");
  });

  it("does not commit stored width or collapsed state on a stationary click", () => {
    const onCommitWidth = vi.fn();
    const onCommitCollapsed = vi.fn();
    render(
      <TestHarness
        initialWidth={336}
        onCommitWidthSpy={onCommitWidth}
        onCommitCollapsedSpy={onCommitCollapsed}
      />,
    );
    const handle = screen.getByRole("separator", { name: "チャンネル一覧の幅を調整" });

    fireEvent.pointerDown(handle, { pointerId: 4, button: 0, clientX: 336 });
    fireEvent.pointerUp(handle, { pointerId: 4, clientX: 336 });

    expect(onCommitWidth).not.toHaveBeenCalled();
    expect(onCommitCollapsed).not.toHaveBeenCalled();
  });
});
