import { act, render, screen, waitFor } from "@testing-library/react";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  notifyAuthSessionEnded,
  notifyAuthSessionLogoutBlocked,
  notifyAuthSessionReauthorizationStarted,
} from "../../../lib/auth";
import { useNotesNavigationGuard } from "./useNotesNavigationGuard";

function GuardHarness({
  canRead,
  saving,
  dirty,
  onReady,
}: {
  canRead: boolean;
  saving: boolean;
  dirty: boolean;
  onReady?: (api: ReturnType<typeof useNotesNavigationGuard>) => void;
}) {
  const guard = useNotesNavigationGuard({ canRead, saving, dirty });
  onReady?.(guard);
  return (
    <div>
      <span data-testid="confirm">{guard.showConfirmDialog ? "open" : "closed"}</span>
      <button type="button" onClick={guard.proceed}>
        proceed
      </button>
      <button type="button" onClick={guard.reset}>
        reset
      </button>
    </div>
  );
}

function mountWithRouter(initialProps: { canRead: boolean; saving: boolean; dirty: boolean }) {
  let latestGuard: ReturnType<typeof useNotesNavigationGuard> | null = null;
  let currentProps = initialProps;
  const root = createRootRoute({ component: () => <Outlet /> });
  const aRoute = createRoute({
    getParentRoute: () => root,
    path: "/home",
    component: () => (
      <GuardHarness
        {...currentProps}
        onReady={(g) => {
          latestGuard = g;
        }}
      />
    ),
  });
  const bRoute = createRoute({
    getParentRoute: () => root,
    path: "/settings",
    component: () => <div data-testid="page-b">Page B</div>,
  });
  const routeTree = root.addChildren([aRoute, bRoute]);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/home"] }),
  });
  const view = render(<RouterProvider router={router} />);
  return {
    router,
    view,
    getGuard: () => latestGuard!,
    updateProps: (next: { canRead: boolean; saving: boolean; dirty: boolean }) => {
      currentProps = next;
      view.rerender(<RouterProvider router={router} />);
    },
  };
}

afterEach(() => {
  notifyAuthSessionReauthorizationStarted();
});

describe("useNotesNavigationGuard hook integration", () => {
  it("shows confirm dialog on dirty navigation, supports reset/proceed, and bypasses via runInternalNavigation", async () => {
    const { router, view, getGuard } = mountWithRouter({
      canRead: true,
      saving: false,
      dirty: true,
    });
    await waitFor(() => expect(screen.getByTestId("confirm").textContent).toBe("closed"));

    // Navigating away while dirty opens confirm dialog
    void router.navigate({ to: "/settings" });
    await waitFor(() => expect(screen.getByTestId("confirm").textContent).toBe("open"));

    // Reset keeps user on /home
    screen.getByRole("button", { name: "reset" }).click();
    await waitFor(() => expect(screen.getByTestId("confirm").textContent).toBe("closed"));
    expect(router.state.location.pathname).toBe("/home");

    // Second attempt: proceed allows navigation to /settings
    const nav2 = router.navigate({ to: "/settings" });
    await waitFor(() => expect(screen.getByTestId("confirm").textContent).toBe("open"));
    screen.getByRole("button", { name: "proceed" }).click();
    await nav2;
    await waitFor(() => expect(screen.getByTestId("page-b")).toBeTruthy());

    // Return to /home and verify runInternalNavigation bypasses dirty guard
    await router.navigate({ to: "/home" });
    await waitFor(() => expect(screen.getByTestId("confirm")).toBeTruthy());
    await getGuard().runInternalNavigation(() => router.navigate({ to: "/settings" }));
    await waitFor(() => expect(screen.getByTestId("page-b")).toBeTruthy());
    view.unmount();
  });

  it("silently blocks navigation while saving and auto-proceeds when auth session ends", async () => {
    const { router, view } = mountWithRouter({
      canRead: true,
      saving: true,
      dirty: true,
    });
    await waitFor(() => expect(screen.getByTestId("confirm").textContent).toBe("closed"));

    // Saving silently resets blocked navigation without opening confirm dialog
    void router.navigate({ to: "/settings" });
    await new Promise((r) => setTimeout(r, 50));
    expect(router.state.location.pathname).toBe("/home");
    expect(screen.getByTestId("confirm").textContent).toBe("closed");

    // Non-terminal auth events do not disable guard
    act(() => {
      notifyAuthSessionLogoutBlocked();
    });
    void router.navigate({ to: "/settings" });
    await new Promise((r) => setTimeout(r, 50));
    expect(router.state.location.pathname).toBe("/home");

    // Terminal auth end (logout) lets navigation proceed immediately
    act(() => {
      notifyAuthSessionEnded("logout");
    });
    await router.navigate({ to: "/settings" });
    await waitFor(() => expect(screen.getByTestId("page-b")).toBeTruthy());
    view.unmount();
  });
});
