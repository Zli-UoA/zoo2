import { afterEach, describe, expect, it, vi } from "vite-plus/test";

describe("detectScript without the character set decoders", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("falls back to the rules without the tables", async () => {
    // shift_jis・gbk・big5 を復号できない環境。
    const Original = TextDecoder;
    vi.stubGlobal(
      "TextDecoder",
      class extends Original {
        constructor(label?: string, options?: TextDecoderOptions) {
          if (label && label !== "utf-8") throw new RangeError(`unsupported: ${label}`);
          super(label, options);
        }
      },
    );
    vi.resetModules();
    const { charsetTables, detectScript } = await import("./translationDetect");
    expect(charsetTables()).toBeNull();
    // 表がなければ、漢字だけの文は機能語・句読点の手がかりでだけ決める。
    expect(detectScript("会議室予約済")).toBeNull();
    expect(detectScript("服务器已经重启了，麻烦大家确认一下。")).toBeNull();
    expect(detectScript("你們這個怎麼用，大家知道嗎")).toBe("zh");
    expect(detectScript("明日の会議は十時からです。")).toBe("ja");
  });
});
