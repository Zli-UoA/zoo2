import { useRouterState } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { AuthGate } from "./AuthGate";
import { PreviewUserSwitcher } from "./PreviewUserSwitcher";

export function usePublicInfoRoute() {
  return useRouterState({
    select: (state) =>
      state.matches.some(
        ({ routeId }) => routeId === "/privacy.html" || routeId === "/support.html",
      ),
  });
}

export function RouteAccess({ children }: { children: ReactNode }) {
  const path = useRouterState({ select: (state) => state.location.pathname });
  const publicInfo = usePublicInfoRoute();
  return publicInfo || /^\/public\/users\/[^/]+\/?$/.test(path) ? (
    <>{children}</>
  ) : (
    <AuthGate>
      {children}
      <PreviewUserSwitcher />
    </AuthGate>
  );
}
