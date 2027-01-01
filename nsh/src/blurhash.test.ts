import { expect, test } from "nsh/test";
import { blurhashDataUrl } from "./blurhash";

test("decodes a valid BlurHash to a PNG data URL and rejects malformed hashes", () => {
  const url = blurhashDataUrl("LEHV6nWB2yk8pyo0adR*.7kCMdnj");
  expect(url).not.toBeNull();
  expect(url!.startsWith("data:image/png;base64,")).toBe(true);
  expect(blurhashDataUrl("LEHV6nWB2yk8pyo0adR*.7kCMdnj")).toBe(url);

  for (const invalid of [
    null,
    undefined,
    "",
    "short",
    "!EHV6nWB2yk8pyo0adR*.7kCMdnj",
    "LEHV6nWB2yk8pyo0adR*.7kCMdnjx",
  ]) {
    expect(blurhashDataUrl(invalid)).toBeNull();
  }
  expect(blurhashDataUrl(`0000${"0".repeat(163)}`)).toBeNull();
});
