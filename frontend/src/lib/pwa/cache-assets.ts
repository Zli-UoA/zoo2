/** Capture late assets without resending the full list on API/Electric polling. */
export function startAssetCaching(): () => void {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return () => {};
  let stopped = false;
  let controller: ServiceWorker | null = null;
  const known = new Set<string>();
  const sent = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let idleId: number | undefined;
  const collect = (entries: readonly PerformanceEntry[]) => {
    const size = known.size;
    for (const entry of entries) {
      try {
        const url = new URL(entry.name);
        if (url.origin === window.location.origin && url.pathname.startsWith("/assets/"))
          known.add(url.pathname);
      } catch {
        /* Ignore malformed resource URLs. */
      }
    }
    return known.size !== size;
  };
  const send = () => {
    if (stopped || !navigator.serviceWorker.controller) return;
    if (controller !== navigator.serviceWorker.controller) {
      controller = navigator.serviceWorker.controller;
      sent.clear();
    }
    collect(performance.getEntriesByType("resource"));
    const pending = [...known].filter((url) => !sent.has(url));
    for (let offset = 0; offset < pending.length; offset += 200) {
      const urls = pending.slice(offset, offset + 200);
      controller.postMessage({ type: "CACHE_ASSETS", urls });
      urls.forEach((url) => sent.add(url));
    }
  };
  // 起動中に全アセットの再取得を始めないよう、送信はアイドル時に寄せる。
  const scheduleSend = () => {
    if (timer !== undefined || idleId !== undefined) return;
    const run = () => {
      timer = undefined;
      idleId = undefined;
      send();
    };
    if (typeof requestIdleCallback === "function") {
      idleId = requestIdleCallback(run, { timeout: 4_000 });
    } else {
      timer = setTimeout(run, 300);
    }
  };
  const observer =
    typeof PerformanceObserver === "undefined"
      ? null
      : new PerformanceObserver((entries) => {
          if (!collect(entries.getEntries())) return;
          scheduleSend();
        });
  observer?.observe({ type: "resource", buffered: true });
  const timers = [setTimeout(scheduleSend, 1_000), setTimeout(scheduleSend, 4_000)];
  navigator.serviceWorker.addEventListener("controllerchange", scheduleSend);
  window.addEventListener("load", scheduleSend);
  void navigator.serviceWorker.ready.then(scheduleSend).catch(() => {});
  return () => {
    stopped = true;
    observer?.disconnect();
    clearTimeout(timer);
    if (idleId !== undefined && typeof cancelIdleCallback === "function")
      cancelIdleCallback(idleId);
    timers.forEach(clearTimeout);
    navigator.serviceWorker.removeEventListener("controllerchange", scheduleSend);
    window.removeEventListener("load", scheduleSend);
  };
}
