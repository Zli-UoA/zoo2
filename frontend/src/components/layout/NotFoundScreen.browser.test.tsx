import { render, screen } from "@testing-library/react";
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { describe, expect, it } from "vite-plus/test";

import { LocaleProvider } from "../i18n/LocaleProvider";
import { routeTree } from "../../routeTree.gen";
import { NotFoundScreen } from "./NotFoundScreen";

it("renders the English 404 inside the shell and links back to channels", async () => {
  localStorage.setItem("zoo-locale", "en");
  const root = createRootRoute({
    component: () => (
      <div data-testid="app-shell">
        <Outlet />
      </div>
    ),
  });
  const splat = createRoute({ getParentRoute: () => root, path: "$", component: NotFoundScreen });
  const index = createRoute({
    getParentRoute: () => root,
    path: "/",
    component: () => <p>home</p>,
  });
  const router = createRouter({
    routeTree: root.addChildren([splat, index]),
    history: createMemoryHistory({ initialEntries: ["/missing"] }),
  });
  render(
    <LocaleProvider>
      <RouterProvider router={router} />
    </LocaleProvider>,
  );
  expect(await screen.findByRole("heading", { level: 1, name: "Page not found" })).toBeVisible();
  const back = screen.getByRole("link", { name: "Back to channels" });
  expect(back).toBeVisible();
  expect(back).toHaveAttribute("href", "/");
  expect(back.closest("[data-testid='app-shell']")).not.toBeNull();
  expect(screen.queryByText("Not Found")).toBeNull();
});

describe("route tree", () => {
  it("registers the catch-all under the shell layout", () => {
    type RouteNode = { options?: { path?: string }; children?: RouteNode[] };
    const shell = (routeTree as RouteNode).children?.find(
      (route) => route.options?.path === undefined,
    );
    expect(shell?.children?.some((route) => route.options?.path === "/$")).toBe(true);
  });
});
