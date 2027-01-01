import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import http from "node:http";
import { chromium, firefox } from "@playwright/test";

const warm = process.argv.includes("--warm");
// RC の OPFS worker は opener と同じパッケージビルドかを init で検証する。
const persistencePackage = JSON.parse(
  await readFile(
    new URL(
      "../node_modules/@tanstack/browser-db-sqlite-persistence/package.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const openerVersion = `@tanstack/browser-db-sqlite-persistence@${persistencePackage.version}`;
const assets = new URL("../dist/client/assets/", import.meta.url);
const workerName = (await readdir(assets)).find((name) => /^opfs-worker-.*\.js$/.test(name));
assert.ok(workerName, "Run pnpm build before this test");
const wasmName = (await readdir(assets)).find((name) => /^wa-sqlite-.*\.wasm$/.test(name));
assert.ok(wasmName, "Run pnpm build before this test");
const workerSource = await readFile(new URL(workerName, assets));
const wasmSource = await readFile(new URL(wasmName, assets));
const sw = await readFile(new URL("../public/sw.js", import.meta.url), "utf8");
// Simulate the already-deployed version: Cache API versioning without HTTP cache busting.
const previousSW = sw
  .replace(
    'if (!POLICY_VERSION) return fetch(request, { cache: "reload" });',
    "return fetch(request);",
  )
  .replace("`zoo-shell-v3-${POLICY_VERSION}-`", "`zoo-shell-${POLICY_VERSION}-`");
let swSource = sw;
// Serve the production registration module, without introducing a separate test implementation.
const registrationSource = stripTypeScriptTypes(
  await readFile(new URL("../src/lib/pwa/worker-registration.ts", import.meta.url), "utf8"),
);
const nginx = await readFile(new URL("../../infra/frontend-nginx.conf", import.meta.url), "utf8");
// Android の再認証の案内のページ（/android/reauth-callback。script を持たない）の CSP は SPA と別なので数えない。
// Zoo NSH（/nsh/）の CSP も NSH 専用で、SPA の文書・Worker と一致させる対象ではないため数えない。
const policies = [...nginx.matchAll(/add_header Content-Security-Policy "([^"]+)" always;/g)]
  .map((match) => match[1].replace(/\$\{CSP_[A-Z0-9_]+\}/g, ""))
  .filter(
    (policy) =>
      !policy.startsWith("default-src 'none'") &&
      !policy.includes("script-src 'self' 'wasm-unsafe-eval' blob:;"),
  );
assert.equal(policies.length, 2);
for (const policy of policies)
  assert.equal(policies[0], policy, "Document and Worker policies must agree");
const oldPolicy = policies[0]
  .replace(" 'wasm-unsafe-eval'", "")
  .replace("connect-src 'self' data:", "connect-src 'self'");
let policy = policies[0];
const originalHtml =
  '<!doctype html><title>SQLite CSP test</title><script type="module" src="/assets/index-fixture.js"></script>';
let html = originalHtml;
let servedWorkerName = workerName;
let failEntryPrecache = false;
const unopenedChunk = "/assets/Dialog-before-update.js";
let serveUnopenedChunk = false;
let caseLabel = "";
let caseStarted = performance.now();
let requestLog = [];
const server = http.createServer((request, response) => {
  const started = performance.now();
  const entry = { path: request.url, startMs: Math.round(started - caseStarted) };
  requestLog.push(entry);
  if (requestLog.length > 30) requestLog.shift();
  response.once("close", () => {
    entry.durationMs = Math.round(performance.now() - started);
    entry.status = response.statusCode;
    entry.finished = response.writableFinished;
  });
  response.setHeader("Content-Security-Policy", policy);
  const requestURL = new URL(request.url, "http://localhost");
  const path = requestURL.pathname;
  if (
    failEntryPrecache &&
    path === "/assets/index-failed.js" &&
    requestURL.searchParams.has("__zoo_policy")
  ) {
    response.writeHead(503).end("precache unavailable");
    return;
  }
  response.setHeader(
    "Content-Type",
    path === "/" || path === "/index.html" || path.startsWith("/channels/")
      ? "text/html"
      : "text/javascript",
  );
  response.setHeader(
    "Cache-Control",
    path === `/assets/${servedWorkerName}` ? "public, max-age=31536000, immutable" : "no-store",
  );
  if (path === "/" || path === "/index.html" || path.startsWith("/channels/")) response.end(html);
  else if (path === "/pwa-assets.json")
    response.end(
      JSON.stringify({
        entry: html.match(/\/assets\/index-[^"'?#]+\.js/)[0],
        assets: [
          html.match(/\/assets\/index-[^"'?#]+\.js/)[0],
          `/assets/${servedWorkerName}`,
          `/assets/${wasmName}`,
          ...(serveUnopenedChunk ? [unopenedChunk] : []),
        ],
      }),
    );
  else if (path === "/sw.js") response.end(swSource);
  else if (path === "/assets/registration.js") response.end(registrationSource);
  else if (path === unopenedChunk) {
    if (serveUnopenedChunk) response.end('export default "old dialog";');
    else response.writeHead(404).end();
  } else if (path === `/assets/${servedWorkerName}`) response.end(workerSource);
  else if (path === `/assets/${wasmName}`) {
    response.setHeader("Content-Type", "application/wasm");
    response.end(wasmSource);
  } else if (path === `/assets/${workerName}`) response.writeHead(404).end();
  else response.end("");
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const registrationAttempts = new WeakMap();
async function registerAndControl(page, legacy = false) {
  const attempt = (registrationAttempts.get(page) ?? 0) + 1;
  registrationAttempts.set(page, attempt);
  const started = performance.now();
  try {
    return await registerAndWaitForControl(page, legacy);
  } catch (error) {
    let timer;
    try {
      const state = await Promise.race([
        page.evaluate(async () => {
          const describe = (worker) =>
            worker ? { scriptURL: worker.scriptURL, state: worker.state } : null;
          const registrations = await navigator.serviceWorker.getRegistrations();
          const controller = navigator.serviceWorker.controller;
          return {
            controller: describe(controller),
            registrations: registrations.map((registration) => ({
              installing: describe(registration.installing),
              waiting: describe(registration.waiting),
              active: describe(registration.active),
              controlled: controller !== null && controller === registration.active,
            })),
          };
        }),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("登録状態の診断が2秒で終了しませんでした")),
            2_000,
          );
        }),
      ]);
      console.error(`${caseLabel}: 登録${attempt}回目の失敗時の状態`, state);
    } catch (diagnosticError) {
      console.error(`${caseLabel}: 登録状態を取得できませんでした`, diagnosticError.message);
    } finally {
      clearTimeout(timer);
    }
    console.error(`${caseLabel}: 失敗時の直近HTTP要求`, requestLog);
    throw error;
  } finally {
    console.log(`${caseLabel}: 登録${attempt}回目 ${Math.round(performance.now() - started)}ms`);
  }
}
async function registerAndWaitForControl(page, legacy) {
  const scriptURL = await page.evaluate(async (legacy) => {
    const { registerWorker, prepareOfflineWorker } = await import("/assets/registration.js");
    if (!legacy) await prepareOfflineWorker();
    const registration = legacy
      ? await navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" })
      : await registerWorker();
    return (
      registration.installing?.scriptURL ??
      registration.waiting?.scriptURL ??
      registration.active?.scriptURL
    );
  }, legacy);
  assert.ok(scriptURL?.includes(legacy ? "/sw.js" : "/sw.js?v="));
  await page.waitForFunction(
    (url) => navigator.serviceWorker.controller?.scriptURL === url,
    scriptURL,
  );
  return scriptURL;
}
const sqliteProbe = async ({
  workerName,
  openerVersion,
  wasmName,
  databaseName = "csp-test.sqlite",
}) => {
  async function connect() {
    const worker = new Worker(`/assets/${workerName}`);
    let sequence = 0;
    function request(payload) {
      const requestId = String(++sequence);
      return new Promise((resolve, reject) => {
        // 初回の WASM コンパイルと OPFS 起動は、共有 CI runner の負荷に左右される。
        // SQL 実行の制限は維持し、初期化だけ余裕を持たせる。
        const timeoutMs = payload.type === "init" ? 60_000 : 8_000;
        const timeout = setTimeout(() => {
          worker.terminate();
          reject(new Error(`SQLite Worker ${payload.type} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        worker.onmessage = ({ data }) => {
          if (data.requestId !== requestId) return;
          clearTimeout(timeout);
          if (data.ok) resolve(data.rows);
          else reject(new Error(data.error));
        };
        worker.onerror = (event) => {
          clearTimeout(timeout);
          worker.terminate();
          reject(new Error(event.message));
        };
        worker.postMessage({ params: [], ...payload, requestId });
      });
    }
    try {
      await request({
        type: "init",
        databaseName,
        vfsName: "opfs",
        wasmUrl: `/assets/${wasmName}`,
        packageVersion: openerVersion,
      });
      return { worker, request };
    } catch (error) {
      // The warm-cache test deliberately starts a CSP-blocked worker. It must
      // not survive that rejected probe and interfere with the upgraded page.
      worker.terminate();
      throw error;
    }
  }
  const first = await connect();
  await first.request({ type: "execute", sql: "CREATE TABLE messages (content TEXT)" });
  await first.request({
    type: "execute",
    sql: "INSERT INTO messages VALUES (?)",
    params: ["保存確認"],
  });
  await first.request({ type: "close" });
  first.worker.terminate();
  const second = await connect();
  try {
    return await second.request({ type: "execute", sql: "SELECT content FROM messages" });
  } finally {
    await second.request({ type: "close" });
    second.worker.terminate();
  }
};
try {
  const modes = warm
    ? [
        "versioned",
        "legacy",
        "same-policy-update",
        "lazy-assets-update",
        "reload-assets-update",
        "reload-cache-failure",
      ]
    : ["cold"];
  for (const engine of [firefox, chromium]) {
    const launchStarted = performance.now();
    const browser = await engine.launch();
    console.log(
      `${engine.name()}: ブラウザー起動 ${Math.round(performance.now() - launchStarted)}ms`,
    );
    try {
      // サーバー状態を共有するため直列に進め、保存領域はケースごとに分離する。
      for (const mode of modes) {
        caseLabel = `${engine.name()}: ${mode}`;
        caseStarted = performance.now();
        requestLog = [];
        html = originalHtml;
        servedWorkerName = workerName;
        failEntryPrecache = false;
        serveUnopenedChunk = mode === "same-policy-update" || mode === "versioned";
        console.log(`${engine.name()}: starting ${mode} CSP check`);
        const legacy = mode === "legacy";
        swSource = mode === "same-policy-update" ? previousSW : sw;
        const context = await browser.newContext();
        try {
          const page = await context.newPage();
          console.log(`${caseLabel}: ページ作成 ${Math.round(performance.now() - caseStarted)}ms`);
          const label = `${engine.name()}: ${warm ? `warm-cache ${legacy ? "legacy" : "versioned"}` : "cold-cache"}`;
          console.log(`${label}: starting SQLite CSP test`);
          page.on("pageerror", (error) => console.error(`${label}: ${error.message}`));
          page.on("console", (message) => {
            if (message.type() === "error") console.error(`${label}: ${message.text()}`);
          });
          policy = warm ? oldPolicy : policies[0];
          await page.goto(origin);
          if (warm) {
            const oldURL = await registerAndControl(page, legacy);
            await assert.rejects(
              page.evaluate(sqliteProbe, { workerName, openerVersion, wasmName }),
              /Aborted|blocked by CSP/,
            );
            await page.waitForFunction(
              async (path) => !!(await caches.match(path)),
              `/assets/${workerName}`,
            );
            assert.equal(
              await page.evaluate(
                async (path) => (await caches.match(path)).headers.get("content-security-policy"),
                `/assets/${workerName}`,
              ),
              oldPolicy,
            );
            const oldCaches = await page.evaluate(() => caches.keys());
            const oldPolicyTab = mode === "versioned" ? await context.newPage() : null;
            if (oldPolicyTab) {
              await oldPolicyTab.goto(origin);
              await oldPolicyTab.waitForFunction(
                (url) => navigator.serviceWorker.controller?.scriptURL === url,
                oldURL,
              );
              serveUnopenedChunk = false;
            }
            policy = policies[0];
            await page.reload();
            const newURL = await registerAndControl(page);
            assert.notEqual(
              newURL,
              oldURL,
              "CSP-only deployments must replace the SW registration",
            );
            if (mode === "versioned") {
              await page.evaluate(
                async ({ path, scriptURL }) => {
                  const policy = new URL(scriptURL).searchParams.get("v");
                  const names = await caches.keys();
                  for (const name of names.filter((name) =>
                    name.startsWith(`zoo-shell-v3-${policy}-`),
                  )) {
                    await (await caches.open(name)).delete(path);
                  }
                },
                { path: `/assets/${workerName}`, scriptURL: newURL },
              );
              assert.deepEqual(
                await page.evaluate(sqliteProbe, {
                  workerName,
                  openerVersion,
                  wasmName,
                  databaseName: "csp-first-open.sqlite",
                }),
                [{ content: "保存確認" }],
                "SQLite opens before reloading under the updated policy",
              );
            }
            if (oldPolicyTab) {
              await oldPolicyTab.waitForFunction(
                (url) => navigator.serviceWorker.controller?.scriptURL === url,
                newURL,
              );
              await context.setOffline(true);
              try {
                assert.equal(
                  await oldPolicyTab.evaluate(
                    async (path) => (await import(path)).default,
                    unopenedChunk,
                  ),
                  "old dialog",
                  "The old document can import its cached page chunk offline after a CSP update",
                );
              } finally {
                await context.setOffline(false);
                await oldPolicyTab.close();
              }
            }
            await page.reload();
            await registerAndControl(page);
            await page.evaluate(async () => {
              const { reloadIfShellUpdated } = await import("/assets/registration.js");
              await reloadIfShellUpdated();
            });
            await page.waitForFunction(async (oldNames) => {
              const names = await caches.keys();
              return oldNames.every((name) => !names.includes(name));
            }, oldCaches);
          }
          if (mode === "same-policy-update") {
            // The previous PR updates the SW/CSP, yet immutable HTTP responses still carry old CSP.
            await assert.rejects(
              page.evaluate(sqliteProbe, { workerName, openerVersion, wasmName }),
              /Aborted|blocked by CSP/,
            );
            const previousURL = await page.evaluate(
              () => navigator.serviceWorker.controller.scriptURL,
            );
            const oldTab = await context.newPage();
            await oldTab.goto(origin);
            await oldTab.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
            await oldTab.evaluate(() => {
              window.previousController = navigator.serviceWorker.controller;
            });
            html = originalHtml.replace("index-fixture.js", "index-updated.js");
            servedWorkerName = "opfs-worker-updated.js";
            serveUnopenedChunk = false;
            swSource = sw;
            await page.goto(`${origin}/channels/updated`);
            const updatedURL = await registerAndControl(page);
            assert.equal(updatedURL, previousURL, "SW code updates must work without a CSP change");
            assert.equal(
              await page.locator('script[type="module"]').getAttribute("src"),
              "/assets/index-fixture.js",
            );
            await oldTab.waitForFunction(
              () => navigator.serviceWorker.controller !== window.previousController,
            );
            const oldAsset = await oldTab.evaluate(async (path) => {
              const cachesInfo = await Promise.all(
                (await caches.keys()).map(async (name) => {
                  const cache = await caches.open(name);
                  return {
                    name,
                    asset: !!(await cache.match(path)),
                    retired: await (await cache.match("/__zoo_shell_retired__"))?.json(),
                  };
                }),
              );
              return { status: (await fetch(path)).status, cachesInfo };
            }, `/assets/${workerName}`);
            if (oldAsset.status !== 200) console.error(caseLabel, oldAsset, requestLog.slice(-8));
            assert.equal(
              oldAsset.status,
              200,
              "The old document can still fetch its cached asset after the origin removes it",
            );
            assert.equal(
              await oldTab.evaluate(async (path) => (await import(path)).default, unopenedChunk),
              "old dialog",
              "The old document can first import a lazy chunk after the deployment",
            );
            await oldTab.close();
            const reloading = page.waitForNavigation({ waitUntil: "domcontentloaded" });
            await page
              .evaluate(async () => {
                const { reloadIfShellUpdated } = await import("/assets/registration.js");
                await reloadIfShellUpdated();
              })
              .catch((error) => {
                if (!error.message.includes("Execution context was destroyed")) throw error;
              });
            await reloading;
            assert.equal(
              await page.locator('script[type="module"]').getAttribute("src"),
              "/assets/index-updated.js",
            );
            await registerAndControl(page);
          }
          if (mode === "lazy-assets-update") {
            // Same SW, new build: the running old page never requests the new lazy worker.
            html = originalHtml.replace("index-fixture.js", "index-lazy.js");
            servedWorkerName = "opfs-worker-lazy.js";
            await page.goto(`${origin}/channels/lazy`);
            assert.equal(
              await page.locator('script[type="module"]').getAttribute("src"),
              "/assets/index-fixture.js",
            );
            await page.waitForFunction(async () => {
              const index = await caches.match("/index.html");
              return index && (await index.text()).includes("index-lazy.js");
            });
            await context.setOffline(true);
            await page.reload();
            assert.equal(
              await page.locator('script[type="module"]').getAttribute("src"),
              "/assets/index-lazy.js",
            );
          }
          if (mode === "reload-assets-update") {
            html = originalHtml.replace("index-fixture.js", "index-reloaded.js");
            servedWorkerName = "opfs-worker-reloaded.js";
            await page.reload();
            assert.equal(
              await page.locator('script[type="module"]').getAttribute("src"),
              "/assets/index-reloaded.js",
            );
            await page.waitForFunction(async () => {
              const index = await caches.match("/index.html");
              return index && (await index.text()).includes("index-reloaded.js");
            });
            await context.setOffline(true);
            await page.reload();
            assert.equal(
              await page.locator('script[type="module"]').getAttribute("src"),
              "/assets/index-reloaded.js",
            );
          }
          if (mode === "reload-cache-failure") {
            html = originalHtml.replace("index-fixture.js", "index-failed.js");
            failEntryPrecache = true;
            await page.reload();
            await registerAndControl(page);
            assert.equal(
              await page.locator('script[type="module"]').getAttribute("src"),
              "/assets/index-failed.js",
            );
            assert.equal(
              await page.evaluate(async () => {
                const { reloadIfShellUpdated } = await import("/assets/registration.js");
                return reloadIfShellUpdated();
              }),
              false,
              "A failed precache must leave the current network document open",
            );
            assert.match(
              await page.evaluate(async () => (await caches.match("/index.html")).text()),
              /index-fixture/,
            );
          }
          const rows = await page.evaluate(sqliteProbe, {
            workerName: servedWorkerName,
            openerVersion,
            wasmName,
          });
          assert.deepEqual(rows, [{ content: "保存確認" }]);
          if (warm) {
            const cachedPolicy = await page.evaluate(async (path) => {
              const policy = new URL(navigator.serviceWorker.controller.scriptURL).searchParams.get(
                "v",
              );
              for (const cacheName of await caches.keys()) {
                if (!cacheName.startsWith(`zoo-shell-v3-${policy}-`)) continue;
                const response = await caches.match(path, { cacheName });
                if (response) return response.headers.get("content-security-policy");
              }
              return null;
            }, `/assets/${servedWorkerName}`);
            assert.equal(cachedPolicy, policies[0], "Cached Worker must retain the new CSP");
            await context.setOffline(true);
            await page.reload();
            await registerAndControl(page);
            assert.equal(
              await page.title(),
              "SQLite CSP test",
              "Updated shell must still work offline",
            );
          }
          console.log(
            `${engine.name()}: ${warm ? `warm-cache ${mode} CSP upgrade and offline reload` : "cold-cache SQLite persistence"} passed`,
          );
        } finally {
          await context.close();
        }
      }
    } finally {
      await browser.close();
    }
  }
} finally {
  await new Promise((resolve) => server.close(resolve));
}
