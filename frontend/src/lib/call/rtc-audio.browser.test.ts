import { expect, it } from "vite-plus/test";

import { audioBitrateFor, encodingFor, REDUCED_AUDIO_BITRATE } from "./media-quality";
import { applyAudioEncoding } from "./rtc-audio";
import { addVideoTransceivers, applyVideoEncoding } from "./rtc-video";

function audioTrack(context: AudioContext) {
  const out = context.createMediaStreamDestination();
  const osc = context.createOscillator();
  osc.connect(out);
  osc.start();
  return { stream: out.stream, track: out.stream.getAudioTracks()[0] };
}

/** The Opus fmtp parameters of an SDP, as a map. */
function opusFmtp(sdp: string): Map<string, string> {
  const pt = /a=rtpmap:(\d+) opus\/48000/i.exec(sdp)?.[1];
  const line = pt ? new RegExp(`a=fmtp:${pt} ([^\\r\\n]*)`).exec(sdp)?.[1] : undefined;
  return new Map(
    (line ?? "").split(";").map((kv) => {
      const [k, v = ""] = kv.trim().split("=");
      return [k, v] as [string, string];
    }),
  );
}

async function negotiate(a: RTCPeerConnection, b: RTCPeerConnection) {
  const offer = await a.createOffer();
  await a.setLocalDescription(offer);
  await b.setRemoteDescription(offer);
  const answer = await b.createAnswer();
  await b.setLocalDescription(answer);
  await a.setRemoteDescription(answer);
  return { offer: offer.sdp ?? "", answer: answer.sdp ?? "" };
}

it("negotiates Opus with in-band FEC on both sides by default (docs/calls.md「音声の保護」)", async () => {
  const context = new AudioContext();
  const a = new RTCPeerConnection();
  const b = new RTCPeerConnection();
  try {
    const { stream, track } = audioTrack(context);
    a.addTrack(track, stream);
    b.addTrack(audioTrack(context).track, stream);
    const { offer, answer } = await negotiate(a, b);
    for (const sdp of [offer, answer]) {
      const fmtp = opusFmtp(sdp);
      // FEC is on without SDP munging; DTX and a bitrate cap are not set by default
      expect(fmtp.get("useinbandfec")).toBe("1");
      expect(fmtp.has("usedtx")).toBe(false);
      expect(fmtp.has("maxaveragebitrate")).toBe(false);
    }
  } finally {
    a.close();
    b.close();
    await context.close();
  }
});

it("sends audio at high priority and caps Opus only while the audio is guarded", async () => {
  const context = new AudioContext();
  const a = new RTCPeerConnection();
  const b = new RTCPeerConnection();
  try {
    const { stream, track } = audioTrack(context);
    const sender = a.addTrack(track, stream);
    // Before negotiation too, so the first packets already go out at this priority
    expect(await applyAudioEncoding(sender, null)).toBe(true);
    const video = addVideoTransceivers(a);
    await negotiate(a, b);

    expect(await applyAudioEncoding(sender, audioBitrateFor("audio"))).toBe(true);
    let e = sender.getParameters().encodings[0];
    expect(e.priority).toBe("high");
    expect(e.networkPriority).toBe("high");
    expect(e.maxBitrate).toBe(REDUCED_AUDIO_BITRATE);

    expect(await applyAudioEncoding(sender, audioBitrateFor("high"))).toBe(true);
    e = sender.getParameters().encodings[0];
    expect(e.priority).toBe("high");
    expect(e.maxBitrate).toBeUndefined();

    // Video stays at the default (lower) priority, and is stopped while the audio is guarded
    const canvas = document.createElement("canvas");
    canvas.getContext("2d")!.fillRect(0, 0, 10, 10);
    const cam = canvas.captureStream(5).getVideoTracks()[0];
    await video.camera.sender.replaceTrack(cam);
    await applyVideoEncoding(video.camera.sender, "camera", encodingFor("camera", "audio", 1));
    const v = video.camera.sender.getParameters().encodings[0];
    expect(v.priority ?? "low").toBe("low");
    expect(v.active).toBe(false);
    cam.stop();
  } finally {
    a.close();
    b.close();
    await context.close();
  }
});
