import { useSyncExternalStore } from "react";

let available = false;
const listeners = new Set<() => void>();

/** 新しい版の画面があるかを、検知 (AppUpdateNotice) と表示 (レールのアイコン) で共有する。 */
export function setAppUpdateAvailable(value: boolean) {
  if (available === value) return;
  available = value;
  for (const listener of listeners) listener();
}

export function useAppUpdateAvailable(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => available,
    () => false,
  );
}
