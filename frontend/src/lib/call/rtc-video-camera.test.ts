import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { acquireCamera } from "./rtc-video";

const track = { kind: "video", contentHint: "" } as unknown as MediaStreamTrack;
const stream = { getVideoTracks: () => [track] } as unknown as MediaStream;
const getUserMedia = vi.fn(async (_constraints: MediaStreamConstraints) => stream);

const overconstrained = () =>
  Object.assign(new Error("Invalid constraint"), { name: "OverconstrainedError" });

beforeEach(() => {
  getUserMedia.mockReset();
  getUserMedia.mockImplementation(async () => stream);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("acquireCamera の制約", () => {
  it("受け付けられれば、最初の制約で開く", async () => {
    const result = await acquireCamera();
    expect(result).toEqual({ track, fellBack: false });
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(getUserMedia).toHaveBeenCalledWith({
      audio: false,
      video: { width: expect.anything(), height: expect.anything(), frameRate: expect.anything() },
    });
  });

  it("WebKit がフレームレートを拒んでも、選んだカメラと解像度を維持する", async () => {
    getUserMedia.mockImplementation(async ({ video }) => {
      if (typeof video !== "object" || video.frameRate) throw overconstrained();
      expect(video).toEqual({
        width: expect.anything(),
        height: expect.anything(),
        deviceId: { exact: "cam-1" },
      });
      return stream;
    });
    await expect(acquireCamera("cam-1", { exact: true })).resolves.toEqual({
      track,
      fellBack: false,
    });
    expect(getUserMedia).toHaveBeenCalledTimes(2);
  });

  it("解像度も拒まれたら、制約なしで開く", async () => {
    getUserMedia.mockImplementation(async ({ video }) => {
      if (typeof video !== "object" || Object.keys(video).length) throw overconstrained();
      return stream;
    });
    await expect(acquireCamera()).resolves.toEqual({ track, fellBack: false });
    expect(getUserMedia).toHaveBeenCalledTimes(3);
  });

  it("許可の拒否は、緩めて試さずにそのまま投げる", async () => {
    getUserMedia.mockRejectedValueOnce(
      Object.assign(new Error("denied"), { name: "NotAllowedError" }),
    );
    await expect(acquireCamera()).rejects.toMatchObject({ name: "NotAllowedError" });
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it("保存したカメラが見つからなければ、既定のカメラで開いて知らせる", async () => {
    getUserMedia.mockImplementation(async (c) => {
      if ((c.video as MediaTrackConstraints).deviceId) throw overconstrained();
      return stream;
    });
    const result = await acquireCamera("gone");
    expect(result.fellBack).toBe(true);
  });

  it("どの制約でも拒まれたら、選んだカメラの指定ではエラーにする", async () => {
    getUserMedia.mockRejectedValue(overconstrained());
    await expect(acquireCamera("cam-1", { exact: true })).rejects.toMatchObject({
      name: "OverconstrainedError",
    });
    expect(getUserMedia).toHaveBeenCalledTimes(3);
  });
});
