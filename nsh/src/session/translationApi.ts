import type { Signal } from "nsh";
import { Storage } from "nsh";
import { asString } from "../types";
import { ApiError, TRANSLATION_CACHE_LIMIT, TRANSLATION_KEY } from "./contract";
import type { Session } from "./contract";

export interface TranslationApiDeps {
  apiFetch: (path: string, init?: RequestInit, retry?: boolean) => Promise<Response>;
  translationCache: Map<string, string>;
  translationEnabled: Signal<boolean>;
  translationRequests: Map<string, Promise<string>>;
}

export function createTranslationApi(deps: TranslationApiDeps): Pick<Session, "setTranslationEnabled" | "translateMessage" | "translateDraft"> {
  const {
    apiFetch,
    translationCache,
    translationEnabled,
    translationRequests,
  } = deps;

  return {
    setTranslationEnabled(value) {
      translationEnabled.set(value);
      try {
        if (value) void Storage.setItem(TRANSLATION_KEY, "true");
        else void Storage.removeItem(TRANSLATION_KEY);
      } catch {
        // The lab preference is best-effort.
      }
    },

    async translateMessage(messageId, version, target) {
      const key = `${messageId}\u0000${version ?? ""}\u0000${target}`;
      const cached = translationCache.get(key);
      if (cached !== undefined) return { ok: true, text: cached };
      const pending = translationRequests.get(key);
      if (pending) {
        try {
          return { ok: true, text: await pending };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }
      const request = apiFetch("/api/translate", {
        method: "POST",
        body: JSON.stringify({ message_id: messageId, target_lang: target }),
      }).then(async (response) => {
        const raw: unknown = await response.json();
        const object =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : {};
        const data =
          object.data && typeof object.data === "object" && !Array.isArray(object.data)
            ? (object.data as Record<string, unknown>)
            : object;
        const text = asString(data.translated_text);
        if (!text) throw new Error("Invalid translation response");
        translationCache.set(key, text);
        while (translationCache.size > TRANSLATION_CACHE_LIMIT) {
          const oldest = translationCache.keys().next().value;
          if (oldest === undefined) break;
          translationCache.delete(oldest);
        }
        return text;
      });
      translationRequests.set(key, request);
      try {
        const text = await request;
        return { ok: true, text };
      } catch (error) {
        if (error instanceof ApiError) {
          return { ok: false, error: error.message, status: error.status, code: error.code };
        }
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      } finally {
        if (translationRequests.get(key) === request) translationRequests.delete(key);
      }
    },

    async translateDraft(channelId, text, target, form) {
      try {
        const response = await apiFetch("/api/translate", {
          method: "POST",
          body: JSON.stringify({
            channel_id: channelId,
            text,
            target_lang: target,
            ...(target === "ja" && form ? { form } : {}),
          }),
        });
        const raw: unknown = await response.json();
        const object =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : {};
        const data =
          object.data && typeof object.data === "object" && !Array.isArray(object.data)
            ? (object.data as Record<string, unknown>)
            : object;
        const translated = asString(data.translated_text);
        if (!translated) throw new Error("Invalid translation response");
        return { ok: true, text: translated };
      } catch (error) {
        if (error instanceof ApiError) {
          return {
            ok: false,
            error: error.message,
            status: error.status,
            code: error.code,
          };
        }
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
}
