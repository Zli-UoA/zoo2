import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vite-plus/test";

import { LOCALES, localeInitScript, matchLocale, readBrowserLocale, resolveLocale } from "./locale";
import { createI18n, resources } from "./index";
import { englishCopyKeys, koKpPolicyViolations, translationVariables } from "./translation-policy";

function flatten(value: object, prefix = ""): Record<string, string> {
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, item]) => {
      const path = prefix ? `${prefix}.${key}` : key;
      return typeof item === "string" ? [[path, item]] : Object.entries(flatten(item, path));
    }),
  );
}

describe("locale resolution", () => {
  it.each([
    ["ja-JP", "ja"],
    ["en-GB", "en"],
    ["zh-TW", "zh-Hant"],
    ["zh-HK", "zh-Hant"],
    ["zh-MO", "zh-Hant"],
    ["zh-CN", "zh-Hans"],
    ["zh-SG", "zh-Hans"],
    ["zh-Hans-HK", "zh-Hans"],
    ["zh-Hant-CN", "zh-Hant"],
    ["yue-Hant-HK", "yue"],
    ["zh-yue-HK", "yue"],
    ["zh", "zh-Hans"],
    ["ko", "ko-KR"],
    ["ko-KR", "ko-KR"],
    ["ko-KP", "ko-KP"],
    ["ko_KP", "ko-KP"],
    ["fr-FR", null],
  ])("matches %s to %s", (tag, expected) => expect(matchLocale(tag)).toBe(expected));

  it("prefers a saved selection, then the first supported browser language", () => {
    expect(resolveLocale("yue", ["en-US"])).toBe("yue");
    expect(resolveLocale("invalid", ["fr", "zh-TW", "en"])).toBe("zh-Hant");
    expect(resolveLocale(null, [])).toBe("ja");
    expect(resolveLocale(null, ["fr"])).toBe("ja");
  });

  it("uses browser languages even when storage is blocked", () => {
    vi.stubGlobal("window", {
      localStorage: {
        getItem() {
          throw new Error("blocked");
        },
      },
    });
    vi.stubGlobal("navigator", { languages: ["yue-HK"], language: "en" });
    try {
      expect(readBrowserLocale()).toBe("yue");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("translations", () => {
  it.each(LOCALES)("has complete keys and matching placeholders in %s", (locale) => {
    const source = flatten(resources.ja.translation);
    const target = flatten(resources[locale].translation);
    expect(Object.keys(target).sort()).toEqual(Object.keys(source).sort());
    for (const [key, value] of Object.entries(target)) {
      expect(value.trim(), key).not.toBe("");
      const variables = translationVariables(value);
      expect(variables, key).not.toBeNull();
      expect(variables, key).toEqual(translationVariables(source[key]));
    }
  });

  it.each(LOCALES.filter((locale) => locale !== "en"))(
    "does not leave English UI copy in %s translations",
    (locale) => {
      const english = flatten(resources.en.translation);
      const copiedKeys = englishCopyKeys(english, flatten(resources[locale].translation));
      expect(copiedKeys).toEqual([]);
    },
  );

  it("enforces North Korean Munhwaŏ orthography, IT terminology, and particles in ko-KP", () => {
    expect(koKpPolicyViolations(flatten(resources["ko-KP"].translation))).toEqual([]);
    expect(
      koKpPolicyViolations({
        leakTerm: "서버에서 파일을 삭제하세요",
        compoundLeak: "알림연동 로봇",
        badParticle: "암호화된 통로과 통보문는 통로이 통보문가 마이크을 씁니다",
        spacedSu: "폐기가 되었을 수 있습니다",
        openAbilitySu: "화면을 열 수 없습니다",
        leaveAbilitySu: "통로를 떠날 수 있습니다",
        particleSu: "문제일 수도 있으므로 확인하십시오",
        okCount: "미리보기의 크기, 첨부화일 수 제한",
        okColumnCount: "열 수 설정",
        okDayCount: "날 수 계산",
        okReverse: "알파벳 역순 (Z → A)",
      }),
    ).toEqual(
      expect.arrayContaining([
        expect.stringContaining('leakTerm: "서버"'),
        expect.stringContaining('leakTerm: "파일"'),
        expect.stringContaining('leakTerm: "하세요"'),
        expect.stringContaining('compoundLeak: "연동"'),
        expect.stringContaining('compoundLeak: "로봇"'),
        expect.stringContaining('badParticle: wrong particle "통로과"'),
        expect.stringContaining('badParticle: wrong particle "통보문는"'),
        expect.stringContaining('badParticle: wrong particle "통로이"'),
        expect.stringContaining('badParticle: wrong particle "통보문가"'),
        expect.stringContaining('badParticle: "마이크"'),
        expect.stringContaining('spacedSu: "폐"'),
        expect.stringContaining('spacedSu: "되었을 수"'),
        expect.stringContaining('openAbilitySu: "열 수"'),
        expect.stringContaining('leaveAbilitySu: "떠날 수"'),
        expect.stringContaining('particleSu: "문제일 수도"'),
      ]),
    );
    expect(
      koKpPolicyViolations({
        okCount: "미리보기의 크기, 화일 수 및 첨부화일 수 제한",
        okPublicPostCount: "공개글 수 제한",
        okColumnCount: "열 수 설정과 줄 수 표시, 날 수 계산",
        okReverse: "알파벳 역순 (Z → A)",
      }),
    ).toEqual([]);
  });

  it("handles English plurals and interpolation", () => {
    const t = createI18n("en").t;
    expect(t("messages.count", { count: 0 })).toBe("0 messages");
    expect(t("messages.count", { count: 1 })).toBe("1 message");
    expect(t("messages.count", { count: 2 })).toBe("2 messages");
    expect(t("threads.openWithCount", { count: 1 })).toBe("1 reply (open thread)");
    expect(t("threads.openWithCount", { count: 2 })).toBe("2 replies (open thread)");
    expect(t("notifications.unread", { count: 1 })).toBe("1 unread notification");
    expect(t("notifications.unread", { count: 3 })).toBe("3 unread notifications");
    expect(t("notifications.reactionGroup", { actor: "Alice", count: 1 })).toBe(
      "Alice and 1 other reacted to your message",
    );
    expect(t("notifications.reactionGroup", { actor: "Alice", count: 2 })).toBe(
      "Alice +2 reacted to your message",
    );
    expect(t("members.already", { userId: "alice" })).toBe("Already a member: alice");
    expect(createI18n("yue").t("dates.yesterday")).toBe("尋日");
  });

  it("isolates instances and falls back to Japanese", async () => {
    const first = createI18n("en");
    const second = createI18n("yue");
    await first.changeLanguage("zh-Hans");
    expect(first.t("channels.title")).toBe("频道");
    expect(second.t("welcome.title")).toBe("歡迎嚟到 Zoo");
    await first.changeLanguage("unsupported");
    expect(first.t("channels.title")).toBe("チャンネル");
  });
});

describe("pre-hydration language initialization", () => {
  it.each([
    [null, ["en-US"], "en"],
    ["yue", ["en-US"], "yue"],
    ["invalid", ["fr", "zh-TW"], "zh-Hant"],
    [null, ["zh-Hans-HK"], "zh-Hans"],
    [null, ["yue-HK"], "yue"],
    [null, ["fr"], "ja"],
  ])(
    "sets html.lang before React for stored=%s and languages=%j",
    (stored, languages, expected) => {
      const document = { documentElement: { lang: "ja" } };
      runInNewContext(localeInitScript, {
        localStorage: { getItem: () => stored },
        navigator: { languages, language: languages[0] },
        document,
      });
      expect(document.documentElement.lang).toBe(expected);
    },
  );

  it("uses the browser language when reading storage throws", () => {
    const document = { documentElement: { lang: "ja" } };
    runInNewContext(localeInitScript, {
      get localStorage() {
        throw new Error("blocked");
      },
      navigator: { languages: ["en"], language: "en" },
      document,
    });
    expect(document.documentElement.lang).toBe("en");
  });
});
