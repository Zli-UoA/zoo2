import { expect, test } from "nsh/test";
import { createHost } from "../host.js";

test("browser host camera posts frames and stops camera tracks", async () => {
  const g = globalThis as Record<string, unknown>;
  const events: { event: string; payload: unknown }[] = [];
  let stoppedTracks = 0;
  let pausedVideo = 0;
  let removedVideo = 0;
  let facingMode: unknown = null;
  let audio: unknown = true;
  let rejectCamera = false;
  const listeners: Record<string, (() => void)[]> = {};
  const parent = {
    appendChild() {},
    removeChild() {
      removedVideo += 1;
    },
  };
  const video = {
    muted: false,
    autoplay: false,
    readyState: 2,
    videoWidth: 640,
    videoHeight: 480,
    style: {} as Record<string, string>,
    parentNode: parent,
    setAttribute() {},
    play() {
      return Promise.resolve();
    },
    pause() {
      pausedVideo += 1;
    },
    srcObject: null as unknown,
  };
  const canvas = {
    width: 0,
    height: 0,
    getContext() {
      return {
        drawImage() {},
      };
    },
    toDataURL() {
      return "data:image/jpeg;base64,QUJD";
    },
  };
  g.window = {
    addEventListener(name: string, listener: () => void) {
      (listeners[name] ??= []).push(listener);
    },
    removeEventListener(name: string, listener: () => void) {
      listeners[name] = (listeners[name] ?? []).filter((item) => item !== listener);
    },
  };
  g.document = {
    body: parent,
    createElement(tag: string) {
      return tag === "video" ? video : canvas;
    },
  };
  g.navigator = {
    mediaDevices: {
      getUserMedia(constraints: { audio?: unknown; video?: { facingMode?: unknown } }) {
        audio = constraints.audio;
        facingMode = constraints.video?.facingMode;
        if (rejectCamera) {
          return Promise.reject({ name: "NotAllowedError" });
        }
        return Promise.resolve({
          getTracks() {
            return [
              {
                stop() {
                  stoppedTracks += 1;
                },
              },
            ];
          },
        });
      },
    },
  };
  try {
    const host = await createHost({
      hostEvent(event: string, payload: unknown) {
        events.push({ event, payload });
      },
    });
    host.post("camera.startQr");
    for (let i = 0; i < 50 && !events.some((item) => item.event === "camera.qrFrame"); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(audio).toBe(false);
    expect(facingMode).toEqual({ ideal: "environment" });
    expect(events).toContainEqual({
      event: "camera.qrFrame",
      payload: { data: "QUJD" },
    });
    expect(String(video.style.cssText)).toContain("position:fixed");
    host.post("camera.stopQr");
    expect(stoppedTracks).toBe(1);
    expect(pausedVideo).toBeGreaterThanOrEqual(1);
    expect(removedVideo).toBe(1);
    const frameCount = events.length;
    await new Promise((resolve) => setTimeout(resolve, 320));
    expect(events.length).toBe(frameCount);

    rejectCamera = true;
    host.post("camera.startQr");
    for (let i = 0; i < 50 && !events.some((item) => item.event === "camera.qrError"); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(events).toContainEqual({
      event: "camera.qrError",
      payload: { code: "denied" },
    });
  } finally {
    delete g.window;
    delete g.document;
    delete g.navigator;
  }
});

test("browser host clears pending reauth entries when the page goes away", async () => {
  const g = globalThis as Record<string, unknown>;
  const listeners: Record<string, (() => void)[]> = {};
  const storage = new Map<string, string>([
    ["nsh:works.zli.zoo.nsh:zoo.nsh.reauth.pending.nsh_one", "1"],
    ["nsh:works.zli.zoo.nsh:zoo.nsh.reauth.nsh_one", '{"code":"code-1"}'],
    ["nsh:works.zli.zoo.nsh:zoo.nsh.reauth.pending.nsh_two", "1"],
    ["nsh:works.zli.zoo.nsh:zoo.nsh.reauth.nsh_two", '{"code":"code-2"}'],
  ]);
  g.window = {
    addEventListener(name: string, listener: () => void) {
      (listeners[name] ??= []).push(listener);
    },
    removeEventListener(name: string, listener: () => void) {
      listeners[name] = (listeners[name] ?? []).filter((item) => item !== listener);
    },
  };
  g.localStorage = {
    removeItem(key: string) {
      storage.delete(key);
    },
  };
  try {
    const host = await createHost({ hostEvent() {} });
    host.post("reauth.start", { state: "nsh_one" });
    host.post("reauth.start", { state: "nsh_two" });
    host.post("reauth.stop", { state: "nsh_two" });
    for (const listener of listeners.pagehide ?? []) listener();
    expect(storage.has("nsh:works.zli.zoo.nsh:zoo.nsh.reauth.pending.nsh_one")).toBe(false);
    expect(storage.has("nsh:works.zli.zoo.nsh:zoo.nsh.reauth.nsh_one")).toBe(false);
    expect(storage.has("nsh:works.zli.zoo.nsh:zoo.nsh.reauth.pending.nsh_two")).toBe(true);
    expect(storage.has("nsh:works.zli.zoo.nsh:zoo.nsh.reauth.nsh_two")).toBe(true);
  } finally {
    delete g.window;
    delete g.localStorage;
  }
});
