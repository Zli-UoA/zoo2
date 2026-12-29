import { useEffect, useMemo, useState, type ReactNode } from "react";

import { useCurrentUser } from "../../hooks/useCurrentUser";
import { useUsers } from "../../hooks/useRealtime";
import { createConfiguredApiClient } from "../../lib/api/client";
import { useCollections } from "../../lib/electric/collections-context";
import { liveStatus, parseInstant, useExpiryClock, type StatusRow } from "./status-context";
import { UserStatusProvider, type StatusMember } from "./UserStatus";

type OwnProfile = StatusRow & { id: string };

/** How long a status save may take before the editor gives up and allows another try. */
const SAVE_TIMEOUT_MS = 15_000;

/** Re-render when the nearest status expires and when the page becomes visible again. */
function useStatusClock(expiries: (number | null)[]) {
  const [shown, setShown] = useState(() => Date.now());
  useEffect(() => {
    const wake = () => {
      if (!document.hidden) setShown(Date.now());
    };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("pageshow", wake);
    return () => {
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("pageshow", wake);
    };
  }, []);
  return useExpiryClock(expiries, shown);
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
  // Saved profiles bridge the gap until the Shape delivers them.
  const [saved, setSaved] = useState<Saved | null>(null);
  const [fallback, setFallback] = useState<OwnProfile | null>(null);
  const [fallbackFailed, setFallbackFailed] = useState(false);
  const [fallbackAttempt, setFallbackAttempt] = useState(0);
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
      .catch(() => {
        if (!controller.signal.aborted) setFallbackFailed(true);
      });
    return () => controller.abort();
  }, [client, currentUserId, loaded, selfRow, fallbackAttempt]);

  // Switching accounts must not show the previous account's saved status.
  useEffect(() => {
    setSaved(null);
    setFallback(null);
    setFallbackFailed(false);
  }, [currentUserId]);

  // Our earlier saves arriving keep the later ones; any other change of the own row supersedes them.
  useEffect(() => {
    if (!saved || !selfRow) return;
    const next = settleSaved(saved, selfRow);
    if (next !== saved) setSaved(next);
  }, [saved, selfRow]);
  const ownSource =
    saved && saved.profiles.at(-1)?.id === currentUserId
      ? saved.profiles.at(-1)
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
        avatar_url: selfRow?.avatar_url ?? me?.avatar_url,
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

  // Editing from an unknown value would save empty fields over the real ones.
  const selfLoad: { state: "loading" | "failed"; retry: () => void } | undefined = ownSource
    ? undefined
    : {
        state: loaded && fallbackFailed ? "failed" : "loading",
        retry: () => {
          setFallbackFailed(false);
          setFallbackAttempt((attempt) => attempt + 1);
        },
      };

  if (!currentUserId) return children;
  return (
    <UserStatusProvider
      members={members}
      selfId={currentUserId}
      now={now}
      selfLoad={selfLoad}
      onSave={async (next) => {
        // A stalled answer must not block editing: give up, show the error and keep the input.
        // Aborting also drops a late answer, so it cannot bring back an older value.
        const controller = new AbortController();
        const timer = window.setTimeout(() => controller.abort(), SAVE_TIMEOUT_MS);
        // The profile API answers with the saved profile, not the { data, txid } envelope.
        const profile = await client
          .request<OwnProfile>("/api/users/me/profile", {
            method: "PATCH",
            signal: controller.signal,
            body: {
              status_text: next.text,
              status_emoji: next.emoji,
              status_expires_at:
                next.expiresAt === null ? null : new Date(next.expiresAt).toISOString(),
            },
          })
          .finally(() => window.clearTimeout(timer));
        setSaved((prev) =>
          prev
            ? { ...prev, profiles: [...prev.profiles, profile] }
            : { before: selfRow ? pickStatus(selfRow) : {}, profiles: [profile] },
        );
      }}
    >
      {children}
    </UserStatusProvider>
  );
}

/** Saved profiles not yet in the Shape, in save order, and the own row before the first. */
type Saved = { before: StatusRow; profiles: OwnProfile[] };

/**
 * When the own row reaches one of our saves, drop it and the earlier ones and keep the later
 * ones (saving A→B→C while B arrives keeps C). A row that is neither the row before saving nor
 * one of our saves comes from another tab or device or the cleanup, and drops everything.
 */
function settleSaved(saved: Saved, row: StatusRow): Saved | null {
  let reached = -1;
  saved.profiles.forEach((profile, index) => {
    if (sameStatus(profile, row)) reached = index;
  });
  if (reached < 0) return sameStatus(saved.before, row) ? saved : null;
  const profiles = saved.profiles.slice(reached + 1);
  return profiles.length > 0 ? { before: pickStatus(row), profiles } : null;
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
