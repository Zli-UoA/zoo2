import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const denoiseMicrophone = vi.fn(
  async (_stream: MediaStream, _mode?: string) => ({ processed: true }) as unknown as MediaStream,
);
const markDenoiseStatus = vi.fn((stream: MediaStream) => stream);
vi.mock("./denoise/pipeline", () => ({ denoiseMicrophone, markDenoiseStatus }));

const { acquireCallMicrophone } = await import("./rtc-audio");

const raw = { raw: true } as unknown as MediaStream;
const getUserMedia = vi.fn(async (_constraints: MediaStreamConstraints) => raw);

beforeEach(() => {
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const processing = {
  denoise: "rnnoise" as const,
  echoCancellation: true,
  noiseSuppression: false,
  autoGainControl: true,
};

describe("acquireCallMicrophone の音声処理", () => {
  it("標準の処理を制約に渡し、AI ノイズ除去をかけたストリームを返す", async () => {
    const { stream } = await acquireCallMicrophone("mic-1", true, processing);
    expect(getUserMedia).toHaveBeenCalledWith({
      audio: {
        echoCancellation: true,
        noiseSuppression: false,
        autoGainControl: true,
        deviceId: { exact: "mic-1" },
      },
      video: false,
    });
    expect(denoiseMicrophone).toHaveBeenCalledWith(raw, "rnnoise");
    expect(stream).toEqual({ processed: true });
  });

  it("AI ノイズ除去がオフなら、取得したストリームをそのまま返す", async () => {
    const { stream } = await acquireCallMicrophone("", true, { ...processing, denoise: "off" });
    expect(stream).toBe(raw);
    expect(denoiseMicrophone).not.toHaveBeenCalled();
    expect(markDenoiseStatus).toHaveBeenCalledWith(stream, "off");
  });

  it("指定のマイクが無ければ既定のマイクに同じ処理をかける", async () => {
    getUserMedia.mockRejectedValueOnce(Object.assign(new Error("gone"), { name: "NotFoundError" }));
    const result = await acquireCallMicrophone("gone", true, processing);
    expect(result.fellBack).toBe(true);
    expect(getUserMedia).toHaveBeenLastCalledWith({
      audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: true },
      video: false,
    });
    expect(denoiseMicrophone).toHaveBeenCalledTimes(1);
  });
});
