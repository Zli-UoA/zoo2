import type { ZapBridge, ZapCapability, ZapRequestHeaders, ZapResponse } from "./index.ts";

// Compile-time contract checks for ZapBridge extensions.
export function verifyZapSdkTypes(bridge: ZapBridge) {
  // Existing request calls without headers remain valid.
  const plain: Promise<ZapResponse> = bridge.request({ url: "https://example.org/" });
  void plain;

  // Bearer Authorization header is optional on request().
  const headers: ZapRequestHeaders = { Authorization: "Bearer token123" };
  const authed: Promise<ZapResponse> = bridge.request({
    url: "https://example.org/api",
    method: "POST",
    body: "e30=",
    contentType: "application/json",
    headers,
  });
  void authed;

  // Unknown headers or empty header objects are rejected at compile time.
  bridge.request({
    url: "https://example.org/",
    // @ts-expect-error Only Authorization is permitted in ZapRequestHeaders.
    headers: { Authorization: "Bearer tok", Cookie: "a=b" },
  });
  bridge.request({
    url: "https://example.org/",
    // @ts-expect-error Authorization is required when headers is provided.
    headers: {},
  });

  // uploadFile / downloadFile do not accept headers.
  bridge.uploadFile({
    url: "https://example.org/upload",
    body: "AA==",
    contentType: "application/octet-stream",
    // @ts-expect-error headers is only supported on request().
    headers,
  });

  // canIUse accepts known capabilities and arbitrary feature probe strings.
  const knownCap: ZapCapability = "request.bearer";
  const methodCap: ZapCapability = "openExternal";
  const futureCap: ZapCapability = "future.feature";
  const supported: boolean =
    Boolean(bridge.canIUse?.(knownCap)) &&
    Boolean(bridge.canIUse?.(methodCap)) &&
    Boolean(bridge.canIUse?.(futureCap));
  void supported;

  // Optional methods require guarding against older hosts.
  // @ts-expect-error canIUse may be undefined on older hosts.
  bridge.canIUse("request.bearer");
  // @ts-expect-error openExternal may be undefined on older hosts.
  void bridge.openExternal({ url: "https://example.org/" });

  const opened: Promise<boolean> | undefined = bridge.openExternal?.({
    url: "https://example.org/login",
  });
  void opened;
}
