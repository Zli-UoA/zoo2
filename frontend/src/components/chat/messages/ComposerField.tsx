import type { ReactNode } from "react";

export const composerTextareaClassName =
  "min-w-0 flex-1 resize-none rounded-none border-0 bg-transparent text-base leading-6 shadow-none focus-visible:ring-0 md:text-sm dark:bg-transparent";

/**
 * An empty field must not size itself to a wrapping placeholder, nor offer a scrollbar for it.
 * Non-empty drafts keep the native content sizing so that reflowing text (a wider pane, a smaller
 * font) updates the height by itself, and scroll only past the cap.
 */
export function composerTextareaFitClass(value: string) {
  return value.length === 0
    ? "field-sizing-fixed overflow-y-hidden"
    : "field-sizing-content overflow-y-auto";
}

/**
 * Shared input frame; each composer owns its draft, action and keyboard behavior.
 * `header` は枠の内側の上端に置く帯（書式ツールバー）。入力欄と同じ枠・同じフォーカスの輪に入る。
 */
export function ComposerField({ children, header }: { children: ReactNode; header?: ReactNode }) {
  return (
    <div className="rounded-xl border border-input bg-background transition-colors focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/30 [&_textarea]:bg-transparent dark:bg-input/30 dark:[&_textarea]:bg-transparent">
      {header}
      <div className="flex items-start gap-2 p-1.5">{children}</div>
    </div>
  );
}
