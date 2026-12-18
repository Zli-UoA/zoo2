import { expect, it, vi } from "vite-plus/test";
import { AudioCallMedia } from "../lib/call/audio-media";
import { probeMeshVideo, unpackSdp } from "../lib/call/rtc-video";
import { AndroidVideo, parseVideoLabels } from "./video";

it("全員への停止と一部への停止で別の文言を使い、古いアプリでは従来の文言を残す", () => {
  expect(parseVideoLabels({ quality_paused: "一部", quality_paused_all: "全員" })).toMatchObject({
    qualityPaused: "一部",
    qualityPausedAll: "全員",
  });
  expect(parseVideoLabels({ quality_paused: "停止" }).qualityPausedAll).toBe("停止");
});

function canvasTrack() {
  const canvas = document.createElement("canvas");
  canvas.width = 160;
  canvas.height = 90;
  const ctx = canvas.getContext("2d")!;
  let frame = 0;
  const timer = setInterval(() => {
    ctx.fillStyle = frame++ % 2 ? "#f00" : "#00f";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }, 50);
  const track = canvas.captureStream(15).getVideoTracks()[0];
  return { track, stop: () => clearInterval(timer) };
}

type Route = (event: string, payload?: unknown) => void;

/** 2 つのエンジンの間でシグナルを直接つなぐ（バックエンドは中身を見ないので、そのまま渡す）。 */
async function pair(videoA: boolean, videoB: boolean, capableA = videoA, capableB = videoB) {
  const context = new AudioContext();
  const stream = () => new MediaStream(context.createMediaStreamDestination().stream.getTracks());
  const signals: { from: string; signal: Record<string, unknown> }[] = [];
  let a!: AudioCallMedia;
  let b!: AudioCallMedia;
  const route =
    (from: string, target: () => AudioCallMedia): Route =>
    (event, payload) => {
      if (event !== "signal") {
        signals.push({ from, signal: { type: `event:${event}` } });
        return;
      }
      const signal = (payload as { signal: Record<string, unknown> }).signal;
      signals.push({ from, signal });
      void target().event("signal", { from_session_id: from, signal });
    };
  a = new AudioCallMedia(
    "a",
    [],
    route("a", () => b),
    async () => stream(),
    false,
    undefined,
    {
      keepRoomOpen: true,
      video: { enabled: videoA },
    },
  );
  b = new AudioCallMedia(
    "b",
    [],
    route("b", () => a),
    async () => stream(),
    false,
    undefined,
    {
      keepRoomOpen: true,
      video: { enabled: videoB },
    },
  );
  await a.start();
  await b.start();
  const participants = [
    { session_id: "a", user_id: "alice", video_capable: capableA },
    { session_id: "b", user_id: "bob", video_capable: capableB },
  ];
  await b.event("room_state", { participants });
  await a.event("room_state", { participants });
  const close = async () => {
    a.close();
    b.close();
    await context.close();
  };
  return { a, b, signals, close };
}

it("negotiates camera and screen transceivers with a compressed offer, like the web client", async () => {
  expect(await probeMeshVideo()).toBe(true);
  const { a, b, signals, close } = await pair(true, true);
  const camera = canvasTrack();
  try {
    await vi.waitFor(
      () => {
        expect(b.videoPeers()).toHaveLength(1);
        expect(a.videoPeers()[0]?.pc.signalingState).toBe("stable");
      },
      { timeout: 10_000 },
    );
    const offer = signals.find((s) => s.signal.type === "offer")!.signal;
    expect(offer.sdp).toBeUndefined();
    expect(typeof offer.z).toBe("string");
    const sent = a.videoPeers()[0].video;
    expect(offer.mids).toEqual({ camera: sent.camera.mid, screen: sent.screen.mid });
    expect((await unpackSdp(offer.z as string)).match(/^m=video/gm)).toHaveLength(2);
    const answer = signals.find((s) => s.signal.type === "answer")!.signal;
    expect(typeof answer.z).toBe("string");
    expect((await unpackSdp(answer.z as string)).match(/^m=video/gm)).toHaveLength(2);
    // アンサー側は、オファーの mids で同じ transceiver を対応付ける
    const adopted = b.videoPeers()[0].video;
    expect(adopted.camera.mid).toBe(sent.camera.mid);
    expect(adopted.screen.mid).toBe(sent.screen.mid);
    expect(adopted.camera.direction).toBe("sendrecv");

    // オン・オフは replaceTrack だけで行い、再ネゴシエーションしない
    const before = signals.length;
    expect(await a.setLocalVideo("camera", camera.track)).toBe(true);
    expect(sent.camera.sender.track).toBe(camera.track);
    expect(sent.screen.sender.track).toBeNull();
    expect(await a.setLocalVideo("camera", null)).toBe(true);
    expect(sent.camera.sender.track).toBeNull();
    expect(signals.slice(before).filter((s) => s.signal.type === "offer")).toHaveLength(0);
  } finally {
    camera.stop();
    camera.track.stop();
    await close();
  }
});

it("declines a video offer when this side declared video but failed the runtime check", async () => {
  // b は映像を申告した（video_capable）が、実行時の検査に通らず映像を使えない
  const { a, b, signals, close } = await pair(true, false, true, true);
  try {
    // 作り直した接続は音声のオファーを設定する前も stable なので、音声のオファーとアンサーが届くのも待つ
    await vi.waitFor(
      () => {
        const offers = signals.filter((s) => s.from === "a" && s.signal.type === "offer");
        expect(offers.length).toBeGreaterThan(1);
        expect(typeof offers.at(-1)!.signal.sdp).toBe("string");
        expect(signals.some((s) => s.from === "b" && s.signal.type === "answer")).toBe(true);
        expect(a.peerConnections()[0]?.[1].signalingState).toBe("stable");
      },
      { timeout: 10_000 },
    );
    // 映像の接続は残さず、オファー側が音声だけでオファーし直す
    expect(signals.some((s) => s.from === "b" && s.signal.type === "video_declined")).toBe(true);
    const offers = signals.filter((s) => s.from === "a" && s.signal.type === "offer");
    expect(offers.at(-1)!.signal.z).toBeUndefined();
    expect(a.videoPeers()).toHaveLength(0);
    const answer = signals.find((s) => s.signal.type === "answer")!.signal;
    expect(answer.z).toBeUndefined();
    expect(typeof answer.sdp).toBe("string");
    expect(b.videoPeers()).toHaveLength(0);
  } finally {
    await close();
  }
});

it("re-offers audio only after video_declined", async () => {
  const { a, signals, close } = await pair(true, true);
  try {
    await vi.waitFor(() => expect(a.videoPeers()[0]?.pc.signalingState).toBe("stable"), {
      timeout: 10_000,
    });
    await a.event("signal", { from_session_id: "b", signal: { type: "video_declined" } });
    await vi.waitFor(() => {
      const offers = signals.filter((s) => s.from === "a" && s.signal.type === "offer");
      expect(offers).toHaveLength(2);
      expect(offers[1].signal.sdp).toEqual(expect.any(String));
      expect(offers[1].signal.z).toBeUndefined();
    });
    await vi.waitFor(() => expect(a.peerConnections()[0]?.[1].signalingState).toBe("stable"), {
      timeout: 10_000,
    });
    expect(a.videoPeers()).toHaveLength(0);
  } finally {
    await close();
  }
});

it("offers audio only to a peer that did not declare video", async () => {
  const { a, signals, close } = await pair(true, true, true, false);
  try {
    await vi.waitFor(() => expect(signals.some((s) => s.signal.type === "offer")).toBe(true));
    const offer = signals.find((s) => s.signal.type === "offer")!.signal;
    expect(offer.z).toBeUndefined();
    expect(offer.sdp).not.toMatch(/^m=video/m);
    expect(a.videoPeers()).toHaveLength(0);
  } finally {
    await close();
  }
});

it("stops only the requesting peer's camera on video_pause and drops an older request", async () => {
  const { a, close } = await pair(true, true);
  const camera = canvasTrack();
  try {
    await vi.waitFor(() => expect(a.videoPeers()[0]?.pc.signalingState).toBe("stable"), {
      timeout: 10_000,
    });
    const encoded: { slot: string; paused: boolean }[] = [];
    a.videoEncoder = async (id, slot) => {
      encoded.push({ slot, paused: a.videoPausedBy(id, slot) });
    };
    expect(await a.setLocalVideo("camera", camera.track)).toBe(true);
    await a.event("signal", {
      from_session_id: "b",
      signal: { type: "video_pause", seq: 2, camera: true, screen: false },
    });
    expect(a.videoPausedBy("b", "camera")).toBe(true);
    await vi.waitFor(() => expect(encoded.at(-1)).toEqual({ slot: "camera", paused: true }));
    // 順が入れ替わって届いた古い依頼は捨てる
    await a.event("signal", {
      from_session_id: "b",
      signal: { type: "video_pause", seq: 1, camera: false, screen: false },
    });
    expect(a.videoPausedBy("b", "camera")).toBe(true);
    await a.event("signal", {
      from_session_id: "b",
      signal: { type: "video_pause", seq: 3, camera: false, screen: false },
    });
    expect(a.videoPausedBy("b", "camera")).toBe(false);
    await vi.waitFor(() => expect(encoded.at(-1)).toEqual({ slot: "camera", paused: false }));
  } finally {
    camera.stop();
    camera.track.stop();
    await close();
  }
});

it("puts the front/back switch on the self tile only when two cameras exist, and asks Kotlin on tap", async () => {
  const { a, close } = await pair(true, true);
  const camera = canvasTrack();
  const getUserMedia = vi
    .spyOn(navigator.mediaDevices, "getUserMedia")
    .mockImplementation(async () => new MediaStream([camera.track.clone()]));
  const devices = (count: number) =>
    vi
      .spyOn(navigator.mediaDevices, "enumerateDevices")
      .mockResolvedValue(
        Array.from(
          { length: count },
          (_, i) => ({ kind: "videoinput", deviceId: `c${i}` }) as MediaDeviceInfo,
        ),
      );
  const emitted: string[] = [];
  const video = new AndroidVideo(
    a,
    (event) => emitted.push(event),
    parseVideoLabels({ switch_camera: "前面と背面のカメラを切り替える" }),
    () => [],
  );
  const switcher = () =>
    document.querySelector<HTMLButtonElement>(
      'button[aria-label="前面と背面のカメラを切り替える"]',
    );
  try {
    devices(1);
    await video.setCamera(true);
    // カメラが 1 台なら出さない
    await vi.waitFor(() => expect(switcher()?.style.display ?? "none").toBe("none"));
    await video.setCamera(false);
    devices(2);
    await video.setCamera(true);
    await vi.waitFor(() => expect(switcher()?.style.display).toBe("flex"));
    switcher()!.click();
    expect(emitted).toContain("camera_switch_request");
  } finally {
    video.close();
    getUserMedia.mockRestore();
    vi.restoreAllMocks();
    camera.stop();
    camera.track.stop();
    await close();
  }
});

it("keeps the switch hidden for the call after a switch falls back to the previous camera", async () => {
  const { a, close } = await pair(true, true);
  const camera = canvasTrack();
  // 背面を必須にした要求だけ失敗する（台数は 2 台と報告するが、背面を開けない端末）
  const getUserMedia = vi
    .spyOn(navigator.mediaDevices, "getUserMedia")
    .mockImplementation(async (constraints) => {
      const facing = (constraints?.video as MediaTrackConstraints | undefined)?.facingMode;
      if (facing && typeof facing === "object" && "exact" in facing)
        throw new DOMException("no such camera", "OverconstrainedError");
      return new MediaStream([camera.track.clone()]);
    });
  vi.spyOn(navigator.mediaDevices, "enumerateDevices").mockResolvedValue(
    [0, 1].map((i) => ({ kind: "videoinput", deviceId: `c${i}` }) as MediaDeviceInfo),
  );
  const switchable: boolean[] = [];
  const video = new AndroidVideo(
    a,
    (event, payload) => {
      if (event === "camera_switchable")
        switchable.push((payload as { switchable: boolean }).switchable);
    },
    parseVideoLabels({ switch_camera: "切り替え確認" }),
    () => [],
  );
  const switcher = () =>
    document.querySelector<HTMLButtonElement>('button[aria-label="切り替え確認"]');
  try {
    await video.setCamera(true, "user");
    await vi.waitFor(() => expect(switcher()?.style.display).toBe("flex"));
    // 切り替え先を開けず、前のカメラに戻す
    await video.setCamera(true, "environment");
    expect(switcher()?.style.display ?? "none").toBe("none");
    expect(switchable.at(-1)).toBe(false);
    // 開き直しても、台数だけで出し直さない
    await video.setCamera(false);
    await video.setCamera(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(switcher()?.style.display ?? "none").toBe("none");
    expect(switchable.at(-1)).toBe(false);
  } finally {
    video.close();
    getUserMedia.mockRestore();
    vi.restoreAllMocks();
    camera.stop();
    camera.track.stop();
    await close();
  }
});

it("opens a tile full screen with zoom controls, keeps the mirror, and resets on exit", async () => {
  const { a, close } = await pair(true, true);
  const camera = canvasTrack();
  vi.spyOn(navigator.mediaDevices, "getUserMedia").mockImplementation(
    async () => new MediaStream([camera.track.clone()]),
  );
  vi.spyOn(navigator.mediaDevices, "enumerateDevices").mockResolvedValue([]);
  const fullscreen: boolean[] = [];
  const video = new AndroidVideo(
    a,
    (event, payload) => {
      if (event === "video_fullscreen") fullscreen.push((payload as { on: boolean }).on);
    },
    parseVideoLabels({
      fullscreen: "全画面確認",
      exit_fullscreen: "全画面終了確認",
      zoom_in: "拡大確認",
      zoom_out: "縮小確認",
      zoom: "拡大率確認",
    }),
    () => [],
  );
  const button = (label: string) =>
    document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  const slider = () => document.querySelector<HTMLInputElement>('input[aria-label="拡大率確認"]');
  try {
    await video.setCamera(true, "user");
    await vi.waitFor(() => expect(button("全画面確認")).not.toBeNull());
    const tile = button("全画面確認")!.parentElement!;
    const stage = tile.parentElement!;
    stage.style.height = "36px";
    const name = tile.querySelector("div > span:last-child")!;
    expect(name.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      button("全画面確認")!.getBoundingClientRect().bottom,
    );
    expect(stage.scrollHeight).toBeGreaterThan(stage.clientHeight);
    expect(getComputedStyle(stage).overflowY).toBe("auto");
    stage.style.height = "";
    // 小さいタイルには拡大の操作を出さない
    expect(slider()).toBeNull();
    button("全画面確認")!.click();
    expect(fullscreen).toEqual([true]);
    expect(slider()).not.toBeNull();
    const videoEl = document.querySelector("video")!;
    const layer = videoEl.parentElement!;
    const caption = layer.nextElementSibling!;
    expect(caption.getBoundingClientRect().bottom).toBeLessThan(
      slider()!.parentElement!.getBoundingClientRect().top,
    );
    // ＋は ×1.25。鏡像は中の video に残す
    button("拡大確認")!.click();
    expect(layer.style.transform).toContain("scale(1.25)");
    expect(videoEl.style.transform).toBe("scaleX(-1)");
    expect(slider()!.getAttribute("aria-valuetext")).toBe("125%");
    button("縮小確認")!.click();
    expect(layer.style.transform).toBe("none");
    // スライダーの右端は 800%
    slider()!.value = slider()!.max;
    slider()!.dispatchEvent(new Event("input"));
    expect(slider()!.getAttribute("aria-valuetext")).toBe("800%");
    // Kotlin から閉じると、100% に戻して操作を外す
    video.setFullscreen(null);
    expect(fullscreen).toEqual([true, false]);
    expect(layer.style.transform).toBe("none");
    expect(slider()).toBeNull();
    expect(button("全画面確認")).not.toBeNull();
    // 全画面のタイルが消えたら（カメラを止めた）、全画面を閉じる
    button("全画面確認")!.click();
    await video.setCamera(false);
    expect(fullscreen).toEqual([true, false, true, false]);
  } finally {
    video.close();
    vi.restoreAllMocks();
    camera.stop();
    camera.track.stop();
    await close();
  }
});
