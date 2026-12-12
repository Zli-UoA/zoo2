import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [, , htmlPath] = process.argv;
const sha = process.env.ZOO_BUILD_SHA;
if (sha) {
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("ZOO_BUILD_SHA の形式が不正です。");

  // 案内ページからホームへ遷移しても、最初の HTML に記録したバージョンが使われる。
  const directory = dirname(htmlPath);
  const placeholder = 'data-zoo-build-sha=""';
  for (const page of [htmlPath, join(directory, "privacy.html"), join(directory, "support.html")]) {
    const html = readFileSync(page, "utf8");
    if (!html.includes(placeholder))
      throw new Error(`${page} にビルド SHA の挿入位置がありません。`);
    writeFileSync(page, html.replace(placeholder, `data-zoo-build-sha="${sha}"`));
  }
}
