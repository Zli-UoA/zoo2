/**
 * One `getStats()` per connection for every reader in the same moment (docs/calls.md「統計の取得」).
 *
 * The send quality, the receive health and the status panel each poll on their own timer. Each keeps
 * its own previous sample and reads differences, so they only need the totals, and a snapshot read a
 * moment ago serves all of them. A finished read is reused only while it is younger than `maxAgeMs`
 * (half the poll interval, so a finished read is not handed to the same reader's next poll). A read in
 * flight is shared by every reader that asks, however long it has taken, the same reader's next poll
 * included: when `getStats()` takes longer than a poll, two polls of one reader get the same snapshot
 * (the same `id`), and each reader tells them apart by `id`.
 */
export interface StatsSnapshot {
  /** When the read was started (`performance.now()`). Readers use it as the sample time. */
  at: number;
  items: Record<string, unknown>[];
  /** Read earlier for another reader (else this call started the read, at about the time it was made). */
  reused: boolean;
  /** Tells reads apart: every reader of the same read gets the same id. */
  id: number;
}

interface StatsSource {
  getStats(): Promise<RTCStatsReport>;
}

export class StatsCache {
  private readonly entries = new WeakMap<
    StatsSource,
    { at: number; done: boolean; promise: Promise<Omit<StatsSnapshot, "reused">> }
  >();
  private nextId = 1;

  constructor(
    private readonly maxAgeMs: number,
    private readonly now: () => number = () => performance.now(),
  ) {}

  read(pc: StatsSource): Promise<StatsSnapshot> {
    const at = this.now();
    const hit = this.entries.get(pc);
    // A read in flight is shared however long it takes (a slow `getStats()` on a busy device must not
    // get a second one on top); the age applies only to a finished read
    if (hit && (!hit.done || at - hit.at < this.maxAgeMs))
      return hit.promise.then((s) => ({ ...s, reused: true }));
    const state = { at, done: false };
    const id = this.nextId++;
    const promise = pc.getStats().then((report) => {
      state.done = true;
      const items: Record<string, unknown>[] = [];
      report.forEach((v) => items.push(v as Record<string, unknown>));
      return { at, items, id };
    });
    this.entries.set(pc, Object.assign(state, { promise }));
    // A failed read is not kept: the next reader tries again
    promise.catch(() => {
      if (this.entries.get(pc)?.promise === promise) this.entries.delete(pc);
    });
    return promise.then((s) => ({ ...s, reused: false }));
  }
}

/**
 * The cache every call reader shares: the web call, and the Android engine's send quality and
 * diagnostics. 1 second is half the 2-second polls (`QUALITY_POLL_MS`). The speaking meter reads
 * `getStats` on its own: it needs fresh levels more often than this.
 */
export const callStatsCache = new StatsCache(1000);
