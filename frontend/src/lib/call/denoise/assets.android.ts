/**
 * Android の通話エンジン用。WebView は決まったパスしか読めないので、
 * PhoneWebView.kt が APK の assets から返す固定のパスを使う。
 */
export const rnnoiseAssets = {
  worklet: "/__zoo_phone__/denoise/rnnoise-worklet.js",
  wasm: "/__zoo_phone__/denoise/rnnoise.wasm",
  simdWasm: "/__zoo_phone__/denoise/rnnoise_simd.wasm",
};
