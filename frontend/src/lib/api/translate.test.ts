import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { ApiClient } from "./client";
import {
  MESSAGE_TRANSLATION_CACHE_LIMIT,
  cachedMessageTranslation,
  messageTranslationKey,
  resetMessageTranslationCache,
  translateMessage,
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
