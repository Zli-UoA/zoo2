import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { toast } from "sonner";
import { useTranslation } from "react-i18next";

import { useCurrentUser } from "../../hooks/useCurrentUser";
import { useUsers, useUsersNetworkSynced } from "../../hooks/useRealtime";
import { createConfiguredApiClient } from "../../lib/api/client";
import { apiPath } from "../../lib/api/path";
import { ownProfileUrl } from "../../lib/oidc/accountUrl";
import {
  desktopListen,
  desktopHoldNotifications,
  desktopMainWindowVisible,
  desktopSetDnd,
  isDesktopSession,
} from "../../lib/desktop";
import { useCollections } from "../../lib/electric/collections-context";
import {
  conflictProfile,
  PresenceHub,
  ProfileConflictError,
  type OwnPresence,
  type OwnProfile,
} from "../../lib/presence/presenceHub";
import { readDeviceZone, syncDeviceZone, writeDetected } from "../../lib/presence/deviceZone";
import { ApiError } from "../../lib/api/client";
import { liveStatus, parseInstant, useExpiryClock, type StatusRow } from "./status-context";
import {
  PresenceBadge,
  StatusConflictError,
  UserStatusProvider,
  type ProfileRow,
  type StatusMember,
  type ZoneSetting,
} from "./UserStatus";

/** The revision of a Shape row (int8 arrives as a string) or an API answer. */
function revision(row: { profile_rev?: number | string | null } | null | undefined) {
  const rev = Number(row?.profile_rev ?? 0);
  return Number.isFinite(rev) ? rev : 0;
}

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
    setHub(next);
    // Desktop: closing the window to the tray counts as closing zoo. The event comes only when
    // the window changes, so a page loaded behind the tray (signing in from the tray) reads the
    // current state before the first heartbeat. It is read only once the listener is in place,
    // so a change in between is not missed; an event that arrives before the answer wins.
    let unlisten: (() => void) | null = null;
    let cancelled = false;
    let heard = false;
    const listening = desktopListen<boolean>("zoo://main-window", (visible) => {
      heard = true;
      next.setHiddenToTray(!visible);
    }).then(
      (stop) => {
        if (cancelled) stop();
        else unlisten = stop;
      },
      () => {},
    );
    if (isDesktopSession()) {
      void listening
        .then(() => desktopMainWindowVisible())
        .then((visible) => {
          if (cancelled) return;
          if (!heard && !visible) next.setHiddenToTray(true);
          next.start();
        });
    } else {
      next.start();
    }
    // Desktop: the app suppresses OS notifications from its own copy of the pause, read every
    // 5 minutes; hand it each known value (saved here, in another tab, or read) at once. A newer
    // revision with the same deadline is handed over too, so the app does not keep an older one.
    let shownDnd: string | undefined;
    const stopDnd = isDesktopSession()
      ? next.subscribe(() => {
          const own = next.getOwn();
          if (!own.dndKnown) {
            // The pause is not known yet (the first read failed), but after going offline the app
            // still holds new notifications until this connection confirms the settings. Its own
            // deadline and revision stay; the first read then sends them with the release.
            if (own.reconnectUnconfirmed !== true || shownDnd === "hold") return;
            shownDnd = "hold";
            desktopHoldNotifications(userId);
            return;
          }
          const until = own.dndUntil === null ? null : new Date(own.dndUntil).toISOString();
          const settling = own.dndSettling === true;
          const unconfirmed = own.reconnectUnconfirmed === true;
          const shown = JSON.stringify([until, own.rev ?? null, settling, unconfirmed]);
          if (shown === shownDnd) return;
          shownDnd = shown;
          desktopSetDnd(userId, until, own.rev, settling, unconfirmed);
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

/** One observer for every lamp: whether each avatar is on screen (clipped by scrolling panes). */
const onScreen = new WeakMap<Element, (shown: boolean) => void>();
let screenObserver: IntersectionObserver | null = null;
function watchOnScreen(element: Element, report: (shown: boolean) => void) {
  // Without the observer every lamp counts as on screen, as before.
  if (typeof IntersectionObserver === "undefined") {
    report(true);
    return () => {};
  }
  screenObserver ??= new IntersectionObserver((entries) => {
    for (const entry of entries) onScreen.get(entry.target)?.(entry.isIntersecting);
  });
  const observer = screenObserver;
  onScreen.set(element, report);
  observer.observe(element);
  return () => {
    observer.unobserve(element);
    onScreen.delete(element);
  };
}

function LivePresenceBadge({ userId, channelId }: { userId: string; channelId?: string }) {
  const hub = useContext(HubContext);
  // The lamp itself is absent while unknown: the hidden marker finds its avatar to observe.
  const marker = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!hub) return;
    const hold = hub.retain(userId, channelId);
    const avatar = marker.current?.parentElement;
    const unwatch = avatar ? watchOnScreen(avatar, hold.visible) : () => {};
    return () => {
      unwatch();
      hold();
    };
  }, [hub, userId, channelId]);
  const presence = useSyncExternalStore(hub?.subscribe ?? noop, () => hub?.presenceOf(userId));
  return (
    <>
      <span ref={marker} hidden />
      <PresenceBadge presence={presence} />
    </>
  );
}

/**
 * Supplies status and presence from the shared users Shape and one presence hub. Saving goes
 * through the existing PATCH /api/users/me/profile; nothing is fetched per user.
 */
export function LiveUserStatus({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const { currentUserId, me, isRestored } = useCurrentUser();
  // Restored offline data shows statuses and the own menu without presence.
  const { config } = useCollections();
  const { client, hub } = usePresenceHub(!isRestored, currentUserId);
  const own = useSyncExternalStore(hub?.subscribe ?? noop, () => hub?.getOwn() ?? unknownOwn);
  const usersQuery = useUsers();
  const usersSynced = useUsersNetworkSynced();
  const rows = usersQuery.data;
  // useLiveQuery returns [] before the first sync, and saved rows make it ready before the network
  // answers. Only the first network sync proves the own row current (or absent): editing from a
  // cached row saved before another device's change would end in a needless conflict.
  const loaded = usersQuery.isReady && usersSynced;
  // The newest own profile the API answered to a status save here (or the current one with a
  // conflict). It bridges the gap until the Shape delivers that revision. Keeping only the
  // newest is enough: a row with a revision at or above it settles it and every earlier save.
  const [known, setKnown] = useState<(OwnProfile & { owner: string }) | null>(null);
  const learn = (profile: OwnProfile) =>
    setKnown((prev) =>
      prev?.owner === currentUserId && revision(prev) > revision(profile)
        ? prev
        : { ...profile, owner: currentUserId! },
    );
  const selfRow = rows?.find((row) => row.id === currentUserId);

  // Switching accounts must not show the previous account's saved status.
  useEffect(() => setKnown(null), [currentUserId]);
  // A newer own revision in the Shape (saved on another device) may have changed the private
  // settings the Shape does not carry; the hub reads them once.
  const shapeRev = selfRow ? revision(selfRow) : undefined;
  useEffect(() => {
    // Also when the row is gone (the last channel was left): the hub reads again then.
    hub?.noteRevision(shapeRev);
  }, [hub, shapeRev]);

  // The newest revision wins; values are never compared. On a tie the Shape row wins, since
  // the expiry cleanup changes it without a new revision. Guests and users without channels
  // are absent from the shared Shape; the hub's own profile (one read, our saves, other tabs)
  // covers them without another request.
  const ownSource = [
    selfRow,
    hub ? own.status : undefined,
    known?.owner === currentUserId ? known : undefined,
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
    ...(row.id === currentUserId && {
      rev: revision(ownSource),
      // Only from the own profile; unknown (older server, not read yet) shows no local time.
      ...(own.zone && { timeZone: own.zone.name }),
    }),
  }));

  // Editing from an unknown or cached value would save over newer fields (or end in a
  // conflict). Without an own row the value comes from the hub's one read of the own profile.
  const selfLoad: { state: "loading" | "failed"; retry: () => void } | undefined =
    ownSource && loaded
      ? undefined
      : {
          state: loaded && !ownSource && (!hub || own.profileFailed) ? "failed" : "loading",
          retry: () => void hub?.loadOwn(),
        };

  // Presence and pause operations in a row: only the latest one reports its outcome, so an
  // older one that fails late does not warn after a later one succeeded.
  const ownOps = useRef(0);

  const loadProfile = useCallback(
    (userId: string, signal: AbortSignal) =>
      client.get<ProfileRow>(apiPath`/api/users/${userId}/profile`, { signal }),
    [client],
  );

  // While automatic, this device's time zone follows the device. The first zone applied to the
  // account says that everyone sees it.
  useEffect(() => {
    if (!hub) return;
    return syncDeviceZone(hub, {
      onFirst: (zone) => toast.info(t("userStatus.zoneApplied", { zone }), { duration: 15_000 }),
    });
  }, [hub, t]);
  const [zoneSaving, setZoneSaving] = useState(false);

  if (!currentUserId) return children;
  const failed = (error: unknown) =>
    error instanceof ProfileConflictError
      ? toast.warning(t("userStatus.settingConflict"))
      : toast.error(t("userStatus.saveFailed"));
  const zone: ZoneSetting | undefined =
    hub && own.zone
      ? {
          value: own.zone.name,
          manual: !own.zone.automatic,
          saving: zoneSaving,
          onOpen: () => void hub.loadOwn(),
          onChange: (name) => {
            // Back to automatic takes the device's zone now; without one, the current value.
            const detected = name === null ? readDeviceZone() : null;
            const value = name ?? detected ?? own.zone?.name;
            if (!value) return;
            const invalid = (error: unknown) => error instanceof ApiError && error.status === 400;
            // Turning automatic off with a zone the server does not know (this device's): keep
            // the saved zone (or UTC) by hand instead, so the list to choose another one opens.
            const fallback = name !== null && own.zone?.automatic ? (own.zone.name ?? "UTC") : null;
            setZoneSaving(true);
            // Recorded as this device's last detection before the save: its answer turns the zone
            // automatic and starts watching the device, which would send the same zone again
            // against an older record. A failed switch leaves the zone manual, so nothing is sent;
            // a refused (400) zone is not sent again until the device changes, as with detections.
            if (detected) writeDetected(hub.userId, detected);
            hub
              .saveZone(value, name === null)
              .catch((error: unknown) => {
                if (hub.isStopped || !invalid(error) || !fallback || fallback === value)
                  throw error;
                toast.error(t("userStatus.zoneInvalid"));
                return hub.saveZone(fallback, false);
              })
              .catch((error: unknown) => {
                // Stopping the hub (sign-out, another account) aborts the save; not a failure.
                if (hub.isStopped) return;
                toast.error(
                  invalid(error) ? t("userStatus.zoneInvalid") : t("userStatus.zoneSaveFailed"),
                );
              })
              .finally(() => setZoneSaving(false));
          },
        }
      : hub && !own.dndKnown
        ? {
            // Not read yet (or the read failed): not an older server without time zones.
            // Opening the settings reads again, and so does the retry.
            value: null,
            manual: false,
            onChange: () => {},
            onOpen: () => void hub.loadOwn(),
            pending: { failed: own.profileFailed === true, retry: () => void hub.loadOwn() },
          }
        : undefined;
  // Presence needs the hub of this account; statuses do not.
  const presence = hub && {
    renderBadge: (userId: string, channelId?: string) => (
      <LivePresenceBadge userId={userId} channelId={channelId} />
    ),
    onManualAway: (away: boolean, baseRev?: number) => {
      const op = ++ownOps.current;
      const latest = () => op === ownOps.current;
      void hub.setManualAway(away, baseRev).then(
        (reported) => {
          // Auto is saved; only the immediate report of activity failed.
          if (!reported && latest()) toast.warning(t("userStatus.presenceFailed"));
        },
        (error: unknown) => latest() && failed(error),
      );
    },
    manualAway: own.override === "away",
    pausedUntil: own.dndUntil,
    // Until the own settings are read, the pause is neither on nor off; opening the menu
    // reads them again.
    pauseKnown: Boolean(own.dndKnown),
    settingsRev: own.rev,
    onMenuOpen: () => hub.retryOwn(),
    onPause: (until: number | null, baseRev?: number) => {
      const op = ++ownOps.current;
      void hub
        .pauseNotifications(until, baseRev)
        .catch((error: unknown) => op === ownOps.current && failed(error));
    },
  };
  return (
    <HubContext.Provider value={hub}>
      <UserStatusProvider
        members={members}
        selfId={currentUserId}
        now={now}
        {...presence}
        selfLoad={selfLoad}
        profileUrl={ownProfileUrl(config.oidc)}
        loadProfile={loadProfile}
        rosterSynced={loaded}
        zone={zone}
        onSave={async (next) => {
          // `base_rev` is the revision the editor opened with. If a save we gave up on (or
          // another tab or device) landed meanwhile, the server answers 409 instead of
          // overwriting it.
          const body = {
            status_text: next.text,
            status_emoji: next.emoji,
            status_expires_at:
              next.expiresAt === null ? null : new Date(next.expiresAt).toISOString(),
            base_rev: next.rev ?? 0,
          };
          // A stalled answer must not block editing: give up, show the error and keep the input.
          // Aborting also drops a late answer, so it cannot bring back an older value.
          const controller = new AbortController();
          const timer = window.setTimeout(() => controller.abort(), SAVE_TIMEOUT_MS);
          try {
            // The profile API answers with the saved profile, not the { data, txid } envelope.
            learn(
              hub
                ? await hub.patchOwn(body, controller.signal)
                : await client.request<OwnProfile>("/api/users/me/profile", {
                    method: "PATCH",
                    body,
                    signal: controller.signal,
                  }),
            );
          } catch (error) {
            const current = conflictProfile(error);
            if (!current) throw error;
            learn(current);
            throw new StatusConflictError(revision(current), {
              emoji: current.status_emoji ?? "",
              text: current.status_text ?? "",
              expiresAt: parseInstant(current.status_expires_at),
            });
          } finally {
            window.clearTimeout(timer);
          }
        }}
      >
        {children}
      </UserStatusProvider>
    </HubContext.Provider>
  );
}
