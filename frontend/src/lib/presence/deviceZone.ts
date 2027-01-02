import { ApiError } from "../api/client";
import { desktopListen } from "../desktop";
import type { OwnZone, PresenceHub } from "./presenceHub";

/** How often a visible page re-reads the device time zone. Local only: nothing is sent. */
export const ZONE_CHECK_MS = 60_000;

/** The device's IANA time zone, or null when the browser does not tell. */
export function readDeviceZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

/**
 * Calls `check` when the device time zone may have changed: now, on returning to the page
 * (visibility, focus, back-forward cache, the desktop window shown again) and every minute
 * while visible. Browsers have no time zone change event. Returns the function that stops.
 */
export function watchDeviceZone(check: () => void): () => void {
  const visible = () => {
    if (!document.hidden) check();
  };
  const timer = window.setInterval(visible, ZONE_CHECK_MS);
  window.addEventListener("focus", visible);
  window.addEventListener("pageshow", visible);
  document.addEventListener("visibilitychange", visible);
  let stopped = false;
  let unlisten: (() => void) | null = null;
  void desktopListen<boolean>("zoo://main-window", (shown) => {
    if (shown) visible();
  }).then(
    (stop) => {
      if (stopped) stop();
      else unlisten = stop;
    },
    () => {},
  );
  visible();
  return () => {
    stopped = true;
    unlisten?.();
    window.clearInterval(timer);
    window.removeEventListener("focus", visible);
    window.removeEventListener("pageshow", visible);
    document.removeEventListener("visibilitychange", visible);
  };
}

/** The zone this device last detected and had settled with the server, per account. */
function detectedKey(userId: string) {
  return `zoo:time-zone:detected:${userId}`;
}
/**
 * Detections this page could not write to storage (no storage, or it refuses writes). Only
 * those are kept here, so a detection another tab stored is read from storage as usual.
 */
const unstored = new Map<string, string>();
function readDetected(userId: string): string | null {
  // A write that failed left storage with an older value (or none): this page's record wins.
  const kept = unstored.get(userId);
  if (kept !== undefined) return kept;
  try {
    return localStorage.getItem(detectedKey(userId));
  } catch {
    return null;
  }
}
export function writeDetected(userId: string, zone: string) {
  try {
    localStorage.setItem(detectedKey(userId), zone);
    unstored.delete(userId);
  } catch {
    // Kept for this page: a refused (400) zone is still not sent again while it is open.
    unstored.set(userId, zone);
  }
}

/**
 * What to do with a detection: `send` it, `keep` it as this device's last detection without
 * sending, or `skip`. A device sends only the first time and when its own zone changed, so a
 * device that did not move does not take back the zone another device set later.
 */
export function zoneAction(
  detected: string,
  last: string | null,
  zone: OwnZone,
): "send" | "keep" | "skip" {
  if (!zone.automatic) return "skip";
  // Not the last detection again: an account without a zone keeps one only after a 400, which
  // is not repeated until the device changes.
  if (detected === last) return "skip";
  // A first detection on this device that the account already has is kept. One that changed
  // from the last is sent even if it is the zone shown: a save of the time zone alone keeps the
  // revision, so another device may have saved after it (the server writes nothing if equal).
  return last === null && detected === zone.name ? "keep" : "send";
}

/**
 * While the own time zone is automatic, sends this device's zone when it changes. Watching
 * starts once the own profile has the setting and stops when it turns manual or the hub's
 * session ends (the returned function). `onFirst` runs after the account's first zone was
 * applied automatically, to say that it is public.
 */
export function syncDeviceZone(
  hub: PresenceHub,
  { onFirst }: { onFirst?: (zone: string) => void } = {},
): () => void {
  const userId = hub.userId;
  let unwatch: (() => void) | null = null;
  let sending = false;
  let failedAt = 0;
  // A save that failed without a clear answer may still have landed: the next detection is sent
  // even if the device went back to its last zone meanwhile. The zone it sent.
  let unsure: string | null = null;
  // The first zone of the account, sent: the notice that it is public waits until an answer or
  // a read shows it applied, and whichever comes first shows it (once).
  let pendingFirst: string | null = null;
  // The zone being sent.
  let sendingZone: string | null = null;
  // The zone being sent, once a read (or an answer) showed it applied while it was on its way.
  // Kept until that save ends, even if a later read shows another device's zone.
  let shownWhileSending: string | null = null;
  // A detection the account no longer waits for (it turned manual): the device's zone now is kept
  // as its last, so nothing is sent over another device's zone until the device's zone changes.
  const settle = () => {
    const now = readDeviceZone();
    if (now) writeDetected(userId, now);
  };
  let stopped = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  // How many times the zone was seen manual. A save sent before one of them does not come back
  // as unsure even if the account is automatic again when it fails (another device may have
  // turned it back with its own zone).
  let manualTurns = 0;
  const check = () => {
    if (stopped) return;
    const zone = hub.getOwn().zone;
    const detected = readDeviceZone();
    // A device that cannot tell keeps the last valid zone.
    if (!zone || !detected || sending) return;
    // The zone shown may be older than the server's (a save's answer was not taken): comparing
    // with it could store this detection as settled without sending it. Wait for the read, and
    // read again if it failed.
    if (hub.getOwn().zoneSettling) {
      hub.retryOwn();
      return;
    }
    const action =
      unsure !== null && zone.automatic ? "send" : zoneAction(detected, readDetected(userId), zone);
    if (action === "keep") writeDetected(userId, detected);
    if (action !== "send" || Date.now() - failedAt < ZONE_CHECK_MS) return;
    sending = true;
    sendingZone = detected;
    shownWhileSending = null;
    if (zone.name === null) pendingFirst = detected;
    const sentTurns = manualTurns;
    hub
      .saveZone(detected)
      .then(
        (saved) => {
          unsure = null;
          writeDetected(userId, detected);
          // Not yet shown by a read (or by the hub applying this answer), nor after a switch of
          // account or a close that came first. A manual answer (another device chose the zone by
          // hand first) is not a detection made public.
          const notice = pendingFirst === detected;
          pendingFirst = null;
          if (
            !stopped &&
            notice &&
            saved.time_zone_automatic === true &&
            saved.time_zone === detected
          )
            onFirst?.(detected);
        },
        (error: unknown) => {
          if (stopped) return;
          // The server does not know this zone: do not ask again until the device changes.
          if (error instanceof ApiError && error.status === 400) {
            unsure = null;
            pendingFirst = null;
            writeDetected(userId, detected);
          } else if (sentTurns !== manualTurns || hub.getOwn().zone?.automatic !== true) {
            // Only while automatic: a manual zone (or another device's, after it turns
            // automatic again) is not this device's to take back, now or with the next check.
            unsure = null;
            pendingFirst = null;
            settle();
          } else if (shownWhileSending === detected) {
            // A read already showed it applied while this save was on its way.
            unsure = null;
            writeDetected(userId, detected);
          } else {
            unsure = detected;
            failedAt = Date.now();
            // Try again once the pause ends, not at the first periodic check after it. A hidden
            // page waits for its return, which checks again.
            clearTimeout(retry);
            retry = setTimeout(() => {
              if (!document.hidden) check();
            }, ZONE_CHECK_MS + 50);
          }
        },
      )
      .finally(() => {
        sending = false;
        sendingZone = null;
      });
  };
  let settling = false;
  let lastZone: OwnZone | undefined;
  const follow = () => {
    const zone = hub.getOwn().zone;
    const automatic = zone?.automatic === true;
    const wasSettling = settling;
    settling = hub.getOwn().zoneSettling === true;
    // The hub makes a new zone each time it takes one from a read, an answer or another tab.
    const taken = zone !== lastZone;
    lastZone = zone;
    if (zone && !automatic) {
      manualTurns += 1;
      // Every time it is manual, watching or not: switching back to automatic in the settings
      // saves the device's zone itself, and another device's switch keeps its own zone.
      if (unsure !== null) settle();
      unsure = null;
      pendingFirst = null;
      clearTimeout(retry);
    } else if (automatic && !settling && zone?.name && (taken || wasSettling)) {
      // A read (or an answer) shows a save without an answer applied after all: it is this
      // device's last detection, and it is not sent again over a zone another device saves later.
      // Only a zone newly taken: one shown from before the save may be older than the server's.
      if (sending && zone.name === sendingZone) shownWhileSending = zone.name;
      if (unsure === zone.name) {
        unsure = null;
        clearTimeout(retry);
        writeDetected(userId, zone.name);
      }
      // The first zone: say once that it is public.
      if (pendingFirst === zone.name) {
        pendingFirst = null;
        if (!stopped) onFirst?.(zone.name);
      }
    }
    if (automatic && !unwatch) unwatch = watchDeviceZone(check);
    else if (!automatic && unwatch) {
      unwatch();
      unwatch = null;
    } else if (automatic && wasSettling && !settling) check();
  };
  const unsubscribe = hub.subscribe(follow);
  follow();
  return () => {
    stopped = true;
    clearTimeout(retry);
    unsubscribe();
    unwatch?.();
    unwatch = null;
  };
}
