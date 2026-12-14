import { useEffect, useRef, useState } from "react";
import { cn } from "cn";
import { LanguagesIcon, Undo2Icon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { translateDraftWithConfig } from "../../../lib/api/messageTranslation";
import {
  isTranslationTextTooLong,
  type TranslationForm,
  type TranslationTarget,
} from "../../../lib/api/translate";
import { useEncryptedChannel } from "../../../lib/e2ee/messageDecryption";
import { useOptionalCollections } from "../../../lib/electric/collections-context";
import { localizeApiError } from "../../../lib/i18n/apiError";
import { useLabFeature } from "../../../lib/labs";
import { Button } from "../../ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "../../ui/dropdown-menu";

/** 下書きの訳先。日本語だけは文体を選べる。 */
export const DRAFT_TRANSLATION_OPTIONS: readonly {
  target: TranslationTarget;
  form?: TranslationForm;
}[] = [
  { target: "ja", form: "polite" },
  { target: "ja", form: "plain" },
  { target: "en" },
  { target: "zh-hans" },
  { target: "zh-hant" },
  { target: "ko" },
];

/**
 * 送信前の下書きを訳すボタン（Labs の「メッセージ翻訳」）。訳先を選ぶと、下書きを訳文で置き換える。
 * 置き換えたあと、下書きに手を入れるまでは「元に戻す」で訳す前の文に戻せる。
 *
 * 暗号化チャンネルでは本文をサーバーに送らないので、ボタンを出さない（docs/translation.md）。
 */
export function ComposerTranslateButton({
  channelId,
  value,
  onChange,
  disabled,
  isComposing,
  className,
}: {
  channelId: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  isComposing?: () => boolean;
  className?: string;
}) {
  const enabled = useLabFeature("messageTranslation");
  const encrypted = useEncryptedChannel();
  if (!enabled || encrypted) return null;
  return (
    <DraftTranslateMenu
      channelId={channelId}
      value={value}
      onChange={onChange}
      disabled={disabled}
      isComposing={isComposing}
      className={className}
    />
  );
}

function DraftTranslateMenu({
  channelId,
  value,
  onChange,
  disabled,
  isComposing,
  className,
}: {
  channelId: string;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  isComposing?: () => boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  const config = useOptionalCollections()?.config;
  const [pending, setPending] = useState(false);
  const [undo, setUndo] = useState<{ original: string; translated: string } | null>(null);
  // 下書きの編集の世代。入力・送信・チャンネルの移動などで下書きが変わるたびに増やす（この部品が訳文で
  // 置き換えたときを除く）。文字列の比較では、A→B→A の編集や、送ったあとに同じ文を打ち直したときを見分けられない。
  const editGeneration = useRef(0);
  const ownChange = useRef<string | null>(null);
  const lastValue = useRef(value);
  useEffect(() => {
    if (value === lastValue.current) return;
    lastValue.current = value;
    if (ownChange.current === value) {
      ownChange.current = null;
      return;
    }
    ownChange.current = null;
    editGeneration.current += 1;
    // 訳したあとに手を入れたら（送信で空になったときも）、「元に戻す」は使えなくする。
    setUndo(null);
  }, [value]);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  // チャンネルを移ったら、進行中の翻訳と「元に戻す」を捨てる。
  useEffect(() => {
    controller.current?.abort();
    editGeneration.current += 1;
    setPending(false);
    setUndo(null);
  }, [channelId]);

  const canUndo = undo !== null;
  const empty = value.trim().length === 0;

  async function translate(target: TranslationTarget, form?: TranslationForm) {
    if (disabled || pending || empty || isComposing?.()) return;
    const original = value;
    const generation = editGeneration.current;
    if (isTranslationTextTooLong(original)) {
      toast.error(t("translation.errors.tooLong"));
      return;
    }
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    setPending(true);
    try {
      const translated = await translateDraftWithConfig(
        config,
        { channelId, text: original, target, form },
        { signal: abort.signal },
      );
      if (abort.signal.aborted) return;
      // 待っている間に書き換えたら、その下書きを上書きしない。
      if (editGeneration.current !== generation) {
        toast.error(t("translation.errors.draftChanged"));
        return;
      }
      // 訳しても変わらなければ、置き換えも「元に戻す」もいらない。
      if (translated === original) return;
      setUndo({ original, translated });
      ownChange.current = translated;
      onChange(translated);
    } catch (error) {
      if (abort.signal.aborted) return;
      toast.error(localizeApiError(error, t));
    } finally {
      if (controller.current === abort) {
        controller.current = null;
        setPending(false);
      }
    }
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-lg"
              className={cn("size-11! md:size-9!", className)}
            />
          }
          disabled={disabled || pending || empty}
          aria-label={pending ? t("translation.translating") : t("translation.translateDraft")}
          title={pending ? t("translation.translating") : t("translation.translateDraft")}
          aria-busy={pending || undefined}
        >
          <LanguagesIcon className={cn(pending && "animate-pulse motion-reduce:animate-none")} />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" side="top">
          <DropdownMenuGroup>
            <DropdownMenuLabel>{t("translation.translateDraftTo")}</DropdownMenuLabel>
            {DRAFT_TRANSLATION_OPTIONS.map(({ target, form }) => (
              <DropdownMenuItem
                key={`${target}:${form ?? ""}`}
                onClick={() => void translate(target, form)}
              >
                {form
                  ? t("translation.targetWithForm", {
                      language: t(`translation.targets.${target}`),
                      form: t(`translation.forms.${form}`),
                    })
                  : t(`translation.targets.${target}`)}
              </DropdownMenuItem>
            ))}
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      {canUndo ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-lg"
          className={cn("size-11! md:size-9!", className)}
          aria-label={t("translation.undo")}
          title={t("translation.undo")}
          onClick={() => {
            // 進行中の翻訳は、戻した下書きを上書きしないよう捨てる。
            controller.current?.abort();
            controller.current = null;
            editGeneration.current += 1;
            setPending(false);
            ownChange.current = undo.original;
            onChange(undo.original);
            setUndo(null);
          }}
        >
          <Undo2Icon />
        </Button>
      ) : null}
    </>
  );
}
