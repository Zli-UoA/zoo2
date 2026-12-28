import { useEffect, useMemo, useState, type ReactNode } from "react";

import { useCurrentUser } from "../../hooks/useCurrentUser";
import { useUsers } from "../../hooks/useRealtime";
import { createConfiguredApiClient } from "../../lib/api/client";
import { useCollections } from "../../lib/electric/collections-context";
import { liveStatus, parseInstant, type StatusRow } from "./status-context";
import { UserStatusProvider, type StatusMember } from "./UserStatus";

type OwnProfile = StatusRow & { id: string };

/** Re-render when the nearest status expires and when the page becomes visible again. */
function useStatusClock(expiries: (number | null)[]) {
  const [now, setNow] = useState(() => Date.now());
  const next = expiries.reduce<number | null>(
    (soonest, at) => (at !== null && at > now && (soonest === null || at < soonest) ? at : soonest),
    null,
  );
  useEffect(() => {
    if (next === null) return;
    // setTimeout overflows above 2^31-1 ms. A later wake-up simply re-arms.
    const timer = window.setTimeout(
      () => setNow(Date.now()),
      Math.min(next - Date.now() + 50, 2_000_000_000),
    );
    return () => window.clearTimeout(timer);
  }, [next]);
  useEffect(() => {
    const wake = () => {
      if (!document.hidden) setNow(Date.now());
    };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("pageshow", wake);
    return () => {
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("pageshow", wake);
    };
  }, []);
  return now;
}

/**
 * Supplies status display and editing from the shared users Shape. Saving goes through the
 * existing PATCH /api/users/me/profile; nothing is fetched per user.
 */
export function LiveUserStatus({ children }: { children: ReactNode }) {
  const { config } = useCollections();
  const client = useMemo(() => createConfiguredApiClient(config), [config]);
  const { currentUserId, me } = useCurrentUser();
  const usersQuery = useUsers();
  const rows = usersQuery.data;
  // The saved profile bridges the gap until the Shape delivers a newer row.
  const [saved, setSaved] = useState<{ profile: OwnProfile; before?: StatusRow } | null>(null);
  const [fallback, setFallback] = useState<OwnProfile | null>(null);
  const selfRow = rows?.find((row) => row.id === currentUserId);
  // useLiveQuery returns [] before the first sync; only a synced roster proves absence.
  const loaded = usersQuery.isReady;

  // Guests and users without channels are absent from the shared Shape.
  useEffect(() => {
    if (!currentUserId || !loaded || selfRow) return;
    const controller = new AbortController();
    void client
      .get<OwnProfile>("/api/users/me/profile", { signal: controller.signal })
      .then((profile) => {
        if (!controller.signal.aborted && profile.id === currentUserId) setFallback(profile);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [client, currentUserId, loaded, selfRow]);

  // Switching accounts must not show the previous account's saved status.
  useEffect(() => {
    setSaved(null);
    setFallback(null);
  }, [currentUserId]);

  // Any change of the own row after saving (ours, another tab's or cleanup) supersedes it.
  useEffect(() => {
    if (saved && selfRow && !sameStatus(saved.before ?? {}, selfRow)) setSaved(null);
  }, [saved, selfRow]);
  const ownSource =
    saved && saved.profile.id === currentUserId
      ? saved.profile
      : (selfRow ?? (fallback?.id === currentUserId ? fallback : undefined));
  const sources = useMemo(() => {
    const list: (StatusRow & {
      id: string;
      user_name?: string;
      display_name?: string;
      avatar_url?: string | null;
    })[] = (rows ?? []).filter((row) => row.id !== currentUserId);
    if (currentUserId) {
      list.push({
        ...ownSource,
        id: currentUserId,
        user_name: selfRow?.user_name ?? me?.user_name ?? "",
        display_name: selfRow?.display_name ?? me?.display_name ?? "",
        avatar_url: selfRow?.avatar_url,
      });
    }
    return list;
  }, [rows, currentUserId, ownSource, selfRow, me]);
  const now = useStatusClock(sources.map((row) => parseInstant(row.status_expires_at)));
  const members: StatusMember[] = sources.map((row) => ({
    id: row.id,
    name: row.display_name || row.user_name || row.id,
    handle: row.user_name ?? "",
    avatarUrl: row.avatar_url,
    ...liveStatus(row, now),
  }));

  if (!currentUserId) return children;
  return (
    <UserStatusProvider
      members={members}
      selfId={currentUserId}
      now={now}
      onSave={async (next) => {
        // The profile API answers with the saved profile, not the { data, txid } envelope.
        const profile = await client.request<OwnProfile>("/api/users/me/profile", {
          method: "PATCH",
          body: {
            status_text: next.text,
            status_emoji: next.emoji,
            status_expires_at:
              next.expiresAt === null ? null : new Date(next.expiresAt).toISOString(),
          },
        });
        setSaved({ profile, before: selfRow && pickStatus(selfRow) });
      }}
    >
      {children}
    </UserStatusProvider>
  );
}

function pickStatus(row: StatusRow): StatusRow {
  return {
    status_text: row.status_text,
    status_emoji: row.status_emoji,
    status_expires_at: row.status_expires_at,
  };
}

function sameStatus(a: StatusRow, b: StatusRow | undefined) {
  return (
    !!b &&
    (a.status_text ?? "") === (b.status_text ?? "") &&
    (a.status_emoji ?? "") === (b.status_emoji ?? "") &&
    parseInstant(a.status_expires_at) === parseInstant(b.status_expires_at)
  );
}
