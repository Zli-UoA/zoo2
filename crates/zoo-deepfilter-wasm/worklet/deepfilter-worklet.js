// 通話の AI ノイズ除去（高品質、DeepFilterNet3）の AudioWorklet。
// frontend/src/lib/call/denoise/deepfilter.ts が、コンパイル済みの wasm とモデルを渡して作る。
//
// AudioWorklet は 128 サンプルずつ、DeepFilterNet は 480 サンプル（10ms）ずつ処理するので、
// 入力をためて 480 ごとに処理し、出力は 1 フレーム分遅らせて 128 ずつ返す。
//
// 主スレッドへの通知:
//   { type: "ready" }     … 初期化できた
//   { type: "error" }     … 初期化・処理に失敗した（以後は入力をそのまま返す）
//   { type: "overload" }  … 処理が実時間に間に合いそうにない（主スレッドが軽量に切り替える）
// 主スレッドからの指示:
//   { type: "stop" }      … 切り替えで使わなくなった。wasm を解放し、処理を終える
import "./text-decoder.js";
import { initSync, DeepFilter } from "./zoo_deepfilter_wasm.js";

// 1 秒ごとに、処理にかかった時間の割合を見る。この割合を超える秒が続いたら重すぎると判断する
const OVERLOAD_RATIO = 0.7;
const OVERLOAD_SECONDS = 3;

class DeepFilterProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.filter = null;
    this.stopped = false;
    this.port.onmessage = (event) => {
      if (!event.data || event.data.type !== "stop") return;
      this.stopped = true;
      if (this.filter) this.filter.free();
      this.filter = null;
    };
    try {
      const { module, model } = options.processorOptions;
      initSync({ module });
      this.filter = new DeepFilter(new Uint8Array(model), 100);
    } catch (error) {
      this.fail(error);
      return;
    }
    this.hop = this.filter.frameLength;
    this.input = new Float32Array(this.hop);
    this.inputLength = 0;
    this.frame = new Float32Array(this.hop);
    // 出力のリングバッファ。最初の 1 フレーム分は無音で埋め、128 ずつの出力が途切れないようにする
    this.output = new Float32Array(this.hop * 2);
    this.outputRead = 0;
    this.outputLength = this.hop;
    this.windowStart = Date.now();
    this.busy = 0;
    this.slowSeconds = 0;
    this.overloaded = false;
    this.port.postMessage({ type: "ready" });
  }

  fail(error) {
    if (this.failed) return;
    this.failed = true;
    this.filter = null;
    this.port.postMessage({ type: "error", message: String(error && error.message ? error.message : error) });
  }

  measure(now) {
    const elapsed = now - this.windowStart;
    if (elapsed < 1000) return;
    this.slowSeconds = this.busy / elapsed > OVERLOAD_RATIO ? this.slowSeconds + 1 : 0;
    if (this.slowSeconds >= OVERLOAD_SECONDS && !this.overloaded) {
      this.overloaded = true;
      this.port.postMessage({ type: "overload" });
    }
    this.windowStart = now;
    this.busy = 0;
  }

  process(inputs, outputs) {
    const input = inputs[0] && inputs[0][0];
    const output = outputs[0][0];
    if (this.stopped) return false;
    if (!this.filter) {
      if (input) output.set(input);
      return true;
    }
    for (let i = 0; i < output.length; i++) {
      this.input[this.inputLength++] = input ? input[i] : 0;
      if (this.inputLength < this.hop) continue;
      this.inputLength = 0;
      const started = Date.now();
      try {
        this.filter.process(this.input, this.frame);
      } catch (error) {
        this.fail(error);
        if (input) output.set(input);
        return true;
      }
      const now = Date.now();
      this.busy += now - started;
      this.measure(now);
      const size = this.output.length;
      const write = (this.outputRead + this.outputLength) % size;
      for (let j = 0; j < this.hop; j++) this.output[(write + j) % size] = this.frame[j];
      this.outputLength += this.hop;
    }
    for (let i = 0; i < output.length; i++) {
      if (this.outputLength === 0) {
        output[i] = 0;
        continue;
      }
      output[i] = this.output[this.outputRead];
      this.outputRead = (this.outputRead + 1) % this.output.length;
      this.outputLength--;
    }
    return true;
  }
}

registerProcessor("zoo-deepfilter", DeepFilterProcessor);
