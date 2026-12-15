import {
  createCollection,
  createTransaction,
  localStorageCollectionOptions,
  type Collection,
  type LocalStorageCollectionUtils,
} from "@tanstack/react-db";

import { filterJoinedChannels } from "../../components/chat/channelSearch";
import type { ThemeTopic } from "../../hooks/useThemeTopics";
import type { CurrentUserState } from "../currentUser";
import type { ChannelRow } from "../electric/types";

/**
 * 起動シェルに前回の参加チャンネル一覧を先に表示するための控え。
 *
 * 権威データは Electric + OPFS の `channels` / `channel_user` のまま。
 * この控えは表示専用のヒントで、権限判定・書き込み・未読の判定には使わない。
 * 既存コレクションには相乗りせず、localStorage の独立したコレクションに
 * `zoo.channel-snapshot.v2:<userId>` のユーザー別キーで1方向にミラーする。
 *
 * v2 は NSFW の区分を含む形式。v1 には区分が無く、NSFW チャンネルを
 * 警告なしで開けるため表示対象にしない（ログアウト時は両方のキーを消す）。
 */
export const CHANNEL_SNAPSHOT_PREFIX = "zoo.channel-snapshot.v2:";
const LEGACY_CHANNEL_SNAPSHOT_PREFIX = "zoo.channel-snapshot.v1:";
export const CHANNEL_SNAPSHOT_LIMIT = 300;

export interface ChannelSnapshotRow {
  channel_id: string;
  channel_name: string;
  /** NSFW の印。v2 では true のときだけ保存し、未設定は false として扱う。 */
  is_nsfw?: boolean;
  /** 非公開チャンネルの印。実一覧の鍵アイコンにそろえるために保存する。未設定は false。 */
  is_private?: boolean;
  /** 暗号化チャンネルの印。実一覧の鍵アイコンにそろえるために保存する。未設定は false。 */
  encrypted?: boolean;
}

export type ChannelSnapshotCollection = Collection<
  ChannelSnapshotRow,
  string,
  LocalStorageCollectionUtils
>;

export function channelSnapshotKey(userId: string): string {
  return `${CHANNEL_SNAPSHOT_PREFIX}${userId}`;
}

export function channelSnapshotCollectionId(userId: string): string {
  return channelSnapshotKey(userId);
}

/** 表示に使える行だけを取り出す。不正な行は無視する。 */
export function validateChannelSnapshotRow(value: unknown): ChannelSnapshotRow | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (typeof row.channel_id !== "string" || row.channel_id.length === 0) return null;
  if (typeof row.channel_name !== "string" || row.channel_name.length === 0) return null;
  const result: ChannelSnapshotRow = {
    channel_id: row.channel_id,
    channel_name: row.channel_name,
  };
  if (row.is_nsfw === true) result.is_nsfw = true;
  if (row.is_private === true) result.is_private = true;
  if (row.encrypted === true) result.encrypted = true;
  return result;
}

/**
 * 控えの行を表示順（チャンネル名の昇順）にそろえる。
 * 重複と不正な行を取り除き、件数を上限に収める。
 */
export function normalizeChannelSnapshotRows(values: Iterable<unknown>): ChannelSnapshotRow[] {
  const byId = new Map<string, ChannelSnapshotRow>();
  for (const value of values) {
    const row = validateChannelSnapshotRow(value);
    if (row && !byId.has(row.channel_id)) byId.set(row.channel_id, row);
  }
  return [...byId.values()]
    .sort(
      (a, b) =>
        a.channel_name.localeCompare(b.channel_name, undefined, { sensitivity: "base" }) ||
        a.channel_id.localeCompare(b.channel_id),
    )
    .slice(0, CHANNEL_SNAPSHOT_LIMIT);
}

/**
 * サイドバーに出すチャンネル（参加中・未アーカイブ・DM 以外・未削除）から
 * 控えの行を作る。条件は `filterJoinedChannels` と同じ。
 */
export function buildChannelSnapshotRows(
  channels: readonly ChannelRow[],
  joinedChannelIds: ReadonlySet<string>,
): ChannelSnapshotRow[] {
  const regular = channels.filter((channel) => !channel.is_dm && !channel.deleted_at);
  const joined = filterJoinedChannels([...regular], joinedChannelIds);
  const byId = new Map<string, ChannelSnapshotRow>();
  for (const channel of joined) {
    const row = validateChannelSnapshotRow({
      channel_id: channel.id,
      channel_name: channel.channel_name,
      is_nsfw: channel.is_nsfw === true,
      is_private: channel.is_private === true,
      encrypted: channel.encrypted === true,
    });
    if (row && !byId.has(row.channel_id)) byId.set(row.channel_id, row);
    if (byId.size >= CHANNEL_SNAPSHOT_LIMIT) break;
  }
  return [...byId.values()];
}

export interface ChannelSnapshotDiff {
  inserts: ChannelSnapshotRow[];
  updates: ChannelSnapshotRow[];
  deletes: string[];
}

/** 現在の控えと作りたい控えの差分。同じ内容なら何もしない。 */
export function diffChannelSnapshotRows(
  currentRows: Iterable<unknown>,
  desiredRows: readonly ChannelSnapshotRow[],
): ChannelSnapshotDiff {
  const desired = new Map<string, ChannelSnapshotRow>();
  for (const value of desiredRows) {
    const row = validateChannelSnapshotRow(value);
    if (row && !desired.has(row.channel_id)) desired.set(row.channel_id, row);
    if (desired.size >= CHANNEL_SNAPSHOT_LIMIT) break;
  }
  // 不正な行も、ID が読めるものは「存在する」として扱い、desired に無ければ消す。
  const current = new Map<string, ChannelSnapshotRow | null>();
  for (const value of currentRows) {
    const row = validateChannelSnapshotRow(value);
    const id =
      row?.channel_id ??
      (value &&
      typeof value === "object" &&
      "channel_id" in value &&
      typeof (value as { channel_id: unknown }).channel_id === "string" &&
      (value as { channel_id: string }).channel_id.length > 0
        ? (value as { channel_id: string }).channel_id
        : null);
    if (id && !current.has(id)) current.set(id, row);
  }

  const inserts: ChannelSnapshotRow[] = [];
  const updates: ChannelSnapshotRow[] = [];
  for (const row of desired.values()) {
    if (!current.has(row.channel_id)) {
      inserts.push(row);
    } else if (
      current.get(row.channel_id)?.channel_name !== row.channel_name ||
      (current.get(row.channel_id)?.is_nsfw === true) !== (row.is_nsfw === true) ||
      (current.get(row.channel_id)?.is_private === true) !== (row.is_private === true) ||
      (current.get(row.channel_id)?.encrypted === true) !== (row.encrypted === true)
    ) {
      updates.push(row);
    }
  }
  const deletes = [...current.keys()].filter((id) => !desired.has(id));
  return { inserts, updates, deletes };
}

/**
 * localStorage の控えがコレクションとして読める形か。
 * 名前など表示側で落とせる不正な行ではなく、ライブラリの読み込み自体が
 * 失敗する壊れた形（JSON 不一致・キー不一致など）だけを壊れているとする。
 */
export function isChannelSnapshotStorageValid(raw: string | null): boolean {
  if (raw === null) return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const seen = new Set<string>();
  for (const [encodedKey, value] of Object.entries(parsed)) {
    const decodedKey = encodedKey.startsWith("s:")
      ? encodedKey.slice(2)
      : encodedKey.startsWith("n:")
        ? null
        : encodedKey;
    if (!decodedKey || seen.has(decodedKey)) return false;
    seen.add(decodedKey);
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    if (typeof record.versionKey !== "string" || !("data" in record)) return false;
    const data = record.data;
    if (!data || typeof data !== "object" || Array.isArray(data)) return false;
    if ((data as { channel_id?: unknown }).channel_id !== decodedKey) return false;
  }
  return true;
}

interface SnapshotStorageApi {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

/**
 * localStorage が使えない環境でも落ちないためのラッパー。
 * 実ストレージが例外を投げたら、以後はメモリ上の控えに切り替える。
 */
function createSnapshotStorage(): {
  api: SnapshotStorageApi;
  removeByPrefix: (prefix: string) => void;
} {
  const memory = new Map<string, string>();
  let blocked = false;
  const realStorage = (): Storage | null => {
    if (blocked || typeof window === "undefined") return null;
    try {
      return window.localStorage ?? null;
    } catch {
      blocked = true;
      return null;
    }
  };
  // 削除は、容量超過などで書き込みを止めた後でも試みる。ログアウト後に
  // チャンネル名を含む古い控えを端末に残さないため。
  const realStorageForRemoval = (): Storage | null => {
    if (typeof window === "undefined") return null;
    try {
      return window.localStorage ?? null;
    } catch {
      return null;
    }
  };
  const api: SnapshotStorageApi = {
    getItem(key) {
      const storage = realStorage();
      if (!storage) return memory.get(key) ?? null;
      try {
        return storage.getItem(key);
      } catch {
        blocked = true;
        return memory.get(key) ?? null;
      }
    },
    setItem(key, value) {
      const text = String(value);
      memory.set(key, text);
      const storage = realStorage();
      if (!storage) return;
      try {
        storage.setItem(key, text);
      } catch {
        blocked = true;
      }
    },
    removeItem(key) {
      memory.delete(key);
      const storage = realStorageForRemoval();
      if (!storage) return;
      try {
        storage.removeItem(key);
      } catch {
        // 削除に失敗してもメモリ側は消えている。以後の書き込みは止めない。
      }
    },
  };
  const removeByPrefix = (prefix: string) => {
    for (const key of memory.keys()) {
      if (key.startsWith(prefix)) memory.delete(key);
    }
    const storage = realStorageForRemoval();
    if (!storage) return;
    try {
      for (let index = storage.length - 1; index >= 0; index -= 1) {
        const key = storage.key(index);
        if (key?.startsWith(prefix)) storage.removeItem(key);
      }
    } catch {
      // 容量超過で書き込みを止めていても、削除はここで試みる。
    }
  };
  return { api, removeByPrefix };
}

const snapshotStorage = createSnapshotStorage();
const collectionsByUser = new Map<string, ChannelSnapshotCollection>();

/**
 * ユーザー別の控えコレクションを返す。同じユーザーは同じインスタンスを使い、
 * 壊れた保存内容は消して空の控えから始める（起動シェルはスケルトンに戻る）。
 */
export function getChannelSnapshotCollection(userId: string): ChannelSnapshotCollection | null {
  if (!userId) return null;
  const existing = collectionsByUser.get(userId);
  if (existing) return existing;
  try {
    const key = channelSnapshotKey(userId);
    // 旧形式（v1）は NSFW の区分が分からないため表示せず、そのまま消す。
    snapshotStorage.api.removeItem(`${LEGACY_CHANNEL_SNAPSHOT_PREFIX}${userId}`);
    if (!isChannelSnapshotStorageValid(snapshotStorage.api.getItem(key))) {
      snapshotStorage.api.removeItem(key);
    }
    const collection = createCollection(
      localStorageCollectionOptions({
        id: channelSnapshotCollectionId(userId),
        storageKey: key,
        storage: snapshotStorage.api,
        getKey: (row: ChannelSnapshotRow) => row.channel_id,
      }),
    ) as ChannelSnapshotCollection;
    collectionsByUser.set(userId, collection);
    return collection;
  } catch {
    return null;
  }
}

/** 同期を始めて控えの現在の行を読む。購読しないと保存行がまだ読めないため。 */
function loadCurrentSnapshotRows(collection: ChannelSnapshotCollection): unknown[] {
  let subscription: { unsubscribe: () => void } | undefined;
  try {
    subscription = collection.subscribeChanges(() => {}, { includeInitialState: true });
  } catch {
    subscription = undefined;
  }
  try {
    return [...collection.values()].map((row) => {
      const mapped: ChannelSnapshotRow = {
        channel_id: row.channel_id,
        channel_name: row.channel_name,
      };
      if (row.is_nsfw === true) mapped.is_nsfw = true;
      if (row.is_private === true) mapped.is_private = true;
      if (row.encrypted === true) mapped.encrypted = true;
      return mapped;
    });
  } finally {
    try {
      subscription?.unsubscribe();
    } catch {
      // 同期の開始だけが目的。解除できなくても読み取りは終える。
    }
  }
}

/**
 * 保存済みの控えの行を同期で読む。表示専用の読み取りで、購読は作らない。
 * 控えが無い・壊れている・読めないときは空を返し、起動を止めない。
 */
export function readChannelSnapshotRows(userId: string): ChannelSnapshotRow[] {
  try {
    const collection = getChannelSnapshotCollection(userId);
    if (!collection) return [];
    return normalizeChannelSnapshotRows(loadCurrentSnapshotRows(collection));
  } catch {
    return [];
  }
}

/**
 * テーマ別フォルダの控え。同期前の控え一覧も同期後と同じフォルダに
 * 分けるための、表示専用の控え。チャンネル行とは別のキーに置き、
 * 接続先とユーザー別に分ける（ログアウト時は控え行と一緒に消える）。
 */
const CHANNEL_SNAPSHOT_TOPICS_PREFIX = "zoo.channel-snapshot-topics.v1:";

export function channelSnapshotTopicsKey(apiBaseUrl: string, userId: string): string {
  return `${CHANNEL_SNAPSHOT_TOPICS_PREFIX}${JSON.stringify([apiBaseUrl, userId])}`;
}

function validateThemeTopics(value: unknown): ThemeTopic[] | null {
  if (!Array.isArray(value)) return null;
  const topics: ThemeTopic[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") return null;
    const topic = entry as Record<string, unknown>;
    if (typeof topic.prefix !== "string" || typeof topic.name !== "string") return null;
    topics.push({ prefix: topic.prefix, name: topic.name });
  }
  return topics;
}

/** 保存済みのテーマ一覧を同期で読む。無い・壊れているときは null（フォルダなし）。 */
export function readChannelSnapshotTopics(apiBaseUrl: string, userId: string): ThemeTopic[] | null {
  if (!userId) return null;
  try {
    const raw = snapshotStorage.api.getItem(channelSnapshotTopicsKey(apiBaseUrl, userId));
    if (raw === null) return null;
    return validateThemeTopics(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

/** 取得できたテーマ一覧を控えへ書く。書けなくても起動や同期は止めない。 */
export function writeChannelSnapshotTopics(
  apiBaseUrl: string,
  userId: string,
  topics: readonly ThemeTopic[],
): void {
  if (!userId) return;
  const valid = validateThemeTopics(topics);
  if (!valid) return;
  try {
    snapshotStorage.api.setItem(
      channelSnapshotTopicsKey(apiBaseUrl, userId),
      JSON.stringify(valid),
    );
  } catch {
    // 表示専用の控え。書けなくてもフォルダなしで表示する。
  }
}

/** 差分だけを1トランザクションで控えへ反映する。変化がなければ何も書かない。 */
export async function applyChannelSnapshotRows(
  collection: ChannelSnapshotCollection,
  desiredRows: readonly ChannelSnapshotRow[],
): Promise<boolean> {
  try {
    const diff = diffChannelSnapshotRows(loadCurrentSnapshotRows(collection), desiredRows);
    if (diff.inserts.length === 0 && diff.updates.length === 0 && diff.deletes.length === 0) {
      return false;
    }
    const transaction = createTransaction({
      mutationFn: async ({ transaction: tx }) => {
        await collection.utils.acceptMutations(tx);
      },
    });
    transaction.mutate(() => {
      if (diff.inserts.length > 0) collection.insert(diff.inserts);
      for (const row of diff.updates) {
        collection.update(row.channel_id, (draft) => {
          draft.channel_name = row.channel_name;
          draft.is_nsfw = row.is_nsfw === true;
          draft.is_private = row.is_private === true;
          draft.encrypted = row.encrypted === true;
        });
      }
      if (diff.deletes.length > 0) collection.delete(diff.deletes);
    });
    await transaction.when("settled");
    return true;
  } catch {
    // 控えは表示専用のヒント。書けなくても起動や同期は止めない。
    return false;
  }
}

/** 権威データから作った行を控えへ1方向にミラーする。 */
export async function mirrorChannelSnapshot(
  userId: string,
  desiredRows: readonly ChannelSnapshotRow[],
): Promise<boolean> {
  const collection = getChannelSnapshotCollection(userId);
  if (!collection) return false;
  return applyChannelSnapshotRows(collection, desiredRows);
}

/**
 * ログアウト時に全ユーザーの控えキーとメモリ上のコレクションを消す。
 * ピンの控え（`clearPersistedPinCaches`）と同じく名前空間ごとで消す。
 */
export function clearChannelSnapshotCaches(): void {
  const collections = [...collectionsByUser.values()];
  collectionsByUser.clear();
  for (const collection of collections) {
    try {
      collection.utils.clearStorage();
    } catch {
      // Storage can be disabled; the keys below are removed best-effort.
    }
  }
  // v2・旧 v1・テーマ控えはすべてこの接頭辞で始まる。
  snapshotStorage.removeByPrefix("zoo.channel-snapshot");
  for (const collection of collections) {
    try {
      void collection.cleanup().catch(() => {});
    } catch {
      // ログアウト自体は止めない。登録は外れているため次回は作り直される。
    }
  }
}

/**
 * 控えを出してよいユーザーか。
 * 復元済みで確認中（`isRestored`）の間と、確認が終わって同じユーザーのときだけ。
 * 本人確認で別ユーザー・未ログインになったら `currentUserId` 自体が
 * 消えるため、前のユーザーの控えは出なくなる。
 */
export function resolveChannelSnapshotUserId(
  state: Pick<CurrentUserState, "currentUserId" | "isLoading" | "isRestored">,
): string | null {
  if (!state.currentUserId) return null;
  return state.isRestored || !state.isLoading ? state.currentUserId : null;
}
