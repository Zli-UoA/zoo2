import type { HomePost } from "./types";

export interface HomeTimelineEntry {
  id: string;
  entry_id?: string | null;
}

/** The identity a timeline row keeps across refetches: reposts use their entry id. */
export function homeEntryId(entry: HomeTimelineEntry): string {
  return entry.entry_id ?? entry.id;
}

/** Count the new prefix against the last fetched head, even across a gap of more than one page. */
export function countNewHomePosts(
  head: readonly HomeTimelineEntry[],
  previous: readonly HomeTimelineEntry[],
): number {
  const known = new Set(previous.map(homeEntryId));
  const overlap = head.findIndex((entry) => known.has(homeEntryId(entry)));
  return overlap < 0 ? head.length : overlap;
}

/**
 * Keep the loaded history while replacing the refreshed head and applying
 * updates to visible entries. Only an authoritative window (top of the list or
 * a complete timeline) may remove rows.
 */
export function mergeHomeTimelineWindow(
  current: readonly HomePost[],
  head: readonly HomePost[],
  checkedIds: readonly string[],
  checked: readonly HomePost[],
  atTop: boolean,
): HomePost[] {
  const headIds = new Set(head.map(homeEntryId));
  let lastOverlap = -1;
  for (let index = current.length - 1; index >= 0; index--) {
    if (headIds.has(homeEntryId(current[index]))) {
      lastOverlap = index;
      break;
    }
  }
  const replaceHead = atTop || lastOverlap >= 0;
  const history = replaceHead
    ? lastOverlap >= 0
      ? current.slice(lastOverlap + 1)
      : []
    : current;
  const checkedSet = new Set(checkedIds);
  const updates = new Map([...head, ...checked].map((entry) => [homeEntryId(entry), entry]));
  const previous = new Map(current.map((entry) => [homeEntryId(entry), entry]));
  const seen = new Set<string>();
  return [...(replaceHead ? head : []), ...history].flatMap((entry) => {
    const id = homeEntryId(entry);
    if (seen.has(id) || (checkedSet.has(id) && !updates.has(id))) return [];
    seen.add(id);
    const next = updates.get(id) ?? entry;
    const old = previous.get(id);
    // Reuse unchanged rows so the list keeps their cells and measured height.
    return [old && (old === next || JSON.stringify(old) === JSON.stringify(next)) ? old : next];
  });
}
