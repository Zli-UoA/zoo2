// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  DEEPFILTER_MODEL,
  DEEPFILTER_WASM,
  DEEPFILTER_WORKLET,
  forgetDeepFilterAssets,
  loadDeepFilterAssets,
  MAX_DEEPFILTER_BYTES,
  parseDeepFilterManifest,
  verifyDeepFilterFile,
} from "./deepfilter";

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

const wasm = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
const model = new Uint8Array([1, 2, 3, 4, 5]);
const worklet = new TextEncoder().encode("registerProcessor()");
const version = "0123456789abcdef";

async function manifestFor(overrides: Partial<Record<string, Uint8Array<ArrayBuffer>>> = {}) {
  const files = {
    [DEEPFILTER_WASM]: wasm,
    [DEEPFILTER_MODEL]: model,
    [DEEPFILTER_WORKLET]: worklet,
  };
  return {
    version,
    files: await Promise.all(
      Object.entries(files).map(async ([name, bytes]) => {
        const served = overrides[name] ?? bytes;
        return { name, sha256: await sha256(bytes), size: served.byteLength };
      }),
    ),
  };
}

describe("parseDeepFilterManifest", () => {
  it("必要なファイルがそろった manifest を受け付ける", async () => {
    const manifest = await manifestFor();
    expect(parseDeepFilterManifest(manifest)).toEqual(manifest);
  });

  it("パスに使う版とファイル名が決まった形でなければ受け付けない", async () => {
    const manifest = await manifestFor();
    expect(() => parseDeepFilterManifest({ ...manifest, version: "../x" })).toThrow();
    expect(() =>
      parseDeepFilterManifest({
        ...manifest,
        files: [...manifest.files, { name: "../evil.js", sha256: "0".repeat(64), size: 1 }],
      }),
    ).toThrow();
  });

  it("wasm・モデル・worklet のどれかが無ければ受け付けない", async () => {
    const manifest = await manifestFor();
    expect(() =>
      parseDeepFilterManifest({
        ...manifest,
        files: manifest.files.filter((f) => f.name !== DEEPFILTER_MODEL),
      }),
    ).toThrow();
  });

  it("配信物の合計が上限を超える manifest は受け付けない", async () => {
    const manifest = await manifestFor();
    const sized = (size: number) => ({
      ...manifest,
      files: manifest.files.map((f) => (f.name === DEEPFILTER_MODEL ? { ...f, size } : f)),
    });
    expect(() => parseDeepFilterManifest(sized(MAX_DEEPFILTER_BYTES))).toThrow();
    expect(() => parseDeepFilterManifest(sized(Number.MAX_SAFE_INTEGER))).toThrow();
    expect(parseDeepFilterManifest(sized(1024 * 1024)).files).toHaveLength(manifest.files.length);
  });
});

describe("verifyDeepFilterFile", () => {
  it("大きさとハッシュが合うものだけを通す", async () => {
    const file = { name: DEEPFILTER_MODEL, sha256: await sha256(model), size: model.byteLength };
    await expect(verifyDeepFilterFile(model.slice().buffer, file)).resolves.toBe(true);
    await expect(verifyDeepFilterFile(new Uint8Array([1, 2, 3, 4, 6]).buffer, file)).resolves.toBe(
      false,
    );
    await expect(verifyDeepFilterFile(new Uint8Array([1]).buffer, file)).resolves.toBe(false);
  });
});

describe("loadDeepFilterAssets", () => {
  let served: Record<string, Uint8Array | object>;
  const serve = async (input: RequestInfo | URL) => {
    const path = new URL(input instanceof Request ? input.url : input.toString()).pathname;
    const body = served[path];
    if (!body) return new Response(null, { status: 404 });
    return body instanceof Uint8Array
      ? new Response(body.slice())
      : new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  };
  const fetchMock = vi.fn(serve);
  const compiled = {} as WebAssembly.Module;

  beforeEach(async () => {
    served = {
      "/denoise/dfn/manifest.json": await manifestFor(),
      [`/denoise/dfn/${version}/${DEEPFILTER_WASM}`]: wasm,
      [`/denoise/dfn/${version}/${DEEPFILTER_MODEL}`]: model,
    };
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(WebAssembly, "compile").mockResolvedValue(compiled);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    fetchMock.mockClear();
    // 取得の止まり方を変えたテストの後も、既定の応答に戻す
    fetchMock.mockImplementation(serve);
  });

  it("manifest の版のファイルを取って照合し、コンパイルした wasm とモデルを返す", async () => {
    const assets = await loadDeepFilterAssets("/denoise/dfn/");
    expect(assets.module).toBe(compiled);
    expect(new Uint8Array(assets.model)).toEqual(model);
    expect(assets.workletUrl).toBe(
      new URL(`/denoise/dfn/${version}/${DEEPFILTER_WORKLET}`, location.href).href,
    );
    // 同じページでは取り直さない
    await loadDeepFilterAssets("/denoise/dfn/");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("中身が manifest と合わなければ失敗し、次の呼び出しで取り直す", async () => {
    served["/denoise/other/manifest.json"] = await manifestFor();
    served[`/denoise/other/${version}/${DEEPFILTER_WASM}`] = wasm;
    served[`/denoise/other/${version}/${DEEPFILTER_MODEL}`] = new Uint8Array([9, 9, 9, 9, 9]);
    await expect(loadDeepFilterAssets("/denoise/other/")).rejects.toThrow(/does not match/);
    served[`/denoise/other/${version}/${DEEPFILTER_MODEL}`] = model;
    await expect(loadDeepFilterAssets("/denoise/other/")).resolves.toMatchObject({
      module: compiled,
    });
  });

  it("配信物が無い（manifest が 404）なら失敗する", async () => {
    await expect(loadDeepFilterAssets("/denoise/missing/")).rejects.toThrow(/404/);
  });

  it("応答が途中で止まったら取得をやめ、次の呼び出しで取り直す", async () => {
    served["/denoise/stall/manifest.json"] = await manifestFor();
    served[`/denoise/stall/${version}/${DEEPFILTER_WASM}`] = wasm;
    let stall = true;
    // モデルの本文が途中で止まる。中断（signal）されたら、本文の読み込みを失敗させる
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(input instanceof Request ? input.url : input.toString()).pathname;
      if (path === `/denoise/stall/${version}/${DEEPFILTER_MODEL}`) {
        if (!stall) return new Response(model.slice());
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(model.slice(0, 2));
            init?.signal?.addEventListener("abort", () => controller.error(init.signal!.reason));
          },
        });
        return new Response(body);
      }
      const value = served[path];
      if (!value) return new Response(null, { status: 404 });
      return value instanceof Uint8Array
        ? new Response(value.slice())
        : new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const loading = loadDeepFilterAssets("/denoise/stall/");
      const failed = expect(loading).rejects.toThrow(/stalled/);
      await vi.advanceTimersByTimeAsync(25_000);
      await failed;
    } finally {
      vi.useRealTimers();
    }
    stall = false;
    await expect(loadDeepFilterAssets("/denoise/stall/")).resolves.toMatchObject({
      module: compiled,
    });
  });

  it("manifest の受信が続いていれば、取得開始から 20 秒を過ぎても打ち切らない", async () => {
    const text = JSON.stringify(await manifestFor());
    served[`/denoise/slow/${version}/${DEEPFILTER_WASM}`] = wasm;
    served[`/denoise/slow/${version}/${DEEPFILTER_MODEL}`] = model;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // 応答は 18 秒後に届き、本文はその後 15 秒ごとに少しずつ届く（どの間隔も 20 秒より短い）
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(input instanceof Request ? input.url : input.toString()).pathname;
      if (path === "/denoise/slow/manifest.json") {
        await new Promise((resolve) => setTimeout(resolve, 18_000));
        const bytes = new TextEncoder().encode(text);
        const half = Math.floor(bytes.length / 2);
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            init?.signal?.addEventListener("abort", () => controller.error(init.signal!.reason));
            await new Promise((resolve) => setTimeout(resolve, 15_000));
            controller.enqueue(bytes.slice(0, half));
            await new Promise((resolve) => setTimeout(resolve, 15_000));
            controller.enqueue(bytes.slice(half));
            controller.close();
          },
        });
        return new Response(body);
      }
      const value = served[path];
      return value instanceof Uint8Array
        ? new Response(value.slice())
        : new Response(null, { status: 404 });
    });
    try {
      const loading = loadDeepFilterAssets("/denoise/slow/");
      const loaded = expect(loading).resolves.toMatchObject({ module: compiled });
      await vi.advanceTimersByTimeAsync(50_000);
      await loaded;
    } finally {
      vi.useRealTimers();
    }
  });

  it("worklet を読めなかった配信物を忘れると、次の呼び出しで manifest から取り直す", async () => {
    served["/denoise/forget/manifest.json"] = await manifestFor();
    served[`/denoise/forget/${version}/${DEEPFILTER_WASM}`] = wasm;
    served[`/denoise/forget/${version}/${DEEPFILTER_MODEL}`] = model;
    const first = await loadDeepFilterAssets("/denoise/forget/");
    // 同じ版を使い続けている間は取り直さない
    await loadDeepFilterAssets("/denoise/forget/");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    forgetDeepFilterAssets(first);
    await loadDeepFilterAssets("/denoise/forget/");
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });
});
