import { expect, it } from "vite-plus/test";

import { normalizeSettingsSearch } from "./settingsSearch";

it("古い「端末」タブは、暗号化タブの端末のセクションに直す", () => {
  expect(normalizeSettingsSearch({ tab: "devices" })).toMatchObject({
    tab: "encryption",
    section: "devices",
  });
});

it("知らないタブは表示と操作にし、ほかの値は文字列だけを残す", () => {
  expect(normalizeSettingsSearch({ tab: "nope", channel: "c1", slack: 1 })).toMatchObject({
    tab: "display",
    section: undefined,
    channel: "c1",
    slack: undefined,
  });
});

it("暗号化タブの端末のセクションを指せる", () => {
  expect(normalizeSettingsSearch({ tab: "encryption", section: "devices" })).toMatchObject({
    tab: "encryption",
    section: "devices",
  });
});

it.each([
  ["general", "display", undefined],
  ["activitypub", "account", "activitypub"],
  ["members", "workspace", "members"],
  ["apps", "workspace", "apps"],
  ["sip", "call", "sip"],
  ["slack-import", "admin", "slack-import"],
])("旧 %s は元の目的に対応する設定を開く", (old, tab, section) => {
  expect(normalizeSettingsSearch({ tab: old })).toMatchObject({ tab, section });
});

it("ルートと画面で変換しても Slack の戻り値と対象チャンネルを保持する", () => {
  const params = { channel: "c1", slack: "error", reason: "denied", code: "abc", state: "signed" };
  const first = normalizeSettingsSearch({ tab: "slack", ...params });
  expect(normalizeSettingsSearch({ ...first })).toEqual({
    tab: "workspace",
    section: "slack",
    ...params,
  });
});
