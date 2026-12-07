/**
 * 起動の各段階を `performance.mark` に残す。
 *
 * 描画（ShellSkeleton / StartupShell）と DB 利用（OfflineProvider）の境界を
 * 計測で分けるため、名前は bench-startup.mjs と共有する。
 * マークは1ページロードにつき1回だけ。再試行やアカウント切替で上書きしない。
 */
export const STARTUP_MARKS = {
  shell: "zoo.startup.shell",
  swReady: "zoo.startup.sw-ready",
  shellCheck: "zoo.startup.shell-check",
  dbOpen: "zoo.startup.db-open",
  collectionsReady: "zoo.startup.collections-ready",
} as const;

export type StartupMark = keyof typeof STARTUP_MARKS;

const marked = new Set<StartupMark>();

export function markStartup(phase: StartupMark): void {
  if (marked.has(phase)) return;
  marked.add(phase);
  if (typeof performance === "undefined" || typeof performance.mark !== "function") return;
  try {
    performance.mark(STARTUP_MARKS[phase]);
  } catch {
    // 計測はアプリの起動を妨げない。
  }
}
