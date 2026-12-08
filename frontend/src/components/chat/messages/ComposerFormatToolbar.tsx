import type { ReactNode, RefObject } from "react";
import {
  BoldIcon,
  CodeIcon,
  ItalicIcon,
  LinkIcon,
  QuoteIcon,
  SquareCodeIcon,
  StrikethroughIcon,
  type LucideIcon,
} from "lucide-react";
import { cn } from "cn";
import { useTranslation } from "react-i18next";
import { Button } from "../../ui/button";
import { applyComposerFormat, type ComposerFormat } from "./composerFormat";

type FormatLabelSuffix = "bold" | "italic" | "strike" | "link" | "quote" | "inlineCode" | "code";

const ITEMS: readonly { format: ComposerFormat; icon: LucideIcon; label: FormatLabelSuffix }[] = [
  { format: "bold", icon: BoldIcon, label: "bold" },
  { format: "italic", icon: ItalicIcon, label: "italic" },
  { format: "strike", icon: StrikethroughIcon, label: "strike" },
  { format: "link", icon: LinkIcon, label: "link" },
  { format: "quote", icon: QuoteIcon, label: "quote" },
  { format: "inlineCode", icon: CodeIcon, label: "inlineCode" },
  { format: "codeBlock", icon: SquareCodeIcon, label: "code" },
];

/** Slack 風の書式ツールバー。入力欄と同じ枠の上端に置く帯（`ComposerField` の `header`）。選択範囲に MFM の記法を挿入し、末尾に `children`（下書き翻訳）を置く。 */
export function ComposerFormatToolbar({
  textareaRef,
  value,
  onChange,
  disabled,
  isComposing,
  hidden = false,
  children,
}: {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  isComposing?: () => boolean;
  /** 閉じていても部品は残す。children（下書き翻訳）が持つ「元に戻す」や進行中の翻訳を、開閉で失わないため。 */
  hidden?: boolean;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  function apply(format: ComposerFormat) {
    if (disabled || isComposing?.()) return;
    const input = textareaRef.current;
    const result = applyComposerFormat(
      value,
      input?.selectionStart ?? value.length,
      input?.selectionEnd ?? value.length,
      format,
    );
    onChange(result.value);
    // The textarea re-renders with the new value first; restore focus and selection after that.
    requestAnimationFrame(() => {
      input?.focus();
      input?.setSelectionRange(result.selectionStart, result.selectionEnd);
    });
  }
  return (
    <div
      role="toolbar"
      aria-label={t("composer.formatting")}
      hidden={hidden}
      className={cn(
        "flex-wrap items-center gap-0.5 rounded-t-xl border-b bg-muted/40 px-1.5 py-1",
        hidden ? "hidden" : "flex",
      )}
    >
      {ITEMS.map(({ format, icon: Icon, label }) => (
        <Button
          key={format}
          type="button"
          variant="ghost"
          size="icon-sm"
          disabled={disabled}
          aria-label={t(`composer.${label}`)}
          title={t(`composer.${label}`)}
          // Keep the textarea selection while the button is pressed.
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => apply(format)}
        >
          <Icon />
        </Button>
      ))}
      {children ? (
        <>
          <span aria-hidden className="mx-1 h-4 w-px bg-border" />
          {children}
        </>
      ) : null}
    </div>
  );
}
