import { useSyncExternalStore } from "react";
import { readStorageValue, subscribeStorage, writeStorageValue } from "./storage";

/**
 * 「ホームを表示」。オフにすると、ホームと ActivityPub（連合）の UI をまとめて隠す。
 * 端末（ブラウザー）だけの設定で、キーは iOS の `HomeVisibilityPreference.key` とそろえる。
 */
export const HOME_VISIBLE_STORAGE_KEY = "zoo.home.visible";
const HOME_VISIBLE_CHANGE_EVENT = "zoo-home-visible-change";

// localStorage が使えない環境では、このタブの間だけ選択を覚える。
let memoryValue: boolean | null = null;

/** 既定はオン。保存値が "false" のときだけ隠す。 */
export function isHomeVisible(): boolean {
  if (memoryValue !== null) return memoryValue;
  return readStorageValue(HOME_VISIBLE_STORAGE_KEY) !== "false";
}

export function setHomeVisible(visible: boolean): void {
  memoryValue = visible;
  writeStorageValue(HOME_VISIBLE_STORAGE_KEY, String(visible));
  if (readStorageValue(HOME_VISIBLE_STORAGE_KEY) === String(visible)) memoryValue = null;
  window.dispatchEvent(new Event(HOME_VISIBLE_CHANGE_EVENT));
}

export function subscribeHomeVisible(onChange: () => void): () => void {
  const unsubscribeStorage = subscribeStorage(HOME_VISIBLE_STORAGE_KEY, () => {
    memoryValue = null;
    onChange();
  });
  window.addEventListener(HOME_VISIBLE_CHANGE_EVENT, onChange);
  return () => {
    unsubscribeStorage();
    window.removeEventListener(HOME_VISIBLE_CHANGE_EVENT, onChange);
  };
}

/** ホームと ActivityPub の UI を出すか。設定の変更は、開いている画面とほかのタブにすぐ反映する。 */
export function useHomeVisible(): boolean {
  return useSyncExternalStore(subscribeHomeVisible, isHomeVisible, () => true);
}
