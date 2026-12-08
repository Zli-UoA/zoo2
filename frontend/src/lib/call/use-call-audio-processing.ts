import { useSyncExternalStore } from "react";

import {
  type CallAudioProcessing,
  DEFAULT_CALL_AUDIO_PROCESSING,
  loadCallAudioProcessing,
  subscribeCallAudioProcessing,
} from "./call-audio-processing";

export function useCallAudioProcessing(): CallAudioProcessing {
  return useSyncExternalStore(
    subscribeCallAudioProcessing,
    loadCallAudioProcessing,
    () => DEFAULT_CALL_AUDIO_PROCESSING,
  );
}
