import { chromium } from "@playwright/test";

const url = process.env.BENCH_BASE_URL ?? "http://127.0.0.1:4173/";
const runs = Number(process.argv[2] ?? 5);
const label = process.argv[3] ?? "run";
const cpuRate = Number(process.env.BENCH_CPU_RATE ?? 1);
if (!Number.isSafeInteger(runs) || runs < 1 || !Number.isFinite(cpuRate) || cpuRate < 1) {
  throw new Error("Specify a positive integer run count and a CPU rate of at least 1");
}

const marks = ["shell", "sw-ready", "shell-check", "db-open", "collections-ready"];
const results = [];
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });

try {
  for (let run = 0; run < runs; run++) {
    // 各試行で HTTP キャッシュ、Service Worker、OPFS を空にする。
    const context = await browser.newContext({
      locale: "ja-JP",
      viewport: { width: 1440, height: 900 },
    });
    try {
      await context.addInitScript(() => {
        const startup = { shellMs: null, appMs: null, lcpMs: null };
        window.zooBenchStartup = startup;
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) startup.lcpMs = entry.startTime;
        }).observe({ type: "largest-contentful-paint", buffered: true });

        // DOMContentLoaded や Playwright のポーリングより先に描画されたフレームも拾う。
        function frame() {
          const app = document.querySelector("[data-app-shell] main#main-content");
          const shell = app ?? document.querySelector("[data-startup-shell]");
          if (shell) startup.shellMs ??= performance.now();
          if (app) startup.appMs = performance.now();
          else requestAnimationFrame(frame);
        }
        requestAnimationFrame(frame);
      });
      const page = await context.newPage();
      if (cpuRate > 1) {
        const cdp = await context.newCDPSession(page);
        await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpuRate });
      }
      const pageErrors = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      await page.goto(url, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => window.zooBenchStartup.appMs !== null);
      // 表示後1秒の範囲でブラウザーが報告した最新の LCP を記録する。
      await page.waitForTimeout(1_000);
      const measurement = await page.evaluate(async (names) => {
        const root = await navigator.storage?.getDirectory?.().catch(() => null);
        let hasOpfsDatabase = false;
        if (root) {
          for await (const [name, handle] of root.entries()) {
            if (
              handle.kind === "file" &&
              name.startsWith("zoo-offline-") &&
              name.endsWith(".sqlite")
            ) {
              hasOpfsDatabase = true;
              break;
            }
          }
        }
        const round = (ms) => (ms == null ? null : Math.round(ms));
        return {
          ...Object.fromEntries(
            Object.entries(window.zooBenchStartup).map(([key, value]) => [key, round(value)]),
          ),
          hasOpfsDatabase,
          marks: Object.fromEntries(
            names.map((name) => [
              name,
              round(performance.getEntriesByName(`zoo.startup.${name}`, "mark")[0]?.startTime),
            ]),
          ),
        };
      }, marks);
      results.push({ run: run + 1, ...measurement, pageErrors });
    } finally {
      await context.close();
    }
  }
  const browserVersion = browser.version();
  const median = (values) => {
    const sorted = values.filter((value) => value !== null).sort((a, b) => a - b);
    if (!sorted.length) return null;
    return (
      (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2
    );
  };
  const timings = ["shellMs", "appMs", "lcpMs"];
  console.log(
    JSON.stringify(
      {
        label,
        url,
        browserVersion,
        cpuRate,
        runs: results,
        median: {
          ...Object.fromEntries(timings.map((name) => [name, median(results.map((r) => r[name]))])),
          marks: Object.fromEntries(
            marks.map((name) => [name, median(results.map((r) => r.marks[name]))]),
          ),
        },
      },
      null,
      2,
    ),
  );
} finally {
  await browser.close();
}
