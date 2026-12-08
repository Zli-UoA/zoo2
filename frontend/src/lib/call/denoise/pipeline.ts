/**
 * マイクのトラックに AI ノイズ除去（RNNoise）をかける。
 *
 * getUserMedia のトラック → AudioContext → RnnoiseWorkletNode → MediaStreamAudioDestinationNode のトラックを返す。
 * 使えない環境（AudioWorklet 非対応、AudioContext が動かない、48kHz で作れない、読み込み失敗）では、
 * 元のストリームをそのまま返して通話を止めない。
 *
 * ライブラリは読み込んだ時点で AudioWorkletNode を継承するので、非対応の環境（サーバー描画を含む）で
 * 落ちないよう、使うときに読み込む。
 */
import type { RnnoiseWorkletNode } from "@sapphi-red/web-noise-suppressor";

import { rnnoiseAssets } from "./assets";

/** 直近のマイク取得で AI ノイズ除去が効いているか。"off" は設定でオフ。 */
export type DenoiseStatus = "off" | "active" | "unavailable";

let status: DenoiseStatus = "off";
const listeners = new Set<() => void>();

export function getDenoiseStatus(): DenoiseStatus {
  return status;
}

export function setDenoiseStatus(next: DenoiseStatus): void {
  if (status === next) return;
  status = next;
  for (const listener of listeners) listener();
}

export function subscribeDenoiseStatus(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => listeners.delete(onChange);
}

// 取得したストリームごとの状態。表示（getDenoiseStatus）は、通話が実際に使うと決めた時点で
// adoptMicrophone で切り替える（取り直しを破棄・取り消したときに、使用中の状態を上書きしない）。
const streamStatus = new WeakMap<MediaStream, DenoiseStatus>();

export function markDenoiseStatus(stream: MediaStream, next: DenoiseStatus): MediaStream {
  streamStatus.set(stream, next);
  return stream;
}

/** 通話がこのストリームを送ると決めたときに呼び、表示する状態をそのストリームのものにする。 */
export function adoptMicrophone(stream: MediaStream): void {
  setDenoiseStatus(streamStatus.get(stream) ?? "off");
}

// RNNoise は 48kHz 前提
const SAMPLE_RATE = 48_000;
// 自動再生の制限などで resume() が解決しないことがあるので、待つ上限を置く
const RESUME_TIMEOUT_MS = 1_500;
// wasm・worklet の読み込みが止まっても通話を始められるよう、待つ上限を置く（超えたら処理なしで送る）
const LOAD_TIMEOUT_MS = 5_000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("timed out")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

// 処理後のトラックは Web Audio の出力で、label が空になる。通信状況でマイク名を出せるよう、元のマイクの名前を覚える。
const sourceLabels = new WeakMap<MediaStreamTrack, string>();

/** マイクの名前。ノイズ除去をかけたトラックなら、元のマイクの名前を返す。 */
export function microphoneLabel(track: MediaStreamTrack): string {
  return sourceLabels.get(track) ?? track.label;
}

const loadLibrary = () => import("@sapphi-red/web-noise-suppressor");

let wasmBinary: Promise<ArrayBuffer> | null = null;
function loadWasm(): Promise<ArrayBuffer> {
  wasmBinary ??= loadLibrary()
    .then(({ loadRnnoise }) =>
      loadRnnoise({ url: rnnoiseAssets.wasm, simdUrl: rnnoiseAssets.simdWasm }),
    )
    .then((binary) => {
      // loadRnnoise は HTTP の状態を見ないので、404 の HTML などをそのまま返すことがある。
      // worklet の中で失敗すると無音になるので、ここで確かめて失敗にする（キャッシュもしない）。
      if (!WebAssembly.validate(binary)) throw new Error("invalid RNNoise wasm");
      return binary;
    })
    .catch((error: unknown) => {
      // 一時的な失敗で以後ずっと使えなくならないよう、次の取得でやり直す
      wasmBinary = null;
      throw error;
    });
  return wasmBinary;
}

function audioContextClass(): typeof AudioContext | undefined {
  if (typeof window === "undefined") return undefined;
  return (
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  );
}

export function supportsDenoise(): boolean {
  return Boolean(audioContextClass()) && typeof AudioWorkletNode !== "undefined";
}

async function ensureRunning(ctx: AudioContext): Promise<boolean> {
  if (ctx.state === "running") return true;
  await Promise.race([
    ctx.resume().catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, RESUME_TIMEOUT_MS)),
  ]);
  return (ctx.state as AudioContextState) === "running";
}

/**
 * ノイズ除去をかけたストリームを返す。返したトラックの stop() で、元のマイクと AudioContext も止める。
 * 返したトラックの clone() は stop() の後片付けを引き継がないので、複製は元のトラックより先に止める
 * （通話の各経路はそうしている。元を先に止めても複製が無音になるだけで、マイクは解放される）。
 */
export async function denoiseMicrophone(raw: MediaStream): Promise<MediaStream> {
  const rawTrack = raw.getAudioTracks()[0];
  const AudioContextClass = audioContextClass();
  if (!rawTrack || !AudioContextClass || typeof AudioWorkletNode === "undefined") {
    return markDenoiseStatus(raw, "unavailable");
  }
  let ctx: AudioContext | null = null;
  let node: RnnoiseWorkletNode | null = null;
  try {
    ctx = new AudioContextClass({ sampleRate: SAMPLE_RATE });
    if (ctx.sampleRate !== SAMPLE_RATE) throw new Error("unsupported sample rate");
    const loading = loadWasm();
    const [binary] = await withTimeout(
      Promise.all([loading, ctx.audioWorklet.addModule(rnnoiseAssets.worklet)]),
      LOAD_TIMEOUT_MS,
    ).catch((error: unknown) => {
      // 止まったままの読み込みを次の取得で待ち直さないよう、捨てて取り直させる
      if (wasmBinary === loading) wasmBinary = null;
      throw error;
    });
    // 動いていない AudioContext からは無音しか出ないので、そのときは処理なしで送る
    if (!(await ensureRunning(ctx))) throw new Error("AudioContext is not running");
    // マイクと AudioContext のサンプルレートが違うと例外になるブラウザがある（そのときも処理なしで送る）
    const source = ctx.createMediaStreamSource(raw);
    const library = await withTimeout(loadLibrary(), LOAD_TIMEOUT_MS);
    node = new library.RnnoiseWorkletNode(ctx, { maxChannels: 1, wasmBinary: binary });
    const destination = ctx.createMediaStreamDestination();
    source.connect(node);
    node.connect(destination);
    const track = destination.stream.getAudioTracks()[0];
    if (!track) throw new Error("no processed track");

    const context = ctx;
    const worklet = node;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      try {
        source.disconnect();
        worklet.disconnect();
        worklet.destroy();
      } catch {}
      rawTrack.stop();
      void context.close().catch(() => {});
    };
    const stop = track.stop.bind(track);
    track.stop = () => {
      stop();
      release();
    };
    // 送信側の都合で途中で止まったとき（端末の取り外しなど）に、マイクを握ったままにしない
    rawTrack.addEventListener("ended", () => track.stop(), { once: true });
    sourceLabels.set(track, rawTrack.label);
    return markDenoiseStatus(new MediaStream([track]), "active");
  } catch {
    try {
      node?.destroy();
    } catch {}
    void ctx?.close().catch(() => {});
    return markDenoiseStatus(raw, "unavailable");
  }
}
