import { useEffect, useMemo, useRef, type RefObject } from "react";
import { cn } from "cn";
import { HIGHLIGHT, highlightComposerText } from "./composerHighlight";

const CLASSES: readonly [flag: number, className: string][] = [
  [HIGHLIGHT.bold, "composer-hl-bold"],
  [HIGHLIGHT.italic, "composer-hl-italic"],
  [HIGHLIGHT.strike, "composer-hl-strike"],
  [HIGHLIGHT.code, "composer-hl-code"],
  [HIGHLIGHT.link, "composer-hl-link"],
  [HIGHLIGHT.quote, "composer-hl-quote"],
  [HIGHLIGHT.block, "composer-hl-block"],
  [HIGHLIGHT.marker, "composer-hl-marker"],
];

/**
 * textarea の背面に重ねる、装飾済みの表示。文字は textarea と同じ位置・同じ折り返しで描き、
 * textarea 側は文字を透明にして、キャレット・選択・IME だけを受け持つ。読み上げには出さない。
 */
export function ComposerHighlightMirror({
  value,
  textareaRef,
  disabled = false,
  className,
}: {
  value: string;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  /** textarea と同じ文字サイズ・行の高さ・余白を指定する。 */
  disabled?: boolean;
  className?: string;
}) {
  const mirrorRef = useMirrorScroll(textareaRef, value);
  // キャレットの移動などで親が描き直しても、下書きが同じなら解析し直さない。
  const segments = useMemo(() => highlightComposerText(value), [value]);
  return (
    <div
      ref={mirrorRef}
      aria-hidden
      className={cn(
        "composer-hl-mirror pointer-events-none absolute inset-0 overflow-hidden text-foreground",
        disabled && "opacity-50",
        className,
      )}
    >
      {segments.map((segment, index) => {
        const names = CLASSES.filter(([flag]) => segment.flags & flag).map(([, name]) => name);
        return names.length === 0 ? (
          segment.text
        ) : (
          <span key={index} className={names.join(" ")}>
            {segment.text}
          </span>
        );
      })}
      {/* 末尾の改行だけの行も、textarea と同じ高さにする。 */}
      {value.endsWith("\n") ? "​" : null}
    </div>
  );
}

/** textarea のスクロールに、表示層を合わせる。 */
function useMirrorScroll(textareaRef: RefObject<HTMLTextAreaElement | null>, value: string) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const sync = () => {
      if (ref.current) ref.current.scrollTop = textarea.scrollTop;
    };
    textarea.addEventListener("scroll", sync);
    sync();
    return () => textarea.removeEventListener("scroll", sync);
  }, [textareaRef, value]);
  return ref;
}
