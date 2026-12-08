import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { LOCALES } from "../i18n/locale";
import type { ApiClient } from "./client";
import {
  MAX_TRANSLATION_TEXT_CHARS,
  MESSAGE_TRANSLATION_CACHE_LIMIT,
  cachedMessageTranslation,
  isTranslationTextTooLong,
  messageTranslationKey,
  resetMessageTranslationCache,
  translateDraft,
  translateMessage,
  translationTargetForLocale,
} from "./translate";

afterEach(() => resetMessageTranslationCache());

const scope = { apiBaseUrl: "https://zoo.example", currentUserId: "user-1" };

function client(reply: (body: unknown) => string = () => "translated") {
  const post = vi.fn(async (_path: string, body?: unknown) => ({
    data: { translated_text: reply(body), target_lang: "en" },
    txid: null,
  }));
  return { client: { post } as unknown as ApiClient, post };
}

describe("translationTargetForLocale", () => {
  it("maps every UI locale to a PLaMo 3 Translate target", () => {
    expect(
      Object.fromEntries(LOCALES.map((locale) => [locale, translationTargetForLocale(locale)])),
    ).toEqual({
      ja: "ja",
      en: "en",
      "zh-Hans": "zh-hans",
      "zh-Hant": "zh-hant",
      yue: "zh-hant",
      "ko-KR": "ko",
      "ko-KP": "ko",
    });
  });
});

describe("isTranslationTextTooLong", () => {
  it("counts code points like the server", () => {
    expect(isTranslationTextTooLong("a".repeat(MAX_TRANSLATION_TEXT_CHARS))).toBe(false);
    expect(isTranslationTextTooLong("a".repeat(MAX_TRANSLATION_TEXT_CHARS + 1))).toBe(true);
    // 絵文字は UTF-16 で 2 単位でも 1 文字。
    expect(isTranslationTextTooLong("😀".repeat(MAX_TRANSLATION_TEXT_CHARS))).toBe(false);
    expect(isTranslationTextTooLong("😀".repeat(MAX_TRANSLATION_TEXT_CHARS + 1))).toBe(true);
  });
});

describe("translateDraft", () => {
  it("sends the channel and text, and the form only for Japanese", async () => {
    const { client: api, post } = client();
    await translateDraft(api, { channelId: "c-1", text: "hi", target: "ja", form: "polite" });
    await translateDraft(api, { channelId: "c-1", text: "hi", target: "en", form: "polite" });
    expect(post).toHaveBeenNthCalledWith(
      1,
      "/api/translate",
      { channel_id: "c-1", text: "hi", target_lang: "ja", form: "polite" },
      {},
    );
    expect(post).toHaveBeenNthCalledWith(
      2,
      "/api/translate",
      { channel_id: "c-1", text: "hi", target_lang: "en" },
      {},
    );
  });
});

describe("translateMessage", () => {
  it("sends only the message id and reuses the result for the same version", async () => {
    const { client: api, post } = client();
    const request = { messageId: "m-1", version: "2026-01-01", target: "en" as const };
    const [first, second] = await Promise.all([
      translateMessage(api, scope, request),
      translateMessage(api, scope, request),
    ]);
    expect(first).toBe("translated");
    expect(second).toBe("translated");
    await translateMessage(api, scope, request);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith("/api/translate", { message_id: "m-1", target_lang: "en" });
  });

  it("translates again after an edit, for another target, or for another account", async () => {
    const { client: api, post } = client();
    await translateMessage(api, scope, { messageId: "m-1", version: "v1", target: "en" });
    await translateMessage(api, scope, { messageId: "m-1", version: "v2", target: "en" });
    await translateMessage(api, scope, { messageId: "m-1", version: "v2", target: "ja" });
    await translateMessage(
      api,
      { ...scope, currentUserId: "user-2" },
      { messageId: "m-1", version: "v2", target: "ja" },
    );
    expect(post).toHaveBeenCalledTimes(4);
  });

  it("does not cache failures", async () => {
    const post = vi
      .fn()
      .mockRejectedValueOnce(new Error("busy"))
      .mockResolvedValueOnce({ data: { translated_text: "ok", target_lang: "en" }, txid: null });
    const api = { post } as unknown as ApiClient;
    const request = { messageId: "m-1", version: "v1", target: "en" as const };
    await expect(translateMessage(api, scope, request)).rejects.toThrow("busy");
    await expect(translateMessage(api, scope, request)).resolves.toBe("ok");
  });

  it("keeps at most the cache limit, dropping the oldest", async () => {
    const { client: api } = client();
    for (let i = 0; i <= MESSAGE_TRANSLATION_CACHE_LIMIT; i++) {
      await translateMessage(api, scope, { messageId: `m-${i}`, version: "v", target: "en" });
    }
    expect(cachedMessageTranslation(messageTranslationKey(scope, "m-0", "v", "en"))).toBe(
      undefined,
    );
    expect(
      cachedMessageTranslation(
        messageTranslationKey(scope, `m-${MESSAGE_TRANSLATION_CACHE_LIMIT}`, "v", "en"),
      ),
    ).toBe("translated");
  });
});
