import { createContext, useContext, type ReactNode } from "react";

// The shell can supply a shared status view. No provider means no status data.
export const StatusContext = createContext<{
  account: ReactNode;
  settings: ReactNode;
  badge: (userId: string) => ReactNode;
  emoji: (userId: string) => ReactNode;
  profile: (userId: string) => ReactNode;
} | null>(null);

export function useStatusView() {
  return useContext(StatusContext);
}
