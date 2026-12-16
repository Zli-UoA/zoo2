import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { acquireCallMicrophone } from "../../lib/call/rtc-audio";
import { createVolumeMeter } from "../../lib/call/volume-meter";
import { useCallAudioProcessing } from "../../lib/call/use-call-audio-processing";
import { Button } from "../ui/button";
import { useCall } from "../../lib/call/call-context";
import { CallDeviceSelects } from "./CallDeviceSelects";

/** 設定の通話タブ: 既定のマイク/スピーカー/カメラと音声処理。通話中なら即時に反映する。 */
export function CallSettingsDevices() {
  const {
    connectionState,
    selectedMicId,
    selectedSpeakerId,
    selectedCameraId,
    videoSupported,
    setMicrophone,
    setSpeaker,
    setCamera,
  } = useCall();
  return (
    <>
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
      {connectionState === "idle" ? <MicTest key={selectedMicId} micId={selectedMicId} /> : null}
    </>
  );
}

/** Test locally, only on request. Close even if permission arrives after the dialog closes. */
export function MicTest({
  micId,
  acquire = acquireCallMicrophone,
}: {
  micId: string;
  acquire?: typeof acquireCallMicrophone;
}) {
  const { t } = useTranslation();
  const processing = useCallAudioProcessing();
  const [running, setRunning] = useState(false);
  const [level, setLevel] = useState(0);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!running) return;
    let disposed = false;
    let cleanup: (() => void) | undefined;
    const stop = () => setRunning(false);
    const onVisibility = () => {
      if (document.hidden) stop();
    };
    document.addEventListener("visibilitychange", onVisibility);
    const timer = window.setTimeout(stop, 30_000);
    void acquire(micId, false, processing)
      .then(({ stream }) => {
        const release = () => stream.getTracks().forEach((track) => track.stop());
        if (disposed) {
          release();
          return;
        }
        const disconnect = createVolumeMeter(stream, (_, value) => setLevel(value));
        stream.getAudioTracks()[0]?.addEventListener("ended", stop, { once: true });
        cleanup = () => {
          disconnect();
          release();
        };
      })
      .catch((e: unknown) => {
        if (disposed) return;
        setError(
          e instanceof Error && e.name === "NotAllowedError"
            ? t("call.micPermissionDenied")
            : e instanceof Error && e.name === "NotFoundError"
              ? t("call.micNotFound")
              : t("call.micTestError"),
        );
        stop();
      });
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      cleanup?.();
    };
  }, [acquire, micId, processing, running, t]);
  return (
    <div className="space-y-2">
      <Button
        type="button"
        size="sm"
        variant="secondary"
        onClick={() => {
          setError("");
          setLevel(0);
          setRunning(!running);
        }}
      >
        {running ? t("call.stopMic") : t("call.checkMic")}
      </Button>
      {running ? (
        <label className="block text-sm">
          {t("call.micLevel")}
          <meter className="block w-full" min={0} max={100} value={level} />
        </label>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
