import { http, HttpResponse } from "msw";

import { DEFAULT_CONFIG } from "../src/lib/config";
import { resetMessageTranslationCache } from "../src/lib/api/translate";
import { labsStorageKey } from "../src/lib/labs";
import { DEFAULT_CURRENT_USER_ID } from "./fixtures";

/** Storybook の既定のアカウントで、Labs の「メッセージ翻訳」の保存先。 */
export const translationLabStorageKey = labsStorageKey(
  DEFAULT_CONFIG.apiBaseUrl,
  DEFAULT_CURRENT_USER_ID,
);

/**
 * Labs の「メッセージ翻訳」をオンにする。Story の `beforeEach` から呼び、戻り値で元に戻す。
 * 受信メッセージの訳文のキャッシュも、Story の前後で捨てる（次の Story が MSW を通らずに表示しないように）。
 */
export function enableTranslationLab(): () => void {
  resetMessageTranslationCache();
  localStorage.setItem(translationLabStorageKey, JSON.stringify({ messageTranslation: true }));
  return () => {
    localStorage.removeItem(translationLabStorageKey);
    resetMessageTranslationCache();
  };
}

/** `POST /api/translate` の応答。本文に応じた訳文を返す。 */
export function translateHandler(translate: (body: Record<string, unknown>) => string) {
  return http.post("*/api/translate", async ({ request }) => {
    const body = (await request.json()) as Record<string, unknown>;
    return HttpResponse.json({
      data: { translated_text: translate(body), target_lang: body.target_lang },
      txid: null,
    });
  });
}
