/**
 * 通話の AI ノイズ除去（高品質、DeepFilterNet3）の配信物を取得し、AudioWorkletNode を作る。
 *
 * 配信物は crates/zoo-deepfilter-wasm/build.sh が作る（`manifest.json` と `<版>/` の下のファイル）。
 * wasm とモデルで約 20MB（wasm は配信時に圧縮されて約 10MB）あるので、アプリの JS には含めず、
 * 選んだ人だけが取得する。取得したものはハッシュを照合して Cache API に置き、次からは取り直さない。
 */

export interface DeepFilterManifestFile {
  name: string;
  sha256: string;
  size: number;
}

export interface DeepFilterManifest {
  version: string;
  files: DeepFilterManifestFile[];
}

export interface DeepFilterAssets {
  workletUrl: string;
  module: WebAssembly.Module;
  model: ArrayBuffer;
}

export interface DeepFilterEvents {
  /** 処理が実時間に間に合いそうにない（呼び出し側が軽量に切り替える）。 */
  onOverload: () => void;
  /** 処理に失敗した（worklet は入力をそのまま返している）。 */
  onError: () => void;
}

export const DEEPFILTER_WASM = "zoo_deepfilter_wasm_bg.wasm";
export const DEEPFILTER_MODEL = "model.bin";
export const DEEPFILTER_WORKLET = "deepfilter-worklet.js";
const PROCESSOR_NAME = "zoo-deepfilter";
const CACHE_NAME = "zoo-denoise-deepfilter";
// モデルの読み込み（worklet 内）は手元の PC で約 0.5 秒。遅い端末でも待ちすぎないよう上限を置く
const INIT_TIMEOUT_MS = 10_000;
// 取得の無通信時間の上限。応答が途中で止まったら取得をやめ、次に高品質を選んだときに取り直せるようにする
const IDLE_TIMEOUT_MS = 20_000;
// manifest はファイル 4 つほどの一覧。壊れた応答を読み続けないよう上限を置く
const MAX_MANIFEST_BYTES = 64 * 1024;
// 配信物の合計の上限（今は約 10MB）。配信設定の誤りで巨大な大きさが書かれていても、その分のメモリを確保しない（Android と同じ値）
export const MAX_DEEPFILTER_BYTES = 64 * 1024 * 1024;

const VERSION = /^[0-9a-f]{16}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const FILE_NAME = /^[A-Za-z0-9._-]+$/;

/** manifest.json を検証する。版とファイル名はパスに使うので、決まった形だけを受け付ける。 */
export function parseDeepFilterManifest(value: unknown): DeepFilterManifest {
  if (!value || typeof value !== "object") throw new Error("invalid manifest");
  const { version, files } = value as Record<string, unknown>;
  if (typeof version !== "string" || !VERSION.test(version)) throw new Error("invalid version");
  if (!Array.isArray(files)) throw new Error("invalid files");
  const parsed = files.map((file: unknown): DeepFilterManifestFile => {
    const { name, sha256, size } = (file ?? {}) as Record<string, unknown>;
    if (
      typeof name !== "string" ||
      !FILE_NAME.test(name) ||
      name.startsWith(".") ||
      typeof sha256 !== "string" ||
      !SHA256.test(sha256) ||
      typeof size !== "number" ||
      !Number.isSafeInteger(size) ||
      size <= 0
    )
      throw new Error("invalid file");
    return { name, sha256, size };
  });
  let total = 0;
  for (const file of parsed) {
    if (file.size > MAX_DEEPFILTER_BYTES - total) throw new Error("files are too large");
    total += file.size;
  }
  for (const required of [DEEPFILTER_WASM, DEEPFILTER_MODEL, DEEPFILTER_WORKLET]) {
    if (!parsed.some((file) => file.name === required)) throw new Error(`missing ${required}`);
  }
  return { version, files: parsed };
}

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** 大きさとハッシュを照合する。ハッシュを計算できない環境（安全でない文脈）では大きさだけを見る。 */
export async function verifyDeepFilterFile(
  buffer: ArrayBuffer,
  file: DeepFilterManifestFile,
): Promise<boolean> {
  if (buffer.byteLength !== file.size) return false;
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return true;
  return toHex(await subtle.digest("SHA-256", buffer)) === file.sha256;
}

async function openCache(): Promise<Cache | null> {
  try {
    return typeof caches === "undefined" ? null : await caches.open(CACHE_NAME);
  } catch {
    return null;
  }
}

/** 一定時間データが届かなければ取得を中断する見張り。データが届くたびに touch() で延ばす。 */
interface IdleWatch {
  signal: AbortSignal;
  touch: () => void;
  stop: () => void;
  abort: () => void;
}

function idleWatch(ms: number): IdleWatch {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const touch = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new Error("DeepFilter download stalled")), ms);
  };
  touch();
  const stop = () => clearTimeout(timer);
  return {
    signal: controller.signal,
    touch,
    stop,
    abort: () => {
      stop();
      if (!controller.signal.aborted) controller.abort(new Error("DeepFilter download failed"));
    },
  };
}

/** 本文を読む。届くたびに見張りを延ばし、`size`（manifest にある大きさ、または上限）を超えたら失敗する。 */
async function readBody(response: Response, size: number, watch: IdleWatch): Promise<ArrayBuffer> {
  if (!response.body) {
    const buffer = await response.arrayBuffer();
    watch.touch();
    return buffer;
  }
  const buffer = new Uint8Array(size);
  let length = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    watch.touch();
    if (length + value.byteLength > size) {
      void reader.cancel().catch(() => {});
      throw new Error("DeepFilter file is too large");
    }
    buffer.set(value, length);
    length += value.byteLength;
  }
  return buffer.buffer.slice(0, length);
}

async function fetchVerified(
  cache: Cache | null,
  url: string,
  file: DeepFilterManifestFile,
  watch: IdleWatch,
): Promise<ArrayBuffer> {
  try {
    const hit = await cache?.match(url);
    if (hit) {
      const buffer = await hit.arrayBuffer();
      if (await verifyDeepFilterFile(buffer, file)) return buffer;
      await cache?.delete(url);
    }
  } catch {}
  const response = await fetch(url, { signal: watch.signal });
  watch.touch();
  if (!response.ok) throw new Error(`failed to fetch ${file.name}: ${response.status}`);
  const buffer = await readBody(response, file.size, watch);
  if (!(await verifyDeepFilterFile(buffer, file))) throw new Error(`${file.name} does not match`);
  try {
    await cache?.put(url, new Response(buffer.slice(0)));
  } catch {
    // 容量不足などで置けなくても、今回の通話には使える
  }
  return buffer;
}

/** 今の版のファイル以外をキャッシュから消す（古い版を持ち続けない）。 */
async function pruneCache(cache: Cache | null, keep: Set<string>): Promise<void> {
  if (!cache) return;
  try {
    for (const request of await cache.keys()) {
      if (!keep.has(request.url)) await cache.delete(request);
    }
  } catch {}
}

let loading: {
  base: string;
  promise: Promise<DeepFilterAssets>;
  assets?: DeepFilterAssets;
} | null = null;

/**
 * 取得済みの配信物を、次の取得で使わないようにする。worklet を読めなかったとき（配信元が新しい版に
 * 入れ替わり、古い版の URL がもう無いなど）に呼び、次の試行で manifest から取り直させる。
 */
export function forgetDeepFilterAssets(assets: DeepFilterAssets): void {
  if (loading?.assets === assets) loading = null;
}

/**
 * 配信物を取得する。`base` は manifest.json を置いたディレクトリ（末尾は /）。
 * 同じページでは 1 回だけ取得し、失敗したら次の呼び出しでやり直す。
 */
export function loadDeepFilterAssets(base: string): Promise<DeepFilterAssets> {
  if (loading?.base === base) return loading.promise;
  const watch = idleWatch(IDLE_TIMEOUT_MS);
  const promise = (async () => {
    const manifestUrl = new URL(`${base}manifest.json`, location.href);
    const response = await fetch(manifestUrl, { cache: "no-cache", signal: watch.signal });
    watch.touch();
    if (!response.ok) throw new Error(`failed to fetch manifest: ${response.status}`);
    // 本文も少しずつ読んで、届くたびに見張りを延ばす（遅い回線で、受信中に打ち切らない）
    const body = await readBody(response, MAX_MANIFEST_BYTES, watch);
    const manifest = parseDeepFilterManifest(JSON.parse(new TextDecoder().decode(body)));
    const dir = new URL(`${manifest.version}/`, manifestUrl);
    const urlOf = (name: string) => new URL(name, dir).href;
    const fileOf = (name: string) => manifest.files.find((file) => file.name === name)!;
    const cache = await openCache();
    const [wasm, model] = await Promise.all([
      fetchVerified(cache, urlOf(DEEPFILTER_WASM), fileOf(DEEPFILTER_WASM), watch),
      fetchVerified(cache, urlOf(DEEPFILTER_MODEL), fileOf(DEEPFILTER_MODEL), watch),
    ]);
    watch.stop();
    void pruneCache(cache, new Set([urlOf(DEEPFILTER_WASM), urlOf(DEEPFILTER_MODEL)]));
    // worklet の中で同期コンパイルすると音が途切れるので、主スレッドでコンパイルして渡す
    const module = await WebAssembly.compile(wasm);
    return { workletUrl: urlOf(DEEPFILTER_WORKLET), module, model };
  })();
  const entry: NonNullable<typeof loading> = { base, promise };
  loading = entry;
  promise.then(
    (assets) => {
      entry.assets = assets;
    },
    () => {},
  );
  promise.catch(() => {
    // 片方の取得が失敗したら、もう片方の取得も止める
    watch.abort();
    if (loading?.promise === promise) loading = null;
  });
  return promise;
}

/**
 * DeepFilterNet3 の AudioWorkletNode を作り、worklet の初期化が終わるまで待つ。
 * 使わなくなったら `stopDeepFilterNode` で止める（止めないと worklet が処理を続ける）。
 * `cancelled` が真を返したら、worklet の読み込み後にノードを作らずに失敗する。
 */
export async function createDeepFilterNode(
  ctx: AudioContext,
  assets: DeepFilterAssets,
  events: DeepFilterEvents,
  cancelled: () => boolean = () => false,
): Promise<AudioWorkletNode> {
  // worklet やその import 先の応答が止まっても待ち続けないよう、読み込みにも上限を置く
  let moduleTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      ctx.audioWorklet.addModule(assets.workletUrl),
      new Promise<never>((_, reject) => {
        moduleTimer = setTimeout(
          () => reject(new Error("DeepFilter worklet load timed out")),
          INIT_TIMEOUT_MS,
        );
      }),
    ]);
  } catch (error) {
    forgetDeepFilterAssets(assets);
    throw error;
  } finally {
    clearTimeout(moduleTimer);
  }
  // ノードを作るとモデルの初期化が始まるので、呼び出し側が待つのをやめていたら作らない
  if (cancelled()) throw new Error("DeepFilter creation cancelled");
  const node = new AudioWorkletNode(ctx, PROCESSOR_NAME, {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    channelCount: 1,
    channelCountMode: "explicit",
    processorOptions: { module: assets.module, model: assets.model },
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("DeepFilter init timed out")), INIT_TIMEOUT_MS);
      node.onprocessorerror = () => reject(new Error("DeepFilter processor error"));
      node.port.onmessage = (event: MessageEvent<{ type?: string; message?: string }>) => {
        if (event.data?.type === "ready") resolve();
        else if (event.data?.type === "error") reject(new Error(event.data.message ?? "error"));
      };
    });
  } catch (error) {
    stopDeepFilterNode(node);
    throw error;
  } finally {
    clearTimeout(timer);
  }
  node.onprocessorerror = () => events.onError();
  node.port.onmessage = (event: MessageEvent<{ type?: string }>) => {
    if (event.data?.type === "overload") events.onOverload();
    else if (event.data?.type === "error") events.onError();
  };
  return node;
}

export function stopDeepFilterNode(node: AudioWorkletNode): void {
  try {
    node.port.onmessage = null;
    node.onprocessorerror = null;
    node.disconnect();
    node.port.postMessage({ type: "stop" });
    node.port.close();
  } catch {}
}
