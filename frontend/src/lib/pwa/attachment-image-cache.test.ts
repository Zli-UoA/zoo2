import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  clearAttachmentImageCache,
  openAttachmentImageSession,
  rememberIssuedAttachmentUrls,
} from "./attachment-image-cache";

function denyCacheStorage() {
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    get() {
      throw new DOMException("The operation is insecure.", "SecurityError");
    },
  });
}

afterEach(() => {
  delete (globalThis as { caches?: unknown }).caches;
});

describe("attachment image cache when Cache Storage is denied", () => {
  it("fails the logout clear so the deletion is retried later", async () => {
    denyCacheStorage();
    await expect(clearAttachmentImageCache()).rejects.toThrow("insecure");
  });

  it("still lets /url callers go on without a session", async () => {
    denyCacheStorage();
    const session = await openAttachmentImageSession();
    expect(session).toBeNull();
    await expect(
      rememberIssuedAttachmentUrls(session, "a", ["https://files.test/a"], Date.now() + 60_000),
    ).resolves.toBeUndefined();
  });
});
