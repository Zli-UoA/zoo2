import type { Preview } from "@storybook/react-vite";
import { HOME_VISIBLE_STORAGE_KEY } from "../src/lib/homeVisibility";
import { configure } from "storybook/test";

import "../src/styles.css";
import {
  ENCRYPTED_CHANNEL_STORAGE_PREFIX,
  resetSeenEncryptedChannels,
} from "../src/lib/e2ee/encryptionGuard";
import { clearStoredPaneLayout } from "../src/components/layout/paneResize";
import { startStorybookWorker, withCollections, withMsw, withProviders } from "./decorators";

// アプリの Service Worker が MSW の worker を上書きしないよう、Storybook では
// PWA の登録処理を無効にする。
if (typeof window !== "undefined") {
  try {
    Object.defineProperty(window, "isSecureContext", { value: false, configurable: true });
  } catch {
    // 読み取り専用の環境では PWA の登録だけが無効にならない。
  }
}

const preview: Preview = {
  beforeEach: async ({ globals, parameters }) => {
    // iframe を直接開く撮影時は、描画前に Story の端末サイズを Playwright に渡す。
    const resize = (
      globalThis as {
        __zooCaptureViewport?: (width: string, height: string, rotated: boolean) => Promise<void>;
      }
    ).__zooCaptureViewport;
    const viewport = globals.viewport;
    const styles = parameters.viewport?.options?.[viewport?.value]?.styles;
    if (resize && styles) {
      await resize(styles.width, styles.height, !!viewport.isRotated);
    }
    // スタンプ一覧は24時間保持するため、ストーリーごとのMSWの一覧が前のストーリーの保存に隠れないようにする。
    await (globalThis as { __zooResetEmojiCache?: () => Promise<void> }).__zooResetEmojiCache?.();
    // 暗号化チャンネルのストーリーが覚えた「暗号化と見たチャンネル」を、ほかのストーリーに持ち込まない
    // （同じチャンネル ID の平文チャンネルが格下げと判定され、送信が止まる）。
    resetSeenEncryptedChannels();
    // 前のストーリーが変更したペイン幅・折りたたみ状態を次のストーリーへ持ち越さない。
    clearStoredPaneLayout();
    try {
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith(ENCRYPTED_CHANNEL_STORAGE_PREFIX)) localStorage.removeItem(key);
      }
      // 「ホームを表示」をオフにした Story の選択を、ほかの Story に持ち込まない。
      localStorage.removeItem(HOME_VISIBLE_STORAGE_KEY);
      // 元日に撮る Story でも、おみくじの確認専用の Story 以外は自動でダイアログを開かない。
      localStorage.setItem("zoo:omikuji:v1:user-alice", String(new Date().getFullYear()));
    } catch {
      // localStorage を使えない環境では、覚えてもいない。
    }
  },
  beforeAll: async () => {
    // CI runs multiple browser stories concurrently; wait for real DOM updates
    // without failing after Testing Library's default one-second deadline.
    configure({ asyncUtilTimeout: 5000 });
    await startStorybookWorker();
  },
  parameters: {
    layout: "fullscreen",
    controls: {
      matchers: {
        color: /(background|color)$/i,
        date: /Date$/i,
      },
    },
    a11y: { test: "todo" },
    backgrounds: {
      options: {
        app: { name: "app", value: "var(--background)" },
        muted: { name: "muted", value: "var(--muted)" },
      },
    },
    viewport: {
      options: {
        desktop: {
          name: "Desktop",
          styles: { width: "1440px", height: "900px" },
          type: "desktop",
        },
        narrow: {
          name: "Narrow Desktop",
          styles: { width: "820px", height: "760px" },
          type: "tablet",
        },
        mobile: {
          name: "Mobile",
          styles: { width: "390px", height: "844px" },
          type: "mobile",
        },
      },
    },
    options: {
      storySort: {
        order: ["Foundations", "Components", "Features", "Pages", "Flows"],
      },
    },
  },
  globalTypes: {
    theme: {
      description: "Theme",
      toolbar: {
        icon: "circlehollow",
        items: [
          { value: "light", title: "Light" },
          { value: "dark", title: "Dark" },
        ],
        dynamicTitle: true,
      },
    },
    locale: {
      description: "Locale",
      toolbar: {
        icon: "globe",
        items: [
          { value: "ja", title: "日本語" },
          { value: "en", title: "English" },
          { value: "zh-Hans", title: "简体中文" },
          { value: "zh-Hant", title: "繁體中文" },
          { value: "yue", title: "粵語" },
          { value: "ko-KR", title: "한국어" },
          { value: "ko-KP", title: "조선말 (문화어)" },
        ],
        dynamicTitle: true,
      },
    },
  },
  initialGlobals: {
    theme: "light",
    locale: "ja",
    viewport: { value: "desktop" },
  },
  decorators: [withProviders, withCollections, withMsw],
};

export default preview;
