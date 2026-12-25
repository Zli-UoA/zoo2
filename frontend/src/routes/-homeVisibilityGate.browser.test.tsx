import { act, render, screen } from "@testing-library/react";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { afterEach, expect, it } from "vite-plus/test";
import { HOME_VISIBLE_STORAGE_KEY, setHomeVisible } from "../lib/homeVisibility";
import { HomeVisibilityGate } from "./-homeVisibilityGate";

afterEach(() => localStorage.removeItem(HOME_VISIBLE_STORAGE_KEY));

function renderAt(path: string) {
  const root = createRootRoute({ component: Outlet });
  const channels = createRoute({
    getParentRoute: () => root,
    path: "/",
    component: () => <h1>Channels</h1>,
  });
  const homePage = (name: string) => () => (
    <HomeVisibilityGate>
      <h1>{name}</h1>
    </HomeVisibilityGate>
  );
  const router = createRouter({
    routeTree: root.addChildren([
      channels,
      createRoute({ getParentRoute: () => root, path: "/home", component: homePage("Home") }),
      createRoute({
        getParentRoute: () => root,
        path: "/home/posts/$postId",
        component: homePage("Post"),
      }),
      createRoute({
        getParentRoute: () => root,
        path: "/home/users/$actorId",
        component: homePage("User"),
      }),
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  render(<RouterProvider router={router} />);
  return router;
}

it.each(["/home", "/home/posts/post-1", "/home/users/actor-1"])(
  "sends %s back to the channel list while Home is hidden",
  async (path) => {
    setHomeVisible(false);
    const router = renderAt(path);
    expect(await screen.findByRole("heading", { name: "Channels" })).toBeVisible();
    expect(router.state.location.pathname).toBe("/");
  },
);

it("opens Home normally and leaves it when Home is hidden from another screen", async () => {
  const router = renderAt("/home");
  expect(await screen.findByRole("heading", { name: "Home" })).toBeVisible();
  act(() => setHomeVisible(false));
  expect(await screen.findByRole("heading", { name: "Channels" })).toBeVisible();
  expect(router.state.location.pathname).toBe("/");
});
