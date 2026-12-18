import { createI18n } from "../../../lib/i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  canSubmitComposer,
  composerSendHint,
  resolveComposerPlatform,
  shouldSendFromKey,
  type ComposerKeyInput,
  type ComposerPlatform,
} from "./Composer";

const ALL_PLATFORMS: ComposerPlatform[] = ["mac", "windows", "linux", "unknown"];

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

  it("Enter 単独はどの環境でも改行にする", () => {
    for (const platform of ALL_PLATFORMS) {
      expect(shouldSendFromKey(keyInput(), platform)).toBe(false);
    }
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
  it("Enter 以外のキーでは送信しない", () => {
    expect(shouldSendFromKey(keyInput({ key: "a", metaKey: true }), "mac")).toBe(false);
  });
});

describe("canSubmitComposer", () => {
  it("空白のみ・空文字は送信しない", () => {
    expect(canSubmitComposer("", false)).toBe(false);
    expect(canSubmitComposer("   ", false)).toBe(false);
    expect(canSubmitComposer("\n", false)).toBe(false);
  });

  it("内容があれば送信できる", () => {
    expect(canSubmitComposer("こんにちは", false)).toBe(true);
    expect(canSubmitComposer("  hi  ", false)).toBe(true);
  });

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

describe("resolveComposerPlatform", () => {
  it("macOS を判定する", () => {
    expect(resolveComposerPlatform("MacIntel")).toBe("mac");
    expect(resolveComposerPlatform("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")).toBe("mac");
  });

  it("Windows を判定する", () => {
    expect(resolveComposerPlatform("Win32")).toBe("windows");
    expect(resolveComposerPlatform("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe("windows");
  });

  it("Linux を判定する", () => {
    expect(resolveComposerPlatform("Linux x86_64")).toBe("linux");
    expect(resolveComposerPlatform("X11")).toBe("linux");
  });

  it("判別できないときは unknown にする", () => {
    expect(resolveComposerPlatform("")).toBe("unknown");
    expect(resolveComposerPlatform("iPhone")).toBe("unknown");
  });
});

describe("composerSendHint", () => {
  const t = createI18n().t;
  it("タッチ環境では案内を表示しない", () => {
    for (const platform of ALL_PLATFORMS) {
      expect(composerSendHint(platform, t, true)).toBe("");
    }
  });
});
