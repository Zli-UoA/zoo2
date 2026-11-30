export const MUNHWAO_FILTER_STORAGE_KEY = "zoo-munhwao-filter";
const MUNHWAO_FILTER_CHANGE_EVENT = "zoo-munhwao-filter-change";

// Fallback for environments where localStorage is unavailable or throws.
let memoryOverride: boolean | null = null;

/**
 * Returns whether the `ko-KP` Munhwaŏ input filter is enabled.
 * Enabled by default so switching to `ko-KP` provides the filter immediately,
 * while users can turn it off in Settings at any time.
 */
export function isMunhwaoFilterEnabled(): boolean {
  if (memoryOverride !== null) return memoryOverride;
  try {
    return window.localStorage.getItem(MUNHWAO_FILTER_STORAGE_KEY) !== "off";
  } catch {
    return true;
  }
}

export function setMunhwaoFilterEnabled(enabled: boolean): void {
  try {
    window.localStorage.setItem(MUNHWAO_FILTER_STORAGE_KEY, enabled ? "on" : "off");
    memoryOverride = null;
  } catch {
    memoryOverride = enabled;
  }
  try {
    window.dispatchEvent(new Event(MUNHWAO_FILTER_CHANGE_EVENT));
  } catch {}
}

/** Subscribe to filter preference changes across components and browser tabs. */
export function subscribeMunhwaoFilterPreference(onChange: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === MUNHWAO_FILTER_STORAGE_KEY) {
      memoryOverride = null;
      onChange();
    }
  };
  window.addEventListener(MUNHWAO_FILTER_CHANGE_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(MUNHWAO_FILTER_CHANGE_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}
