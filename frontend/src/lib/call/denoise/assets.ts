/**
 * RNNoise の worklet と wasm の配信先（Web / デスクトップ）。Vite が自前のアセットとして配信する。
 * Android の通話エンジンは assets.android.ts に差し替える（vite.android-phone.config.ts の alias）。
 */
import rnnoiseWasm from "@sapphi-red/web-noise-suppressor/rnnoise.wasm?url";
import rnnoiseSimdWasm from "@sapphi-red/web-noise-suppressor/rnnoise_simd.wasm?url";
import rnnoiseWorklet from "@sapphi-red/web-noise-suppressor/rnnoiseWorklet.js?url";

export const rnnoiseAssets = {
  worklet: rnnoiseWorklet,
  wasm: rnnoiseWasm,
  simdWasm: rnnoiseSimdWasm,
};
