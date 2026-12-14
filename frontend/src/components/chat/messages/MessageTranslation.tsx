import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { LanguagesIcon } from "lucide-react";
import { toast } from "sonner";

import { ApiError } from "../../../lib/api/client";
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

/** 訳文がどの版・訳先のものか。畳んでいる間に変わったら、次に開くときに取り直す。 */
type Held = { text: string; source: string };
type InternalState =
  | { status: "idle" }
  | { status: "loading" }
  | ({ status: "shown" } & Held)
  | ({ status: "hidden" } & Held);

/** 受信メッセージを訳せなかった理由。投稿者でない人に、本文を短くするよう案内しない。 */
function messageTranslationError(error: unknown, t: TFunction): string {
  if (error instanceof ApiError) {
    const code = (error.body as { code?: unknown } | null)?.code;
    if (code === "TRANSLATION_INCOMPLETE") return t("translation.errors.messageIncomplete");
    if (code === "TRANSLATION_TEXT_TOO_LONG") return t("translation.errors.messageTooLong");
  }
  return localizeApiError(error, t);
}

/**
 * 受信メッセージの翻訳。`request` を呼んだときだけ `POST /api/translate` を 1 回送る。
 *
 * - 訳先は UI のロケールから決める。
 * - 訳文を表示中・取得中に、編集（`version` は `updated_at`）やロケールの切り替えで版・訳先が変わったら訳し直す。
 *   畳んでいる間は取り直さず、次に「翻訳を表示」を押したときに取り直す。
 * - `enabled` が false（Labs をオフにした、暗号化チャンネルになったなど）の間は、新しく送らず、進行中の結果も捨てる。
 * - 訳文は lib/api/translate.ts がアカウント・版・訳先ごとにメモリで覚えるので、行がアンマウントされて
 *   戻ってきても取り直さない（そのときは原文だけに戻る）。
 */
export function useMessageTranslation(
  messageId: string,
  version: string | null | undefined,
  enabled: boolean,
) {
  const { t } = useTranslation();
  const { locale } = useLocale();
  const provided = useOptionalCollections()?.config;
  const target = translationTargetForLocale(locale);
  const source = `${version ?? ""}\0${target}`;
  const [state, setState] = useState<InternalState>({ status: "idle" });
  const requestSeq = useRef(0);
  const run = useCallback(() => {
    const seq = ++requestSeq.current;
    setState({ status: "loading" });
    translateMessageWithConfig(provided, { messageId, version, target }).then(
      (text) => {
        if (requestSeq.current === seq) setState({ status: "shown", text, source });
      },
      (error: unknown) => {
        if (requestSeq.current !== seq) return;
        setState({ status: "idle" });
        toast.error(messageTranslationError(error, t));
      },
    );
  }, [provided, messageId, version, target, source, t]);

  // 無効になったら、進行中の結果を捨てて原文だけに戻す。
  useEffect(() => {
    if (enabled) return;
    requestSeq.current += 1;
    setState({ status: "idle" });
  }, [enabled]);

  // 表示中・取得中に版・訳先が変わったら訳し直す。畳んでいる間（hidden）は取り直さない。
  const autoRefresh = enabled && (state.status === "loading" || state.status === "shown");
  const autoRefreshRef = useRef(autoRefresh);
  autoRefreshRef.current = autoRefresh;
  const runRef = useRef(run);
  useEffect(() => {
    if (runRef.current === run) return;
    runRef.current = run;
    if (autoRefreshRef.current) run();
  }, [run]);
  useEffect(
    () => () => {
      requestSeq.current += 1;
    },
    [],
  );

  const request = useCallback(() => {
    if (!enabled) return;
    if (state.status === "hidden" && state.source === source) {
      setState({ status: "shown", text: state.text, source: state.source });
      return;
    }
    if (state.status === "idle" || state.status === "hidden") run();
  }, [enabled, run, source, state]);
  const showOriginal = useCallback(
    () =>
      setState((current) =>
        current.status === "shown" ? { ...current, status: "hidden" } : current,
      ),
    [],
  );
  const publicState: MessageTranslationState = useMemo(
    () =>
      state.status === "shown" || state.status === "hidden"
        ? { status: state.status, text: state.text }
        : state,
    [state],
  );
  return useMemo(
    () => ({ state: publicState, request, showOriginal }),
    [publicState, request, showOriginal],
  );
}

/** 本文の下に出す訳文。MFM で描き、出典と「原文を表示」の切り替えを付ける。 */
export function MessageTranslationView({
  state,
  suggest = false,
  emojis,
  onShowOriginal,
  onShowTranslation,
}: {
  state: MessageTranslationState;
  /** 本文が表示言語と違う系統と判定したとき、まだ訳していない間に「翻訳する」を出す。 */
  suggest?: boolean;
  emojis?: Record<string, DisplayEmoji>;
  onShowOriginal: () => void;
  onShowTranslation: () => void;
}) {
  const { t } = useTranslation();
  if (state.status === "idle") {
    if (!suggest) return null;
    return (
      <div className="mt-1" data-testid="message-translation-suggestion">
        <Button variant="link" size="xs" onClick={onShowTranslation}>
          <LanguagesIcon aria-hidden />
          {t("translation.suggest")}
        </Button>
      </div>
    );
  }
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
