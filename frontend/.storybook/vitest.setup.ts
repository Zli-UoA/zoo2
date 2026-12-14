import { configure } from "storybook/test";
import { afterAll, beforeAll, beforeEach, vi } from "vite-plus/test";

// 初回同期の待機は .storybook/fixtures.ts のローカルコレクションが即解決する。
// vitest.setup.ts にモックを置くとストーリーテストにしか効かないため、共通フィクスチャに統一する。

// The default 1s wait for findBy*/waitFor is too short on the ARC runners,
// where stories render more slowly than on GitHub-hosted runners.
configure({ asyncUtilTimeout: 5000 });

beforeAll(() => {
  vi.setSystemTime(new Date("2026-01-02T00:00:00.000Z"));
});

// ピン控えと起動シェルの控えは実ブラウザーの localStorage に残るため、
// 前の Story の控えが次の Story の初期表示（版の若い応答を採用しない等）を変える。
beforeEach(() => {
  try {
    for (let index = localStorage.length - 1; index >= 0; index -= 1) {
      const key = localStorage.key(index);
      if (key?.startsWith("zoo.channel-pins.v1:") || key?.startsWith("zoo.channel-snapshot.")) {
        localStorage.removeItem(key);
      }
    }
  } catch {
    // ストレージが使えない環境では何もしない。
  }
});

afterAll(() => {
  vi.useRealTimers();
});
