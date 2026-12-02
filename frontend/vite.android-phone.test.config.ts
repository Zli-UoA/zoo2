import { playwright } from "vite-plus/test/browser-playwright";
import { defineConfig } from "vite-plus";

// This suite uses browser APIs and the shared RTC modules. Keep its dependency
// scan independent of the Web app, which needs a generated crypto Wasm package.
export default defineConfig({
  cacheDir: "node_modules/.vite-android-phone",
  optimizeDeps: { entries: ["src/android-phone/*.browser.test.ts"] },
  test: {
    include: ["src/android-phone/*.browser.test.ts"],
    browser: {
      enabled: true,
      headless: true,
      provider: playwright({
        launchOptions: process.env.CHROME_BIN
          ? { executablePath: process.env.CHROME_BIN }
          : { channel: "chromium" },
      }),
      instances: [{ browser: "chromium" }],
    },
  },
});
