/**
 * Camera and screen video for mesh calls (docs/calls.md「映像と画面共有」).
 *
 * Each peer connection carries two video transceivers next to the audio one: `camera` and `screen`. They are
 * negotiated once, with no track, and turned on and off with `replaceTrack` only, because the mesh
 * negotiates each pair exactly once. Video m-lines are offered only when both sides declared `video_capable`,
 * so iOS and older clients keep negotiating audio only. The Android call engine uses the same helpers
 * (audio-media.ts).
 */

export type VideoSlot = "camera" | "screen";
export const VIDEO_SLOTS: readonly VideoSlot[] = ["camera", "screen"];

export interface PeerVideo {
  camera: RTCRtpTransceiver;
  screen: RTCRtpTransceiver;
}

/** The mids of the two video transceivers, sent next to the offer so the answerer maps them. */
export interface VideoMids {
  camera: string;
  screen: string;
}

export function isVideoMids(value: unknown): value is VideoMids {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return typeof v.camera === "string" && typeof v.screen === "string" && v.camera !== v.screen;
}

/** Capture size of the camera. The quality steps scale down from it (media-quality.ts). */
export const CAMERA_CAPTURE = { width: 640, height: 360, frameRate: 15 } as const;
/** Upper bound of the screen capture. */
export const SCREEN_CAPTURE = { width: 1920, height: 1080, frameRate: 15 } as const;

function vp8Codecs(): RTCRtpCodec[] | null {
  if (typeof RTCRtpSender === "undefined" || !RTCRtpSender.getCapabilities) return null;
  const codecs = RTCRtpSender.getCapabilities("video")?.codecs ?? [];
  // VP8 and its retransmission only. Every browser decodes VP8 and the offer stays small enough for the
  // signal limit (MAX_SIGNAL_PAYLOAD_SIZE in backend/src/routes/calls.rs).
  const picked = codecs.filter((c) => {
    const mime = c.mimeType.toLowerCase();
    return mime === "video/vp8" || mime === "video/rtx";
  });
  return picked.some((c) => c.mimeType.toLowerCase() === "video/vp8") ? picked : null;
}

/**
 * Whether this client can carry mesh video. Checked at run time rather than by version: the desktop app
 * runs on WebKitGTK, WKWebView and WebView2, which differ in what they implement.
 */
export function supportsMeshVideo(): boolean {
  try {
    return (
      typeof RTCPeerConnection !== "undefined" &&
      typeof RTCRtpTransceiver !== "undefined" &&
      typeof RTCRtpTransceiver.prototype.setCodecPreferences === "function" &&
      typeof RTCRtpSender.prototype.setParameters === "function" &&
      typeof CompressionStream !== "undefined" &&
      typeof DecompressionStream !== "undefined" &&
      !!navigator.mediaDevices?.getUserMedia &&
      vp8Codecs() !== null
    );
  } catch {
    return false;
  }
}

/** Whether the browser can capture a screen. Some desktop webviews have no `getDisplayMedia`. */
export function supportsScreenShare(): boolean {
  return typeof navigator !== "undefined" && !!navigator.mediaDevices?.getDisplayMedia;
}

function preferVp8(transceiver: RTCRtpTransceiver) {
  const codecs = vp8Codecs();
  if (!codecs) return;
  try {
    transceiver.setCodecPreferences(codecs);
  } catch {
    // Leave the browser default; the offer is larger but still works.
  }
}

/** Offerer side: adds the two video transceivers. Call before `createOffer`. */
export function addVideoTransceivers(pc: RTCPeerConnection): PeerVideo {
  const make = () => {
    const t = pc.addTransceiver("video", { direction: "sendrecv" });
    preferVp8(t);
    return t;
  };
  return { camera: make(), screen: make() };
}

/** The mids after `setLocalDescription` (offerer) or `setRemoteDescription` (answerer). */
export function videoMidsOf(video: PeerVideo): VideoMids | null {
  const { camera, screen } = { camera: video.camera.mid, screen: video.screen.mid };
  return camera && screen ? { camera, screen } : null;
}

/**
 * Answerer side: after `setRemoteDescription`, picks the transceivers the offer created and makes them
 * send too. Returns null when the offer has no such m-lines.
 */
export function adoptVideoTransceivers(pc: RTCPeerConnection, mids: VideoMids): PeerVideo | null {
  const byMid = (mid: string) =>
    pc.getTransceivers().find((t) => t.mid === mid && t.receiver.track.kind === "video");
  const camera = byMid(mids.camera);
  const screen = byMid(mids.screen);
  if (!camera || !screen) return null;
  for (const t of [camera, screen]) {
    t.direction = "sendrecv";
    preferVp8(t);
  }
  return { camera, screen };
}

async function pipeBytes(bytes: Uint8Array, stream: CompressionStream | DecompressionStream) {
  const out = new Blob([bytes as BlobPart]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(out).arrayBuffer());
}

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

function fromBase64(text: string): Uint8Array {
  const s = atob(text);
  const bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
  return bytes;
}

/** Compresses an SDP for the signal (`z`). Only sent to peers that declared `video_capable`. */
export async function packSdp(sdp: string): Promise<string> {
  return toBase64(
    await pipeBytes(new TextEncoder().encode(sdp), new CompressionStream("deflate-raw")),
  );
}

export async function unpackSdp(packed: string): Promise<string> {
  return new TextDecoder().decode(
    await pipeBytes(fromBase64(packed), new DecompressionStream("deflate-raw")),
  );
}

let meshVideoProbe: Promise<boolean> | null = null;

/**
 * Whether this client can carry mesh video, checked for real: besides the APIs, the compressed signal
 * format has to round-trip (some engines expose CompressionStream without "deflate-raw"). Peers only
 * send `video=1` when this resolves true. Checked once per page.
 */
export function probeMeshVideo(): Promise<boolean> {
  meshVideoProbe ??= (async () => {
    if (!supportsMeshVideo()) return false;
    const sample = "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\n";
    try {
      return (await unpackSdp(await packSdp(sample))) === sample;
    } catch {
      return false;
    }
  })();
  return meshVideoProbe;
}

/**
 * Upper bound of the signal JSON the backend accepts (MAX_SIGNAL_PAYLOAD_SIZE). A video offer larger than
 * this is replaced with an audio-only one, so the pair still talks.
 */
export const MAX_SIGNAL_BYTES = 6500;

export function signalBytes(signal: unknown): number {
  return new TextEncoder().encode(JSON.stringify(signal)).length;
}

/** The SDP of an offer or answer signal, plain (`sdp`) or compressed (`z`). */
export async function sdpOfSignal(signal: { sdp?: unknown; z?: unknown }): Promise<string | null> {
  if (typeof signal.sdp === "string" && signal.sdp) return signal.sdp;
  if (typeof signal.z === "string" && signal.z) {
    try {
      return await unpackSdp(signal.z);
    } catch {
      return null;
    }
  }
  return null;
}

export interface AcquiredCamera {
  track: MediaStreamTrack;
  /** The chosen camera could not be used and the default one was taken instead. */
  fellBack: boolean;
}

/**
 * Capture constraints for the camera, most specific first. WebKit (Safari and the macOS desktop app)
 * rejects some of them on some cameras with OverconstrainedError ("Invalid constraint") before asking
 * for permission, so each rejected set is retried with a looser one. The sender's encoding still caps
 * the frame rate and bitrate (`applyVideoEncoding`).
 */
export const CAMERA_CONSTRAINTS: readonly MediaTrackConstraints[] = [
  {
    width: { ideal: CAMERA_CAPTURE.width },
    height: { ideal: CAMERA_CAPTURE.height },
    frameRate: { ideal: CAMERA_CAPTURE.frameRate, max: 30 },
  },
  { width: { ideal: CAMERA_CAPTURE.width }, height: { ideal: CAMERA_CAPTURE.height } },
  {},
];

/** Opens the camera with the first constraint set it accepts. `device` selects the camera. */
async function getCameraStream(device: MediaTrackConstraints): Promise<MediaStream> {
  let lastError: unknown;
  for (const constraints of CAMERA_CONSTRAINTS) {
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { ...constraints, ...device },
      });
    } catch (error) {
      // Only a rejected constraint is worth a looser try. A missing chosen camera is also
      // OverconstrainedError; the looser sets keep the deviceId, so it fails the same way at the end.
      if ((error as Error).name !== "OverconstrainedError") throw error;
      lastError = error;
    }
  }
  throw lastError;
}

/**
 * Opens a camera. A saved camera that is gone falls back to the default one (and says so) unless
 * `exact` is set, as when the user picks a camera during a call and expects that one or none.
 */
export async function acquireCamera(
  deviceId = "",
  { exact = false }: { exact?: boolean } = {},
): Promise<AcquiredCamera> {
  let stream: MediaStream;
  let fellBack = false;
  try {
    stream = await getCameraStream(deviceId ? { deviceId: { exact: deviceId } } : {});
  } catch (error) {
    if (
      exact ||
      !deviceId ||
      !["OverconstrainedError", "NotFoundError"].includes((error as Error).name)
    )
      throw error;
    stream = await getCameraStream({});
    fellBack = true;
  }
  const track = stream.getVideoTracks()[0];
  if (!track) throw new DOMException("No camera track", "NotFoundError");
  track.contentHint = "motion";
  return { track, fellBack };
}

/**
 * `devices`: the `mediaDevices` of the window the user clicked in. A popup window's click does not
 * activate the opener, so the call window (docs/calls.md「通話の画面」) captures with its own.
 */
export async function acquireScreen(
  devices: MediaDevices = navigator.mediaDevices,
): Promise<MediaStreamTrack> {
  const stream = await devices.getDisplayMedia({
    video: {
      width: { max: SCREEN_CAPTURE.width },
      height: { max: SCREEN_CAPTURE.height },
      frameRate: { ideal: SCREEN_CAPTURE.frameRate, max: SCREEN_CAPTURE.frameRate },
    },
    // System audio would need its own transceiver; screens are shared without sound.
    audio: false,
    // Keep the call's own tab out of the picker (Chrome); others ignore it.
    selfBrowserSurface: "exclude",
  } as DisplayMediaStreamOptions);
  const track = stream.getVideoTracks()[0];
  if (!track) throw new DOMException("No screen track", "NotFoundError");
  track.contentHint = "detail";
  return track;
}

export interface VideoEncoding {
  active: boolean;
  maxBitrate: number;
  maxFramerate: number;
  scaleResolutionDownBy: number;
  /** Absent: `maintain-resolution` for the screen, `balanced` for the camera. */
  degradationPreference?: "maintain-resolution" | "maintain-framerate" | "balanced";
}

/**
 * Applies the encoding to a video sender. Parameters a browser does not support are left as they are
 * (`degradationPreference` works in Chromium only).
 */
export async function applyVideoEncoding(
  sender: RTCRtpSender,
  slot: VideoSlot,
  encoding: VideoEncoding,
): Promise<void> {
  const params = sender.getParameters();
  if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
  const e = params.encodings[0];
  e.active = encoding.active;
  e.maxBitrate = encoding.maxBitrate;
  e.maxFramerate = encoding.maxFramerate;
  e.scaleResolutionDownBy = encoding.scaleResolutionDownBy;
  try {
    (params as RTCRtpSendParameters & { degradationPreference?: string }).degradationPreference =
      encoding.degradationPreference ?? (slot === "screen" ? "maintain-resolution" : "balanced");
  } catch {}
  await sender.setParameters(params);
}
