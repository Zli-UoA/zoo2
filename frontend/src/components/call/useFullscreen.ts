import { type RefObject, useCallback, useSyncExternalStore } from "react";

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
  // 通話の画面を別のウィンドウに出しているときは、そのウィンドウの文書で全画面を扱う
  const subscribe = useCallback(
    (onChange: () => void) => {
      const doc = ref.current?.ownerDocument ?? document;
      doc.addEventListener("fullscreenchange", onChange);
      return () => doc.removeEventListener("fullscreenchange", onChange);
    },
    [ref],
  );
  const active = useSyncExternalStore(
    subscribe,
    () => !!ref.current && ref.current.ownerDocument.fullscreenElement === ref.current,
    () => false,
  );
  const toggle = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const doc = el.ownerDocument;
    if (doc.fullscreenElement === el) void doc.exitFullscreen().catch(() => {});
    else void el.requestFullscreen().catch(() => {});
  }, [ref]);
  return { supported, active, toggle };
}
