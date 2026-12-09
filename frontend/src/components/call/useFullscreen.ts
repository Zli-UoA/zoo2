import { type RefObject, useCallback, useSyncExternalStore } from "react";

function subscribe(onChange: () => void) {
  document.addEventListener("fullscreenchange", onChange);
  return () => document.removeEventListener("fullscreenchange", onChange);
}

/**
 * 要素を全画面で出す。`supported` が false の環境（要素の全画面を許していない WebView など）では、
 * 呼び出し側がボタンを出さない。全画面かどうかは `fullscreenchange` で追う（Esc での解除も拾う）。
 */
export function useFullscreen(ref: RefObject<HTMLElement | null>) {
  const supported =
    typeof document !== "undefined" &&
    document.fullscreenEnabled === true &&
    typeof HTMLElement !== "undefined" &&
    typeof HTMLElement.prototype.requestFullscreen === "function";
  const active = useSyncExternalStore(
    subscribe,
    () => !!ref.current && document.fullscreenElement === ref.current,
    () => false,
  );
  const toggle = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    if (document.fullscreenElement === el) void document.exitFullscreen().catch(() => {});
    else void el.requestFullscreen().catch(() => {});
  }, [ref]);
  return { supported, active, toggle };
}
