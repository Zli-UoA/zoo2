import { useId, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";

import {
  type CallAudioProcessing,
  type CallDenoiseMode,
  updateCallAudioProcessing,
} from "../../lib/call/call-audio-processing";
import {
  type DenoiseStatus,
  getDenoiseStatus,
  subscribeDenoiseStatus,
  supportsDenoise,
} from "../../lib/call/denoise/pipeline";
import { useCallAudioProcessing } from "../../lib/call/use-call-audio-processing";
import { useCall } from "../../lib/call/call-context";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";

export const callSelectClass =
  "h-9 w-full min-w-0 rounded-md border bg-background px-2 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/50";

type StandardKey = "noiseSuppression" | "echoCancellation" | "autoGainControl";

/** AI ノイズ除去の状態の案内。"unavailable" は使えない、それ以外は高品質の代わりに軽量を使っている理由。 */
export type DenoiseNotice = "unavailable" | "loading" | "fallback" | "overloaded";

/** 設定と状態から、出す案内を決める。オフのときと、選んだとおりに効いているときは出さない。 */
export function denoiseNotice(
  denoise: CallDenoiseMode,
  status: DenoiseStatus,
  supported: boolean,
): DenoiseNotice | null {
  if (denoise === "off") return null;
  if (!supported || status === "unavailable") return "unavailable";
  if (denoise !== "deepfilter") return null;
  return status === "loading" || status === "fallback" || status === "overloaded" ? status : null;
}

interface ViewProps {
  retry?: () => void;
  processing: CallAudioProcessing;
  /** AI ノイズ除去の状態の案内（`denoiseNotice`）。 */
  notice: DenoiseNotice | null;
  /** "panel" は通話バーのパネル（説明を省く）、"settings" は設定の通話タブ。 */
  variant: "panel" | "settings";
  onChange: (patch: Partial<CallAudioProcessing>) => void;
}

/** 表示だけを担う部分。Story からも状態を直接渡して使う。 */
export function CallAudioProcessingView({
  processing,
  notice,
  variant,
  onChange,
  retry,
}: ViewProps) {
  const { t } = useTranslation();
  const selectId = useId();
  const detailed = variant === "settings";
  // キーを表で引くと x18n が追えないので、訳文をリテラルキーから作る。
  const notices: Record<DenoiseNotice, string> = {
    unavailable: t("call.denoiseUnavailable"),
    loading: t("call.denoiseDeepFilterLoading"),
    fallback: t("call.denoiseDeepFilterFallback"),
    overloaded: t("call.denoiseDeepFilterOverloaded"),
  };
  const standard: { key: StandardKey; label: string }[] = [
    { key: "noiseSuppression", label: t("call.noiseSuppressionLabel") },
    { key: "echoCancellation", label: t("call.echoCancellationLabel") },
    { key: "autoGainControl", label: t("call.autoGainControlLabel") },
  ];
  return (
    <section className="space-y-3" aria-labelledby={`${selectId}-title`}>
      <h3 id={`${selectId}-title`} className="text-xs font-medium text-muted-foreground">
        {t("call.audioProcessingTitle")}
      </h3>
      <div className="space-y-1">
        <label htmlFor={selectId} className="block text-sm">
          {t("call.denoiseLabel")}
        </label>
        <select
          id={selectId}
          className={callSelectClass}
          value={processing.denoise}
          onChange={(e) => onChange({ denoise: e.target.value as CallDenoiseMode })}
        >
          <option value="off">{t("call.denoiseOff")}</option>
          <option value="rnnoise">{t("call.denoiseRnnoise")}</option>
          <option value="deepfilter">{t("call.denoiseDeepFilter")}</option>
        </select>
        {detailed ? (
          <div className="space-y-0.5 text-xs text-muted-foreground">
            <p>{t("call.denoiseDescription")}</p>
            <p>{t("call.denoiseDeepFilterDescription")}</p>
          </div>
        ) : null}
        {notice ? (
          <p
            role="status"
            className={
              notice === "unavailable" || notice === "fallback"
                ? "text-xs text-destructive"
                : "text-xs text-muted-foreground"
            }
          >
            {notices[notice]}
          </p>
        ) : null}
      </div>
      {retry ? (
        <div className="space-y-1">
          <p role="alert" className="text-xs text-destructive">
            {t("call.audioProcessingFailed")}
          </p>
          <Button type="button" size="sm" variant="secondary" onClick={retry}>
            {t("call.audioProcessingRetry")}
          </Button>
        </div>
      ) : null}
      <ul className="space-y-2">
        {standard.map(({ key, label }) => (
          <li key={key} className="flex items-center justify-between gap-3">
            <span className="min-w-0 text-sm">{label}</span>
            <Switch
              checked={processing[key]}
              aria-label={label}
              onCheckedChange={(checked) => onChange({ [key]: checked })}
            />
          </li>
        ))}
      </ul>
      {detailed ? (
        <p className="text-xs text-muted-foreground">{t("call.audioProcessingHint")}</p>
      ) : null}
    </section>
  );
}

/**
 * 通話の音声処理の切替。通話バーのパネルと設定の通話タブで共用する。
 * 変更は保存され、通話中なら call-context がマイクを取り直して反映する。
 */
export function CallAudioProcessingSwitches({ variant }: { variant: "panel" | "settings" }) {
  const processing = useCallAudioProcessing();
  const { processingFailed, retryProcessing } = useCall();
  const status = useSyncExternalStore<DenoiseStatus>(
    subscribeDenoiseStatus,
    getDenoiseStatus,
    () => "off",
  );
  return (
    <CallAudioProcessingView
      processing={processing}
      retry={processingFailed ? retryProcessing : undefined}
      notice={denoiseNotice(processing.denoise, status, supportsDenoise())}
      variant={variant}
      onChange={updateCallAudioProcessing}
    />
  );
}
