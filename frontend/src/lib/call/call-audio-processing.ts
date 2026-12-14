/**
 * 通話のマイクにかける音声処理の設定（AI ノイズ除去と、ブラウザ標準の 3 つの処理）。
 * 保存先と購読の形は call-devices.ts / call-sounds.ts にそろえる。
 * Android の通話エンジン（WebView）からも読むので、React に依存させない（hook は use-call-audio-processing.ts）。
 */
export type CallDenoiseMode = "off" | "rnnoise" | "deepfilter";

export interface CallAudioProcessing {
  /**
   * AI ノイズ除去。"rnnoise" は軽量な RNNoise、"deepfilter" は高品質な DeepFilterNet3 を AudioWorklet でかける。
   * 高品質は選んだときに取得し、取得中・読み込めない・端末に重すぎるときは軽量で代わりをする。
   */
  denoise: CallDenoiseMode;
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
}

/**
 * 既定値。AI ノイズ除去と標準のノイズ抑制を重ねると声が劣化しやすいので、
 * AI ノイズ除去が既定でオンの間は標準のノイズ抑制を既定でオフにする（手動でオンにはできる）。
 */
export const DEFAULT_CALL_AUDIO_PROCESSING: Readonly<CallAudioProcessing> = Object.freeze({
  denoise: "rnnoise",
  echoCancellation: true,
  noiseSuppression: false,
  autoGainControl: true,
});

export const CALL_AUDIO_PROCESSING_STORAGE_KEY = "zoo-call-audio-processing";
const CHANGE_EVENT = "zoo-call-audio-processing-change";

const DENOISE_MODES: readonly CallDenoiseMode[] = ["off", "rnnoise", "deepfilter"];

/** 保存値・外部から受けた値を検証して埋める。壊れた項目は既定値にする。 */
export function parseCallAudioProcessing(value: unknown): CallAudioProcessing {
  const out: CallAudioProcessing = { ...DEFAULT_CALL_AUDIO_PROCESSING };
  if (!value || typeof value !== "object") return out;
  const v = value as Record<string, unknown>;
  if (DENOISE_MODES.includes(v.denoise as CallDenoiseMode))
    out.denoise = v.denoise as CallDenoiseMode;
  for (const key of ["echoCancellation", "noiseSuppression", "autoGainControl"] as const) {
    if (typeof v[key] === "boolean") out[key] = v[key];
  }
  return out;
}

export function sameCallAudioProcessing(a: CallAudioProcessing, b: CallAudioProcessing): boolean {
  return (
    a.denoise === b.denoise &&
    a.echoCancellation === b.echoCancellation &&
    a.noiseSuppression === b.noiseSuppression &&
    a.autoGainControl === b.autoGainControl
  );
}

// 保存に失敗したときだけ使う、現在のページ内の設定値
let memoryOverride: CallAudioProcessing | null = null;
// useSyncExternalStore は同じ値に同じ参照を返す必要があるので、保存文字列ごとに解析結果を使い回す
let cached: { raw: string | null; value: CallAudioProcessing } | null = null;

function readRaw(): string | null {
  try {
    return window.localStorage.getItem(CALL_AUDIO_PROCESSING_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function loadCallAudioProcessing(): CallAudioProcessing {
  if (memoryOverride) return memoryOverride;
  const raw = readRaw();
  if (cached && cached.raw === raw) return cached.value;
  let parsed: unknown = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {}
  cached = { raw, value: parseCallAudioProcessing(parsed) };
  return cached.value;
}

export function saveCallAudioProcessing(next: CallAudioProcessing): void {
  const value = parseCallAudioProcessing(next);
  try {
    window.localStorage.setItem(CALL_AUDIO_PROCESSING_STORAGE_KEY, JSON.stringify(value));
    memoryOverride = null;
  } catch {
    // 保存できない環境でも、少なくとも現在のページでは選択を反映する
    memoryOverride = value;
  }
  try {
    window.dispatchEvent(new Event(CHANGE_EVENT));
  } catch {}
}

export function updateCallAudioProcessing(patch: Partial<CallAudioProcessing>): void {
  saveCallAudioProcessing({ ...loadCallAudioProcessing(), ...patch });
}

/** 設定変更の購読 (useSyncExternalStore 用)。他タブの変更も拾う。 */
export function subscribeCallAudioProcessing(onChange: () => void): () => void {
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === CALL_AUDIO_PROCESSING_STORAGE_KEY) {
      memoryOverride = null;
      onChange();
    }
  };
  window.addEventListener(CHANGE_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

/** getUserMedia に渡す、ブラウザ標準の処理の制約。 */
export function callAudioConstraints(processing: CallAudioProcessing): MediaTrackConstraints {
  return {
    echoCancellation: processing.echoCancellation,
    noiseSuppression: processing.noiseSuppression,
    autoGainControl: processing.autoGainControl,
  };
}
