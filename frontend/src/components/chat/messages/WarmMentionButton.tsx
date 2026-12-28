import type { RefObject } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";

import { Button } from "../../ui/button";
import { WARM_MARK, warmMentionAtCaret } from "./mentions";

/** ホームと転送コメントは候補一覧がないため、入力済みの @name に対して操作する。 */
export function WarmMentionButton({
  textareaRef,
  value,
  caret,
  onChange,
  disabled,
  isComposing,
}: {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  value: string;
  caret: number;
  onChange: (value: string) => void;
  disabled: boolean;
  isComposing: () => boolean;
}) {
  const { t } = useTranslation();
  const warm = warmMentionAtCaret(value, caret);
  if (!warm) return null;
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="h-auto max-w-full flex-wrap self-start whitespace-normal"
      disabled={disabled}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => {
        if (isComposing()) return;
        flushSync(() => onChange(warm.value));
        textareaRef.current?.focus({ preventScroll: true });
        textareaRef.current?.setSelectionRange(warm.caret, warm.caret);
      }}
    >
      {WARM_MARK} {t("mentions.warm")}
      <span className="text-xs text-muted-foreground">{t("mentions.warmHint")}</span>
    </Button>
  );
}
