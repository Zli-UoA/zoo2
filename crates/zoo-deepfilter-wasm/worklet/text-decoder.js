// AudioWorkletGlobalScope には TextDecoder がない。wasm-bindgen のグルーはエラー文（UTF-8）を
// 読むときにだけ使うので、UTF-8 を読むだけの最小限のものを置く。
if (typeof globalThis.TextDecoder === "undefined") {
  globalThis.TextDecoder = class {
    decode(bytes) {
      if (!bytes) return "";
      let out = "";
      for (let i = 0; i < bytes.length; ) {
        const b = bytes[i++];
        let c = b;
        if (b >= 0xf0) {
          c = ((b & 7) << 18) | ((bytes[i++] & 63) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
        } else if (b >= 0xe0) {
          c = ((b & 15) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
        } else if (b >= 0xc0) {
          c = ((b & 31) << 6) | (bytes[i++] & 63);
        }
        out += String.fromCodePoint(c);
      }
      return out;
    }
  };
}
