import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { useLocale } from "../components/i18n/LocaleProvider";
import {
  applyMunhwaoFilter,
  formatMunhwaoPairs,
  type MunhwaoFilterOptions,
  type MunhwaoFilterResult,
} from "../lib/i18n/munhwaoFilter";

const MUNHWAO_TOAST_ID = "munhwao-filter";

/**
 * Applies the North Korean Munhwaŏ input filter to text edits when the active UI locale
 * is `ko-KP`, preserving textarea caret position and showing subtle Sonner toast feedback.
 * Acts as a no-op for all other locales.
 */
export function useMunhwaoInputFilter(textareaRef?: RefObject<HTMLTextAreaElement | null>) {
  const { locale } = useLocale();
  const { t } = useTranslation();
  const pendingCaretRef = useRef<number | null>(null);
  const enabled = locale === "ko-KP";

  useLayoutEffect(() => {
    const position = pendingCaretRef.current;
    if (position === null) return;
    pendingCaretRef.current = null;
    const element = textareaRef?.current;
    if (!element || document.activeElement !== element) return;
    element.setSelectionRange(position, position);
  });

  const notify = useCallback(
    (result: MunhwaoFilterResult) => {
      if (result.replacements.length === 0) return;
      const hasOppa = result.replacements.some((item) => item.notice === "oppa");
      const otherReplacements = result.replacements.filter((item) => item.notice !== "oppa");

      if (hasOppa) {
        const description =
          otherReplacements.length > 0
            ? t("munhwaoFilter.converted", { pairs: formatMunhwaoPairs(otherReplacements) })
            : undefined;
        toast.info(t("munhwaoFilter.oppaNotice"), {
          id: MUNHWAO_TOAST_ID,
          ...(description ? { description } : {}),
        });
        return;
      }

      toast.info(
        t("munhwaoFilter.converted", { pairs: formatMunhwaoPairs(result.replacements) }),
        { id: MUNHWAO_TOAST_ID },
      );
    },
    [t],
  );

  const filterInput = useCallback(
    (text: string, caret = text.length, options?: MunhwaoFilterOptions): MunhwaoFilterResult => {
      if (!enabled) {
        return { value: text, caret, replacements: [] };
      }
      const result = applyMunhwaoFilter(text, caret, options);
      if (result.replacements.length > 0) {
        if (textareaRef) {
          pendingCaretRef.current = result.caret;
        }
        notify(result);
      }
      return result;
    },
    [enabled, notify, textareaRef],
  );

  const finalizeText = useCallback(
    (text: string): string => {
      if (!enabled) return text;
      const result = applyMunhwaoFilter(text, text.length, { finalize: true });
      if (result.replacements.length > 0) {
        notify(result);
      }
      return result.value;
    },
    [enabled, notify],
  );

  return { enabled, filterInput, finalizeText };
}
