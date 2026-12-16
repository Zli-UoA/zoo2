import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vite-plus/test";

import {
  loadCallAudioProcessing,
  updateCallAudioProcessing,
} from "../../lib/call/call-audio-processing";
import { LocaleProvider } from "../i18n/LocaleProvider";
import { CallSettingsDevices } from "./CallSettingsDevices";

vi.mock("../../lib/call/call-context", () => ({
  useCall: () => ({ connectionState: "error", selectedMicId: "removed" }),
}));
vi.mock("./CallDeviceSelects", () => ({ CallDeviceSelects: () => null }));
vi.mock("../../lib/call/volume-meter", () => ({ createVolumeMeter: () => () => {} }));
const capture = vi.hoisted(() => vi.fn());
vi.mock("../../lib/call/rtc-audio", () => ({ acquireCallMicrophone: capture }));

it("参加失敗後も既定のマイクで確認でき、設定変更で30秒の期限は延びない", async () => {
  const processing = loadCallAudioProcessing();
  const stop = vi.fn();
  capture.mockImplementation(async () => ({
    stream: { getAudioTracks: () => [], getTracks: () => [{ stop }] },
    fellBack: true,
  }));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const view = render(
    <LocaleProvider>
      <CallSettingsDevices />
    </LocaleProvider>,
  );
  try {
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "マイクをテスト" }));
    });
    expect(capture).toHaveBeenCalledWith("removed", true, processing);
    expect(screen.getByText(/既定のマイクに切り替えました/)).toBeVisible();
    act(() => {
      vi.advanceTimersByTime(25_000);
    });
    await act(async () => {
      updateCallAudioProcessing({ echoCancellation: !processing.echoCancellation });
    });
    expect(capture).toHaveBeenCalledTimes(2);
    expect(stop).toHaveBeenCalledTimes(1);
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(stop).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("meter")).toBeNull();
  } finally {
    view.unmount();
    vi.useRealTimers();
    updateCallAudioProcessing(processing);
  }
});
