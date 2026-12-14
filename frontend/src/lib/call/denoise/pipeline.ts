/**
 * マイクのトラックに AI ノイズ除去（軽量の RNNoise、高品質の DeepFilterNet3）をかける。
 *
 * getUserMedia のトラック → AudioContext → 処理の AudioWorkletNode → MediaStreamAudioDestinationNode のトラックを返す。
 * 使えない環境（AudioWorklet 非対応、AudioContext が動かない、48kHz で作れない、読み込み失敗）では、
 * 元のストリームをそのまま返して通話を止めない。
 *
 * 高品質は、取得に時間がかかる・読み込めない・端末に重すぎるときに軽量で代わりをする。切り替えは送話用の
 * AudioContext の中でつなぎ替えるだけで、送っているトラックは変えない。高品質は別の AudioContext で処理し、
 * その出力を送話用の AudioContext に取り込む（モデルの初期化で送話用の音声スレッドを止めないため）。
 *
 * ライブラリは読み込んだ時点で AudioWorkletNode を継承するので、非対応の環境（サーバー描画を含む）で
 * 落ちないよう、使うときに読み込む。
 */
import type { RnnoiseWorkletNode } from "@sapphi-red/web-noise-suppressor";

import type { CallDenoiseMode } from "../call-audio-processing";
import { deepFilterBase, rnnoiseAssets } from "./assets";
import {
  type DeepFilterAssets,
  createDeepFilterNode,
  loadDeepFilterAssets,
  stopDeepFilterNode,
} from "./deepfilter";

/**
 * 使っているマイクで AI ノイズ除去が効いているか。"off" は設定でオフ。
 * 高品質を選んだのに軽量で代わりをしているときは、その理由を表す:
 * "loading" は取得中（終われば高品質に切り替わる）、"fallback" は読み込めなかった、"overloaded" は端末に重すぎた。
 */
export type DenoiseStatus =
  | "off"
  | "active"
  | "unavailable"
  | "loading"
  | "fallback"
  | "overloaded";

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
let adopted: MediaStream | null = null;

export function markDenoiseStatus(stream: MediaStream, next: DenoiseStatus): MediaStream {
  streamStatus.set(stream, next);
  // 通話中に高品質へ切り替わった・軽量に戻ったときは、使っているストリームなら表示も変える
  if (stream === adopted) setDenoiseStatus(next);
  return stream;
}

/** 通話がこのストリームを送ると決めたときに呼び、表示する状態をそのストリームのものにする。 */
export function adoptMicrophone(stream: MediaStream): void {
  adopted = stream;
  setDenoiseStatus(streamStatus.get(stream) ?? "off");
}

// RNNoise は 48kHz 前提
const SAMPLE_RATE = 48_000;
// 自動再生の制限などで resume() が解決しないことがあるので、待つ上限を置く
const RESUME_TIMEOUT_MS = 1_500;
// wasm・worklet の読み込みが止まっても通話を始められるよう、待つ上限を置く（超えたら処理なしで送る）
const LOAD_TIMEOUT_MS = 5_000;

class TimeoutError extends Error {}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new TimeoutError("timed out")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

// 一度重すぎると分かった端末では、このページの間は高品質を試さない（試すたびに音が乱れるため）
let deepFilterOverloaded = false;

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

interface Engine {
  /** マイクをつなぐ先。null なら別の AudioContext で処理していて、マイクを受け取らない。 */
  input: AudioNode | null;
  /** 送るトラック（destination）へつなぐノード。 */
  node: AudioNode;
  destroy: () => void;
}

/** 処理なしでそのまま通す。高品質が止まり、軽量も作れないときに使う。 */
function createBypass(ctx: AudioContext): Engine {
  const node = ctx.createGain();
  return { input: node, node, destroy: () => node.disconnect() };
}

async function createRnnoise(ctx: AudioContext): Promise<Engine> {
  const loading = loadWasm();
  const [binary] = await withTimeout(
    Promise.all([loading, ctx.audioWorklet.addModule(rnnoiseAssets.worklet)]),
    LOAD_TIMEOUT_MS,
  ).catch((error: unknown) => {
    // 止まったままの読み込みを次の取得で待ち直さないよう、捨てて取り直させる
    if (wasmBinary === loading) wasmBinary = null;
    throw error;
  });
  const library = await withTimeout(loadLibrary(), LOAD_TIMEOUT_MS);
  const node: RnnoiseWorkletNode = new library.RnnoiseWorkletNode(ctx, {
    maxChannels: 1,
    wasmBinary: binary,
  });
  return {
    input: node,
    node,
    destroy: () => {
      try {
        node.disconnect();
        node.destroy();
      } catch {}
    },
  };
}

/**
 * 高品質。モデルの初期化（約 0.5 秒、遅い端末ではそれ以上）は worklet の音声スレッドを止めるので、
 * 送話用の AudioContext では作らず、別の AudioContext で作って処理し、その出力を送話用の AudioContext へ渡す。
 * 初期化に時間がかかっても、送話用の AudioContext では軽量で送話を始められ、初期化のあいだも軽量が処理を続ける。
 */
async function createDeepFilterBeside(
  ctx: AudioContext,
  raw: MediaStream,
  assets: Promise<DeepFilterAssets>,
  events: { onOverload: () => void; onError: () => void },
  cancelled: () => boolean,
): Promise<Engine> {
  const AudioContextClass = audioContextClass();
  if (!AudioContextClass) throw new Error("AudioContext is not available");
  // 配信物の取得はページで共有するので止めないが、この通話用の AudioContext は取得を終えるまで作らない
  const loaded = await assets;
  const check = () => {
    if (cancelled()) throw new Error("DeepFilter creation cancelled");
  };
  check();
  const own = new AudioContextClass({ sampleRate: SAMPLE_RATE });
  let node: AudioWorkletNode | null = null;
  try {
    if (own.sampleRate !== SAMPLE_RATE) throw new Error("unsupported sample rate");
    node = await createDeepFilterNode(own, loaded, events, cancelled);
    check();
    if (!(await ensureRunning(own))) throw new Error("AudioContext is not running");
    check();
    const input = own.createMediaStreamSource(raw);
    const output = own.createMediaStreamDestination();
    input.connect(node);
    node.connect(output);
    const bridge = ctx.createMediaStreamSource(output.stream);
    const worklet = node;
    return {
      input: null,
      node: bridge,
      destroy: () => {
        try {
          bridge.disconnect();
          input.disconnect();
        } catch {}
        stopDeepFilterNode(worklet);
        void own.close().catch(() => {});
      },
    };
  } catch (error) {
    if (node) stopDeepFilterNode(node);
    void own.close().catch(() => {});
    throw error;
  }
}

/**
 * ノイズ除去をかけたストリームを返す。返したトラックの stop() で、元のマイクと AudioContext も止める。
 * 返したトラックの clone() は stop() の後片付けを引き継がないので、複製は元のトラックより先に止める
 * （通話の各経路はそうしている。元を先に止めても複製が無音になるだけで、マイクは解放される）。
 */
export async function denoiseMicrophone(
  raw: MediaStream,
  mode: Exclude<CallDenoiseMode, "off"> = "rnnoise",
): Promise<MediaStream> {
  const rawTrack = raw.getAudioTracks()[0];
  const AudioContextClass = audioContextClass();
  if (!rawTrack || !AudioContextClass || typeof AudioWorkletNode === "undefined") {
    return markDenoiseStatus(raw, "unavailable");
  }
  let ctx: AudioContext | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let destination: MediaStreamAudioDestinationNode | null = null;
  let current: Engine | null = null;
  let output: MediaStream | null = null;
  let status: DenoiseStatus = "active";
  let released = false;

  const setStatus = (next: DenoiseStatus) => {
    status = next;
    if (output) markDenoiseStatus(output, next);
  };
  // 処理のノードをつなぎ替える。送っているトラック（destination）は変えない
  const use = (engine: Engine) => {
    if (released) {
      engine.destroy();
      return;
    }
    const previous = current;
    current = engine;
    if (source && destination) {
      source.disconnect();
      if (engine.input) source.connect(engine.input);
      engine.node.connect(destination);
    }
    previous?.destroy();
  };
  const fallBack = (reason: "fallback" | "overloaded") => {
    if (released || !ctx) return;
    const context = ctx;
    void createRnnoise(context).then(
      (engine) => {
        use(engine);
        setStatus(reason);
      },
      () => {
        // 高品質が止まったときは無音が出ている。重すぎるときも、worklet は過負荷を一度しか知らせないので、
        // 高品質のままだと通話の終わりまで音切れが続く。どちらも高品質を止め、処理なしでマイクをそのまま送る
        if (released) return;
        use(createBypass(context));
        setStatus("unavailable");
      },
    );
  };
  const deepFilterEvents = {
    onOverload: () => {
      deepFilterOverloaded = true;
      fallBack("overloaded");
    },
    onError: () => fallBack("fallback"),
  };

  try {
    ctx = new AudioContextClass({ sampleRate: SAMPLE_RATE });
    if (ctx.sampleRate !== SAMPLE_RATE) throw new Error("unsupported sample rate");
    const context = ctx;
    if (mode === "deepfilter" && deepFilterOverloaded) {
      current = await createRnnoise(context);
      status = "overloaded";
    } else if (mode === "deepfilter") {
      // 取得済みなら高品質で始める。取得や初期化（ready まで）に時間がかかるときは、軽量で始めて、
      // 高品質ができしだい切り替える。高品質は別の AudioContext で作るので、軽量の準備と送話を止めない
      const deepFilter = createDeepFilterBeside(
        context,
        raw,
        loadDeepFilterAssets(deepFilterBase),
        deepFilterEvents,
        // 通話が終わった・マイクを返せずに終わったら、準備中の高品質を作り終えずに片付ける
        () => released,
      );
      try {
        current = await withTimeout(deepFilter, LOAD_TIMEOUT_MS);
      } catch (error) {
        const timedOut = error instanceof TimeoutError;
        try {
          current = await createRnnoise(context);
          status = timedOut ? "loading" : "fallback";
        } catch (rnnoiseError) {
          // 高品質も失敗していれば、処理なしでマイクをそのまま送る（下の catch）
          if (!timedOut) throw rnnoiseError;
          // 高品質がまだ準備中なら、処理なしで送り始め、できしだい同じトラックにつなぎ替える
          current = createBypass(context);
          status = "unavailable";
        }
        if (timedOut) {
          const waiting = status;
          // 通話が終わっていたら use() が止める
          deepFilter.then(
            (engine) => {
              use(engine);
              if (!released) setStatus("active");
            },
            () => {
              if (!released && waiting === "loading") setStatus("fallback");
            },
          );
        }
      }
    } else {
      current = await createRnnoise(context);
    }
    // 動いていない AudioContext からは無音しか出ないので、そのときは処理なしで送る
    if (!(await ensureRunning(context))) throw new Error("AudioContext is not running");
    // マイクと AudioContext のサンプルレートが違うと例外になるブラウザがある（そのときも処理なしで送る）
    source = context.createMediaStreamSource(raw);
    destination = context.createMediaStreamDestination();
    if (current.input) source.connect(current.input);
    current.node.connect(destination);
    const track = destination.stream.getAudioTracks()[0];
    if (!track) throw new Error("no processed track");

    const input = source;
    const release = () => {
      if (released) return;
      released = true;
      try {
        input.disconnect();
      } catch {}
      current?.destroy();
      rawTrack.stop();
      void context.close().catch(() => {});
      // 通話が使っていたマイクなら、表示も戻す（準備中のまま止めると、後の状態の更新は届かない）
      if (output && adopted === output) {
        adopted = null;
        setDenoiseStatus("off");
      }
    };
    const stop = track.stop.bind(track);
    track.stop = () => {
      stop();
      release();
    };
    // 送信側の都合で途中で止まったとき（端末の取り外しなど）に、マイクを握ったままにしない
    rawTrack.addEventListener("ended", () => track.stop(), { once: true });
    sourceLabels.set(track, rawTrack.label);
    output = new MediaStream([track]);
    return markDenoiseStatus(output, status);
  } catch {
    released = true;
    current?.destroy();
    void ctx?.close().catch(() => {});
    return markDenoiseStatus(raw, "unavailable");
  }
}
