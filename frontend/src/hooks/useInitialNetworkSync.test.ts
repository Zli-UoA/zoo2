// @vitest-environment happy-dom
import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { useInitialNetworkSync } from "./useInitialNetworkSync";

const mocks = vi.hoisted(() => ({
  calls: [] as Array<(message: unknown) => boolean>,
  pending: [] as Array<{
    resolve: (value: boolean) => void;
    reject: (reason?: unknown) => void;
  }>,
}));

function makeCollection() {
  return {
    utils: {
      awaitMatch: (match: (message: unknown) => boolean) => {
        mocks.calls.push(match);
        return new Promise<boolean>((resolve, reject) => {
          mocks.pending.push({ resolve, reject });
        });
      },
    },
  };
}

afterEach(() => {
  mocks.calls = [];
  mocks.pending = [];
  vi.useRealTimers();
});

it("保存済み行だけでは同期完了にせず、ネットワーク由来の change で完了にする", async () => {
  const collection = makeCollection();
  const { result, unmount } = renderHook(() => useInitialNetworkSync(collection));
  expect(result.current).toBe(false);

  // 復元された行や楽観更新は match に載らない。
  expect(mocks.calls[0]({ headers: undefined })).toBe(false);
  expect(mocks.calls[0]({ headers: { operation: "insert" } })).toBe(true);
  expect(mocks.calls[0]({ headers: { control: "up-to-date" } })).toBe(true);

  await act(async () => {
    mocks.pending[0].resolve(true);
  });
  expect(result.current).toBe(true);
  unmount();

  // 同じコレクションを開き直しても、もう待たない。
  const again = renderHook(() => useInitialNetworkSync(collection));
  expect(again.result.current).toBe(true);
  expect(mocks.calls).toHaveLength(1);
  again.unmount();
});

it("待機が切れても再待機し、オンライン復帰後の up-to-date で完了にする", async () => {
  vi.useFakeTimers();
  const collection = makeCollection();
  const { result, unmount } = renderHook(() => useInitialNetworkSync(collection));
  expect(result.current).toBe(false);

  await act(async () => {
    mocks.pending[0].reject(new Error("offline"));
  });
  expect(result.current).toBe(false);
  expect(mocks.pending).toHaveLength(1);

  await act(async () => {
    await vi.advanceTimersByTimeAsync(2_000);
  });
  expect(mocks.pending).toHaveLength(2);
  await act(async () => {
    mocks.pending[1].resolve(true);
  });
  expect(result.current).toBe(true);
  unmount();
});

it("awaitMatch を持たない fixture コレクションでは同期待ちのままにする", () => {
  const { result, unmount } = renderHook(() => useInitialNetworkSync({}));
  expect(result.current).toBe(false);
  unmount();
});
