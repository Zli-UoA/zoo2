/** Targets and helpers shared by message and composer-draft translation. */
export type TranslationTarget = "ja" | "en" | "zh-hans" | "zh-hant" | "ko";
export type TranslationForm = "plain" | "polite";

export const MAX_TRANSLATION_TEXT_CHARS = 4_000;

export interface DraftTranslationOption {
  target: TranslationTarget;
  form?: TranslationForm;
}

/** The draft targets offered by the Web composer (Japanese offers polite and plain forms). */
export const DRAFT_TRANSLATION_OPTIONS: readonly DraftTranslationOption[] =
  Object.freeze([
    { target: "ja", form: "polite" },
    { target: "ja", form: "plain" },
    { target: "en" },
    { target: "zh-hans" },
    { target: "zh-hant" },
    { target: "ko" },
  ]);

export function isTranslationTextTooLong(text: string): boolean {
  if (text.length <= MAX_TRANSLATION_TEXT_CHARS) return false;
  return Array.from(text).length > MAX_TRANSLATION_TEXT_CHARS;
}
