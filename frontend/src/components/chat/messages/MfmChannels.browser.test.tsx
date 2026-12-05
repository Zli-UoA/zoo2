import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
  useRouterState,
} from "@tanstack/react-router";
import { expect, it } from "vite-plus/test";
import { MfmChannelsProvider } from "./MfmChannels";
import { MfmContent } from "./MfmContent";
import { subscribeChannelLinkReveal } from "./messageLink";

it("reveals a same-destination hashtag without changing history", async () => {
  const root = createRootRoute({
    component: () => (
      <MfmChannelsProvider
        channels={[{ id: "general", channel_name: "general", deleted_at: null }]}
      >
        <MfmContent content="#general" />
      </MfmChannelsProvider>
    ),
  });
  const channel = createRoute({ getParentRoute: () => root, path: "/channels/$channelId" });
  const history = createMemoryHistory({ initialEntries: ["/channels/general"] });
  const router = createRouter({ routeTree: root.addChildren([channel]), history });
  const reveals: string[] = [];
  const unsubscribe = subscribeChannelLinkReveal((request) => reveals.push(request.channelId));
  const view = render(<RouterProvider router={router} />);
  try {
    const link = await screen.findByRole("link", { name: "#general" });
    const beforeIndex = router.state.location.state.__TSR_index;
    await userEvent.click(link);
    expect(reveals).toEqual(["general"]);
    expect(router.state.location.href).toBe("/channels/general");
    expect(router.state.location.state.__TSR_index).toBe(beforeIndex);
  } finally {
    unsubscribe();
    view.unmount();
  }
});

it.each([
  ["Ctrl", { ctrlKey: true }],
  ["Meta", { metaKey: true }],
  ["Shift", { shiftKey: true }],
  ["Alt", { altKey: true }],
  ["middle", { button: 1 }],
])("leaves a %s-click on the current hashtag to the browser", async (_name, init) => {
  const root = createRootRoute({
    component: () => (
      <MfmChannelsProvider
        channels={[{ id: "general", channel_name: "general", deleted_at: null }]}
      >
        <MfmContent content="#general" />
      </MfmChannelsProvider>
    ),
  });
  const channel = createRoute({ getParentRoute: () => root, path: "/channels/$channelId" });
  const history = createMemoryHistory({ initialEntries: ["/channels/general"] });
  const router = createRouter({ routeTree: root.addChildren([channel]), history });
  const reveals: string[] = [];
  const unsubscribe = subscribeChannelLinkReveal((request) => reveals.push(request.channelId));
  const view = render(<RouterProvider router={router} />);
  try {
    const link = await screen.findByRole("link", { name: "#general" });
    const prevented: boolean[] = [];
    const observe = (event: MouseEvent) => {
      prevented.push(event.defaultPrevented);
      // テスト中の既定の再読み込みを止める。記録は呼び出し側の preventDefault の後。
      event.preventDefault();
    };
    const eventType = _name === "middle" ? "auxclick" : "click";
    document.addEventListener(eventType, observe);
    try {
      fireEvent(
        link,
        new MouseEvent(eventType, { bubbles: true, cancelable: true, button: 0, ...init }),
      );
    } finally {
      document.removeEventListener(eventType, observe);
    }
    // 修飾キー・中クリックは現在と同じ URL でも再表示の合図を送らず、既定動作を残す。
    expect(reveals).toEqual([]);
    expect(prevented).toEqual([false]);
    expect(router.state.location.href).toBe("/channels/general");
  } finally {
    unsubscribe();
    view.unmount();
  }
});

it("navigates normally to another channel hashtag without revealing", async () => {
  const root = createRootRoute({
    component: () => (
      <MfmChannelsProvider
        channels={[
          { id: "general", channel_name: "general", deleted_at: null },
          { id: "development", channel_name: "開発", deleted_at: null },
        ]}
      >
        <MfmContent content="#general $[jelly #開発]" />
      </MfmChannelsProvider>
    ),
  });
  const channel = createRoute({ getParentRoute: () => root, path: "/channels/$channelId" });
  const history = createMemoryHistory({ initialEntries: ["/channels/general"] });
  const router = createRouter({ routeTree: root.addChildren([channel]), history });
  const reveals: string[] = [];
  const unsubscribe = subscribeChannelLinkReveal((request) => reveals.push(request.channelId));
  const view = render(<RouterProvider router={router} />);
  try {
    const link = await screen.findByRole("link", { name: "#開発" });
    await userEvent.click(link);
    await waitFor(() => expect(router.state.location.href).toBe("/channels/development"));
    expect(reveals).toEqual([]);
  } finally {
    unsubscribe();
    view.unmount();
  }
});

it("navigates hashtags and history without document navigation or losing shell state", async () => {
  function Shell() {
    const path = useRouterState({ select: (state) => state.location.pathname });
    return (
      <MfmChannelsProvider
        channels={[
          { id: "general", channel_name: "general", deleted_at: null },
          { id: "development", channel_name: "開発", deleted_at: null },
        ]}
      >
        <input aria-label="Draft" defaultValue="" />
        <output aria-label="Current route">{path}</output>
        <MfmContent content="#general $[jelly #開発] #unknown" />
      </MfmChannelsProvider>
    );
  }
  const root = createRootRoute({ component: Shell });
  const channel = createRoute({ getParentRoute: () => root, path: "/channels/$channelId" });
  const history = createMemoryHistory({ initialEntries: ["/channels/general"] });
  const router = createRouter({ routeTree: root.addChildren([channel]), history });
  render(<RouterProvider router={router} />);

  const draft = await screen.findByRole("textbox", { name: "Draft" });
  await userEvent.type(draft, "unsent message");
  const link = screen.getByRole("link", { name: "#開発" });
  expect(link.getAttribute("href")).toBe("/channels/development");
  expect(screen.queryByRole("link", { name: "#unknown" })).toBeNull();

  // The browser's default anchor navigation must be cancelled by the router.
  const prevented: boolean[] = [];
  const observeClick = (event: MouseEvent) => prevented.push(event.defaultPrevented);
  document.addEventListener("click", observeClick);
  try {
    await userEvent.click(link);
  } finally {
    document.removeEventListener("click", observeClick);
  }
  expect(prevented).toEqual([true]);
  await waitFor(() =>
    expect(screen.getByLabelText("Current route").textContent).toBe("/channels/development"),
  );

  history.back();
  await waitFor(() =>
    expect(screen.getByLabelText("Current route").textContent).toBe("/channels/general"),
  );
  history.forward();
  await waitFor(() =>
    expect(screen.getByLabelText("Current route").textContent).toBe("/channels/development"),
  );
  expect(screen.getByRole("textbox", { name: "Draft" })).toBe(draft);
  expect((draft as HTMLInputElement).value).toBe("unsent message");

  screen.getByRole("link", { name: "#general" }).focus();
  await userEvent.keyboard("{Enter}");
  await waitFor(() =>
    expect(screen.getByLabelText("Current route").textContent).toBe("/channels/general"),
  );
});
