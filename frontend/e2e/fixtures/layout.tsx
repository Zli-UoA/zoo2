import { rawCopyMessage } from "./message-content";
import { useCallback, useRef, useState, type CSSProperties } from "react";
import { createRoot } from "react-dom/client";
import { LocaleProvider } from "../../src/components/i18n/LocaleProvider";
import {
  BREAKPOINT_MD_QUERY,
  clampPaneWidth,
  resolveSidebarBounds,
  SIDEBAR_COLLAPSE_SNAP_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  updateStoredPaneLayout,
} from "../../src/components/layout/paneResize";
import { useMediaQuery } from "../../src/components/layout/useMediaQuery";
import {
  useContainerWidth,
  usePaneResize,
  useStoredPaneLayout,
} from "../../src/components/layout/usePaneLayout";
import { useVisualViewport } from "../../src/components/layout/useVisualViewport";
import { PaneResizeHandle } from "../../src/components/ui/pane-resize-handle";
import { MessageList } from "../../src/components/chat/messages/MessageList";
import { Composer } from "../../src/components/chat/messages/Composer";
import "../../src/styles.css";

function Layout() {
  const resizable = new URLSearchParams(window.location.search).has("resizable");
  const viewportRef = useVisualViewport();
  const shellRef = useRef<HTMLDivElement | null>(null);
  const ref = useCallback(
    (element: HTMLDivElement | null) => {
      shellRef.current = element;
      viewportRef(element);
    },
    [viewportRef],
  );
  const isDesktop = useMediaQuery(BREAKPOINT_MD_QUERY);
  const storedLayout = useStoredPaneLayout();
  const canResize = resizable && isDesktop;
  const shellWidth = useContainerWidth(shellRef, canResize);
  const bounds = resolveSidebarBounds(shellWidth);
  const collapsed = canResize && storedLayout.sidebarCollapsed === true;
  const effectiveWidth = clampPaneWidth(
    storedLayout.sidebarWidth ?? SIDEBAR_DEFAULT_WIDTH,
    bounds.min,
    bounds.max,
  );
  const resize = usePaneResize({
    side: "left",
    enabled: canResize,
    width: effectiveWidth,
    min: bounds.min,
    max: bounds.max,
    collapsible: true,
    collapsed,
    collapseSnapWidth: SIDEBAR_COLLAPSE_SNAP_WIDTH,
    onCommitWidth: (width) =>
      updateStoredPaneLayout((prev) => ({ ...prev, sidebarWidth: width, sidebarCollapsed: false })),
    onCommitCollapsed: (next) =>
      updateStoredPaneLayout((prev) => ({ ...prev, sidebarCollapsed: next })),
    onReset: () =>
      updateStoredPaneLayout((prev) => ({
        ...prev,
        sidebarWidth: undefined,
        sidebarCollapsed: false,
      })),
  });
  const sidebarShown = !collapsed || resize.isPreviewExpanded;
  const [messages, setMessages] = useState(() =>
    Array.from({ length: 40 }, (_, i) => ({
      id: String(i),
      user_id: "me",
      display_name: "Alice",
      parent_id: null,
      content:
        i === 37 && new URLSearchParams(window.location.search).has("raw-copy")
          ? rawCopyMessage
          : i === 39
            ? "Message 39"
            : `Message ${i}\n` + "Original line\n".repeat((i % 4) + 1),
      created_at: "2026-01-02 00:00:00.000",
    })),
  );
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState("");
  const noop = () => {};
  const prependOlder = () => {
    setMessages((current) => [
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `older-${i}-${current.length}`,
        user_id: "me",
        display_name: "Alice",
        parent_id: null,
        content: `Older ${i}\n` + "Older line\n".repeat((i % 3) + 1),
        created_at: "2026-01-01 00:00:00.000",
      })),
      ...current,
    ]);
  };
  const appendNew = () => {
    setMessages((current) => [
      ...current,
      {
        id: `new-${current.length}`,
        user_id: "other",
        display_name: "Bob",
        parent_id: null,
        content: `New ${current.length}`,
        created_at: "2026-01-03 00:00:00.000",
      },
    ]);
  };
  const mainColumn = (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex shrink-0 items-center gap-2 border-b p-3">
        {canResize ? (
          <button
            type="button"
            data-testid="toggle-sidebar"
            aria-label={collapsed ? "Show channel list" : "Collapse channel list"}
            onClick={() =>
              updateStoredPaneLayout((prev) => ({
                ...prev,
                sidebarCollapsed: !prev.sidebarCollapsed,
              }))
            }
          >
            {collapsed ? "Show sidebar" : "Hide sidebar"}
          </button>
        ) : null}
        <span>Channel</span>
        <button type="button" data-testid="prepend-older" onClick={prependOlder}>
          Prepend older
        </button>
        <button type="button" data-testid="append-new" onClick={appendNew}>
          Append new
        </button>
      </header>
      <MessageList
        messages={messages}
        isLoading={false}
        isError={false}
        currentUserId="me"
        editingId={editingId}
        editingText={editingText}
        onEditingTextChange={setEditingText}
        onStartEdit={(id, content) => {
          setEditingId(id);
          setEditingText(content);
        }}
        onCancelEdit={() => setEditingId(null)}
        onSaveEdit={() => {
          setMessages(
            messages.map((message) =>
              message.id === editingId ? { ...message, content: editingText } : message,
            ),
          );
          setEditingId(null);
        }}
        onRequestDelete={noop}
        reactions={new Map()}
        kitchenCatalog={null}
        canReact={false}
        onReaction={noop}
        onPickReaction={noop}
        onOpenThread={noop}
      />
      <Composer onSend={async () => true} />
    </div>
  );
  return (
    <div
      ref={ref}
      data-testid="shell"
      data-app-shell
      className={
        resizable
          ? "fixed inset-x-0 top-0 flex h-dvh w-full overflow-hidden"
          : "fixed inset-x-0 top-0 flex h-dvh flex-col overflow-hidden"
      }
    >
      {resizable ? (
        <>
          <aside
            id="layout-sidebar"
            data-testid="layout-sidebar"
            style={{ "--sidebar-width": `${resize.liveWidth}px` } as CSSProperties}
            className={
              sidebarShown
                ? "hidden shrink-0 flex-col border-r bg-sidebar p-3 md:flex md:w-(--sidebar-width)"
                : "hidden"
            }
          >
            Sidebar
          </aside>
          {canResize ? (
            <PaneResizeHandle
              label="Resize channel list"
              controls="layout-sidebar"
              value={sidebarShown ? resize.liveWidth : 0}
              min={0}
              max={bounds.max}
              collapsed={!sidebarShown}
              dragging={resize.isDragging}
              snapCollapse={resize.isDragging && resize.willSnapCollapse}
              {...resize.handleProps}
            />
          ) : null}
          {mainColumn}
        </>
      ) : (
        mainColumn
      )}
    </div>
  );
}
localStorage.setItem("zoo-locale", "en");
createRoot(document.getElementById("app")!).render(
  <LocaleProvider>
    <Layout />
  </LocaleProvider>,
);
