import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("the tester references every operation in the public Bridge", () => {
  const [, bridge] = read("../../sdk/src/zap.ts").match(/export interface ZapBridge \{([\s\S]*?)\n\}/);
  const methods = new Set(Array.from(bridge.matchAll(/^  (\w+)(?:<|\()/gm), ([, name]) => name));
  const tester = read("./bundle/tester.js");
  for (const name of methods) assert.match(tester, new RegExp(`\\bapi\\.${name}\\(`), name);
});

for (const [engine, crypto] of [["SubtleCrypto", webcrypto], ["custom-scheme fallback", {}]]) {
  test(`matches the RFC 7636 S256 test vector with ${engine}`, async () => {
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const digest = await runInNewContext(read("./bundle/pkce.js") + "\nzapTesterChallenge(verifier)", {
      TextEncoder,
      crypto,
      verifier,
    });
    assert.equal(Buffer.from(digest).toString("base64url"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });
}

for (const platform of ["android", "ios"]) {
  test(`checks bundled pages and strips the ephemeral ${platform} host before sharing`, async () => {
    const window = {};
    window.top = window;
    const origin = platform === "ios" ? "zap-app://session" : "https://session.zap-runtime.invalid";
    const location = new URL(origin + "/probe.html?step=2#C++");
    const visits = [];
    location.assign = location.replace = (url) => visits.push(url);
    const host = {
      async postMessage(raw) {
        const { method, args, id, token } = JSON.parse(raw);
        const result = method === "share" ? args.url : method === "validatePage" && args.path === "probe.html";
        if (platform === "ios") return JSON.stringify(result);
        window.zapReceive({ type: "reply", id, token, result });
      },
    };
    if (platform === "android") window.ZapNative = host;
    else window.webkit = { messageHandlers: { zap: host } };
    runInNewContext(read("../../ios/Sources/Resources/zap-bridge.js"), {
      window, location, URL, crypto: webcrypto, TextEncoder, addEventListener() {},
    });
    assert.equal(await window.zap.share({ url: location.href }), "probe.html?step=2#C++");
    for (const url of ["./probe.html", origin + ".other/probe.html", origin + ":9000/probe.html"]) {
      assert.equal(await window.zap.share({ url }), url);
    }
    for (const name of ["navigateTo", "redirectTo", "reLaunch", "switchTab"]) {
      for (const url of ["missing.html", "sample.json", "https://other/probe.html"]) {
        await assert.rejects(window.zap[name]({ url }), /ZAP_INVALID_ROUTE/);
      }
      assert.equal(await window.zap[name]({ url: "./probe.html?step=2#C++" }), true);
    }
    assert.deepEqual(visits, Array(4).fill(location.href));
  });

  test(`reads bundled JSON and Wasm through the ${platform} Bridge`, async () => {
    const files = new Map(["sample.json", "sample.wasm"].map((path) => [
      path, readFileSync(new URL(`./bundle/${path}`, import.meta.url)),
    ]));
    const chunkSize = 192 * 1024;
    files.set("large.json", Buffer.from(" ".repeat(chunkSize) + "{}"));
    files.set("exact.json", Buffer.alloc(chunkSize, 32));
    const window = {};
    window.top = window;
    const host = {
      async postMessage(raw) {
        const { method, args, id, token } = JSON.parse(raw);
        assert.equal(method, "readAssetChunk");
        const data = files.get(args.path);
        const result = data.subarray(args.offset, args.offset + chunkSize).toString("base64");
        if (platform === "ios") return JSON.stringify(result);
        window.zapReceive({ type: "reply", id, token, result });
      },
    };
    if (platform === "android") window.ZapNative = host;
    else window.webkit = { messageHandlers: { zap: host } };
    runInNewContext(read("../../ios/Sources/Resources/zap-bridge.js"), {
      window, crypto: webcrypto, TextEncoder, Blob, Response, atob, addEventListener() {},
    });
    const json = await window.zap.readAsset({ path: "sample.json" });
    assert.equal(json.headers.get("Content-Type"), "application/json");
    assert.equal((await json.json()).message, "ZAP 同梱データ");
    const wasm = await window.zap.readAsset({ path: "sample.wasm" });
    assert.equal(wasm.headers.get("Content-Type"), "application/wasm");
    await WebAssembly.instantiateStreaming(wasm);
    assert.deepEqual(await (await window.zap.readAsset({ path: "large.json" })).json(), {});
    assert.equal((await (await window.zap.readAsset({ path: "exact.json" })).arrayBuffer()).byteLength, chunkSize);
  });
}

test("fetch requires an enforced CSP violation for this destination", async () => {
  async function diagnose(event, response = false) {
    let listener;
    let timeout;
    const context = {
      URL, AbortController,
      document: {
        addEventListener(_, callback) { listener = callback; },
        removeEventListener(_, callback) {
          assert.equal(callback, listener);
          listener = undefined;
        },
      },
      setTimeout(callback) { timeout = callback; },
      clearTimeout() { timeout = undefined; },
      async fetch() {
        if (response) return new Response();
        setImmediate(() => {
          if (event) listener(event);
          timeout();
        });
        throw new TypeError("Failed to fetch");
      },
    };
    const result = await runInNewContext(read("./bundle/diagnostics.js") + "\nzapTesterFetchDiagnosis()", context);
    assert.equal(listener, undefined);
    assert.equal(timeout, undefined);
    return result;
  }
  const csp = {
    isTrusted: true, disposition: "enforce", effectiveDirective: "connect-src", blockedURI: "https://example.org",
  };
  assert.match(await diagnose(csp), /^PASS/);
  assert.match(await diagnose(null, true), /^FAIL/);
  for (const event of [null, { ...csp, isTrusted: false }, { ...csp, disposition: "report" },
    { ...csp, blockedURI: "https://example.net" }, { ...csp, effectiveDirective: "img-src" }]) {
    assert.match(await diagnose(event), /^判定不可/);
  }
});
