#!/usr/bin/env node
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * ビルド済みの SPA と案内ページに含まれるインライン `<script>` の SHA-256 を
 * CSP の `script-src` 用に列挙する（`'sha256-...'` を空白区切り）。
 *
 * TanStack Start が埋め込む初期状態はルートごとに異なる。
 * public 配下の任意の HTML を許可しないよう、事前生成したページだけを指定する。
 *
 *   node infra/csp-hashes.mjs frontend/dist/client/index.html out.txt
 */
const [, , htmlPath = "dist/client/index.html", outputPath = "csp-script-src.txt"] = process.argv;

const directory = dirname(htmlPath);
const hashes = new Set();
for (const page of [htmlPath, join(directory, "privacy.html"), join(directory, "support.html")]) {
  const html = readFileSync(page, "utf8");
  const scripts = [...html.matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g)];
  if (scripts.length === 0) {
    throw new Error(`${page} にインラインスクリプトがないため、CSP の生成を中止します。`);
  }
  for (const match of scripts) {
    const digest = createHash("sha256").update(match[1]).digest("base64");
    hashes.add(`'sha256-${digest}'`);
  }
}

writeFileSync(outputPath, [...hashes].join(" "));
console.log(`インラインスクリプトのハッシュを ${hashes.size} 件保存しました（${outputPath}）。`);
