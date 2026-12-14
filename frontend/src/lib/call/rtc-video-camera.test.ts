import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { acquireCamera, CAMERA_CONSTRAINTS } from "./rtc-video";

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

const videoOf = (call: number) =>
  (getUserMedia.mock.calls[call]?.[0] as MediaStreamConstraints).video as MediaTrackConstraints;

describe("acquireCamera の制約", () => {
  it("受け付けられれば、最初の制約で開く", async () => {
    const result = await acquireCamera();
    expect(result).toEqual({ track, fellBack: false });
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(videoOf(0)).toEqual(CAMERA_CONSTRAINTS[0]);
  });

  it("WebKit が制約を拒んだら、緩めた制約で開き直す", async () => {
    getUserMedia.mockRejectedValueOnce(overconstrained());
    const result = await acquireCamera();
    expect(result.fellBack).toBe(false);
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(videoOf(1)).toEqual(CAMERA_CONSTRAINTS[1]);
    expect(videoOf(1).frameRate).toBeUndefined();
  });

  it("緩めても拒まれたら、制約なしで開く", async () => {
    getUserMedia.mockRejectedValueOnce(overconstrained()).mockRejectedValueOnce(overconstrained());
    await acquireCamera();
    expect(getUserMedia).toHaveBeenCalledTimes(3);
    expect(videoOf(2)).toEqual({});
  });

  it("選んだカメラは、緩めた制約でも指定し続ける", async () => {
    getUserMedia.mockRejectedValueOnce(overconstrained());
    await acquireCamera("cam-1", { exact: true });
    expect(videoOf(1).deviceId).toEqual({ exact: "cam-1" });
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
    expect(getUserMedia).toHaveBeenCalledTimes(CAMERA_CONSTRAINTS.length);
  });
});
