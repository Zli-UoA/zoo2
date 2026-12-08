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
import { Switch } from "../ui/switch";

export const callSelectClass =
  "h-9 w-full min-w-0 rounded-md border bg-background px-2 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/50";

type StandardKey = "noiseSuppression" | "echoCancellation" | "autoGainControl";

interface ViewProps {
  processing: CallAudioProcessing;
  /** AI ノイズ除去を使えない環境か（非対応、または直近の取得で使えなかった）。 */
  unavailable: boolean;
  /** "panel" は通話バーのパネル（説明を省く）、"settings" は設定の通話タブ。 */
  variant: "panel" | "settings";
  onChange: (patch: Partial<CallAudioProcessing>) => void;
}

/** 表示だけを担う部分。Story からも状態を直接渡して使う。 */
export function CallAudioProcessingView({ processing, unavailable, variant, onChange }: ViewProps) {
  const { t } = useTranslation();
  const selectId = useId();
  const detailed = variant === "settings";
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
        </select>
        {detailed ? (
          <p className="text-xs text-muted-foreground">{t("call.denoiseDescription")}</p>
        ) : null}
        {unavailable && processing.denoise !== "off" ? (
          <p role="status" className="text-xs text-destructive">
            {t("call.denoiseUnavailable")}
          </p>
        ) : null}
      </div>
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
  const status = useSyncExternalStore<DenoiseStatus>(
    subscribeDenoiseStatus,
    getDenoiseStatus,
    () => "off",
  );
  return (
    <CallAudioProcessingView
      processing={processing}
      unavailable={!supportsDenoise() || status === "unavailable"}
      variant={variant}
      onChange={updateCallAudioProcessing}
    />
  );
}
