import { hashedDatabaseName, resolveOfflineNamespace } from "./identity";
import { clearReadStates } from "./readStatesCache";

export const READ_POSITIONS_TTL_MS = 30_000;
const KEY_PREFIX = "zoo.read-positions.v1.";
const MAX_CHANNELS = 200;
const storageGenerations = new Map<string, number>();

interface ReadPosition {
  lastReadAt: number;
  savedAt: number;
}

export function readPositionsNamespace(
  config: { apiBaseUrl?: string; devUserId?: string | null },
  userId: string,
): string {
  const user = resolveOfflineNamespace({
    devUserId: config.devUserId ?? null,
    currentUserId: userId,
  });
  return JSON.stringify([config.apiBaseUrl ?? "", user]);
}

function storageKey(namespace: string): string {
  return hashedDatabaseName(KEY_PREFIX, namespace);
}

function readPositions(key: string): Record<string, ReadPosition> {
  try {
    const raw = window.localStorage.getItem(key);
    const channels: unknown = raw ? JSON.parse(raw) : null;
    if (channels && typeof channels === "object" && !Array.isArray(channels)) {
      return Object.fromEntries(
        Object.entries(channels).filter(
          ([, entry]) => Number.isFinite(entry?.lastReadAt) && Number.isFinite(entry?.savedAt),
        ),
      );
    }
  } catch {
    // Unavailable storage and corrupt entries are cache misses.
  }
  return {};
}

export function loadReadPosition(namespace: string, channelId: string): ReadPosition | null {
  const positions = readPositions(storageKey(namespace));
  return Object.hasOwn(positions, channelId) ? positions[channelId] : null;
}

export function isFreshReadPosition(position: ReadPosition | null): boolean {
  if (!position) return false;
  const age = Date.now() - position.savedAt;
  return age >= 0 && age < READ_POSITIONS_TTL_MS;
}

export function saveReadPosition(namespace: string, channelId: string, lastReadAt: number): void {
  if (!Number.isFinite(lastReadAt)) return;
  const key = storageKey(namespace);
  const channels = { ...readPositions(key), [channelId]: { lastReadAt, savedAt: Date.now() } };
  const entries = Object.entries(channels);
  if (entries.length > MAX_CHANNELS) {
    entries.sort(([, left], [, right]) => right.savedAt - left.savedAt);
    for (const [id] of entries.slice(MAX_CHANNELS)) delete channels[id];
  }
  try {
    window.localStorage.setItem(key, JSON.stringify(channels));
  } catch {
    // The server result remains usable when storage is blocked or full.
  }
}

export function getReadPositionsGeneration(namespace: string): number {
  return storageGenerations.get(namespace) ?? 0;
}

export function clearReadPositions(namespace: string): void {
  // Responses already in flight must not repopulate the signed-out account.
  storageGenerations.set(namespace, getReadPositionsGeneration(namespace) + 1);
  // 未読一覧の控えも同じ名前空間で消す (ログアウト・アカウント切替)。
  clearReadStates(namespace);
  try {
    window.localStorage.removeItem(storageKey(namespace));
  } catch {
    // Blocked storage is inaccessible.
  }
}
