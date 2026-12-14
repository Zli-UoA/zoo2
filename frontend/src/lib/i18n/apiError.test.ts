import { describe, expect, it } from "vite-plus/test";

import { SessionVerificationError } from "../auth";
import { ApiError } from "../api/client";
import { createI18n } from "./index";
import { localizeApiError } from "./apiError";

const ja = createI18n("ja").t;
const en = createI18n("en").t;

describe("localizeApiError", () => {
  it("explains why a write could not start during session verification", () => {
    expect(localizeApiError(new SessionVerificationError(false), ja)).toBe("同期中…");
    expect(localizeApiError(new SessionVerificationError(true), ja)).toBe("同期できませんでした");
  });

  it("explains a duplicate channel name on create and rename", () => {
    const conflict = { error: "Resource already exists or unique constraint was violated" };
    expect(
      localizeApiError(
        new ApiError(409, "Request failed", conflict, {
          path: "/api/channels",
          method: "POST",
        }),
        ja,
      ),
    ).toBe("同名のチャンネルが既に存在します。");
    expect(
      localizeApiError(
        new ApiError(409, "Request failed", conflict, {
          path: "/api/channels/channel-1",
          method: "PATCH",
        }),
        en,
      ),
    ).toBe("A channel with this name already exists.");
  });

  it("uses the generic conflict message for other 409 responses", () => {
    expect(
      localizeApiError(
        new ApiError(
          409,
          "Request failed",
          { error: "Already a member" },
          {
            path: "/api/channels/channel-1/join",
            method: "POST",
          },
        ),
        ja,
      ),
    ).toBe("操作が競合しました。最新の状態を確認してもう一度お試しください。");
  });

  it("explains a busy thread instead of showing the generic server error", () => {
    const busy = new ApiError(503, "Request failed", { code: "THREAD_BUSY" });
    expect(localizeApiError(busy, ja)).toBe(
      "スレッドが混み合っています。しばらく待ってからもう一度お試しください。",
    );
    expect(localizeApiError(busy, en)).toBe("This thread is busy. Wait a moment and try again.");
  });

  it.each([
    [400, "入力内容を確認してください。"],
    [401, "ログインの有効期限が切れました。もう一度ログインしてください。"],
    [403, "この操作を行う権限がありません。"],
    [404, "対象が見つかりませんでした。"],
    [429, "リクエストが多すぎます。しばらく待ってからもう一度お試しください。"],
    [500, "サーバーでエラーが発生しました。しばらく待ってからもう一度お試しください。"],
    [418, "操作に失敗しました。もう一度お試しください。"],
  ])("localizes status %i without exposing the backend message", (status, expected) => {
    expect(
      localizeApiError(
        new ApiError(status, "Request failed", { error: "raw backend message" }),
        ja,
      ),
    ).toBe(expected);
  });

  it("localizes network and unknown failures", () => {
    expect(localizeApiError(new TypeError("Failed to fetch"), ja)).toBe(
      "サーバーに接続できませんでした。接続を確認してもう一度お試しください。",
    );
    expect(localizeApiError(new Error("boom"), ja)).toBe(
      "操作に失敗しました。もう一度お試しください。",
    );
    expect(localizeApiError("boom", en)).toBe("The action failed. Try again.");
  });
  it("explains what blocks encrypting an existing channel (#367)", () => {
    const blocked = new ApiError(409, "Request failed", {
      code: "E2EE_CONVERSION_BLOCKED",
      blockers: ["apps", "webhooks"],
    });
    expect(localizeApiError(blocked, ja)).toBe(
      "App（Bot）がメンバーにいます。先にチャンネルから外してください。 Incoming Webhook があります。先に削除してください。",
    );
    expect(
      localizeApiError(
        new ApiError(409, "Request failed", { code: "E2EE_CONVERSION_BLOCKED", blockers: [] }),
        en,
      ),
    ).toBe(en("common.errors.conflict"));
    expect(
      localizeApiError(new ApiError(409, "Request failed", { code: "E2EE_LEGACY_IMMUTABLE" }), en),
    ).toBe("Messages sent before encryption can't be edited. You can still delete them.");
    expect(
      localizeApiError(
        new ApiError(400, "Request failed", { code: "E2EE_LIMIT_EXCEEDED", limit: "members" }),
        ja,
      ),
    ).toBe("暗号化チャンネルのメンバーは 200 人までです。");
    expect(
      localizeApiError(
        new ApiError(400, "Request failed", { code: "E2EE_LIMIT_EXCEEDED", limit: "mentions" }),
        ja,
      ),
    ).toBe(ja("common.errors.badRequest"));
  });

  it("explains translation failures (docs/translation.md)", () => {
    const translate = (status: number, body?: unknown) =>
      localizeApiError(
        new ApiError(status, "Request failed", body, { path: "/api/translate", method: "POST" }),
        ja,
      );
    expect(translate(400, { code: "E2EE_TRANSLATION_UNAVAILABLE" })).toBe(
      ja("translation.errors.encrypted"),
    );
    expect(translate(413, { code: "TRANSLATION_TEXT_TOO_LONG", limit: 4000 })).toBe(
      ja("translation.errors.tooLong"),
    );
    expect(translate(502, { code: "TRANSLATION_INCOMPLETE" })).toBe(
      "翻訳を最後まで完成できませんでした。本文が長い場合は、短くしてからもう一度お試しください。",
    );
    expect(translate(502)).toBe(ja("translation.errors.failed"));
    expect(translate(429)).toBe(ja("translation.errors.busy"));
    expect(translate(503)).toBe(ja("translation.errors.unavailable"));
  });
});
