import "../../../styles.css";
import { render, screen, waitFor } from "@testing-library/react";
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
import { describe, expect, it } from "vite-plus/test";
import { LocaleProvider } from "../../i18n/LocaleProvider";
import { UndecryptableMessage } from "./MessageRow";

function Location() {
  const location = useRouterState({ select: (state) => state.location });
  return (
    <output data-testid="location">{`${location.pathname}?tab=${(location.search as { tab?: string }).tab}`}</output>
  );
}

describe("復号できないメッセージの鍵の解錠リンク", () => {
  it.each(["locked", "keyMissing"] as const)(
    "%s では暗号化の設定へ同じタブで移る",
    async (reason) => {
      const root = createRootRoute({ component: Outlet });
      const home = createRoute({
        getParentRoute: () => root,
        path: "/",
        component: () => (
          <LocaleProvider>
            <UndecryptableMessage reason={reason} />
          </LocaleProvider>
        ),
      });
      const settings = createRoute({
        getParentRoute: () => root,
        path: "/settings",
        validateSearch: (search: Record<string, unknown>) => ({
          tab: typeof search.tab === "string" ? search.tab : undefined,
        }),
        component: Location,
      });
      const router = createRouter({
        routeTree: root.addChildren([home, settings]),
        history: createMemoryHistory({ initialEntries: ["/"] }),
      });
      render(<RouterProvider router={router} />);
      await userEvent.click(await screen.findByRole("link", { name: "暗号化の設定を開く" }));
      await waitFor(() =>
        expect(screen.getByTestId("location")).toHaveTextContent("/settings?tab=encryption"),
      );
    },
  );

  it("ルーターの外でも通常のリンクとして出す", () => {
    render(
      <LocaleProvider>
        <UndecryptableMessage reason="locked" />
      </LocaleProvider>,
    );
    expect(screen.getByRole("link", { name: "暗号化の設定を開く" })).toHaveAttribute(
      "href",
      "/settings?tab=encryption",
    );
  });

  it.each(["invalid", "failed", "staleEpoch", "unencrypted"] as const)(
    "%s ではリンクを出さない",
    (reason) => {
      render(
        <LocaleProvider>
          <UndecryptableMessage reason={reason} />
        </LocaleProvider>,
      );
      expect(screen.queryByRole("link")).not.toBeInTheDocument();
    },
  );
});
