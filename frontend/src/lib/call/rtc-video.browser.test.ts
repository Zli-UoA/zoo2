import { expect, it } from "vite-plus/test";

import { defaultVideoSettings, screenConstraints, screenEncoding } from "./video-settings";
import { encodingFor } from "./media-quality";
import {
  addVideoTransceivers,
  adoptVideoTransceivers,
  applyVideoEncoding,
  MAX_SIGNAL_BYTES,
  packSdp,
  sdpOfSignal,
  signalBytes,
  probeMeshVideo,
  supportsMeshVideo,
  unpackSdp,
  videoMidsOf,
} from "./rtc-video";

function audioTrack(context: AudioContext) {
  const out = context.createMediaStreamDestination();
  const osc = context.createOscillator();
  osc.connect(out);
  osc.start();
  return { stream: out.stream, track: out.stream.getAudioTracks()[0] };
}

function canvasTrack() {
  const canvas = document.createElement("canvas");
  canvas.width = 640;
  canvas.height = 360;
  const ctx = canvas.getContext("2d")!;
  const draw = () => ctx.fillRect(0, 0, 640, 360);
  draw();
  const timer = window.setInterval(draw, 50);
  const track = canvas.captureStream(15).getVideoTracks()[0];
  return { track, stop: () => window.clearInterval(timer) };
}

/** Trickles candidates both ways, holding them until the far side has a remote description. */
function connect(a: RTCPeerConnection, b: RTCPeerConnection) {
  const pending = new Map<RTCPeerConnection, RTCIceCandidate[]>([
    [a, []],
    [b, []],
  ]);
  const deliver = (to: RTCPeerConnection, c: RTCIceCandidate) => {
    if (to.remoteDescription) void to.addIceCandidate(c);
    else pending.get(to)!.push(c);
  };
  a.onicecandidate = (e) => e.candidate && deliver(b, e.candidate);
  b.onicecandidate = (e) => e.candidate && deliver(a, e.candidate);
  return async () => {
    for (const [pc, list] of pending) for (const c of list.splice(0)) await pc.addIceCandidate(c);
  };
}

it("this browser can carry mesh video, compression included", async () => {
  expect(supportsMeshVideo()).toBe(true);
  expect(await probeMeshVideo()).toBe(true);
});

it("round-trips a packed SDP and reads either form of a signal", async () => {
  const sdp = "v=0\r\n".repeat(200);
  const packed = await packSdp(sdp);
  expect(packed.length).toBeLessThan(sdp.length);
  expect(await unpackSdp(packed)).toBe(sdp);
  expect(await sdpOfSignal({ z: packed })).toBe(sdp);
  expect(await sdpOfSignal({ sdp: "plain" })).toBe("plain");
  expect(await sdpOfSignal({ z: "not base64!" })).toBeNull();
});

it(
  "negotiates audio plus two video slots once, fits the signal limit, and toggles video without renegotiation",
  { timeout: 30_000 },
  async () => {
    const context = new AudioContext();
    const offerer = new RTCPeerConnection();
    const answerer = new RTCPeerConnection();
    const renegotiations: string[] = [];
    const camera = canvasTrack();
    try {
      const flush = connect(offerer, answerer);
      const a = audioTrack(context);
      const b = audioTrack(context);
      offerer.addTrack(a.track, a.stream);
      answerer.addTrack(b.track, b.stream);

      // Offerer: audio + camera + screen, VP8 only, compressed.
      const video = addVideoTransceivers(offerer);
      const offer = await offerer.createOffer();
      await offerer.setLocalDescription(offer);
      const mids = videoMidsOf(video);
      expect(mids).not.toBeNull();
      const offerSignal = { type: "offer", z: await packSdp(offer.sdp!), mids };
      // Leave room for signal_id, as call-context does.
      expect(signalBytes({ ...offerSignal, signal_id: crypto.randomUUID() })).toBeLessThanOrEqual(
        MAX_SIGNAL_BYTES,
      );
      expect(offer.sdp!.match(/^m=video/gm)).toHaveLength(2);
      expect(offer.sdp).not.toMatch(/H264|VP9|AV1/i);

      // Answerer: picks the transceivers the offer created by mid and sends on them too.
      await answerer.setRemoteDescription({ type: "offer", sdp: await unpackSdp(offerSignal.z) });
      const answerVideo = adoptVideoTransceivers(answerer, mids!);
      expect(answerVideo).not.toBeNull();
      const answer = await answerer.createAnswer();
      await answerer.setLocalDescription(answer);
      // The answer goes out compressed, as call-context sends it, with its signal_id.
      const answerSignal = {
        type: "answer",
        z: await packSdp(answer.sdp!),
        signal_id: crypto.randomUUID(),
      };
      expect(signalBytes(answerSignal)).toBeLessThanOrEqual(MAX_SIGNAL_BYTES);
      const answerSdp = await sdpOfSignal(answerSignal);
      expect(answerSdp).toBe(answer.sdp);
      await offerer.setRemoteDescription({ type: "answer", sdp: answerSdp! });
      await flush();

      offerer.onnegotiationneeded = () => renegotiations.push("offerer");
      answerer.onnegotiationneeded = () => renegotiations.push("answerer");

      // Turning the camera on is a replaceTrack only.
      await video.camera.sender.replaceTrack(camera.track);
      await applyVideoEncoding(video.camera.sender, "camera", encodingFor("camera", "medium", 1));
      const params = video.camera.sender.getParameters();
      expect(params.encodings[0].maxBitrate).toBe(200_000);
      expect(params.encodings[0].scaleResolutionDownBy).toBe(2);

      // The answerer receives on the same slot the offer named; nothing is renegotiated to get it.
      const remote = answerVideo!.camera.receiver.track;
      expect(remote.kind).toBe("video");
      expect(answerVideo!.camera.mid).toBe(mids!.camera);

      // Pausing the camera (a severe link) is a parameter change, not a renegotiation.
      await applyVideoEncoding(video.camera.sender, "camera", encodingFor("camera", "paused", 1));
      expect(video.camera.sender.getParameters().encodings[0].active).toBe(false);
      await video.camera.sender.replaceTrack(null);

      // Use one live canvas track in place of an OS picker. The sender can return to auto in place.
      const share = video.screen.sender;
      await share.replaceTrack(camera.track);
      const base = encodingFor("screen", "high", 1);
      for (const fps of [30, 5, 0]) {
        const settings = { ...defaultVideoSettings, height: fps ? 720 : 0, fps };
        await camera.track.applyConstraints(screenConstraints(settings));
        await applyVideoEncoding(share, "screen", screenEncoding(base, settings, false));
        const current = share.getParameters().encodings[0];
        expect(current.maxFramerate).toBe(fps || base.maxFramerate);
        expect(current.maxBitrate).toBe(fps === 30 ? 3_000_000 : base.maxBitrate);
        expect(share.track).toBe(camera.track);
      }
      await share.replaceTrack(null);
      await new Promise((r) => setTimeout(r, 100));
      expect(renegotiations).toEqual([]);
    } finally {
      camera.stop();
      camera.track.stop();
      offerer.close();
      answerer.close();
      await context.close();
    }
  },
);
