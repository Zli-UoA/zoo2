import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { toast } from "sonner";
import { useTranslation } from "react-i18next";

import { useCurrentUser } from "../../hooks/useCurrentUser";
import { useUsers } from "../../hooks/useRealtime";
import { createConfiguredApiClient } from "../../lib/api/client";
import { desktopListen, desktopSetDnd, isDesktopSession } from "../../lib/desktop";
import { useCollections } from "../../lib/electric/collections-context";
import { PresenceHub, type OwnPresence } from "../../lib/presence/presenceHub";
import { liveStatus, parseInstant, useExpiryClock, type StatusRow } from "./status-context";
import { PresenceBadge, UserStatusProvider, type StatusMember } from "./UserStatus";

const HubContext = createContext<PresenceHub | null>(null);
const unknownOwn: OwnPresence = { dndUntil: null };
const noop = () => () => {};

/** How long a status save may take before the editor gives up and allows another try. */
const SAVE_TIMEOUT_MS = 15_000;

/** Re-render when the nearest deadline passes and when the page becomes visible again. */
function useStatusClock(deadlines: (number | null)[]) {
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
  return useExpiryClock(deadlines, shown);
}

/**
 * One hub per signed-in account; switching accounts drops all presence state. Returns the hub
 * only while it belongs to `userId`, also in the render before the effect replaces it.
 */
function usePresenceHub(enabled: boolean, userId: string | null) {
  const { config } = useCollections();
  const client = useMemo(() => createConfiguredApiClient(config), [config]);
  const [hub, setHub] = useState<PresenceHub | null>(null);
  useEffect(() => {
    if (!enabled || !userId) return;
    const next = new PresenceHub(client, userId);
    next.start();
    setHub(next);
    // Desktop: closing the window to the tray counts as closing zoo.
    let unlisten: (() => void) | null = null;
    let cancelled = false;
    void desktopListen<boolean>("zoo://main-window", (visible) =>
      next.setHiddenToTray(!visible),
    ).then((stop) => {
      if (cancelled) stop();
      else unlisten = stop;
    });
    // Desktop: the app suppresses OS notifications from its own copy of the pause, read every
    // 5 minutes; hand it each known value (saved here, in another tab, or read) at once.
    let shownDnd: string | null | undefined;
    const stopDnd = isDesktopSession()
      ? next.subscribe(() => {
          const own = next.getOwn();
          if (!own.dndKnown) return;
          const until = own.dndUntil === null ? null : new Date(own.dndUntil).toISOString();
          if (until === shownDnd) return;
          shownDnd = until;
          desktopSetDnd(userId, until);
        })
      : () => {};
    return () => {
      cancelled = true;
      unlisten?.();
      stopDnd();
      next.stop();
      setHub(null);
    };
  }, [client, enabled, userId]);
  return { client, hub: enabled && userId && hub?.userId === userId ? hub : null };
}

function LivePresenceBadge({ userId, channelId }: { userId: string; channelId?: string }) {
  const hub = useContext(HubContext);
  useEffect(() => hub?.retain(userId, channelId), [hub, userId, channelId]);
  const presence = useSyncExternalStore(hub?.subscribe ?? noop, () => hub?.presenceOf(userId));
  return <PresenceBadge presence={presence} />;
}

/**
 * Supplies status and presence from the shared users Shape and one presence hub. Saving goes
 * through the existing PATCH /api/users/me/profile; nothing is fetched per user.
 */
export function LiveUserStatus({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const { currentUserId, me, isRestored } = useCurrentUser();
  // Restored offline data shows statuses and the own menu without presence.
  const { client, hub } = usePresenceHub(!isRestored, currentUserId);
  const own = useSyncExternalStore(hub?.subscribe ?? noop, () => hub?.getOwn() ?? unknownOwn);
  const usersQuery = useUsers();
  const rows = usersQuery.data;
  // useLiveQuery returns [] before the first sync; only a synced roster proves absence.
  const loaded = usersQuery.isReady;
  // Saved profiles bridge the gap until the Shape delivers them.
  const [saved, setSaved] = useState<Saved | null>(null);
  const selfRow = rows?.find((row) => row.id === currentUserId);

  // Switching accounts must not show the previous account's saved status.
  useEffect(() => setSaved(null), [currentUserId]);
  // Our earlier saves arriving keep the later ones; any other change of the own row supersedes them.
  useEffect(() => {
    if (!saved || !selfRow) return;
    const next = settleSaved(saved, selfRow);
    if (next !== saved) setSaved(next);
  }, [saved, selfRow]);

  // Guests and users without channels are absent from the shared Shape. The hub's own profile
  // covers them without another request; it follows our saves, other tabs and each read, so
  // pending saves would only hide a newer change made elsewhere.
  const pending = saved?.owner === currentUserId ? saved.profiles.at(-1) : undefined;
  const ownSource = selfRow ? (pending ?? selfRow) : hub ? own.status : pending;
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
  const now = useStatusClock([
    ...sources.map((row) => parseInstant(row.status_expires_at)),
    own.dndUntil,
  ]);
  const members: StatusMember[] = sources.map((row) => ({
    id: row.id,
    name: row.display_name || row.user_name || row.id,
    handle: row.user_name ?? "",
    avatarUrl: row.avatar_url,
    presence: row.id === currentUserId ? own.presence : undefined,
    ...liveStatus(row, now),
  }));

  // Editing from an unknown value would save empty fields over the real ones. Without an own
  // row the value comes from the hub's one read of the own profile.
  const selfLoad: { state: "loading" | "failed"; retry: () => void } | undefined = ownSource
    ? undefined
    : {
        state: loaded && (!hub || own.profileFailed) ? "failed" : "loading",
        retry: () => void hub?.loadOwn(),
      };

  if (!currentUserId) return children;
  const failed = () => toast.error(t("userStatus.saveFailed"));
  // Presence needs the hub of this account; statuses do not.
  const presence = hub && {
    renderBadge: (userId: string, channelId?: string) => (
      <LivePresenceBadge userId={userId} channelId={channelId} />
    ),
    onManualAway: (away: boolean) =>
      void hub.setManualAway(away).then((reported) => {
        // Auto is saved; only the immediate report of activity failed.
        if (!reported) toast.warning(t("userStatus.presenceFailed"));
      }, failed),
    manualAway: own.override === "away",
    pausedUntil: own.dndUntil,
    onPause: (until: number | null) => void hub.pauseNotifications(until).catch(failed),
  };
  return (
    <HubContext.Provider value={hub}>
      <UserStatusProvider
        members={members}
        selfId={currentUserId}
        now={now}
        {...presence}
        selfLoad={selfLoad}
        onSave={async (next) => {
          const profile = {
            status_text: next.text,
            status_emoji: next.emoji,
            status_expires_at:
              next.expiresAt === null ? null : new Date(next.expiresAt).toISOString(),
          };
          // A stalled answer must not block editing: give up, show the error and keep the input.
          // Aborting also drops a late answer, so it cannot bring back an older value.
          const controller = new AbortController();
          const timer = window.setTimeout(() => controller.abort(), SAVE_TIMEOUT_MS);
          try {
            if (hub) await hub.patchOwn(profile, controller.signal);
            else
              await client.request("/api/users/me/profile", {
                method: "PATCH",
                body: profile,
                signal: controller.signal,
              });
          } finally {
            window.clearTimeout(timer);
          }
          // Without an own row the hub already holds the saved profile.
          if (hub && !selfRow) return;
          setSaved((prev) =>
            prev?.owner === currentUserId
              ? { ...prev, profiles: [...prev.profiles, profile] }
              : {
                  owner: currentUserId,
                  before: selfRow ? pickStatus(selfRow) : {},
                  profiles: [profile],
                },
          );
        }}
      >
        {children}
      </UserStatusProvider>
    </HubContext.Provider>
  );
}

/**
 * Saved profiles not yet in the Shape, in save order, the own row before the first, and the
 * account they belong to.
 */
type Saved = { owner: string; before: StatusRow; profiles: StatusRow[] };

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
  return profiles.length > 0 ? { ...saved, before: pickStatus(row), profiles } : null;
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
