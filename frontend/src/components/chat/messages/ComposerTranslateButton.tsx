import { useEffect, useRef, useState } from "react";
import { cn } from "cn";
import { LanguagesIcon, Undo2Icon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { createConfiguredApiClient } from "../../../lib/api/client";
import {
  isTranslationTextTooLong,
  translateDraft,
  type TranslationForm,
  type TranslationTarget,
} from "../../../lib/api/translate";
import { useEncryptedChannel } from "../../../lib/e2ee/messageDecryption";
import { useCollections } from "../../../lib/electric/collections-context";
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
  const { config } = useCollections();
  const [pending, setPending] = useState(false);
  const [undo, setUndo] = useState<{ original: string; translated: string } | null>(null);
  const valueRef = useRef(value);
  valueRef.current = value;
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  // チャンネルを移ったら、進行中の翻訳と「元に戻す」を捨てる。
  useEffect(() => {
    controller.current?.abort();
    setPending(false);
    setUndo(null);
  }, [channelId]);

  const canUndo = undo !== null && value === undo.translated;
  const empty = value.trim().length === 0;

  async function translate(target: TranslationTarget, form?: TranslationForm) {
    if (disabled || pending || empty || isComposing?.()) return;
    const original = value;
    if (isTranslationTextTooLong(original)) {
      toast.error(t("translation.errors.tooLong"));
      return;
    }
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    setPending(true);
    try {
      const translated = await translateDraft(
        createConfiguredApiClient(config),
        { channelId, text: original, target, form },
        { signal: abort.signal },
      );
      if (abort.signal.aborted) return;
      // 待っている間に書き換えたら、その下書きを上書きしない。
      if (valueRef.current !== original) {
        toast.error(t("translation.errors.draftChanged"));
        return;
      }
      setUndo({ original, translated });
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
