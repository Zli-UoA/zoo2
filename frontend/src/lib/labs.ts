import { useCallback, useMemo, useSyncExternalStore } from "react";

import { getCurrentUserStore } from "./currentUser";
import { useOptionalCollections } from "./electric/collections-context";
import { readStorageValue, subscribeStorage, writeStorageValue } from "./storage";

/**
 * Labs（#618）。実験的な機能を、設定でオンにした端末・アカウントにだけ出す。
 *
 * - フラグはここにだけ定義する。既定はすべて off（opt-in）。
 * - 定義に無い key（卒業・削除済みを含む）は off として扱い、設定にも出さない。
 * - 保存は localStorage で、アカウントごとに分ける（`zoo:labs:v1:<apiBaseUrl>:<userId>`）。端末間では同期しない。
 *
 * 運用（卒業・削除の判断）は docs/labs.md。
 */
export const LAB_FEATURES = [
  { key: "messageTranslation" },
] as const satisfies readonly LabFeature[];

/** 設定に出す名前と説明は、翻訳の `labs.features.<key>.name` と `.description`。 */
export interface LabFeature {
  key: string;
}

export type LabFeatureKey = (typeof LAB_FEATURES)[number]["key"];

export const LABS_STORAGE_PREFIX = "zoo:labs:v1:";
const LABS_CHANGE_EVENT = "zoo:labs-change";

export function labsStorageKey(apiBaseUrl: string, userId: string): string {
  return `${LABS_STORAGE_PREFIX}${apiBaseUrl}:${userId}`;
}

export function isLabFeatureKey(
  value: unknown,
  features: readonly LabFeature[] = LAB_FEATURES,
): value is LabFeatureKey {
  return features.some((feature) => feature.key === value);
}

/**
 * 保存した値（`{"<key>": true}` の JSON）から、オンになっている既知のフラグを取り出す。
 * 壊れた値・定義に無い key・`true` 以外の値は off として扱う。
 */
export function parseLabFeatures(
  raw: string | null,
  features: readonly LabFeature[] = LAB_FEATURES,
): Set<string> {
  const enabled = new Set<string>();
  if (!raw) return enabled;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return enabled;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return enabled;
  for (const [key, on] of Object.entries(value as Record<string, unknown>)) {
    if (on === true && isLabFeatureKey(key, features)) enabled.add(key);
  }
  return enabled;
}

/** 1 つのフラグを切り替えた値を作る。定義に無い key は書き戻さない（消えたフラグを残さない）。 */
export function serializeLabFeatures(
  current: ReadonlySet<string>,
  key: LabFeatureKey,
  enabled: boolean,
  features: readonly LabFeature[] = LAB_FEATURES,
): string {
  const next: Record<string, true> = {};
  for (const feature of features) {
    const on = feature.key === key ? enabled : current.has(feature.key);
    if (on) next[feature.key] = true;
  }
  return JSON.stringify(next);
}

// localStorage が使えない環境では、このタブの間だけ覚えておく。
const memory = new Map<string, string>();

function readRaw(storageKey: string): string | null {
  return memory.get(storageKey) ?? readStorageValue(storageKey);
}

export function setLabFeature(storageKey: string, key: LabFeatureKey, enabled: boolean): void {
  const value = serializeLabFeatures(parseLabFeatures(readRaw(storageKey)), key, enabled);
  writeStorageValue(storageKey, value);
  if (readStorageValue(storageKey) === value) memory.delete(storageKey);
  else memory.set(storageKey, value);
  window.dispatchEvent(new CustomEvent(LABS_CHANGE_EVENT, { detail: storageKey }));
}

function subscribeLabs(storageKey: string | null, onChange: () => void): () => void {
  if (!storageKey) return () => {};
  const onLocalChange = (event: Event) => {
    if ((event as CustomEvent<string>).detail === storageKey) onChange();
  };
  window.addEventListener(LABS_CHANGE_EVENT, onLocalChange);
  // ほかのタブでの変更と、localStorage.clear()（key が null）も拾う。
  const unsubscribeStorage = subscribeStorage(storageKey, () => {
    memory.delete(storageKey);
    onChange();
  });
  return () => {
    window.removeEventListener(LABS_CHANGE_EVENT, onLocalChange);
    unsubscribeStorage();
  };
}

/**
 * 今のアカウントの保存先キー。ユーザーが分からない間は `null`（すべて off）。
 *
 * メッセージの行ごとに呼ぶので、`useCurrentUser` のように取得やフォーカス時の再確認は始めず、
 * 共有のストアの値を読むだけにする（取得はアプリの外枠の `useCurrentUser` が受け持つ）。
 */
export function useLabsStorageKey(): string | null {
  // 接続先が決まっていない（同期の準備前・単体の部品のテスト）ときは、すべて off。
  const config = useOptionalCollections()?.config ?? null;
  const store = config ? getCurrentUserStore(config) : null;
  const subscribe = useCallback(
    (listener: () => void) => store?.subscribe(listener) ?? (() => {}),
    [store],
  );
  const getUserId = useCallback(() => store?.getState().currentUserId ?? null, [store]);
  const currentUserId = useSyncExternalStore(subscribe, getUserId, getUserId);
  return config && currentUserId ? labsStorageKey(config.apiBaseUrl, currentUserId) : null;
}

/** 今のアカウントの Labs の状態と、切り替える関数。 */
export function useLabFeatures(): {
  enabled: ReadonlySet<string>;
  setEnabled: ((key: LabFeatureKey, enabled: boolean) => void) | null;
} {
  const storageKey = useLabsStorageKey();
  const subscribe = useCallback(
    (onChange: () => void) => subscribeLabs(storageKey, onChange),
    [storageKey],
  );
  // 文字列をそのままスナップショットにし、同じ値なら再描画しない。
  const getSnapshot = useCallback(() => (storageKey ? readRaw(storageKey) : null), [storageKey]);
  const raw = useSyncExternalStore(subscribe, getSnapshot, () => null);
  const enabled = useMemo(() => parseLabFeatures(raw), [raw]);
  const setEnabled = useMemo(
    () =>
      storageKey ? (key: LabFeatureKey, on: boolean) => setLabFeature(storageKey, key, on) : null,
    [storageKey],
  );
  return { enabled, setEnabled };
}

/** Labs のフラグがオンか。定義に無い key は常に off。 */
export function useLabFeature(key: LabFeatureKey): boolean {
  return useLabFeatures().enabled.has(key);
}
