import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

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

/**
 * The current time, moved to `clock()` when the nearest future expiry passes. A new `base`
 * replaces it, even when earlier (a wall clock corrected backwards on wake-up), and re-arms the
 * timer for the expiries still ahead of it.
 */
export function useExpiryClock(
  expiries: readonly (number | null)[],
  base?: number,
  clock: () => number = Date.now,
) {
  const [state, setState] = useState(() => ({ base, now: base ?? clock() }));
  let now = state.now;
  if (base !== undefined && base !== state.base) {
    now = base;
    setState({ base, now });
  }
  const next = expiries.reduce<number | null>(
    (soonest, at) => (at !== null && at > now && (soonest === null || at < soonest) ? at : soonest),
    null,
  );
  useEffect(() => {
    if (next === null) return;
    // setTimeout overflows above 2^31-1 ms. Waking early moves `now`, which re-arms the timer.
    const timer = window.setTimeout(
      () => setState((current) => ({ ...current, now: clock() })),
      Math.min(next - clock() + 50, 2_000_000_000),
    );
    return () => window.clearTimeout(timer);
  }, [next, now, clock]);
  return now;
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
