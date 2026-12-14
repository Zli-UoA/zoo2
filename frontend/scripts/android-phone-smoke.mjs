// Execute the shipped bundle without Node globals: WebView must boot before any call is made.
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import vm from "node:vm";
const messages = [];
const window = { ZooNativePhone: { postMessage: (message) => messages.push(JSON.parse(message)) } };
vm.runInNewContext(
  await readFile(
    new URL(
      "../../frontend-compose/androidApp/build/generated/phone-engine/engine.js",
      import.meta.url,
    ),
    "utf8",
  ),
  { window },
  { timeout: 1000 },
);
assert.deepEqual(messages, [{ event: "loaded" }]);
assert.equal(typeof window.ZooPhone.execute, "function");
window.ZooPhone.execute(1, "test-token", "close", {});
await new Promise(setImmediate);
assert.deepEqual(messages.at(-1), {
  token: "test-token",
  event: "result",
  payload: { id: 1, ok: true },
});
// AI ノイズ除去の worklet と wasm は、WebView が返す固定のパスで読み、engine.js の隣に別ファイルで出す
const engine = await readFile(
  new URL(
    "../../frontend-compose/androidApp/build/generated/phone-engine/engine.js",
    import.meta.url,
  ),
  "utf8",
);
for (const name of ["rnnoise-worklet.js", "rnnoise.wasm", "rnnoise_simd.wasm"]) {
  assert.ok(
    engine.includes(`/__zoo_phone__/denoise/${name}`),
    `engine.js must load denoise/${name}`,
  );
  const file = await stat(
    new URL(
      `../../frontend-compose/androidApp/build/generated/phone-engine/denoise/${name}`,
      import.meta.url,
    ),
  );
  assert.ok(file.size > 0, `denoise/${name} must be emitted`);
}
assert.ok(!engine.includes("data:application/wasm"), "wasm must not be inlined into engine.js");
console.log("Android phone bundle boots without Node globals and closes successfully.");
