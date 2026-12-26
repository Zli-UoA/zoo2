import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { defineConfig } from "vite-plus";

const require = createRequire(import.meta.url);
// WebView は決まったパスしか読めないので、RNNoise の worklet と wasm は engine.js の隣に別ファイルで出し、
// PhoneWebView.kt が APK の assets から返す（名前は src/lib/call/denoise/assets.android.ts と PHONE_DENOISE_ASSETS に合わせる）。
const denoiseAssets = {
  "denoise/rnnoise-worklet.js": "@sapphi-red/web-noise-suppressor/rnnoiseWorklet.js",
  "denoise/rnnoise.wasm": "@sapphi-red/web-noise-suppressor/rnnoise.wasm",
  "denoise/rnnoise_simd.wasm": "@sapphi-red/web-noise-suppressor/rnnoise_simd.wasm",
};

export default defineConfig({
  // Keep local .env files and unrelated public assets out of Gradle's cached bundle.
  envDir: false,
  publicDir: false,
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  plugins: [
    {
      // 通話エンジンでは、RNNoise の配信先を WebView が返す固定のパスに差し替える
      name: "zoo-phone-denoise-asset-paths",
      enforce: "pre",
      resolveId(source, importer) {
        if (
          source === "./assets" &&
          importer?.replaceAll("\\", "/").endsWith("/src/lib/call/denoise/pipeline.ts")
        )
          return fileURLToPath(
            new URL("./src/lib/call/denoise/assets.android.ts", import.meta.url),
          );
        return null;
      },
    },
    {
      name: "zoo-phone-denoise-assets",
      generateBundle() {
        for (const [fileName, specifier] of Object.entries(denoiseAssets)) {
          this.emitFile({
            type: "asset",
            fileName,
            source: readFileSync(require.resolve(specifier)),
          });
        }
      },
    },
  ],
  build: {
    outDir: "../frontend-compose/androidApp/build/generated/phone-engine",
    emptyOutDir: true,
    sourcemap: false,
    lib: {
      entry: "src/android-phone/engine.ts",
      formats: ["iife"],
      name: "ZooAndroidPhone",
      fileName: () => "engine.js",
    },
  },
});
