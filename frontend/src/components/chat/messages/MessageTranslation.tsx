import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { LanguagesIcon } from "lucide-react";
import { toast } from "sonner";

import { translateMessageWithConfig } from "../../../lib/api/messageTranslation";
import { translationTargetForLocale } from "../../../lib/api/translate";
import { useOptionalCollections } from "../../../lib/electric/collections-context";
import type { DisplayEmoji } from "../../../lib/electric/types";
import { localizeApiError } from "../../../lib/i18n/apiError";
import { useLocale } from "../../i18n/LocaleProvider";
import { Button } from "../../ui/button";
import { MfmContent } from "./MfmContent";

/** 行ごとの翻訳の表示。`hidden` は訳文を持ったまま、原文だけを見せている状態。 */
export type MessageTranslationState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "shown"; text: string }
  | { status: "hidden"; text: string };

/**
 * 受信メッセージの翻訳。`request` を呼んだときだけ `POST /api/translate` を 1 回送る。
 *
 * 訳先は UI のロケールから決める。編集されて `version`（`updated_at`）が変わったら、表示中のものは訳し直す。
 * 訳文は lib/api/translate.ts がアカウント・版・訳先ごとにメモリで覚えるので、行がアンマウントされて
 * 戻ってきても取り直さない（そのときは原文だけに戻る）。
 */
export function useMessageTranslation(messageId: string, version: string | null | undefined) {
  const { t } = useTranslation();
  const { locale } = useLocale();
  const provided = useOptionalCollections()?.config;
  const target = translationTargetForLocale(locale);
  const [state, setState] = useState<MessageTranslationState>({ status: "idle" });
  const requestSeq = useRef(0);
  const run = useCallback(() => {
    const seq = ++requestSeq.current;
    setState({ status: "loading" });
    translateMessageWithConfig(provided, { messageId, version, target }).then(
      (text) => {
        if (requestSeq.current === seq) setState({ status: "shown", text });
      },
      (error: unknown) => {
        if (requestSeq.current !== seq) return;
        setState({ status: "idle" });
        toast.error(localizeApiError(error, t));
      },
    );
  }, [provided, messageId, version, target, t]);

  // 表示中・取得中に、編集やロケールの切り替えで版・訳先が変わったら訳し直す。
  const activeRef = useRef(false);
  activeRef.current = state.status !== "idle";
  const runRef = useRef(run);
  useEffect(() => {
    if (runRef.current === run) return;
    runRef.current = run;
    if (activeRef.current) run();
  }, [run]);
  useEffect(
    () => () => {
      requestSeq.current += 1;
    },
    [],
  );

  const request = useCallback(() => {
    setState((current) => {
      if (current.status === "hidden") return { status: "shown", text: current.text };
      return current;
    });
    if (state.status === "idle") run();
  }, [run, state.status]);
  const showOriginal = useCallback(
    () =>
      setState((current) =>
        current.status === "shown" ? { status: "hidden", text: current.text } : current,
      ),
    [],
  );
  return useMemo(() => ({ state, request, showOriginal }), [state, request, showOriginal]);
}

/** 本文の下に出す訳文。MFM で描き、出典と「原文を表示」の切り替えを付ける。 */
export function MessageTranslationView({
  state,
  emojis,
  onShowOriginal,
  onShowTranslation,
}: {
  state: MessageTranslationState;
  emojis?: Record<string, DisplayEmoji>;
  onShowOriginal: () => void;
  onShowTranslation: () => void;
}) {
  const { t } = useTranslation();
  if (state.status === "idle") return null;
  if (state.status === "loading") {
    return (
      <p
        role="status"
        className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground"
        data-testid="message-translation"
      >
        <LanguagesIcon className="size-3.5 animate-pulse motion-reduce:animate-none" aria-hidden />
        {t("translation.translating")}
      </p>
    );
  }
  if (state.status === "hidden") {
    return (
      <div className="mt-1" data-testid="message-translation">
        <Button variant="link" size="xs" onClick={onShowTranslation}>
          <LanguagesIcon aria-hidden />
          {t("translation.showTranslation")}
        </Button>
      </div>
    );
  }
  return (
    <div
      className="mt-1.5 rounded-md border-l-2 border-border bg-muted/50 px-3 py-2"
      data-testid="message-translation"
    >
      <div className="mfm-body whitespace-pre-wrap break-words text-sm leading-relaxed">
        <MfmContent content={state.text} emojis={emojis} />
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1">
          <LanguagesIcon className="size-3.5" aria-hidden />
          {t("translation.attribution")}
        </span>
        <Button variant="link" size="xs" onClick={onShowOriginal}>
          {t("translation.showOriginal")}
        </Button>
      </div>
    </div>
  );
}
