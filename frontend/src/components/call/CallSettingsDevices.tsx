import { useCall } from "../../lib/call/call-context";
import { CallDeviceSelects } from "./CallDeviceSelects";

/** 設定の通話タブ: 既定のマイク/スピーカー/カメラと音声処理。通話中なら即時に反映する。 */
export function CallSettingsDevices() {
  const {
    selectedMicId,
    selectedSpeakerId,
    selectedCameraId,
    videoSupported,
    setMicrophone,
    setSpeaker,
    setCamera,
  } = useCall();
  return (
    <CallDeviceSelects
      variant="settings"
      micId={selectedMicId}
      speakerId={selectedSpeakerId}
      onMicChange={(id) => {
        void setMicrophone(id);
      }}
      onSpeakerChange={(id) => {
        void setSpeaker(id);
      }}
      cameraId={selectedCameraId}
      onCameraChange={
        videoSupported
          ? (id) => {
              void setCamera(id);
            }
          : undefined
      }
    />
  );
}
