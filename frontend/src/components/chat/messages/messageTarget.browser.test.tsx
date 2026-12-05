import { Suspense, startTransition, useState } from "react";
import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { requestMessageJump } from "./messageLink";
import {
  MESSAGE_TARGET_FLASH_MS,
  useMessageJumpRequest,
  useMessageTargetFlash,
} from "./messageTarget";

afterEach(() => {
  vi.useRealTimers();
});

describe("useMessageJumpRequest", () => {
  it("does not consume a jump that arrives while hidden and is not replayed on reveal", () => {
    const scrolled = { current: "m1" as string | undefined };
    const { result, rerender } = renderHook(
      ({ isActive }: { isActive: boolean }) => useMessageJumpRequest("m1", scrolled, isActive),
      { initialProps: { isActive: false } },
    );

    act(() => requestMessageJump("m1"));
    expect(result.current).toBe(0);
    expect(scrolled.current).toBe("m1");

    rerender({ isActive: true });
    expect(result.current).toBe(0);
    expect(scrolled.current).toBe("m1");

    act(() => requestMessageJump("m1"));
    expect(result.current).toBe(1);
    expect(scrolled.current).toBeUndefined();
  });
});

describe("useMessageTargetFlash", () => {
  it("highlights only the row that was played, and restarts the run each time", () => {
    const { result } = renderHook(() => useMessageTargetFlash());
    expect(result.current.runFor("m1")).toBeUndefined();

    act(() => result.current.play("m1"));
    expect(result.current.runFor("m1")).toBe(1);
    expect(result.current.runFor("m2")).toBeUndefined();

    // 同じ行をもう一度再生すると、行が最初から再生し直せるよう、回数が増える。
    act(() => result.current.play("m1"));
    expect(result.current.runFor("m1")).toBe(2);

    // 別の行に移ると、前の行の強調は外れる。
    act(() => result.current.play("m2"));
    expect(result.current.runFor("m1")).toBeUndefined();
    expect(result.current.runFor("m2")).toBe(3);
  });

  it("clears itself when the animation ends, so a row mounted later does not replay it", () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useMessageTargetFlash());
    act(() => result.current.play("m1"));

    // 再生の途中では消えない。
    act(() => {
      vi.advanceTimersByTime(MESSAGE_TARGET_FLASH_MS - 100);
    });
    expect(result.current.runFor("m1")).toBe(1);

    // CSS のアニメーションが終わる時刻に、そろえて消える。
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(result.current.runFor("m1")).toBeUndefined();
  });

  it("does not hand an ended run to a row mounted before the clearing timer fires", () => {
    vi.useFakeTimers();
    const { result, rerender } = renderHook(() => useMessageTargetFlash());
    act(() => result.current.play("m1"));
    expect(result.current.runFor("m1")).toBe(1);

    // 時刻だけが進み、状態を消すタイマーはまだ動いていない（遅れた）状態。
    // このあとに描かれる行（一覧から外れて戻った行）へは、終わった強調を渡さない。
    vi.setSystemTime(Date.now() + MESSAGE_TARGET_FLASH_MS + 1);
    rerender();
    expect(result.current.runFor("m1")).toBeUndefined();

    // 再生の途中なら、渡す。
    act(() => result.current.play("m1"));
    expect(result.current.runFor("m1")).toBe(2);
    vi.setSystemTime(Date.now() + MESSAGE_TARGET_FLASH_MS - 100);
    rerender();
    expect(result.current.runFor("m1")).toBe(2);
  });

  it("counts the duration again from the latest play", () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useMessageTargetFlash());
    act(() => result.current.play("m1"));
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    act(() => result.current.play("m1"));
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    // 最初の再生から 4 秒たっていても、後の再生はまだ続いている。
    expect(result.current.runFor("m1")).toBe(2);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(result.current.runFor("m1")).toBeUndefined();
  });
});

describe("useMessageJumpRequest committed state", () => {
  it("ignores a jump for an active render that has not committed", async () => {
    const scrolled = { current: "m1" as string | undefined };
    let setNext!: (value: boolean) => void;
    let attempted = false;
    let release!: () => void;
    let pending = true;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    function Probe() {
      const [active, setActive] = useState(false);
      setNext = setActive;
      useMessageJumpRequest("m1", scrolled, active);
      if (active && pending) {
        attempted = true;
        throw gate;
      }
      return <div>{active ? "active" : "hidden"}</div>;
    }
    const view = render(
      <Suspense fallback={<div>loading</div>}>
        <Probe />
      </Suspense>,
    );
    try {
      // コミット前の表示中の描画が中断されている間は、購読は隠れたままの状態を使う。
      act(() => {
        startTransition(() => setNext(true));
      });
      await waitFor(() => expect(attempted).toBe(true));
      act(() => requestMessageJump("m1"));
      expect(scrolled.current).toBe("m1");
    } finally {
      pending = false;
      release();
      view.unmount();
    }
  });

  it("accepts a jump while a hide render is still suspended", async () => {
    const scrolled = { current: "m1" as string | undefined };
    let setNext!: (value: boolean) => void;
    let attempted = false;
    let release!: () => void;
    let pending = true;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    function Probe() {
      const [active, setActive] = useState(true);
      setNext = setActive;
      useMessageJumpRequest("m1", scrolled, active);
      if (!active && pending) {
        attempted = true;
        throw gate;
      }
      return <div>{active ? "active" : "hidden"}</div>;
    }
    const view = render(
      <Suspense fallback={<div>loading</div>}>
        <Probe />
      </Suspense>,
    );
    try {
      // 非表示にするレンダーが中断しても、画面はまだ表示中のまま。ジャンプは受理する。
      act(() => {
        startTransition(() => setNext(false));
      });
      await waitFor(() => expect(attempted).toBe(true));
      act(() => requestMessageJump("m1"));
      expect(scrolled.current).toBeUndefined();

      pending = false;
      release();
      await screen.findByText("hidden");
      // コミット後は隠れているため、同じ要求を消費しない。
      scrolled.current = "m1";
      act(() => requestMessageJump("m1"));
      expect(scrolled.current).toBe("m1");
    } finally {
      pending = false;
      release();
      view.unmount();
    }
  });

  it("uses the committed target when the target changes during a suspended render", async () => {
    const scrolled = { current: "m1" as string | undefined };
    let setNext!: (value: string) => void;
    let attempted = false;
    let release!: () => void;
    let pending = true;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    function Probe() {
      const [target, setTarget] = useState("m1");
      setNext = setTarget;
      useMessageJumpRequest(target, scrolled, true);
      if (target === "m2" && pending) {
        attempted = true;
        throw gate;
      }
      return <div>target-{target}</div>;
    }
    const view = render(
      <Suspense fallback={<div>loading</div>}>
        <Probe />
      </Suspense>,
    );
    try {
      act(() => {
        startTransition(() => setNext("m2"));
      });
      await waitFor(() => expect(attempted).toBe(true));
      // 画面上はまだ m1。コミット済みの対象だけを受理する。
      act(() => requestMessageJump("m1"));
      expect(scrolled.current).toBeUndefined();
      scrolled.current = "m1";
      act(() => requestMessageJump("m2"));
      expect(scrolled.current).toBe("m1");

      pending = false;
      release();
      await screen.findByText("target-m2");
      // 新しい対象がコミットされた後は、m2 だけを受理する。
      act(() => requestMessageJump("m1"));
      expect(scrolled.current).toBe("m1");
      act(() => requestMessageJump("m2"));
      expect(scrolled.current).toBeUndefined();
    } finally {
      pending = false;
      release();
      view.unmount();
    }
  });
});
