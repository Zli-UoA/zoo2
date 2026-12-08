/**
 * Android の通話エンジン用。WebView は決まったパスしか読めないので、
 * PhoneWebView.kt が APK の assets から返す固定のパスを使う。
 */
export const rnnoiseAssets = {
  worklet: "/__zoo_phone__/denoise/rnnoise-worklet.js",
  wasm: "/__zoo_phone__/denoise/rnnoise.wasm",
  simdWasm: "/__zoo_phone__/denoise/rnnoise_simd.wasm",
};

/**
 * 高品質（DeepFilterNet3）は APK に含めない。選ばれたときに Kotlin がサーバーから取得してハッシュを照合し、
 * PhoneWebView.kt がこのパスで返す（取得前は 404 で、軽量で代わりをする）。
 */
export const deepFilterBase = "/__zoo_phone__/denoise/dfn/";
