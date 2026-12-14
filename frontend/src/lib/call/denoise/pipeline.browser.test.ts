import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser/context";

import { adoptMicrophone, denoiseMicrophone, getDenoiseStatus } from "./pipeline";

async function userGesture(run: () => Promise<unknown>) {
  const button = document.createElement("button");
  button.textContent = "Start test audio";
  document.body.append(button);
  try {
    const done = new Promise<void>((resolve, reject) => {
      button.onclick = () => void run().then(() => resolve(), reject);
    });
    await page.getByRole("button", { name: "Start test audio" }).click();
    await done;
  } finally {
    button.remove();
  }
}

it("passes a real microphone-like track through RNNoise and releases it on stop", async () => {
  // マイクの代わりに、発振器の音を MediaStream にする
  const source = new AudioContext();
  await userGesture(() => source.resume());
  const output = source.createMediaStreamDestination();
  const oscillator = source.createOscillator();
  oscillator.connect(output);
  oscillator.start();
  const rawTrack = output.stream.getAudioTracks()[0]!;

  let processed: MediaStream | undefined;
  await userGesture(async () => {
    processed = await denoiseMicrophone(new MediaStream([rawTrack]));
  });
  // 表示は、通話がこのストリームを使うと決めたとき（adoptMicrophone）に切り替わる
  adoptMicrophone(processed!);
  expect(getDenoiseStatus()).toBe("active");
  const track = processed!.getAudioTracks()[0]!;
  expect(track).not.toBe(rawTrack);
  expect(track.readyState).toBe("live");

  // 処理後のトラックから実際に音が出ていることを確かめる
  const probe = new AudioContext();
  await userGesture(() => probe.resume());
  const analyser = probe.createAnalyser();
  probe.createMediaStreamSource(processed!).connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  await expect
    .poll(
      () => {
        analyser.getFloatTimeDomainData(samples);
        return samples.some((v) => v !== 0);
      },
      { timeout: 5_000 },
    )
    .toBe(true);

  // 処理後のトラックを止めると、元のマイクも止まる
  track.stop();
  expect(rawTrack.readyState).toBe("ended");
  // 通話が使っていたマイクを止めたら、表示も戻す
  expect(getDenoiseStatus()).toBe("off");

  oscillator.stop();
  await probe.close();
  await source.close();
});
