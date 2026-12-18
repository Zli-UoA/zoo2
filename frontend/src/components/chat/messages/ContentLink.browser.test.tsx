import { useState } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  useRouterState,
} from "@tanstack/react-router";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { MfmContent } from "./MfmContent";
import { subscribeMessageJump } from "./messageLink";

const origin = window.location.origin;

afterEach(() => {
  vi.restoreAllMocks();
});

/** チャンネル画面のルートと同じ検索パラメーターを受け取る、本文だけの小さなアプリ。 */
function setup(content: string) {
  const root = createRootRoute({ component: Outlet });
  const home = createRoute({
    getParentRoute: () => root,
    path: "/",
    component: () => <MfmContent content={content} />,
  });
  const channel = createRoute({
    getParentRoute: () => root,
    path: "/channels/$channelId",
    validateSearch: (search: Record<string, unknown>): { message?: string; thread?: string } => ({
      message: typeof search.message === "string" ? search.message : undefined,
      thread: typeof search.thread === "string" ? search.thread : undefined,
    }),
    component: function Channel() {
      const location = useRouterState({ select: (state) => state.location });
      const { message, thread } = location.search as { message?: string; thread?: string };
      const channelId = location.pathname.split("/").at(-1);
      return (
        <output aria-label="Opened">{[channelId, message ?? "", thread ?? ""].join("|")}</output>
      );
    },
  });
  const router = createRouter({
    routeTree: root.addChildren([home, channel]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  render(<RouterProvider router={router} />);
  return router;
}

/** 実際のブラウザー遷移を防ぎつつ、ルーターが既定の動作を止めたか（同じタブで処理したか）を記録する。 */
function observeDefaultPrevented() {
  const prevented: boolean[] = [];
  const observe = (event: MouseEvent) => {
    prevented.push(event.defaultPrevented);
    event.preventDefault();
  };
  document.addEventListener("click", observe);
  return { prevented, stop: () => document.removeEventListener("click", observe) };
}

describe("in-app links in message text", () => {
  it.each([
    [
      "a message link",
      `${origin}/channels/c1?message=m1`,
      "/channels/c1?message=m1",
      "c1|m1|",
      ["m1"],
    ],
    [
      "a thread reply link",
      `${origin}/channels/c1?thread=root&message=m2`,
      "/channels/c1?thread=root&message=m2",
      "c1|m2|root",
      ["m2"],
    ],
    ["a channel link", `${origin}/channels/c2`, "/channels/c2", "c2||", []],
  ])("opens %s in the same tab", async (_name, url, href, opened, expectedJumps) => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const router = setup(`見てください ${url}`);
    const link = await screen.findByRole("link");
    expect(link.getAttribute("target")).toBeNull();
    expect(link.getAttribute("href")).toBe(href);

    const jumps: string[] = [];
    const unsubscribe = subscribeMessageJump((id) => jumps.push(id));
    const clicks = observeDefaultPrevented();
    try {
      await userEvent.click(link);
    } finally {
      clicks.stop();
      unsubscribe();
    }
    // ブラウザー既定のページ遷移は止め、ルーターが同じタブで移動する。
    expect(clicks.prevented).toEqual([true]);
    expect(jumps).toEqual(expectedJumps);
    await waitFor(() => expect(screen.getByLabelText("Opened").textContent).toBe(opened));
    expect(router.state.location.href).toBe(href);
    expect(open).not.toHaveBeenCalled();
  });

  it("opens a labelled markdown link in the same tab", async () => {
    setup(`[議論のスレッド](${origin}/channels/c3?message=m3)`);
    await userEvent.click(await screen.findByRole("link", { name: "議論のスレッド" }));
    await waitFor(() => expect(screen.getByLabelText("Opened").textContent).toBe("c3|m3|"));
  });

  it("leaves modified clicks to the browser without requesting a message jump", async () => {
    const router = setup(`${origin}/channels/c1?message=m1`);
    const link = await screen.findByRole("link");
    const jumps: string[] = [];
    const unsubscribe = subscribeMessageJump((id) => jumps.push(id));
    const clicks = observeDefaultPrevented();
    try {
      for (const keys of [
        { ctrlKey: true },
        { metaKey: true },
        { shiftKey: true },
        { altKey: true },
        { button: 1 },
      ]) {
        fireEvent.click(link, { button: 0, ...keys });
        expect(clicks.prevented.pop(), JSON.stringify(keys)).toBe(false);
        expect(router.state.location.href).toBe("/");
        expect(jumps).toEqual([]);
      }
    } finally {
      clicks.stop();
      unsubscribe();
    }
  });

  it("keeps external and non-channel URLs in separate tabs", async () => {
    const urls = [
      "https://example.com/channels/c1?message=m1",
      `https://other.${window.location.host}/channels/c1`,
      `${origin}/settings`,
      `${origin}/api/channels/c1`,
      `${window.location.protocol}//user:pass@${window.location.host}/channels/c1`,
    ];
    setup(urls.join("\n"));
    const links = await screen.findAllByRole("link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual(urls);
    for (const link of links) {
      expect(link).toHaveAttribute("target", "_blank");
      expect(link).toHaveAttribute("rel", "noopener noreferrer");
    }
  });

  it("falls back to an external link outside a router without warning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    render(<MfmContent content={`${origin}/channels/c1?message=m1`} />);
    const link = await screen.findByRole("link");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("href")).toBe(`${origin}/channels/c1?message=m1`);
    expect(warn).not.toHaveBeenCalled();
  });

  it("does not push duplicate history entries when clicking a link to the current message URL", async () => {
    const jumps: string[] = [];
    const unsubscribe = subscribeMessageJump((messageId) => jumps.push(messageId));
    try {
      const root = createRootRoute({ component: Outlet });
      const channel = createRoute({
        getParentRoute: () => root,
        path: "/channels/$channelId",
        validateSearch: (
          search: Record<string, unknown>,
        ): { message?: string; notes?: string } => ({
          message: typeof search.message === "string" ? search.message : undefined,
          notes: typeof search.notes === "string" ? search.notes : undefined,
        }),
        component: () => <MfmContent content={`${origin}/channels/c1?message=m1`} />,
      });
      const history = createMemoryHistory({ initialEntries: ["/channels/c1?message=m1"] });
      const router = createRouter({
        routeTree: root.addChildren([channel]),
        history,
      });
      render(<RouterProvider router={router} />);

      const link = await screen.findByRole("link");
      const lengthBefore = history.length;
      await userEvent.click(link);
      await userEvent.click(link);

      expect(history.length).toBe(lengthBefore);
      expect(jumps).toEqual(["m1", "m1"]);
    } finally {
      unsubscribe();
    }
  });

  it("defers message jump to history state when navigating from a notes view back to a message", async () => {
    const jumps: string[] = [];
    const unsubscribe = subscribeMessageJump((messageId) => jumps.push(messageId));
    try {
      const root = createRootRoute({ component: Outlet });
      const channel = createRoute({
        getParentRoute: () => root,
        path: "/channels/$channelId",
        validateSearch: (
          search: Record<string, unknown>,
        ): { message?: string; notes?: string } => ({
          message: typeof search.message === "string" ? search.message : undefined,
          notes: typeof search.notes === "string" ? search.notes : undefined,
        }),
        component: () => <MfmContent content={`${origin}/channels/c1?message=m1`} />,
      });
      const history = createMemoryHistory({
        initialEntries: ["/channels/c1?message=m1&notes=active"],
      });
      const router = createRouter({
        routeTree: root.addChildren([channel]),
        history,
      });
      render(<RouterProvider router={router} />);

      const link = await screen.findByRole("link");
      await userEvent.click(link);

      await waitFor(() => expect(router.state.location.href).toBe("/channels/c1?message=m1"));
      expect(jumps).toEqual([]);
      expect(router.state.location.state.zooMessageJump?.messageId).toBe("m1");
      expect(typeof router.state.location.state.zooMessageJump?.nonce).toBe("number");
    } finally {
      unsubscribe();
    }
  });

  it("does not advance jump nonce during renders on a notes view", async () => {
    let bumpRender!: () => void;
    const root = createRootRoute({ component: Outlet });
    const channel = createRoute({
      getParentRoute: () => root,
      path: "/channels/$channelId",
      validateSearch: (search: Record<string, unknown>): { message?: string; notes?: string } => ({
        message: typeof search.message === "string" ? search.message : undefined,
        notes: typeof search.notes === "string" ? search.notes : undefined,
      }),
      component: function Page() {
        const [, setTick] = useState(0);
        bumpRender = () => setTick((n) => n + 1);
        return <MfmContent content={`${origin}/channels/c1?message=m1`} />;
      },
    });
    const history = createMemoryHistory({
      initialEntries: ["/channels/c1?message=m1&notes=active"],
    });
    const router = createRouter({
      routeTree: root.addChildren([channel]),
      history,
    });
    render(<RouterProvider router={router} />);

    const link1 = await screen.findByRole("link");
    await userEvent.click(link1);
    await waitFor(() => expect(router.state.location.href).toBe("/channels/c1?message=m1"));
    const firstNonce = router.state.location.state.zooMessageJump?.nonce;
    expect(typeof firstNonce).toBe("number");

    // Navigate back to notes and trigger several re-renders before clicking again
    await router.navigate({
      to: "/channels/$channelId",
      params: { channelId: "c1" },
      search: { message: "m1", notes: "active" },
    });
    const link2 = await screen.findByRole("link");
    act(() => {
      bumpRender();
      bumpRender();
      bumpRender();
    });
    await userEvent.click(link2);
    await waitFor(() => expect(router.state.location.href).toBe("/channels/c1?message=m1"));
    const secondNonce = router.state.location.state.zooMessageJump?.nonce;
    expect(secondNonce).toBe((firstNonce ?? 0) + 1);
  });

  it("preserves notes and note query params in-app without triggering message jump", async () => {
    const jumps: string[] = [];
    const unsubscribe = subscribeMessageJump((messageId) => jumps.push(messageId));
    try {
      const root = createRootRoute({ component: Outlet });
      const home = createRoute({
        getParentRoute: () => root,
        path: "/",
        component: () => (
          <MfmContent content={`確認 ${origin}/channels/c1?notes=active&note=n42`} />
        ),
      });
      const channel = createRoute({
        getParentRoute: () => root,
        path: "/channels/$channelId",
        validateSearch: (
          search: Record<string, unknown>,
        ): { message?: string; thread?: string; notes?: string; note?: string } => ({
          message: typeof search.message === "string" ? search.message : undefined,
          thread: typeof search.thread === "string" ? search.thread : undefined,
          notes: search.notes === "active" || search.notes === "deleted" ? search.notes : undefined,
          note:
            (search.notes === "active" || search.notes === "deleted") &&
            typeof search.note === "string" &&
            search.note.length > 0
              ? search.note
              : undefined,
        }),
        component: function Channel() {
          const location = useRouterState({ select: (state) => state.location });
          const search = location.search as { notes?: string; note?: string };
          return (
            <output aria-label="NoteTarget">{`${search.notes ?? ""}|${search.note ?? ""}`}</output>
          );
        },
      });
      const router = createRouter({
        routeTree: root.addChildren([home, channel]),
        history: createMemoryHistory({ initialEntries: ["/"] }),
      });
      render(<RouterProvider router={router} />);

      const link = await screen.findByRole("link");
      expect(link.getAttribute("target")).toBeNull();
      expect(link.getAttribute("href")).toBe("/channels/c1?notes=active&note=n42");

      await userEvent.click(link);
      await waitFor(() =>
        expect(screen.getByLabelText("NoteTarget").textContent).toBe("active|n42"),
      );
      expect(jumps).toEqual([]);
    } finally {
      unsubscribe();
    }
  });
});
