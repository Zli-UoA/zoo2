import { expect, it } from "vite-plus/test";

import { charsetTables, detectScript } from "./translationDetect";

it("builds the character set tables in the browser and reports the time", () => {
  const start = performance.now();
  const tables = charsetTables();
  const elapsed = performance.now() - start;
  // 表を作る時間を PR に書くために出す（CI の合否は時間で決めない）。
  console.log(`charsetTables: ${elapsed.toFixed(1)} ms`);
  expect(tables?.jis.size).toBe(6355);
  expect(tables?.gb2312.size).toBe(6762);
  // WHATWG の big5 は HKSCS も復号するが、表は Big5 の常用字・次常用字の範囲だけから作る。
  expect(tables?.big5.size).toBeGreaterThan(13000);
  expect(tables?.big5.size).toBeLessThan(13060);
  expect(tables?.big5.has("々")).toBe(false);
  // 2 回目からは作り直さない。
  expect(charsetTables()).toBe(tables);
  expect(detectScript("会議室予約済")).toBe("ja");
  expect(detectScript("服务器已经重启")).toBe("zh");
  expect(detectScript("佐々木部長")).toBeNull();
});
