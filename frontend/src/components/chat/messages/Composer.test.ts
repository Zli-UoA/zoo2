import { createI18n } from "../../../lib/i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  canSubmitComposer,
  composerSendHint,
  shouldSendFromKey,
  type ComposerKeyInput,
} from "./Composer";

function keyInput(overrides: Partial<ComposerKeyInput> = {}): ComposerKeyInput {
  return {
    key: "Enter",
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    isComposing: false,
    ...overrides,
  };
}

describe("shouldSendFromKey", () => {
  const t = createI18n().t;
  it.each([
    ["mac", true, false, "⌘（Cmd）"],
    ["windows", false, true, "Ctrl"],
    ["linux", false, true, "Ctrl"],
    ["unknown", true, true, "Cmd / Ctrl"],
  ] as const)("%s の案内と送信キーが一致する", (platform, cmd, ctrl, hint) => {
    expect(composerSendHint(platform, t)).toBe(`${hint}+Enter で送信 / Enter で改行`);
    expect(shouldSendFromKey(keyInput({ metaKey: true }), platform)).toBe(cmd);
    expect(shouldSendFromKey(keyInput({ ctrlKey: true }), platform)).toBe(ctrl);
  });

  it("Shift+Enter は修飾キーが付いていても改行にする", () => {
    expect(shouldSendFromKey(keyInput({ shiftKey: true, metaKey: true }), "mac")).toBe(false);
    expect(shouldSendFromKey(keyInput({ shiftKey: true, ctrlKey: true }), "windows")).toBe(false);
  });

  it("IME 変換中（isComposing）は送信キーでも送信しない", () => {
    expect(shouldSendFromKey(keyInput({ isComposing: true, metaKey: true }), "mac")).toBe(false);
    expect(shouldSendFromKey(keyInput({ isComposing: true, ctrlKey: true }), "windows")).toBe(
      false,
    );
  });
});

describe("canSubmitComposer", () => {
  it("入力無効時は送信しない", () => {
    expect(canSubmitComposer("こんにちは", true)).toBe(false);
  });
});

describe("canSubmitComposer with attachments", () => {
  it("allows sending an attachment without text", () => {
    expect(canSubmitComposer("", false, 1)).toBe(true);
    expect(canSubmitComposer("   ", false, 2)).toBe(true);
  });

  it("blocks sending while an attachment is uploading", () => {
    expect(canSubmitComposer("hello", false, 1, true)).toBe(false);
    expect(canSubmitComposer("", false, 1, true)).toBe(false);
  });
});
