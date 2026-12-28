import { createContext, useContext, type ReactNode } from "react";

/** Status columns replicated in the users Shape. */
export type StatusRow = {
  status_text?: string | null;
  status_emoji?: string | null;
  status_expires_at?: string | null;
};

/** Parse an Electric (`2026-12-27 03:15:00+00`) or RFC3339 timestamp. */
export function parseInstant(value: string | null | undefined): number | null {
  if (!value) return null;
  let text = value.trim().replace(" ", "T");
  if (/[+-]\d{2}$/.test(text)) text += ":00";
  else if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(text)) text += "Z";
  const at = Date.parse(text);
  return Number.isNaN(at) ? null : at;
}

/** The status a reader should see now: expired statuses are empty. */
export function liveStatus(row: StatusRow, now: number) {
  const expiresAt = parseInstant(row.status_expires_at);
  if (expiresAt !== null && expiresAt <= now) return { emoji: "", text: "", expiresAt: null };
  return { emoji: row.status_emoji ?? "", text: row.status_text ?? "", expiresAt };
}

// The shell can supply a shared status view. No provider means no status data.
export const StatusContext = createContext<{
  account: ReactNode;
  settings: ReactNode;
  /** `channelId` is a channel shared with the user; guests need one to see presence. */
  badge: (userId: string, channelId?: string) => ReactNode;
  /** `row` covers users outside the shared roster, such as the full member list. */
  emoji: (userId: string, row?: StatusRow) => ReactNode;
  profile: (userId: string) => ReactNode;
} | null>(null);

export function useStatusView() {
  return useContext(StatusContext);
}
