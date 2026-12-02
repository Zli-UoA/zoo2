// From the frontend directory:
// node scripts/bench-readstate.mjs --baseline origin/main
// node scripts/bench-readstate.mjs
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { createServer } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const hook = "src/components/chat/messages/useMessageReadState.ts";
const baseline = process.argv[2] === "--baseline" ? process.argv[3] : null;
if (process.argv.length > 2 && !baseline) throw new Error("Usage: --baseline <git ref>");
const source = baseline
  ? execFileSync("git", ["show", `${baseline}:frontend/${hook}`], { cwd: root, encoding: "utf8" })
  : null;
const latencyMs = 40;
const samples = 10;

const harness = `
import { createElement, useLayoutEffect } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { CollectionsProvider } from "/src/lib/electric/collections-context.tsx";
import { DEFAULT_CONFIG } from "/src/lib/config.ts";
import { useMessageReadState } from "/${hook}";

const bundle = { config: { ...DEFAULT_CONFIG, apiBaseUrl: location.origin, telemetryEnabled: false } };
const messages = [];
const readAt = "2026-01-01T00:00:10Z";
const host = document.createElement("main");
document.body.append(host);
const root = createRoot(host);
const getCalls = [];
const requests = [];
let wallClock = Date.now();
Date.now = () => wallClock;

const originalFetch = window.fetch.bind(window);
window.fetch = (input, init) => {
  if (!(typeof input === "string" && input.endsWith("/read-state"))) {
    return originalFetch(input, init);
  }
  if (init.method !== "GET") throw new Error("Unexpected " + init.method);
  getCalls.push(input);
  const reply = new Promise((resolve) => setTimeout(() => resolve(
    Response.json({ last_read_at: readAt, has_unread: false }),
  ), ${latencyMs}));
  requests.push(reply);
  return reply;
};

function Probe({ channel, record }) {
  const { lastRead } = useMessageReadState(channel, "bench-user", messages, false);
  useLayoutEffect(() => {
    if (lastRead === Date.parse(readAt)) record();
  }, [lastRead, record]);
  return null;
}

async function visit(channel) {
  const startedAt = performance.now();
  const before = getCalls.length;
  const elapsedMs = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("No read position for " + channel)), 5000);
    const record = () => {
      clearTimeout(timeout);
      resolve(performance.now() - startedAt);
    };
    flushSync(() => root.render(createElement(
      CollectionsProvider, { value: bundle },
      createElement(Probe, { key: channel, channel, record }),
    )));
  });
  // Let effects and auth preparation dispatch the GET, then settle it before changing channels.
  await new Promise((resolve) => setTimeout(resolve, 0));
  await Promise.all(requests.splice(0));
  await new Promise((resolve) => requestAnimationFrame(resolve));
  return { gets: getCalls.length - before, elapsedMs };
}

window.runReadStateBench = async () => {
  const results = { cold: [], fresh: [], stale: [] };
  for (let index = 0; index < ${samples}; index += 1) {
    const channel = "bench-" + index;
    results.cold.push(await visit(channel));
    await visit("other");
    results.fresh.push(await visit(channel));
    await visit("other");
    wallClock += 31_000;
    results.stale.push(await visit(channel));
  }
  return results;
};
`;

const server = await createServer({
  root,
  configFile: false,
  logLevel: "error",
  resolve: { tsconfigPaths: true, alias: { buffer: "buffer/" } },
  server: { port: 0, host: "127.0.0.1" },
  plugins: [
    {
      name: "bench-readstate",
      enforce: "pre",
      resolveId(id) {
        if (id === "virtual:bench-readstate") return "\0virtual:bench-readstate";
      },
      load(id) {
        if (id === "\0virtual:bench-readstate") return harness;
        if (source !== null && id === root + hook) return source;
      },
      configureServer(vite) {
        vite.middlewares.use("/bench-readstate.html", (_request, response) => {
          response.setHeader("Content-Type", "text/html; charset=utf-8");
          response.end(
            '<!doctype html><script type="module" src="/@id/virtual:bench-readstate"></script>',
          );
        });
      },
    },
  ],
});

try {
  await server.listen();
  const browser = await chromium.launch(
    process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: "chromium" },
  );
  try {
    const page = await browser.newPage();
    page.on("pageerror", (error) => console.error(error.message));
    await page.goto(new URL("bench-readstate.html", server.resolvedUrls.local[0]).href);
    await page.waitForFunction(() => typeof window.runReadStateBench === "function");
    const results = await page.evaluate(() => window.runReadStateBench());
    const scenarios = Object.fromEntries(
      Object.entries(results).map(([scenario, runs]) => {
        const times = runs.map(({ elapsedMs }) => elapsedMs).sort((a, b) => a - b);
        const median = (times[samples / 2 - 1] + times[samples / 2]) / 2;
        return [scenario, { gets: runs.map(({ gets }) => gets), medianMs: +median.toFixed(1) }];
      }),
    );
    console.log(JSON.stringify({ baseline, latencyMs, samples, scenarios }, null, 2));
  } finally {
    await browser.close();
  }
} finally {
  await server.close();
}
