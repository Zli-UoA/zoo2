/**
 * A track being acquired outside the video queue (the screen picker opens in the click handler) and
 * not yet adopted. Registered in `pending` until it is adopted or discarded, so leaving the call, the
 * switch to the SFU or turning the share off can stop it without waiting for the queue: a track that
 * is still being picked is stopped as soon as it arrives.
 */
export interface PendingTrack {
  promise: Promise<MediaStreamTrack>;
  /** Stops the track (now, or when it arrives) and unregisters it. Safe to call more than once. */
  discard: () => void;
  /** Unregisters the track without stopping it, when the queue adopts it. */
  adopt: () => void;
  /** Whether it was discarded. */
  readonly dropped: boolean;
}

export function pendingTrack(
  promise: Promise<MediaStreamTrack>,
  pending: Set<() => void>,
): PendingTrack {
  let picked: MediaStreamTrack | null = null;
  let dropped = false;
  const discard = () => {
    if (dropped) return;
    dropped = true;
    pending.delete(discard);
    picked?.stop();
  };
  pending.add(discard);
  promise.then(
    (track) => {
      picked = track;
      if (dropped) track.stop();
    },
    () => pending.delete(discard),
  );
  return {
    promise,
    discard,
    adopt: () => pending.delete(discard),
    get dropped() {
      return dropped;
    },
  };
}

/** Stops every pending track (leaving the call, the switch to the SFU, turning the share off). */
export function discardPendingTracks(pending: Set<() => void>): void {
  for (const discard of pending) discard();
}
