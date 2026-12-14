import { useTranslation } from "react-i18next";

import {
  supportsSinkSelection,
  toDeviceOptions,
  useAudioDevices,
} from "../../lib/call/call-devices";
import {
  CallAudioProcessingSwitches,
  callSelectClass as selectClass,
} from "./CallAudioProcessingSwitches";

interface Props {
  micId: string;
  speakerId: string;
  onMicChange: (id: string) => void;
  onSpeakerChange: (id: string) => void;
  /** カメラの選択。映像を送れないクライアント（音声のみ）では渡さない。 */
  cameraId?: string;
  onCameraChange?: (id: string) => void;
  /** "panel" は通話バーのパネル、"settings" は設定の通話タブ（音声処理の説明を出す）。 */
  variant: "panel" | "settings";
}

/** マイク/スピーカー/カメラの選択と音声処理の切替。通話バーと設定の通話タブで共用する。 */
export function CallDeviceSelects({
  micId,
  speakerId,
  onMicChange,
  onSpeakerChange,
  cameraId,
  onCameraChange,
  variant,
}: Props) {
  const { t } = useTranslation();
  const devices = useAudioDevices();
  const mics = toDeviceOptions(devices, "audioinput", (n) => t("call.micFallback", { n }));
  const speakers = toDeviceOptions(devices, "audiooutput", (n) => t("call.speakerFallback", { n }));
  const cameras = toDeviceOptions(devices, "videoinput", (n) => t("call.cameraFallback", { n }));
  const sinkOk = supportsSinkSelection();

  return (
    <div className="space-y-3">
      <label className="block space-y-1">
        <span className="text-xs font-medium text-muted-foreground">{t("call.micLabel")}</span>
        <select
          className={selectClass}
          value={mics.some((d) => d.deviceId === micId) ? micId : ""}
          onChange={(e) => onMicChange(e.target.value)}
        >
          <option value="">{t("call.systemDefault")}</option>
          {mics.map((d) => (
            <option key={d.deviceId} value={d.deviceId}>
              {d.label}
            </option>
          ))}
        </select>
      </label>
      {sinkOk ? (
        <label className="block space-y-1">
          <span className="text-xs font-medium text-muted-foreground">
            {t("call.speakerLabel")}
          </span>
          <select
            className={selectClass}
            value={speakers.some((d) => d.deviceId === speakerId) ? speakerId : ""}
            onChange={(e) => onSpeakerChange(e.target.value)}
          >
            <option value="">{t("call.systemDefault")}</option>
            {speakers.map((d) => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.label}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <p className="text-xs text-muted-foreground">{t("call.speakerUnsupported")}</p>
      )}
      {onCameraChange ? (
        <label className="block space-y-1">
          <span className="text-xs font-medium text-muted-foreground">{t("call.cameraLabel")}</span>
          <select
            className={selectClass}
            value={cameras.some((d) => d.deviceId === cameraId) ? cameraId : ""}
            onChange={(e) => onCameraChange(e.target.value)}
          >
            <option value="">{t("call.systemDefault")}</option>
            {cameras.map((d) => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.label}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <div className="border-t pt-3">
        <CallAudioProcessingSwitches variant={variant} />
      </div>
    </div>
  );
}
