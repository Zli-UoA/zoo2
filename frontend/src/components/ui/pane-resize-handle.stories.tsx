import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { expect, userEvent, within } from "storybook/test";

import { playForImplementation } from "../../../.storybook/play-for-implementation";
import {
  SIDEBAR_COLLAPSE_SNAP_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
} from "../layout/paneResize";
import { usePaneResize } from "../layout/usePaneLayout";
import { PaneResizeHandle } from "./pane-resize-handle";

function ResizablePreview({
  initialWidth = SIDEBAR_DEFAULT_WIDTH,
  initialCollapsed = false,
  forceDragging = false,
  forceSnapCollapse = false,
  disabled = false,
}: {
  initialWidth?: number;
  initialCollapsed?: boolean;
  forceDragging?: boolean;
  forceSnapCollapse?: boolean;
  disabled?: boolean;
}) {
  const [width, setWidth] = useState(initialWidth);
  const [collapsed, setCollapsed] = useState(initialCollapsed);
  const resize = usePaneResize({
    side: "left",
    enabled: !disabled,
    width,
    min: SIDEBAR_MIN_WIDTH,
    max: SIDEBAR_MAX_WIDTH,
    collapsible: true,
    collapsed,
    collapseSnapWidth: SIDEBAR_COLLAPSE_SNAP_WIDTH,
    onCommitWidth: (next) => {
      setCollapsed(false);
      setWidth(next);
    },
    onCommitCollapsed: setCollapsed,
    onReset: () => {
      setCollapsed(false);
      setWidth(SIDEBAR_DEFAULT_WIDTH);
    },
  });
  const shown = !collapsed || resize.isPreviewExpanded;
  const dragging = forceDragging || resize.isDragging;
  const snapCollapse = forceSnapCollapse || (resize.isDragging && resize.willSnapCollapse);

  return (
    <div className="flex h-64 w-[680px] overflow-hidden rounded-lg border bg-background text-foreground">
      <aside
        id="story-left-pane"
        aria-label="サイドバー"
        style={shown ? { width: resize.liveWidth } : undefined}
        className={
          shown
            ? `flex shrink-0 flex-col justify-between border-r p-3 text-sm text-sidebar-foreground ${
                snapCollapse ? "border-r-warning-strong bg-muted" : "bg-sidebar"
              }`
            : "hidden"
        }
      >
        <div className="font-medium">チャンネル一覧</div>
        <div className="text-xs tabular-nums text-muted-foreground">
          {snapCollapse ? "離すと折りたたみ" : `幅: ${resize.liveWidth}px`}
        </div>
      </aside>
      <PaneResizeHandle
        label="チャンネル一覧の幅を調整"
        title="ドラッグで幅を調整（ダブルクリックで既定幅に戻す）"
        controls="story-left-pane"
        value={shown ? resize.liveWidth : 0}
        min={0}
        max={SIDEBAR_MAX_WIDTH}
        valueText={shown ? `${resize.liveWidth}px` : "折りたたみ"}
        collapsed={!shown}
        dragging={dragging}
        snapCollapse={snapCollapse}
        disabled={disabled}
        {...resize.handleProps}
      />
      <div className="flex min-w-0 flex-1 flex-col justify-between p-4 text-sm">
        <div className="font-medium">メインメッセージ領域</div>
        <div className="text-xs text-muted-foreground">
          {shown
            ? "境界線をドラッグ・矢印キー・Enter（折りたたみ）・ダブルクリック（リセット）で操作できます。"
            : "折りたたみ中です。左端のハンドルを右へドラッグまたは Enter / ダブルクリックで復帰できます。"}
        </div>
      </div>
    </div>
  );
}

const meta = {
  title: "Components/PaneResizeHandle",
  component: PaneResizeHandle,
  tags: ["autodocs"],
  parameters: {
    layout: "centered",
    a11y: { test: "error" },
  },
  args: {
    label: "チャンネル一覧の幅を調整",
    value: SIDEBAR_DEFAULT_WIDTH,
    min: 0,
    max: SIDEBAR_MAX_WIDTH,
  },
} satisfies Meta<typeof PaneResizeHandle>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: () => <ResizablePreview />,
  play: playForImplementation(async ({ canvasElement }) => {
    const handle = within(canvasElement).getByRole("separator", {
      name: "チャンネル一覧の幅を調整",
    });
    await expect(handle).toHaveAttribute("aria-valuenow", String(SIDEBAR_DEFAULT_WIDTH));
    handle.focus();
    await userEvent.keyboard("{ArrowRight}");
    await expect(handle).toHaveAttribute("aria-valuenow", String(SIDEBAR_DEFAULT_WIDTH + 16));
    await userEvent.dblClick(handle);
    await expect(handle).toHaveAttribute("aria-valuenow", String(SIDEBAR_DEFAULT_WIDTH));
  }),
};

export const Hover: Story = {
  render: () => <ResizablePreview />,
  play: playForImplementation(async ({ canvasElement }) => {
    const handle = within(canvasElement).getByRole("separator", {
      name: "チャンネル一覧の幅を調整",
    });
    await userEvent.hover(handle);
    await expect(handle).toBeVisible();
  }),
};

export const Focus: Story = {
  render: () => <ResizablePreview />,
  play: playForImplementation(async ({ canvasElement }) => {
    const handle = within(canvasElement).getByRole("separator", {
      name: "チャンネル一覧の幅を調整",
    });
    await userEvent.tab();
    await expect(handle).toHaveFocus();
  }),
};

export const Dragging: Story = {
  render: () => <ResizablePreview initialWidth={340} forceDragging />,
};

export const SnapCollapse: Story = {
  render: () => (
    <ResizablePreview initialWidth={SIDEBAR_MIN_WIDTH} forceDragging forceSnapCollapse />
  ),
};

export const Collapsed: Story = {
  render: () => <ResizablePreview initialCollapsed />,
  play: playForImplementation(async ({ canvasElement }) => {
    const handle = within(canvasElement).getByRole("separator", {
      name: "チャンネル一覧の幅を調整",
    });
    await expect(handle).toHaveAttribute("aria-valuenow", "0");
    await expect(handle).toHaveAttribute("aria-valuetext", "折りたたみ");
  }),
};

export const DarkFocus: Story = {
  globals: { theme: "dark" },
  render: () => <ResizablePreview initialWidth={336} />,
  play: playForImplementation(async ({ canvasElement }) => {
    const handle = within(canvasElement).getByRole("separator", {
      name: "チャンネル一覧の幅を調整",
    });
    await userEvent.tab();
    await expect(handle).toHaveFocus();
  }),
};

export const Disabled: Story = {
  render: () => <ResizablePreview disabled />,
  play: playForImplementation(async ({ canvasElement }) => {
    const handle = within(canvasElement).getByRole("separator", {
      name: "チャンネル一覧の幅を調整",
    });
    await expect(handle).toHaveAttribute("aria-disabled", "true");
    await expect(handle).toHaveAttribute("tabindex", "-1");
  }),
};
