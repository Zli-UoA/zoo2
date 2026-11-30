import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import {
  applyMunhwaoFilter,
  applyMunhwaoUndoState,
  createMunhwaoUndoState,
  formatMunhwaoPairs,
  trackMunhwaoUndoState,
  type MunhwaoFilterOptions,
  type MunhwaoFilterResult,
  type MunhwaoUndoState,
} from "../lib/i18n/munhwaoFilter";
import {
  isMunhwaoFilterEnabled,
  subscribeMunhwaoFilterPreference,
} from "../lib/i18n/munhwaoFilterPreference";

const MUNHWAO_TOAST_ID = "munhwao-filter";
let activeToastOwner: symbol | null = null;

export interface UseMunhwaoInputFilterOptions {
  /** Optional Unicode code-point cap; replacements that would exceed it are skipped. */
  readonly maxLength?: number;
  /** Called when the user clicks Undo on the conversion toast to restore pre-conversion text. */
  readonly onRestore?: (restoredValue: string) => void;
}

interface ActiveUndo {
  readonly state: MunhwaoUndoState;
  readonly previousCaret: number;
  readonly convertedValue: string;
  readonly sources: readonly string[];
}

/**
 * Applies the North Korean Munhwaŏ input filter to text edits when the active UI locale
 * is `ko-KP` and the user preference is enabled, preserving textarea caret position and
 * surfacing Sonner toast feedback with an Undo action.
 * Acts as a no-op for all other locales or when disabled in Settings.
 */
export function useMunhwaoInputFilter(
  textareaRef?: RefObject<HTMLTextAreaElement | null>,
  hookOptions: UseMunhwaoInputFilterOptions = {},
) {
  const { t, i18n } = useTranslation();
  const preferenceEnabled = useSyncExternalStore(
    subscribeMunhwaoFilterPreference,
    isMunhwaoFilterEnabled,
    () => true,
  );
  const pendingCaretRef = useRef<number | null>(null);
  const bypassedSourcesRef = useRef<Set<string>>(new Set());
  const draftTokenRef = useRef(0);
  const activeUndoRef = useRef<ActiveUndo | null>(null);
  const [toastOwner] = useState(() => Symbol("munhwao-toast"));
  const onRestoreRef = useRef(hookOptions.onRestore);
  onRestoreRef.current = hookOptions.onRestore;

  const enabled = i18n.language === "ko-KP" && preferenceEnabled;
  const maxLength = hookOptions.maxLength;

  useLayoutEffect(() => {
    const position = pendingCaretRef.current;
    if (position === null) return;
    pendingCaretRef.current = null;
    const element = textareaRef?.current;
    if (!element || document.activeElement !== element) return;
    element.setSelectionRange(position, position);
  });

  const dismissActiveUndo = useCallback(() => {
    if (activeUndoRef.current) {
      activeUndoRef.current = null;
      if (activeToastOwner === toastOwner) {
        activeToastOwner = null;
        toast.dismiss(MUNHWAO_TOAST_ID);
      }
    }
  }, [toastOwner]);

  useEffect(() => {
    return () => {
      draftTokenRef.current++;
      dismissActiveUndo();
    };
  }, [dismissActiveUndo]);

  const notify = useCallback(
    (result: MunhwaoFilterResult, undo?: ActiveUndo) => {
      if (result.replacements.length === 0) return;
      const hasOppa = result.replacements.some((item) => item.notice === "oppa");
      const otherReplacements = result.replacements.filter((item) => item.notice !== "oppa");

      const capturedToken = draftTokenRef.current;
      const canUndo = Boolean(undo && onRestoreRef.current);
      activeUndoRef.current = canUndo && undo ? undo : null;
      activeToastOwner = toastOwner;

      const action =
        canUndo && undo
          ? {
              label: t("munhwaoFilter.undo"),
              onClick: () => {
                if (draftTokenRef.current !== capturedToken) return;
                const currentUndo = activeUndoRef.current;
                const restore = onRestoreRef.current;
                if (!currentUndo || !restore) return;
                const element = textareaRef?.current;
                if (textareaRef && !element) return;
                const currentValue = element ? element.value : currentUndo.state.lastText;
                const reverted = applyMunhwaoUndoState(currentUndo.state, currentValue);
                activeUndoRef.current = null;
                if (activeToastOwner === toastOwner) {
                  activeToastOwner = null;
                  toast.dismiss(MUNHWAO_TOAST_ID);
                }
                if (reverted === null) return;
                for (const source of currentUndo.sources) {
                  bypassedSourcesRef.current.add(source);
                }
                if (textareaRef && currentValue === currentUndo.convertedValue) {
                  pendingCaretRef.current = currentUndo.previousCaret;
                }
                restore(reverted);
              },
            }
          : undefined;

      if (hasOppa) {
        const description =
          otherReplacements.length > 0
            ? t("munhwaoFilter.converted", { pairs: formatMunhwaoPairs(otherReplacements) })
            : undefined;
        toast.info(t("munhwaoFilter.oppaNotice"), {
          id: MUNHWAO_TOAST_ID,
          ...(description ? { description } : {}),
          ...(action ? { action } : {}),
        });
        return;
      }

      toast.info(t("munhwaoFilter.converted", { pairs: formatMunhwaoPairs(result.replacements) }), {
        id: MUNHWAO_TOAST_ID,
        ...(action ? { action } : {}),
      });
    },
    [t, textareaRef, toastOwner],
  );

  const filterInput = useCallback(
    (text: string, caret = text.length, options?: MunhwaoFilterOptions): MunhwaoFilterResult => {
      if (!enabled) {
        return { value: text, caret, replacements: [] };
      }
      const result = applyMunhwaoFilter(text, caret, {
        ...options,
        maxLength: options?.maxLength ?? maxLength,
        ignoredSources: options?.ignoredSources ?? bypassedSourcesRef.current,
      });
      if (result.replacements.length > 0) {
        if (textareaRef) {
          pendingCaretRef.current = result.caret;
        }
        const state = createMunhwaoUndoState(text, result.value, result.replacements);
        notify(
          result,
          state
            ? {
                state,
                previousCaret: caret,
                convertedValue: result.value,
                sources: result.replacements.map((item) => item.source),
              }
            : undefined,
        );
      } else if (activeUndoRef.current) {
        const nextState = trackMunhwaoUndoState(activeUndoRef.current.state, text);
        if (nextState) {
          activeUndoRef.current = { ...activeUndoRef.current, state: nextState };
        } else {
          dismissActiveUndo();
        }
      }
      return result;
    },
    [dismissActiveUndo, enabled, maxLength, notify, textareaRef],
  );

  const finalizeText = useCallback(
    (text: string): string => {
      if (!enabled) return text;
      const result = applyMunhwaoFilter(text, text.length, {
        finalize: true,
        maxLength,
        ignoredSources: bypassedSourcesRef.current,
      });
      if (result.replacements.length > 0) {
        notify(result);
      }
      return result.value;
    },
    [enabled, maxLength, notify],
  );

  const snapshotBypassed = useCallback((): string[] => [...bypassedSourcesRef.current], []);

  const restoreBypassed = useCallback((sources: readonly string[]) => {
    for (const source of sources) {
      bypassedSourcesRef.current.add(source);
    }
  }, []);

  const resetBypassed = useCallback(() => {
    draftTokenRef.current++;
    bypassedSourcesRef.current.clear();
    dismissActiveUndo();
  }, [dismissActiveUndo]);

  return { enabled, filterInput, finalizeText, snapshotBypassed, restoreBypassed, resetBypassed };
}
