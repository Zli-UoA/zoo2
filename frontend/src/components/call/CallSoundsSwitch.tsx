import { useSyncExternalStore } from "react";

import {
  isCallSoundsEnabled,
  playCallSound,
  setCallSoundsEnabled,
  subscribeCallSounds,
} from "../../lib/call/call-sounds";
import { Switch } from "../ui/switch";

export function CallSoundsSwitch({ label }: { label: string }) {
  const enabled = useSyncExternalStore(subscribeCallSounds, isCallSoundsEnabled, () => true);
  return (
    <Switch
      checked={enabled}
      aria-label={label}
      onCheckedChange={(checked) => {
        setCallSoundsEnabled(checked);
        // オンにした時に試聴できるようにする
        if (checked) playCallSound("join");
      }}
    />
  );
}
