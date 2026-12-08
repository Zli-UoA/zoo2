// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  CALL_AUDIO_PROCESSING_STORAGE_KEY,
  callAudioConstraints,
  DEFAULT_CALL_AUDIO_PROCESSING,
  loadCallAudioProcessing,
  parseCallAudioProcessing,
  saveCallAudioProcessing,
  subscribeCallAudioProcessing,
  updateCallAudioProcessing,
} from "./call-audio-processing";

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
  // 保存失敗時のページ内の値を消すため、保存できる状態で既定値を書き戻す
  saveCallAudioProcessing(DEFAULT_CALL_AUDIO_PROCESSING);
  window.localStorage.clear();
});

describe("parseCallAudioProcessing", () => {
  it("既定値は AI ノイズ除去が軽量、標準のノイズ抑制はオフ、エコー除去と自動音量調整はオン", () => {
    expect(parseCallAudioProcessing(null)).toEqual({
      denoise: "rnnoise",
      echoCancellation: true,
      noiseSuppression: false,
      autoGainControl: true,
    });
  });

  it("壊れた項目だけを既定値にする", () => {
    expect(
      parseCallAudioProcessing({
        denoise: "krisp",
        echoCancellation: false,
        noiseSuppression: "yes",
        autoGainControl: false,
      }),
    ).toEqual({
      denoise: "rnnoise",
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    });
  });

  it("高品質（deepfilter）を受け付ける", () => {
    expect(parseCallAudioProcessing({ denoise: "deepfilter" }).denoise).toBe("deepfilter");
  });
});

describe("保存と読み込み", () => {
  it("保存した値を読み戻し、変更を通知する", () => {
    const onChange = vi.fn();
    const unsubscribe = subscribeCallAudioProcessing(onChange);
    updateCallAudioProcessing({ denoise: "off", noiseSuppression: true });
    expect(loadCallAudioProcessing()).toEqual({
      ...DEFAULT_CALL_AUDIO_PROCESSING,
      denoise: "off",
      noiseSuppression: true,
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("同じ保存値には同じ参照を返す（useSyncExternalStore 用）", () => {
    updateCallAudioProcessing({ echoCancellation: false });
    expect(loadCallAudioProcessing()).toBe(loadCallAudioProcessing());
  });

  it("壊れた保存値は既定値として読む", () => {
    window.localStorage.setItem(CALL_AUDIO_PROCESSING_STORAGE_KEY, "{not json");
    expect(loadCallAudioProcessing()).toEqual(DEFAULT_CALL_AUDIO_PROCESSING);
  });

  it("保存できない環境でも、現在のページでは選択を反映する", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    updateCallAudioProcessing({ autoGainControl: false });
    expect(loadCallAudioProcessing().autoGainControl).toBe(false);
  });

  it("他タブの変更を拾う", () => {
    const onChange = vi.fn();
    const unsubscribe = subscribeCallAudioProcessing(onChange);
    window.dispatchEvent(new StorageEvent("storage", { key: CALL_AUDIO_PROCESSING_STORAGE_KEY }));
    window.dispatchEvent(new StorageEvent("storage", { key: "unrelated" }));
    expect(onChange).toHaveBeenCalledTimes(1);
    unsubscribe();
  });
});

it("標準の 3 つの処理を getUserMedia の制約にする", () => {
  expect(
    callAudioConstraints({
      denoise: "off",
      echoCancellation: false,
      noiseSuppression: true,
      autoGainControl: false,
    }),
  ).toEqual({ echoCancellation: false, noiseSuppression: true, autoGainControl: false });
});
