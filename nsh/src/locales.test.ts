import { readFile } from "fs/promises";
import { expect, test } from "nsh/test";

interface LocaleEntry {
  key: string;
  line: string;
}

function parseLocaleKeys(source: string): LocaleEntry[] {
  const entries: LocaleEntry[] = [];
  const stack: { indent: number; key: string }[] = [];
  for (const line of source.split(/\r?\n/)) {
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    const match = line.match(/^(\s*)([A-Za-z0-9_]+):(.*)$/);
    if (!match) continue;
    const indent = match[1].length;
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }
    const key = [...stack.map((entry) => entry.key), match[2]].join(".");
    entries.push({ key, line: match[3].trim() });
    stack.push({ indent, key: match[2] });
  }
  return entries;
}

function placeholderNames(line: string): string[] {
  const names: string[] = [];
  for (const match of line.matchAll(/%\{([A-Za-z0-9_]+)\}/g)) {
    names.push(match[1]);
  }
  return names.sort();
}

test("English and Japanese locales have the same keys and parameters", async () => {
  const en = parseLocaleKeys(await readFile(new URL("../locales/en.yml", import.meta.url).pathname, "utf8"));
  const ja = parseLocaleKeys(await readFile(new URL("../locales/ja.yml", import.meta.url).pathname, "utf8"));
  const enKeys = en.map((entry) => entry.key);
  const jaKeys = ja.map((entry) => entry.key);
  expect(new Set(enKeys).size).toBe(enKeys.length);
  expect(new Set(jaKeys).size).toBe(jaKeys.length);
  expect(jaKeys).toEqual(enKeys);

  const jaByKey = new Map(ja.map((entry) => [entry.key, entry.line]));
  for (const entry of en) {
    expect(placeholderNames(jaByKey.get(entry.key) ?? "")).toEqual(
      placeholderNames(entry.line),
    );
  }
});
