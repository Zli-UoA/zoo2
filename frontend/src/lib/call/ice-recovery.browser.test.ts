import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser/context";

import { encodingFor } from "./media-quality";
import {
  candidateForOtherGeneration,
  createIceRestartOffer,
  IceRecovery,
  remoteUfrag,
} from "./ice-recovery";
import { answerAudioOffer, applyAudioAnswer } from "./rtc-audio";
import {
  addVideoTransceivers,
  adoptVideoTransceivers,
  applyVideoEncoding,
  videoMidsOf,
} from "./rtc-video";
import { desiredPause, readVideoPause, VIDEO_PAUSE } from "./video-demand";

/** Audio only flows once the context runs, which needs a user gesture. */
async function startAudio(context: AudioContext) {
  const button = document.createElement("button");
  button.textContent = "Start test audio";
  document.body.append(button);
  try {
    const resumed = new Promise<void>((resolve, reject) => {
      button.onclick = () => void context.resume().then(resolve, reject);
    });
    await page.getByRole("button", { name: "Start test audio" }).click();
    await resumed;
  } finally {
    button.remove();
  }
}

function audioTrack(context: AudioContext) {
  const out = context.createMediaStreamDestination();
  const osc = context.createOscillator();
  osc.connect(out);
  osc.start();
  return { stream: out.stream, track: out.stream.getAudioTracks()[0] };
}

function canvasTrack() {
  const canvas = document.createElement("canvas");
  canvas.width = 320;
  canvas.height = 180;
  const ctx = canvas.getContext("2d")!;
  let n = 0;
  const draw = () => {
    ctx.fillStyle = n++ % 2 ? "#f00" : "#00f";
    ctx.fillRect(0, 0, 320, 180);
  };
  draw();
  const timer = window.setInterval(draw, 50);
  const track = canvas.captureStream(15).getVideoTracks()[0];
  return { track, stop: () => window.clearInterval(timer) };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(check: () => boolean | Promise<boolean>, ms = 10_000) {
  const end = performance.now() + ms;
  while (!(await check())) {
    if (performance.now() > end) throw new Error("timed out");
    await sleep(50);
  }
}

/** One side of the pair, handling signals the way call-context does (JSON round trip included). */
interface Side {
  pc: RTCPeerConnection;
  held: RTCIceCandidateInit[];
}

/**
 * Wires two connections through an in-memory signal bus. Candidates go out at once while descriptions
 * are delayed, as on the real backend where each signal is its own POST: after a restart, the new
 * candidates reach the far side before the description carrying their ufrag.
 */
function wire(offerer: Side, answerer: Side, descriptionDelayMs = 150) {
  const sent: { from: "offerer" | "answerer"; type: string }[] = [];
  const deliverCandidate = (to: Side, c: RTCIceCandidateInit) => {
    if (to.pc.remoteDescription && !candidateForOtherGeneration(to.pc, c))
      void to.pc.addIceCandidate(c).catch(() => {});
    else to.held.push(c);
  };
  offerer.pc.onicecandidate = (e) => {
    if (e.candidate) deliverCandidate(answerer, JSON.parse(JSON.stringify(e.candidate.toJSON())));
  };
  answerer.pc.onicecandidate = (e) => {
    if (e.candidate) deliverCandidate(offerer, JSON.parse(JSON.stringify(e.candidate.toJSON())));
  };
  /** Offerer → answerer; the answer comes back. Resolves when the answer is applied. */
  const offer = async (sdp: string) => {
    sent.push({ from: "offerer", type: "offer" });
    await sleep(descriptionDelayMs);
    const answer = await answerAudioOffer(answerer.pc, sdp, answerer.held);
    sent.push({ from: "answerer", type: "answer" });
    await sleep(descriptionDelayMs);
    if (offerer.pc.signalingState === "have-local-offer")
      await applyAudioAnswer(offerer.pc, answer.sdp!, offerer.held);
  };
  return { sent, offer };
}

async function bytesReceived(pc: RTCPeerConnection, kind: "audio" | "video") {
  let total = 0;
  (await pc.getStats()).forEach((s) => {
    if (s.type === "inbound-rtp" && s.kind === kind) total += s.bytesReceived ?? 0;
  });
  return total;
}

async function framesDecoded(pc: RTCPeerConnection) {
  let total = 0;
  (await pc.getStats()).forEach((s) => {
    if (s.type === "inbound-rtp" && s.kind === "video") total += s.framesDecoded ?? 0;
  });
  return total;
}

it(
  "restarts ICE on the same connection with one offer and no renegotiation from negotiationneeded",
  { timeout: 40_000 },
  async () => {
    const context = new AudioContext();
    const offerer: Side = { pc: new RTCPeerConnection(), held: [] };
    const answerer: Side = { pc: new RTCPeerConnection(), held: [] };
    const camera = canvasTrack();
    const negotiationNeeded: string[] = [];
    let recovery: IceRecovery | null = null;
    try {
      await startAudio(context);
      const a = audioTrack(context);
      const b = audioTrack(context);
      offerer.pc.addTrack(a.track, a.stream);
      answerer.pc.addTrack(b.track, b.stream);
      const video = addVideoTransceivers(offerer.pc);
      await video.camera.sender.replaceTrack(camera.track);
      const bus = wire(offerer, answerer);

      const first = await offerer.pc.createOffer();
      await offerer.pc.setLocalDescription(first);
      const mids = videoMidsOf(video)!;
      // The answerer adopts the transceivers once the offer is set (adoptVideoTransceivers).
      const answered = bus.offer(first.sdp!);
      await until(() => answerer.pc.remoteDescription !== null);
      expect(adoptVideoTransceivers(answerer.pc, mids)).not.toBeNull();
      await answered;
      await until(() => offerer.pc.connectionState === "connected");
      await until(async () => (await bytesReceived(answerer.pc, "video")) > 0);

      // Count renegotiations the browser asks for from here on; the app never answers them with an offer.
      offerer.pc.addEventListener("negotiationneeded", () => negotiationNeeded.push("offerer"));
      answerer.pc.addEventListener("negotiationneeded", () => negotiationNeeded.push("answerer"));
      const ufragBefore = remoteUfrag(answerer.pc);
      const offersBefore = bus.sent.filter((s) => s.type === "offer").length;

      let restarts = 0;
      recovery = new IceRecovery({
        pc: offerer.pc,
        offerer: true,
        restart: async () => {
          restarts++;
          const offer = await createIceRestartOffer(offerer.pc);
          if (!offer?.sdp) return false;
          void bus.offer(offer.sdp);
          return true;
        },
        rebuild: async () => {
          throw new Error("must not rebuild");
        },
        request: async () => {},
      });
      // The answerer asks three times in a row (repeated requests, flapping state): one restart, one offer.
      recovery.requested();
      recovery.requested();
      recovery.requested();
      // Another restart while the first offer is being made or unanswered is refused, not sent.
      expect(await createIceRestartOffer(offerer.pc)).toBeNull();
      await until(() => offerer.pc.signalingState === "have-local-offer");
      expect(await createIceRestartOffer(offerer.pc)).toBeNull();

      await until(
        () => offerer.pc.signalingState === "stable" && remoteUfrag(answerer.pc) !== ufragBefore,
      );
      expect(restarts).toBe(1);
      expect(bus.sent.filter((s) => s.type === "offer").length - offersBefore).toBe(1);

      // Media still flows on the same transceivers after the restart; nothing was renegotiated.
      const audioBefore = await bytesReceived(answerer.pc, "audio");
      const videoBefore = await bytesReceived(answerer.pc, "video");
      await until(async () => (await bytesReceived(answerer.pc, "audio")) > audioBefore);
      await until(async () => (await bytesReceived(answerer.pc, "video")) > videoBefore);
      expect(offerer.pc.connectionState).toBe("connected");
      await sleep(200);
      expect(negotiationNeeded).toEqual([]);
      expect(offerer.pc.signalingState).toBe("stable");
      expect(answerer.pc.signalingState).toBe("stable");
    } finally {
      recovery?.dispose();
      camera.stop();
      camera.track.stop();
      offerer.pc.close();
      answerer.pc.close();
      await context.close();
    }
  },
);

it(
  "round-trips a receiver's pause and resume: the sender stops and restarts that peer's camera",
  { timeout: 40_000 },
  async () => {
    const sender: Side = { pc: new RTCPeerConnection(), held: [] };
    const receiver: Side = { pc: new RTCPeerConnection(), held: [] };
    const camera = canvasTrack();
    try {
      const video = addVideoTransceivers(sender.pc);
      await video.camera.sender.replaceTrack(camera.track);
      const bus = wire(sender, receiver, 0);
      const offer = await sender.pc.createOffer();
      await sender.pc.setLocalDescription(offer);
      const answered = bus.offer(offer.sdp!);
      await until(() => receiver.pc.remoteDescription !== null);
      adoptVideoTransceivers(receiver.pc, videoMidsOf(video)!);
      await answered;
      await until(async () => (await framesDecoded(receiver.pc)) > 0);

      // Receiver: its camera tile scrolled out of view → asks to pause; the signal goes as JSON.
      let seq = 0;
      const ask = (visible: boolean) =>
        JSON.parse(
          JSON.stringify({
            type: VIDEO_PAUSE,
            seq: ++seq,
            ...desiredPause({
              visible: { camera: visible, screen: true },
              documentVisible: true,
              cameraUnhealthy: false,
            }),
          }),
        );
      // Sender: applies the wish to that peer's sender only, dropping older wishes.
      let seen = -Infinity;
      const receive = async (signal: unknown) => {
        const request = readVideoPause(signal);
        if (!request || request.seq <= seen) return;
        seen = request.seq;
        const encoding = encodingFor("camera", "high", 1);
        await applyVideoEncoding(
          video.camera.sender,
          "camera",
          request.pause.camera ? { ...encoding, active: false } : encoding,
        );
      };

      const pause = ask(false);
      const resume = ask(true);
      await receive(pause);
      expect(video.camera.sender.getParameters().encodings[0].active).toBe(false);
      await sleep(500);
      const stopped = await framesDecoded(receiver.pc);
      await sleep(1_000);
      expect(await framesDecoded(receiver.pc)).toBe(stopped);

      await receive(resume);
      // The pause arriving late (after the resume) is dropped.
      await receive(pause);
      expect(video.camera.sender.getParameters().encodings[0].active).toBe(true);
      await until(async () => (await framesDecoded(receiver.pc)) > stopped);
      // Still the same negotiation.
      expect(sender.pc.signalingState).toBe("stable");
    } finally {
      camera.stop();
      camera.track.stop();
      sender.pc.close();
      receiver.pc.close();
    }
  },
);
