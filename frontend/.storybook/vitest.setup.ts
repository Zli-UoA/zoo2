import { configure } from "storybook/test";
import { afterAll, beforeAll, vi } from "vite-plus/test";

// Storybook には Electric の stream が無く、interim の初回同期判定が永遠に false になる。
// カタログでは「初回ネットワーク同期済み」として描画し、状態待ちで操作が止まらないようにする。
vi.mock("../src/hooks/useInitialNetworkSync", async (original) => ({
  ...(await original<typeof import("../src/hooks/useInitialNetworkSync")>()),
  useInitialNetworkSync: () => true,
}));

// The default 1s wait for findBy*/waitFor is too short on the ARC runners,
// where stories render more slowly than on GitHub-hosted runners.
configure({ asyncUtilTimeout: 5000 });

beforeAll(() => {
  vi.setSystemTime(new Date("2026-01-02T00:00:00.000Z"));
});

afterAll(() => {
  vi.useRealTimers();
});
