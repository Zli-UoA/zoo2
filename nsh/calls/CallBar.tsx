import { computed, linkedSignal, Scroll, signal, Text, View } from "nsh";
import { Radio, RadioGroup, Sheet } from "nsh/base";
import { t } from "nsh/i18n";
import {
  CheckboxField,
  sheetPopupClass,
  UiButton,
  UiSwitch,
} from "../ui/controls";
import { splitCallInvites, type CallErrorCode } from "../src/call";
import { DENOISE_MODES, type MeshDenoiseMode } from "../src/denoise";
import type { Session } from "../src/session";
import { displayNameOf } from "../src/types";

function callErrorText(code: CallErrorCode | null): string {
  switch (code) {
    case "full":
      return t("call.full");
    case "archived":
      return t("call.archived");
    case "notFound":
      return t("call.notFound");
    case "reconnecting":
      return t("call.reconnecting");
    case "disconnected":
      return t("call.disconnected");
    case "micPermission":
      return t("call.micPermissionDenied");
    case "micNotFound":
      return t("call.micNotFound");
    case "micFailed":
      return t("call.micFailed");
    case "sfuUnsupported":
      return t("call.sfuUnsupported");
    case "sfuFailed":
      return t("call.sfuFailed");
    default:
      return t("call.connectError");
  }
}

function callCameraErrorText(
  code: ReturnType<Session["callState"]>["cameraError"],
): string {
  switch (code) {
    case "permission":
      return t("call.cameraPermissionDenied");
    case "notFound":
      return t("call.cameraNotFound");
    case "failed":
      return t("call.cameraFailed");
    default:
      return "";
  }
}

function callAudioDeviceErrorText(
  code: ReturnType<Session["callState"]>["audioDeviceError"],
): string {
  switch (code) {
    case "mic":
      return t("call.micSwitchFailed");
    case "speaker":
      return t("call.speakerSwitchFailed");
    case "micFallback":
      return t("call.micFallbackToDefault");
    default:
      return "";
  }
}

function callScreenErrorText(
  code: ReturnType<Session["callState"]>["screenError"],
): string {
  switch (code) {
    case "permission":
      return t("call.screenSharePermissionDenied");
    case "failed":
      return t("call.screenShareFailed");
    default:
      return "";
  }
}

const CALL_DENOISE_KEYS = {
  off: "call.denoiseOff",
  rnnoise: "call.denoiseRnnoise",
  deepfilter: "call.denoiseDeepFilter",
} as const;

const CALL_VIDEO_QUALITIES = ["auto", "save", "voice"] as const;

function callVideoQualityLabel(quality: (typeof CALL_VIDEO_QUALITIES)[number]): string {
  switch (quality) {
    case "save":
      return t("call.qualitySave");
    case "voice":
      return t("call.qualityVoice");
    default:
      return t("call.qualityAuto");
  }
}

export function CallBar(props: { session: Session }) {
  const session = props.session;
  const state = () => session.callState();
  const meId = () => session.me()?.id ?? null;
  const currentChannel = () => {
    const id = state().channelId;
    return id ? session.channels().find((channel) => channel.id === id) : undefined;
  };
  const outgoing = () => {
    const id = state().channelId;
    if (!id) return [];
    return splitCallInvites(session.callInvites(), meId(), Date.now()).outgoing.filter(
      (invite) => invite.channel_id === id,
    );
  };
  const userName = (userId: string) => {
    const user = session.users()[userId];
    return user ? displayNameOf(user) : userId.slice(0, 8);
  };
  const callChannelId = computed(() => state().channelId);
  const inviteOpen = linkedSignal(() => {
    callChannelId();
    return false;
  });
  const selected = linkedSignal<string[]>(() => {
    callChannelId();
    return [];
  });
  const inviteError = linkedSignal<string | null>(() => {
    callChannelId();
    return null;
  });
  const inviteBusy = signal(false);
  const videoSettingsOpen = linkedSignal(() => {
    callChannelId();
    return false;
  });
  const audioSettingsOpen = linkedSignal(() => {
    callChannelId();
    return false;
  });
  const candidates = () => {
    const channel = currentChannel();
    if (!channel || channel.is_dm) return [];
    const busy = new Set([
      ...state().participants.map((participant) => participant.user_id),
      ...outgoing().map((invite) => invite.invitee_id),
    ]);
    const currentMe = meId();
    const memberships = session.memberships();
    return Object.values(session.users())
      .filter(
        (user) =>
          user.id !== currentMe &&
          !user.is_bot &&
          !user.is_deactivated &&
          memberships[`${channel.id}:${user.id}`] === true &&
          !busy.has(user.id),
      )
      .sort((a, b) => displayNameOf(a).localeCompare(displayNameOf(b)));
  };
  const slots = () =>
    Math.max(
      0,
      state().maxParticipants - state().participants.length - outgoing().length,
    );
  const toggleCandidate = (userId: string) => {
    selected.update((list) =>
      list.includes(userId)
        ? list.filter((id) => id !== userId)
        : list.length < slots()
          ? [...list, userId]
          : list,
    );
  };
  const micOptions = () => [
    { deviceId: "", label: t("call.systemDefault") },
    ...state().audioDevices.inputs.map((device, index) => ({
      deviceId: device.deviceId,
      label: device.label || t("call.micFallback", { n: index + 1 }),
    })),
  ];
  const speakerOptions = () => [
    { deviceId: "", label: t("call.systemDefault") },
    ...state().audioDevices.outputs.map((device, index) => ({
      deviceId: device.deviceId,
      label: device.label || t("call.speakerFallback", { n: index + 1 }),
    })),
  ];
  const denoiseStatusText = () => {
    const status = state().denoiseStatus;
    if (status === "loading") return t("call.denoiseLoading");
    if (status === "fallback") return t("call.denoiseFallback");
    if (status === "overloaded") return t("call.denoiseOverloaded");
    if (status === "unavailable" && state().audioProcessing.denoise !== "off") {
      return t("call.denoiseUnavailable");
    }
    return null;
  };
  const denoiseLabel = (mode: MeshDenoiseMode) => t(CALL_DENOISE_KEYS[mode]);
  const adaptiveQualityText = () => {
    const quality = state().sendQuality;
    if (quality.camera === null && quality.screen === null) return null;
    if (
      quality.camera === "audio" ||
      quality.camera === "paused" ||
      quality.screen === "audio" ||
      quality.screen === "paused"
    ) {
      return t("call.adaptivePaused");
    }
    return t("call.adaptiveReduced");
  };
  const selectedAudioDeviceId = (kind: "mic" | "speaker") => {
    const current =
      kind === "mic" ? state().audioInputId : state().audioOutputId;
    const list =
      kind === "mic"
        ? state().audioDevices.inputs
        : state().audioDevices.outputs;
    return list.some((device) => device.deviceId === current) ? current : "";
  };
  const submitInvites = async () => {
    const channel = currentChannel();
    const ids = selected();
    if (!channel || ids.length === 0 || inviteBusy()) return;
    inviteBusy.set(true);
    inviteError.set(null);
    const ok = await session.inviteToCall(channel.id, ids);
    inviteBusy.set(false);
    if (ok) {
      selected.set([]);
      inviteOpen.set(false);
    } else {
      inviteError.set(t("call.inviteFailed"));
    }
  };
  return (
    <View>
      <If when={state().phase !== "idle"}>
        <View
          testID="call-bar"
          accessibilityLabel={t("call.label")}
          class="gap-2 border-b border-border bg-card px-4 py-2.5"
        >
          <If when={state().phase === "error"}>
            <View class="flex-row items-center justify-between gap-3">
              <Text testID="call-error" class="min-w-0 flex-1 text-sm text-destructive">
                {callErrorText(state().error)}
              </Text>
              <UiButton
                variant="secondary"
                size="sm"
                testID="call-dismiss-error"
                onPress={() => session.clearCallError()}
              >
                <Text class="text-xs font-medium text-secondary-foreground">
                  {t("common.dismissed")}
                </Text>
              </UiButton>
            </View>
          </If>
          <If when={state().phase !== "error"}>
            <View class="flex-row flex-wrap items-center gap-2">
              <View class="min-w-0 flex-1 gap-0.5">
                <Text
                  testID="call-channel"
                  class="text-sm font-semibold text-foreground line-clamp-1"
                >
                  {currentChannel()
                    ? session.channelTitle(currentChannel()!)
                    : t("call.label")}
                </Text>
                <Text testID="call-status" class="text-xs text-muted-foreground">
                  {state().phase === "connecting"
                    ? t("call.connecting")
                    : t("call.participantCount", {
                        count: state().participants.length,
                      })}
                </Text>
                <Text
                  testID="call-participants"
                  class="text-xs text-muted-foreground line-clamp-1"
                >
                  {state()
                    .participants.map((participant) => {
                      const user = session.users()[participant.user_id];
                      const label = user
                        ? displayNameOf(user)
                        : participant.display_name ||
                          participant.user_name ||
                          participant.user_id.slice(0, 8);
                      return participant.is_muted
                        ? `${label} (${t("call.muted")})`
                        : label;
                    })
                    .join(" · ")}
                </Text>
                <If when={state().mode === "sfu"}>
                  <Text
                    testID="call-sfu-status"
                    class="text-xs text-muted-foreground"
                  >
                    {state().sfuConnected
                      ? t("call.sfuConnected")
                      : t("call.sfuConnecting")}
                  </Text>
                  <If when={state().sfuConnected}>
                    <Text
                      testID="call-sfu-video-unavailable"
                      class="text-xs text-muted-foreground"
                    >
                      {t("call.videoUnavailableSfu")}
                    </Text>
                  </If>
                </If>
              </View>
              <UiButton
                variant="secondary"
                size="sm"
                testID="call-mute"
                onPress={() => void session.toggleCallMute()}
              >
                <Text class="text-xs font-medium text-secondary-foreground">
                  {state().muted ? t("call.unmute") : t("call.mute")}
                </Text>
              </UiButton>
              <UiButton
                variant="secondary"
                size="sm"
                testID="call-audio-settings"
                disabled={state().phase !== "connected"}
                onPress={() => {
                  session.refreshCallAudioDevices();
                  audioSettingsOpen.set(true);
                }}
              >
                <Text class="text-xs font-medium text-secondary-foreground">
                  {t("call.audioSettings")}
                </Text>
              </UiButton>
              <If when={state().videoSupported && state().mode === "mesh"}>
                <UiButton
                  variant={state().localCameraOn ? "primary" : "secondary"}
                  size="sm"
                  testID="call-camera"
                  disabled={state().phase !== "connected"}
                  onPress={() => void session.toggleCallCamera()}
                >
                  <Text
                    class={
                      state().localCameraOn
                        ? "text-xs font-medium text-primary-foreground"
                        : "text-xs font-medium text-secondary-foreground"
                    }
                  >
                    {state().localCameraOn
                      ? t("call.cameraOff")
                      : t("call.cameraOn")}
                  </Text>
                </UiButton>
                <If when={state().localCameraOn && state().cameraSwitchable}>
                  <UiButton
                    variant="secondary"
                    size="sm"
                    testID="call-switch-camera"
                    disabled={state().phase !== "connected"}
                    onPress={() => session.switchCallCamera()}
                    accessibilityLabel={t("call.switchCamera")}
                  >
                    <Text class="text-xs font-medium text-secondary-foreground">
                      {t("call.switchCamera")}
                    </Text>
                  </UiButton>
                </If>
                <If when={state().screenShareSupported}>
                  <UiButton
                    variant={
                      state().localScreenSharing ? "primary" : "secondary"
                    }
                    size="sm"
                    testID="call-screen-share"
                    disabled={state().phase !== "connected"}
                    onPress={() => void session.toggleCallScreenShare()}
                  >
                    <Text
                      class={
                        state().localScreenSharing
                          ? "text-xs font-medium text-primary-foreground"
                          : "text-xs font-medium text-secondary-foreground"
                      }
                    >
                      {state().localScreenSharing
                        ? t("call.screenShareStop")
                        : t("call.screenShareStart")}
                    </Text>
                  </UiButton>
                </If>
                <UiButton
                  variant="secondary"
                  size="sm"
                  testID="call-video-settings"
                  disabled={state().phase !== "connected"}
                  onPress={() => videoSettingsOpen.set(true)}
                >
                  <Text class="text-xs font-medium text-secondary-foreground">
                    {t("call.videoSettings")}
                  </Text>
                </UiButton>
              </If>
              <If
                when={
                  currentChannel() !== undefined &&
                  !currentChannel()!.is_dm &&
                  state().phase === "connected"
                }
              >
                <UiButton
                  variant="secondary"
                  size="sm"
                  testID="call-invite"
                  onPress={() => inviteOpen.set(true)}
                >
                  <Text class="text-xs font-medium text-secondary-foreground">
                    {t("call.inviteButton")}
                  </Text>
                </UiButton>
              </If>
              <UiButton
                variant="danger"
                size="sm"
                testID="call-leave"
                onPress={() => void session.leaveCall()}
              >
                <Text class="text-xs font-medium text-destructive">
                  {t("call.leave")}
                </Text>
              </UiButton>
            </View>
            <If when={outgoing().length > 0}>
              <View class="gap-1">
                <Each of={outgoing()} key={(invite) => invite.id}>
                  {(invite) => (
                    <View class="flex-row items-center justify-between gap-2">
                      <Text class="min-w-0 flex-1 text-xs text-muted-foreground line-clamp-1">
                        {t("call.calling", {
                          name: userName(invite().invitee_id),
                        })}
                      </Text>
                      <UiButton
                        variant="ghost"
                        size="sm"
                        testID={`call-cancel-invite-${invite().id}`}
                        onPress={() =>
                          void session.cancelCallInvite(invite().id).catch(() => {})
                        }
                      >
                        <Text class="text-xs text-muted-foreground">
                          {t("common.cancel")}
                        </Text>
                      </UiButton>
                    </View>
                  )}
                </Each>
              </View>
            </If>
            <If when={state().cameraError !== null}>
              <Text testID="call-camera-error" class="text-xs text-destructive">
                {callCameraErrorText(state().cameraError)}
              </Text>
            </If>
            <If when={state().screenError !== null}>
              <Text testID="call-screen-error" class="text-xs text-destructive">
                {callScreenErrorText(state().screenError)}
              </Text>
            </If>
            <If when={state().cameraSwitchFailed}>
              <Text testID="call-camera-switch-error" class="text-xs text-destructive">
                {t("call.cameraSwitchFailed")}
              </Text>
            </If>
            <If when={state().audioDeviceError !== null}>
              <Text testID="call-audio-device-error" class="text-xs text-destructive">
                {callAudioDeviceErrorText(state().audioDeviceError)}
              </Text>
            </If>
            <If when={adaptiveQualityText() !== null}>
              <Text
                testID="call-send-quality"
                class="text-xs text-muted-foreground"
              >
                {adaptiveQualityText() ?? ""}
              </Text>
            </If>
          </If>
        </View>
      </If>
      <Sheet
        open={videoSettingsOpen()}
        onOpenChange={({ open }) => videoSettingsOpen.set(open)}
        accessibilityLabel={t("call.videoSettings")}
        popupClass={sheetPopupClass}
        backdropClass="bg-black/30"
      >
        <View testID="call-video-settings-sheet" class="gap-3">
          <View class="flex-row items-center justify-between gap-3">
            <Text class="text-lg font-bold text-card-foreground">
              {t("call.videoSettings")}
            </Text>
            <UiButton
              variant="ghost"
              size="sm"
              testID="call-video-settings-close"
              onPress={() => videoSettingsOpen.set(false)}
            >
              <Text class="text-sm text-muted-foreground">{t("common.close")}</Text>
            </UiButton>
          </View>
          <Text class="text-sm font-medium text-foreground">
            {t("call.videoQuality")}
          </Text>
          <RadioGroup
            axis="vertical"
            accessibilityLabel={t("call.videoQuality")}
            class="gap-2"
          >
            <Each of={[...CALL_VIDEO_QUALITIES]} key={(quality) => quality}>
              {(quality) => (
                <Radio
                  testID={`call-video-quality-${quality()}`}
                  checked={state().videoQuality === quality()}
                  disabled={state().phase !== "connected"}
                  onChange={() => session.setCallVideoQuality(quality())}
                  accessibilityLabel={callVideoQualityLabel(quality())}
                  class="group flex-row items-center gap-3 rounded-xl border border-border p-3 active:bg-accent checked:border-primary checked:bg-primary/10 disabled:opacity-50"
                >
                  <View class="size-5 items-center justify-center rounded-full border border-muted-foreground group-checked:border-primary">
                    <View class="size-2.5 rounded-full bg-primary opacity-0 group-checked:opacity-100" />
                  </View>
                  <Text class="text-sm font-medium text-foreground">
                    {callVideoQualityLabel(quality())}
                  </Text>
                </Radio>
              )}
            </Each>
          </RadioGroup>
          <View class="flex-row items-start justify-between gap-3 rounded-xl bg-secondary/50 p-3">
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-sm font-medium text-foreground">
                {t("call.remoteVideoPause")}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {t("call.remoteVideoPauseHint")}
              </Text>
            </View>
            <UiSwitch
              testID="call-remote-video-pause"
              checked={state().remoteVideoPaused}
              disabled={state().phase !== "connected"}
              onChange={(checked) => {
                if (checked !== state().remoteVideoPaused) {
                  session.toggleCallRemoteVideoPause();
                }
              }}
              accessibilityLabel={t("call.remoteVideoPause")}
            />
          </View>
        </View>
      </Sheet>
      <Sheet
        open={audioSettingsOpen()}
        onOpenChange={({ open }) => audioSettingsOpen.set(open)}
        accessibilityLabel={t("call.audioSettings")}
        popupClass={sheetPopupClass}
        backdropClass="bg-black/30"
      >
        <View testID="call-audio-settings-sheet" class="gap-3">
          <View class="flex-row items-center justify-between gap-3">
            <Text class="text-lg font-bold text-card-foreground">
              {t("call.audioSettings")}
            </Text>
            <UiButton
              variant="ghost"
              size="sm"
              testID="call-audio-settings-close"
              onPress={() => audioSettingsOpen.set(false)}
            >
              <Text class="text-sm text-muted-foreground">{t("common.close")}</Text>
            </UiButton>
          </View>
          <If when={state().audioDeviceError !== null}>
            <View role="alert">
              <Text
                testID="call-audio-settings-error"
                class="text-xs text-destructive"
              >
                {callAudioDeviceErrorText(state().audioDeviceError)}
              </Text>
            </View>
          </If>
          <Scroll style={{ maxHeight: 460 }} contentClass="gap-3">
            <View class="gap-2">
              <Text class="text-sm font-medium text-foreground">
                {t("call.micLabel")}
              </Text>
              <RadioGroup
                axis="vertical"
                accessibilityLabel={t("call.micLabel")}
                class="gap-2"
              >
                <Each of={micOptions()} key={(option) => option.deviceId || "default"}>
                  {(option) => (
                    <Radio
                      testID={`call-mic-option-${option().deviceId || "default"}`}
                      checked={selectedAudioDeviceId("mic") === option().deviceId}
                      disabled={state().phase !== "connected" || state().audioInputBusy}
                      onChange={() => {
                        if (selectedAudioDeviceId("mic") !== option().deviceId) {
                          session.setCallMicrophone(option().deviceId);
                        }
                      }}
                      accessibilityLabel={option().label}
                      class="group flex-row items-center gap-3 rounded-xl border border-border p-3 active:bg-accent checked:border-primary checked:bg-primary/10 disabled:opacity-50"
                    >
                      <View class="size-5 items-center justify-center rounded-full border border-muted-foreground group-checked:border-primary">
                        <View class="size-2.5 rounded-full bg-primary opacity-0 group-checked:opacity-100" />
                      </View>
                      <Text class="min-w-0 flex-1 text-sm font-medium text-foreground">
                        {option().label}
                      </Text>
                    </Radio>
                  )}
                </Each>
              </RadioGroup>
            </View>
            <If when={state().audioDevices.outputSupported}>
              <View class="gap-2">
                <Text class="text-sm font-medium text-foreground">
                  {t("call.speakerLabel")}
                </Text>
                <RadioGroup
                  axis="vertical"
                  accessibilityLabel={t("call.speakerLabel")}
                  class="gap-2"
                >
                  <Each of={speakerOptions()} key={(option) => option.deviceId || "default"}>
                    {(option) => (
                      <Radio
                        testID={`call-speaker-option-${option().deviceId || "default"}`}
                        checked={selectedAudioDeviceId("speaker") === option().deviceId}
                        disabled={state().phase !== "connected" || state().audioOutputBusy}
                        onChange={() => {
                          if (selectedAudioDeviceId("speaker") !== option().deviceId) {
                            session.setCallSpeaker(option().deviceId);
                          }
                        }}
                        accessibilityLabel={option().label}
                        class="group flex-row items-center gap-3 rounded-xl border border-border p-3 active:bg-accent checked:border-primary checked:bg-primary/10 disabled:opacity-50"
                      >
                        <View class="size-5 items-center justify-center rounded-full border border-muted-foreground group-checked:border-primary">
                          <View class="size-2.5 rounded-full bg-primary opacity-0 group-checked:opacity-100" />
                        </View>
                        <Text class="min-w-0 flex-1 text-sm font-medium text-foreground">
                          {option().label}
                        </Text>
                      </Radio>
                    )}
                  </Each>
                </RadioGroup>
              </View>
            </If>
            <If when={!state().audioDevices.outputSupported}>
              <Text
                testID="call-speaker-unsupported"
                class="text-xs text-muted-foreground"
              >
                {t("call.speakerUnsupported")}
              </Text>
            </If>
            <View class="gap-2">
              <Text class="text-sm font-medium text-foreground">
                {t("call.denoiseLabel")}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {t("call.denoiseDescription")}
              </Text>
              <RadioGroup
                axis="vertical"
                accessibilityLabel={t("call.denoiseLabel")}
                class="gap-2"
              >
                <Each
                  of={[...DENOISE_MODES]}
                  key={(mode) => mode}
                >
                  {(mode) => (
                    <Radio
                      testID={`call-denoise-${mode()}`}
                      checked={state().audioProcessing.denoise === mode()}
                      disabled={state().phase !== "connected"}
                      onChange={() => {
                        if (state().audioProcessing.denoise !== mode()) {
                          session.setCallAudioProcessing({
                            ...state().audioProcessing,
                            denoise: mode(),
                          });
                        }
                      }}
                      accessibilityLabel={denoiseLabel(mode())}
                      class="group flex-row items-center gap-3 rounded-xl border border-border p-3 active:bg-accent checked:border-primary checked:bg-primary/10 disabled:opacity-50"
                    >
                      <View class="size-5 items-center justify-center rounded-full border border-muted-foreground group-checked:border-primary">
                        <View class="size-2.5 rounded-full bg-primary opacity-0 group-checked:opacity-100" />
                      </View>
                      <Text class="text-sm font-medium text-foreground">
                        {denoiseLabel(mode())}
                      </Text>
                    </Radio>
                  )}
                </Each>
              </RadioGroup>
              <If when={denoiseStatusText() !== null}>
                <Text testID="call-denoise-status" class="text-xs text-muted-foreground">
                  {denoiseStatusText() ?? ""}
                </Text>
              </If>
            </View>
            <View class="gap-3">
              <Text class="text-xs text-muted-foreground">
                {t("call.audioProcessingHint")}
              </Text>
              <View class="flex-row items-center justify-between gap-3 rounded-xl bg-secondary/50 p-3">
                <Text class="min-w-0 flex-1 text-sm font-medium text-foreground">
                  {t("call.noiseSuppressionLabel")}
                </Text>
                <UiSwitch
                  testID="call-audio-noise-suppression"
                  checked={state().audioProcessing.noiseSuppression}
                  disabled={state().phase !== "connected"}
                  onChange={(checked) => {
                    if (checked !== state().audioProcessing.noiseSuppression) {
                      session.setCallAudioProcessing({
                        ...state().audioProcessing,
                        noiseSuppression: checked,
                      });
                    }
                  }}
                  accessibilityLabel={t("call.noiseSuppressionLabel")}
                />
              </View>
              <View class="flex-row items-center justify-between gap-3 rounded-xl bg-secondary/50 p-3">
                <Text class="min-w-0 flex-1 text-sm font-medium text-foreground">
                  {t("call.echoCancellationLabel")}
                </Text>
                <UiSwitch
                  testID="call-audio-echo-cancellation"
                  checked={state().audioProcessing.echoCancellation}
                  disabled={state().phase !== "connected"}
                  onChange={(checked) => {
                    if (checked !== state().audioProcessing.echoCancellation) {
                      session.setCallAudioProcessing({
                        ...state().audioProcessing,
                        echoCancellation: checked,
                      });
                    }
                  }}
                  accessibilityLabel={t("call.echoCancellationLabel")}
                />
              </View>
              <View class="flex-row items-center justify-between gap-3 rounded-xl bg-secondary/50 p-3">
                <Text class="min-w-0 flex-1 text-sm font-medium text-foreground">
                  {t("call.autoGainControlLabel")}
                </Text>
                <UiSwitch
                  testID="call-audio-auto-gain"
                  checked={state().audioProcessing.autoGainControl}
                  disabled={state().phase !== "connected"}
                  onChange={(checked) => {
                    if (checked !== state().audioProcessing.autoGainControl) {
                      session.setCallAudioProcessing({
                        ...state().audioProcessing,
                        autoGainControl: checked,
                      });
                    }
                  }}
                  accessibilityLabel={t("call.autoGainControlLabel")}
                />
              </View>
              <If when={state().audioProcessingError}>
                <View role="alert" class="gap-2 rounded-xl bg-destructive/10 p-3">
                  <Text
                    testID="call-audio-processing-error"
                    class="text-xs text-destructive"
                  >
                    {t("call.audioProcessingFailed")}
                  </Text>
                  <UiButton
                    variant="secondary"
                    size="sm"
                    testID="call-audio-processing-retry"
                    onPress={() => session.retryCallAudioProcessing()}
                  >
                    <Text class="text-xs font-medium text-secondary-foreground">
                      {t("call.audioProcessingRetry")}
                    </Text>
                  </UiButton>
                </View>
              </If>
            </View>
          </Scroll>
        </View>
      </Sheet>
      <Sheet
        open={inviteOpen()}
        onOpenChange={({ open }) => {
          inviteOpen.set(open);
          if (!open) {
            selected.set([]);
            inviteError.set(null);
          }
        }}
        accessibilityLabel={t("call.inviteButton")}
        popupClass={sheetPopupClass}
        backdropClass="bg-black/30"
      >
        <View testID="call-invite-sheet" class="gap-3">
          <View class="flex-row items-center justify-between gap-3">
            <Text class="text-lg font-bold text-card-foreground">
              {t("call.inviteButton")}
            </Text>
            <UiButton
              variant="ghost"
              size="sm"
              testID="call-invite-close"
              onPress={() => inviteOpen.set(false)}
            >
              <Text class="text-sm text-muted-foreground">{t("common.close")}</Text>
            </UiButton>
          </View>
          <If when={candidates().length === 0}>
            <Text testID="call-invite-nobody" class="text-sm text-muted-foreground">
              {t("call.inviteNobody")}
            </Text>
          </If>
          <If when={candidates().length > 0}>
            <Scroll style={{ maxHeight: 320 }} contentClass="gap-1">
              <Each of={candidates()} key={(user) => user.id}>
                {(user) => {
                  const selectedNow = () => selected().includes(user().id);
                  return (
                    <CheckboxField
                      testID={`call-invite-option-${user().id}`}
                      label={displayNameOf(user())}
                      checked={selectedNow()}
                      disabled={inviteBusy()}
                      onChange={() => toggleCandidate(user().id)}
                      class="rounded-xl border border-border px-3 py-2.5"
                    />
                  );
                }}
              </Each>
            </Scroll>
          </If>
          <If when={inviteError() !== null}>
            <Text testID="call-invite-error" class="text-xs text-destructive">
              {inviteError() ?? ""}
            </Text>
          </If>
          <UiButton
            variant="primary"
            size="md"
            testID="call-invite-submit"
            disabled={selected().length === 0 || inviteBusy()}
            onPress={() => void submitInvites()}
          >
            <Text class="text-sm font-semibold text-primary-foreground">
              {t("call.inviteSubmit", { count: selected().length })}
            </Text>
          </UiButton>
        </View>
      </Sheet>
    </View>
  );
}

