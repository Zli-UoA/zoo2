import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";

import { useCurrentUser } from "../../hooks/useCurrentUser";
import { useUsers, useUsersNetworkSynced } from "../../hooks/useRealtime";
import { ApiError, createConfiguredApiClient } from "../../lib/api/client";
import { apiPath } from "../../lib/api/path";
import { ownProfileUrl } from "../../lib/oidc/accountUrl";
import { useCollections } from "../../lib/electric/collections-context";
import { liveStatus, parseInstant, useExpiryClock, type StatusRow } from "./status-context";
import { StatusConflictError, UserStatusProvider, type StatusMember } from "./UserStatus";

/** The own profile from the API. `profile_rev` grows with every saved own-profile change. */
type OwnProfile = StatusRow & { id: string; profile_rev?: number };

/** The revision of a Shape row (int8 arrives as a string) or an API answer. */
function revision(row: { profile_rev?: number | string | null } | null | undefined) {
  const rev = Number(row?.profile_rev ?? 0);
  return Number.isFinite(rev) ? rev : 0;
}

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
  const usersSynced = useUsersNetworkSynced();
  const rows = usersQuery.data;
  // The newest own profile the API answered (a save, or the current one with a conflict). It
  // bridges the gap until the Shape delivers that revision. Keeping only the newest is enough:
  // a row with a revision at or above it settles it and every earlier save.
  const [known, setKnown] = useState<OwnProfile | null>(null);
  const learn = (profile: OwnProfile) =>
    setKnown((prev) => (prev && revision(prev) > revision(profile) ? prev : profile));
  const [fallback, setFallback] = useState<OwnProfile | null>(null);
  const [fallbackFailed, setFallbackFailed] = useState(false);
  const [fallbackAttempt, setFallbackAttempt] = useState(0);
  const selfRow = rows?.find((row) => row.id === currentUserId);
  // useLiveQuery returns [] before the first sync, and saved rows make it ready before the network
  // answers. Only the first network sync proves the own row current (or absent): editing from a
  // cached row saved before another device's change would end in a needless conflict.
  const loaded = usersQuery.isReady && usersSynced;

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
    setKnown(null);
    setFallback(null);
    setFallbackFailed(false);
  }, [currentUserId]);

  // The newest revision wins; values are never compared. On a tie the Shape row wins, since the
  // expiry cleanup changes it without a new revision.
  const ownSource = [
    selfRow,
    fallback?.id === currentUserId ? fallback : undefined,
    known?.id === currentUserId ? known : undefined,
  ].reduce<(StatusRow & { profile_rev?: number | string | null }) | undefined>(
    (best, candidate) =>
      candidate && (!best || revision(candidate) > revision(best)) ? candidate : best,
    undefined,
  );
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
    ...(row.id === currentUserId && { rev: revision(ownSource) }),
  }));

  // Editing from an unknown or cached value would save over newer fields (or end in a conflict).
  const selfLoad: { state: "loading" | "failed"; retry: () => void } | undefined =
    ownSource && loaded
      ? undefined
      : {
          state: loaded && fallbackFailed ? "failed" : "loading",
          retry: () => {
            setFallbackFailed(false);
            setFallbackAttempt((attempt) => attempt + 1);
          },
        };

  const loadProfile = useCallback(
    (userId: string, signal: AbortSignal) =>
      client.get<StatusRow>(apiPath`/api/users/${userId}/profile`, { signal }),
    [client],
  );

  if (!currentUserId) return children;
  return (
    <UserStatusProvider
      members={members}
      selfId={currentUserId}
      now={now}
      selfLoad={selfLoad}
      profileUrl={ownProfileUrl(config.oidc)}
      loadProfile={loadProfile}
      rosterSynced={loaded}
      onSave={async (next) => {
        // A stalled answer must not block editing: give up, show the error and keep the input.
        // Aborting also drops a late answer, so it cannot bring back an older value.
        const controller = new AbortController();
        const timer = window.setTimeout(() => controller.abort(), SAVE_TIMEOUT_MS);
        // `base_rev` is the revision the editor opened with. If a save we gave up on (or another
        // tab) landed meanwhile, the server answers 409 instead of overwriting it.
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
              base_rev: next.rev ?? 0,
            },
          })
          .catch((error: unknown) => {
            const current = conflictProfile(error);
            if (!current) throw error;
            learn(current);
            throw new StatusConflictError(revision(current), {
              emoji: current.status_emoji ?? "",
              text: current.status_text ?? "",
              expiresAt: parseInstant(current.status_expires_at),
            });
          })
          .finally(() => window.clearTimeout(timer));
        learn(profile);
      }}
    >
      {children}
    </UserStatusProvider>
  );
}

/** The current own profile sent with a 409 `profile_conflict`. */
function conflictProfile(error: unknown): OwnProfile | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  const body = error.body as { error?: unknown; profile?: OwnProfile } | null;
  return body?.error === "profile_conflict" && body.profile ? body.profile : null;
}
