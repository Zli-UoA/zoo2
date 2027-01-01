export type QrCameraErrorCode =
  | "unsupported"
  | "denied"
  | "noCamera"
  | "failed";

export type QrScannerEvent =
  | { type: "ready" }
  | { type: "frame"; image: Uint8Array }
  | { type: "error"; code: QrCameraErrorCode };

const MAX_MESSAGE_LENGTH = 2_000_000;
const MAX_FRAME_LENGTH = 1_500_000;

function decodeBase64(value: string): Uint8Array | null {
  if (value.length === 0 || value.length > MAX_FRAME_LENGTH) return null;
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  try {
    const binary = atob(value);
    if (binary.length === 0) return null;
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

/** Decodes a base64 JPEG/PNG frame posted by the browser host camera scanner. */
export function decodeQrCameraFrame(data: string): Uint8Array | null {
  return decodeBase64(data);
}

/**
 * Parses a message from the camera WebView page (`QR_CAMERA_HTML`). The page
 * runs with the app's own random origin (`https://localhost/`), so the source
 * tag and the size/base64 limits keep malformed input from reaching the QR
 * decoder.
 */
export function parseQrScannerEvent(data: string): QrScannerEvent | null {
  if (data.length === 0 || data.length > MAX_MESSAGE_LENGTH) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const object = parsed as Record<string, unknown>;
  if (object.source !== "zoo-qr") return null;
  if (object.type === "ready") return { type: "ready" };
  if (object.type === "error") {
    const code = object.code;
    if (
      code === "unsupported" ||
      code === "denied" ||
      code === "noCamera"
    ) {
      return { type: "error", code };
    }
    return { type: "error", code: "failed" };
  }
  if (object.type === "frame") {
    if (typeof object.data !== "string") return null;
    const image = decodeBase64(object.data);
    if (!image) return null;
    return { type: "frame", image };
  }
  return null;
}

/**
 * The camera page loaded in an NSH WebView for live QR verification scanning.
 * The page captures the rear camera, draws a reduced JPEG frame to a canvas,
 * and posts base64 frames to the app, which decodes the QR bytes with the
 * shared Rust `rqrr` decoder. The page stops the camera tracks when hidden or
 * told to stop so the microphone/camera indicator does not remain on.
 */
export const QR_CAMERA_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<title>Zoo QR camera</title>
<style>
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #000; }
  video { display: block; width: 100%; height: 100%; object-fit: cover; background: #000; }
</style>
</head>
<body>
<video id="camera" muted playsinline autoplay></video>
<script>
(function () {
  "use strict";
  var stream = null;
  var timer = null;
  var stopped = false;
  var canvas = document.createElement("canvas");
  var context = canvas.getContext("2d", { willReadFrequently: true });

  function post(message) {
    try {
      message.source = "zoo-qr";
      if (window.nsh && typeof window.nsh.postMessage === "function") {
        window.nsh.postMessage(JSON.stringify(message));
      }
    } catch (error) {
      // The host may be gone during teardown.
    }
  }

  function errorCode(error) {
    var name = error && error.name;
    if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") return "denied";
    if (name === "NotFoundError" || name === "OverconstrainedError") return "noCamera";
    return "failed";
  }

  function stop() {
    stopped = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (stream) {
      try {
        stream.getTracks().forEach(function (track) { track.stop(); });
      } catch (error) {}
      stream = null;
    }
    var video = document.getElementById("camera");
    if (video) {
      try { video.pause(); video.srcObject = null; } catch (error) {}
    }
  }

  function capture(video) {
    if (stopped) return;
    try {
      if (context && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
        var scale = Math.min(1, 720 / Math.max(video.videoWidth, video.videoHeight));
        var width = Math.max(1, Math.round(video.videoWidth * scale));
        var height = Math.max(1, Math.round(video.videoHeight * scale));
        canvas.width = width;
        canvas.height = height;
        context.drawImage(video, 0, 0, width, height);
        var url = canvas.toDataURL("image/jpeg", 0.72);
        var comma = url.indexOf(",");
        if (comma > 0) post({ type: "frame", data: url.slice(comma + 1) });
      }
    } catch (error) {
      post({ type: "error", code: "failed" });
      stop();
      return;
    }
    timer = setTimeout(function () { capture(video); }, 280);
  }

  function start() {
    var video = document.getElementById("camera");
    if (!video || !navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
      post({ type: "error", code: "unsupported" });
      return;
    }
    if (!context) {
      post({ type: "error", code: "failed" });
      return;
    }
    navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { ideal: "environment" },
        width: { ideal: 960 },
        height: { ideal: 720 }
      }
    }).then(function (media) {
      if (stopped) {
        media.getTracks().forEach(function (track) { track.stop(); });
        return;
      }
      stream = media;
      video.srcObject = media;
      return video.play().then(function () {
        if (stopped) return;
        post({ type: "ready" });
        capture(video);
      });
    }).catch(function (error) {
      if (!stopped) post({ type: "error", code: errorCode(error) });
    });
  }

  window.addEventListener("message", function (event) {
    if (typeof event.data !== "string") return;
    var message;
    try { message = JSON.parse(event.data); } catch (error) { return; }
    if (message && message.source === "zoo-app" && message.type === "stop") stop();
  });
  window.addEventListener("pagehide", stop);
  window.addEventListener("beforeunload", stop);
  start();
})();
</script>
</body>
</html>`;
