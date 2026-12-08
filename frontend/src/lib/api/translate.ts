import { subscribeAuthSessionEnded } from "../auth";
import type { Locale } from "../i18n/locale";
import type { ApiClient } from "./client";

/**
 * メッセージ翻訳（`POST /api/translate`。docs/translation.md）。
 *
 * - 受信メッセージは `message_id` だけを送り、本文はサーバーが読む。
 * - 送信前の下書きは `channel_id` と `text` を送る。
 * - 暗号化チャンネルでは、どちらも呼ばない（本文をサーバーに送らない）。サーバーも 400
 *   `E2EE_TRANSLATION_UNAVAILABLE` で断る。
 *
 * 操作したときに 1 回だけ呼ぶ。受信メッセージの訳文は、同じアカウント・同じ版（`updated_at`）・同じ訳先なら
 * この端末のメモリで使い回し、行が画面外でアンマウントされても取り直さない。
 */
export const TRANSLATION_TARGETS = ["ja", "en", "zh-hans", "zh-hant", "ko"] as const;
export type TranslationTarget = (typeof TRANSLATION_TARGETS)[number];

/** 日本語に訳すときの文体。`plain` は常体、`polite` は敬体。 */
export type TranslationForm = "plain" | "polite";

/** サーバーが受け付ける本文の上限（文字数。Unicode のコードポイントで数える）。 */
export const MAX_TRANSLATION_TEXT_CHARS = 4000;

/** PLaMo 3 Translate には広東語と文化語のコードがないので、繁体字中国語と朝鮮語に寄せる。 */
const TARGET_BY_LOCALE: Record<Locale, TranslationTarget> = {
  ja: "ja",
  en: "en",
  "zh-Hans": "zh-hans",
  "zh-Hant": "zh-hant",
  yue: "zh-hant",
  "ko-KR": "ko",
  "ko-KP": "ko",
};

/** UI のロケールから、受信メッセージの訳先を決める。 */
export function translationTargetForLocale(locale: Locale): TranslationTarget {
  return TARGET_BY_LOCALE[locale];
}

export function isTranslationTextTooLong(text: string): boolean {
  // UTF-16 の長さが上限以下なら、コードポイントで数えても上限以下。
  if (text.length <= MAX_TRANSLATION_TEXT_CHARS) return false;
  return Array.from(text).length > MAX_TRANSLATION_TEXT_CHARS;
}

export interface TranslateResponse {
  translated_text: string;
  target_lang: TranslationTarget;
}

/** 送信前の下書きを訳す。 */
export async function translateDraft(
  client: ApiClient,
  request: {
    channelId: string;
    text: string;
    target: TranslationTarget;
    form?: TranslationForm;
  },
  options: { signal?: AbortSignal } = {},
): Promise<string> {
  const response = await client.post<TranslateResponse>(
    "/api/translate",
    {
      channel_id: request.channelId,
      text: request.text,
      target_lang: request.target,
      ...(request.target === "ja" && request.form ? { form: request.form } : {}),
    },
    options,
  );
  return response.data.translated_text;
}

export interface MessageTranslationScope {
  apiBaseUrl: string;
  currentUserId: string | null;
}

/** 受信メッセージの訳文を、この数まで覚えておく（古いものから捨てる）。 */
export const MESSAGE_TRANSLATION_CACHE_LIMIT = 200;

const cache = new Map<string, string>();
const inflight = new Map<string, Promise<string>>();
let authUnsubscribe: (() => void) | null = null;

export function messageTranslationKey(
  scope: MessageTranslationScope,
  messageId: string,
  version: string | null | undefined,
  target: TranslationTarget,
): string {
  return [scope.apiBaseUrl, scope.currentUserId ?? "", messageId, version ?? "", target].join("\0");
}

function remember(key: string, value: string) {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > MESSAGE_TRANSLATION_CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function ensureAuthListener() {
  if (authUnsubscribe) return;
  // ログアウトなどで、前のアカウントの訳文を残さない。
  authUnsubscribe = subscribeAuthSessionEnded(() => resetMessageTranslationCache());
}

/** 覚えている訳文。なければ `undefined`。 */
export function cachedMessageTranslation(key: string): string | undefined {
  return cache.get(key);
}

/**
 * 受信メッセージを訳す。同じキーで進行中のものがあれば、それを待つ（重ねて送らない）。
 * `version` には `updated_at` を渡し、編集されたら訳し直す。
 */
export function translateMessage(
  client: ApiClient,
  scope: MessageTranslationScope,
  request: { messageId: string; version: string | null | undefined; target: TranslationTarget },
): Promise<string> {
  ensureAuthListener();
  const key = messageTranslationKey(scope, request.messageId, request.version, request.target);
  const cached = cache.get(key);
  if (cached !== undefined) return Promise.resolve(cached);
  const pending = inflight.get(key);
  if (pending) return pending;
  const promise = client
    .post<TranslateResponse>("/api/translate", {
      message_id: request.messageId,
      target_lang: request.target,
    })
    .then((response) => {
      const text = response.data.translated_text;
      if (inflight.get(key) === promise) remember(key, text);
      return text;
    })
    .finally(() => {
      if (inflight.get(key) === promise) inflight.delete(key);
    });
  inflight.set(key, promise);
  return promise;
}

export function resetMessageTranslationCache(): void {
  cache.clear();
  inflight.clear();
}
