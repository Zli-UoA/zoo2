import { hashedDatabaseName } from "./identity";

/**
 * `GET /api/channel-read-states` の前回の結果を、起動直後に未読バッジを出すために控える。
 *
 * 名前空間は `readPositionsNamespace` と同じ。ログアウト・アカウント切替では
 * `clearReadPositions` から `clearReadStates` が呼ばれて消える。
 */
export interface CachedReadState {
  channel_id: string;
  last_read_at: string | null;
  has_unread: boolean;
  unread_count?: number;
  unread_count_truncated?: boolean;
  first_unread_at?: string | null;
}

const KEY_PREFIX = "zoo.read-states.v1.";
const MAX_STATES = 500;
/** これより古い控えは使わない。表示は応答で直ちに置き換わるが、古すぎる未読は誤解を招く。 */
export const READ_STATES_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

// ログアウト・アカウント切替で消した後、同じ画面に残ったポーリングや既読操作が前の利用者の
// 一覧を保存し直さないよう、その名前空間への保存を止める。次の有効なセッション
// (`UnreadProvider` の作り直し) で `resumeReadStates` により再開する。
//
// localStorage はタブ間で共有されるので、止める印は世代 (localStorage に置く) でも持つ。
// 別のタブで消されると世代が進み、このタブの保存は、次に `resumeReadStates` するまで拒否される。
const blocked = new Set<string>();
const sessionGenerations = new Map<string, number>();

const generationKey = (namespace: string) => `${storageKey(namespace)}.generation`;

function storedGeneration(namespace: string): number {
  try {
    const value = Number(window.localStorage.getItem(generationKey(namespace)));
    return Number.isFinite(value) ? value : 0;
  } catch {
    return 0;
  }
}

export function resumeReadStates(namespace: string): void {
  blocked.delete(namespace);
  sessionGenerations.set(namespace, storedGeneration(namespace));
}

function storageKey(namespace: string): string {
  return hashedDatabaseName(KEY_PREFIX, namespace);
}

function isState(value: unknown): value is CachedReadState {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.channel_id === "string" &&
    typeof row.has_unread === "boolean" &&
    (row.last_read_at === null || typeof row.last_read_at === "string")
  );
}

export function loadReadStates(namespace: string): CachedReadState[] | null {
  try {
    const raw = window.localStorage.getItem(storageKey(namespace));
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== "object") return null;
    const { savedAt, states } = parsed as { savedAt?: unknown; states?: unknown };
    if (typeof savedAt !== "number" || !Array.isArray(states)) return null;
    const age = Date.now() - savedAt;
    if (age < 0 || age > READ_STATES_MAX_AGE_MS) return null;
    return states.filter(isState);
  } catch {
    // Unavailable storage and corrupt entries are cache misses.
    return null;
  }
}

export function saveReadStates(namespace: string, states: readonly CachedReadState[]): void {
  if (blocked.has(namespace)) return;
  const generation = storedGeneration(namespace);
  const session = sessionGenerations.get(namespace);
  // 別のタブのログアウト・アカウント切替で世代が進んでいたら、このセッションからは保存しない。
  if (session !== undefined && session !== generation) return;
  sessionGenerations.set(namespace, generation);
  try {
    window.localStorage.setItem(
      storageKey(namespace),
      JSON.stringify({
        savedAt: Date.now(),
        // 件数を絞るときも、バッジの根拠になる未読を優先して残す。
        states: [...states]
          .sort((a, b) => Number(b.has_unread) - Number(a.has_unread))
          .slice(0, MAX_STATES),
      }),
    );
    // 世代の確認と書き込みの間に、別のタブが世代を進めて削除を終えていることがある。localStorage の
    // 操作は1つずつ不可分で、`clearReadStates` は世代を進めてから削除するので、書き込みの後に
    // 世代をもう一度確認し、進んでいたら書いたものを取り消す (どの順序でも古い一覧は残らない)。
    if (storedGeneration(namespace) !== generation) {
      window.localStorage.removeItem(storageKey(namespace));
    }
  } catch {
    // The server result remains usable when storage is blocked or full.
  }
}

export function clearReadStates(namespace: string): void {
  blocked.add(namespace);
  try {
    window.localStorage.setItem(generationKey(namespace), String(storedGeneration(namespace) + 1));
  } catch {
    // Blocked storage is inaccessible.
  }
  try {
    window.localStorage.removeItem(storageKey(namespace));
  } catch {
    // Blocked storage is inaccessible.
  }
}
