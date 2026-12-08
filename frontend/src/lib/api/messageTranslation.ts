import { getCurrentUserStore } from "../currentUser";
import type { AppConfig } from "../config";
import { getCollections } from "../electric/collections";
import { createConfiguredApiClient } from "./client";
import { translateMessage, type TranslationTarget } from "./translate";

/**
 * 画面から受信メッセージを訳す入口。接続先（`config`）から API クライアントとアカウントを決め、
 * {@link translateMessage} のキャッシュ・重複の排除を通して `POST /api/translate` を呼ぶ。
 *
 * メッセージの行は同期の Provider の外（部品のテストなど）でも描くので、`config` が無ければ訳すときに解決する。
 */
export function translateMessageWithConfig(
  config: AppConfig | null | undefined,
  request: { messageId: string; version: string | null | undefined; target: TranslationTarget },
): Promise<string> {
  try {
    const resolved = config ?? getCollections().config;
    const scope = {
      apiBaseUrl: resolved.apiBaseUrl,
      currentUserId: getCurrentUserStore(resolved).getState().currentUserId,
    };
    return translateMessage(createConfiguredApiClient(resolved), scope, request);
  } catch (error) {
    return Promise.reject(error);
  }
}
