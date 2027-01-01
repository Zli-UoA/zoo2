import { Zoo } from "zoo-native";

const cache = new Map<string, string | null>();

/**
 * Turns a BlurHash into a small PNG placeholder for NSH's Image component.
 * Decoding and validation happen in the shared Rust crate; invalid or missing
 * hashes return null so callers fall back to their normal placeholder.
 */
export function blurhashDataUrl(hash: string | null | undefined): string | null {
  if (!hash || hash.length < 6 || hash.length > 166) return null;
  const cached = cache.get(hash);
  if (cached !== undefined) return cached;
  let url: string | null = null;
  try {
    url = Zoo.blurhashDataUrl(hash);
  } catch {
    url = null;
  }
  if (cache.size >= 128) cache.clear();
  cache.set(hash, url);
  return url;
}
