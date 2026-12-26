import { expect, it, vi } from "vite-plus/test";

import { parseCallAudioProcessing } from "../lib/call/call-audio-processing";

// マイクの取得は、テストが順に結果を決める
const acquisitions: {
  resolve: (stream: MediaStream) => void;
  reject: (error: Error) => void;
}[] = [];
vi.mock("../lib/call/rtc-audio", () => ({
  acquireCallMicrophone: () =>
    new Promise<{ stream: MediaStream }>((resolve, reject) => {
      acquisitions.push({ resolve: (stream) => resolve({ stream }), reject });
    }),
}));

const messages: { event: string; payload?: Record<string, unknown> }[] = [];
window.ZooNativePhone = {
  postMessage: (message: string) => messages.push(JSON.parse(message)),
};

it("applies the latest outgoing mute choice to the first microphone track", async () => {
  await import("./engine");
  acquisitions.length = 0;
  const context = new AudioContext();
  const microphone = context.createMediaStreamDestination().stream;
  try {
    window.ZooPhone.execute(10, "token", "rtc.start", {
      session_id: "me",
      ice_servers: [],
      muted: false,
    });
    await vi.waitFor(() => expect(acquisitions).toHaveLength(1));
    window.ZooPhone.execute(11, "token", "mute", { muted: true });
    expect(messages.some((message) => message.event === "mute_state")).toBe(false);
    acquisitions[0]!.resolve(microphone);
    await vi.waitFor(() =>
      expect(messages).toContainEqual({
        token: "token",
        event: "result",
        payload: { id: 10, ok: true },
      }),
    );
    expect(microphone.getAudioTracks()[0]!.enabled).toBe(false);
    const afterStart = messages.length;
    window.ZooPhone.execute(13, "token", "mute.status", {});
    await vi.waitFor(() =>
      expect(messages.slice(afterStart)).toContainEqual({
        token: "token",
        event: "mute_state",
        payload: { muted: true },
      }),
    );
  } finally {
    window.ZooPhone.execute(12, "token", "close", {});
    await context.close();
    acquisitions.length = 0;
  }
});

it("接続待ちに受けた設定を取得後に反映できなかったら、audio_processing_failed を送る", async () => {
  await import("./engine");
  const context = new AudioContext();
  const microphone = context.createMediaStreamDestination().stream;
  const before = parseCallAudioProcessing({ denoise: "off" });
  const after = { ...before, echoCancellation: false };
  try {
    window.ZooPhone.execute(1, "token", "rtc.start", {
      session_id: "me",
      ice_servers: [],
      audio_processing: before,
    });
    await vi.waitFor(() => expect(acquisitions).toHaveLength(1));
    // マイクの取得待ちに設定が変わる。audio.processing は取得後の照合に任せて、先に成功を返す
    window.ZooPhone.execute(2, "token", "audio.processing", after);
    await vi.waitFor(() =>
      expect(messages).toContainEqual({
        token: "token",
        event: "result",
        payload: { id: 2, ok: true },
      }),
    );
    acquisitions[0]!.resolve(microphone);
    // 取得後に今の設定で取り直そうとするが、失敗する
    await vi.waitFor(() => expect(acquisitions).toHaveLength(2));
    // 取得したマイクの設定は、変更前のもの
    expect(messages).toContainEqual(
      expect.objectContaining({
        event: "denoise_status",
        payload: expect.objectContaining({ processing: before }),
      }),
    );
    acquisitions[1]!.reject(new Error("denied"));
    await vi.waitFor(() =>
      expect(messages.map((m) => m.event)).toContain("audio_processing_failed"),
    );
    expect(microphone.getAudioTracks()[0]!.readyState).toBe("live");
  } finally {
    window.ZooPhone.execute(3, "token", "close", {});
    await context.close();
  }
});
