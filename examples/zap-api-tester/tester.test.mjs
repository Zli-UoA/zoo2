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
