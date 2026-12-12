import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  cachedAttachmentUrl,
  forgetAttachmentUrl,
  requestAttachmentUrl,
  resolveAttachmentUrl,
} from "./attachmentUrls";
import type { ApiClient } from "./client";

const cache = vi.hoisted(() => ({
  session: { cache: {} as Cache, owner: "alice" },
  remember: vi.fn(async () => {}),
  forget: vi.fn(async () => {}),
}));

vi.mock("../pwa/attachment-image-cache", async (importActual) => ({
  ...(await importActual<typeof import("../pwa/attachment-image-cache")>()),
  openAttachmentImageSession: async () => cache.session,
  rememberIssuedAttachmentUrls: cache.remember,
  forgetAttachmentImages: cache.forget,
}));

const id = "22222222-2222-4222-8222-222222222222";
const signed = (name: string) =>
  `https://files.test/bucket/attachments/c/${name}?X-Amz-Date=20261212T000000Z&X-Amz-Expires=300&X-Amz-Signature=s`;

function client(response: () => Promise<unknown>) {
  return { requestWithTx: vi.fn(response) } as unknown as ApiClient;
}

beforeEach(() => {
  cache.remember.mockClear();
  cache.forget.mockClear();
});

function clientReturning(urls: string[]) {
  const requestWithTx = vi.fn(async () => ({
    data: { download_url: urls.shift() ?? "https://storage.example/none" },
    txid: null,
  }));
  return { client: { requestWithTx } as unknown as ApiClient, requestWithTx };
}

// 期限（X-Amz-Date + X-Amz-Expires）が十分先の署名付き URL。
function signedUrl(name: string, expiresSeconds = 3600) {
  const now = new Date();
  const amzDate = now
    .toISOString()
    .replaceAll(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
  return `https://storage.example/${name}?X-Amz-Date=${amzDate}&X-Amz-Expires=${expiresSeconds}`;
}

describe("attachment URL cache", () => {
  it("shares in-flight requests and caches the URL per scope", async () => {
    const scope = {};
    const url = signedUrl("a");
    const { client, requestWithTx } = clientReturning([url]);

    const [first, second] = await Promise.all([
      resolveAttachmentUrl(client, scope, "a"),
      resolveAttachmentUrl(client, scope, "a"),
    ]);
    expect(first).toBe(url);
    expect(second).toBe(url);
    expect(requestWithTx).toHaveBeenCalledTimes(1);
    expect(requestWithTx).toHaveBeenCalledWith("/api/attachments/a/url", { method: "GET" });

    await expect(resolveAttachmentUrl(client, scope, "a")).resolves.toBe(url);
    expect(requestWithTx).toHaveBeenCalledTimes(1);
    expect(cachedAttachmentUrl({}, "a")).toBeUndefined();
  });

  it("fetches again after the URL is forgotten or close to expiry", async () => {
    const scope = {};
    const fresh = signedUrl("fresh");
    const { client, requestWithTx } = clientReturning([signedUrl("old", 1), fresh, fresh]);

    await requestAttachmentUrl(client, scope, "a");
    // 期限が近い URL は使わない。
    await expect(resolveAttachmentUrl(client, scope, "a")).resolves.toBe(fresh);
    forgetAttachmentUrl(scope, "a");
    expect(cachedAttachmentUrl(scope, "a")).toBeUndefined();
    await resolveAttachmentUrl(client, scope, "a");
    expect(requestWithTx).toHaveBeenCalledTimes(3);
  });
});

describe("requestAttachmentUrl and the attachment image cache (#945)", () => {
  it("records the original URL only for image types the Service Worker keeps", async () => {
    const urls = (contentType: string, thumbnail?: string) =>
      client(async () => ({
        data: {
          download_url: signed(id),
          thumbnail_url: thumbnail,
          content_type: contentType,
          immutable: true,
        },
      }));
    await requestAttachmentUrl(urls("image/png"), {}, id);
    expect(cache.remember).toHaveBeenLastCalledWith(
      cache.session,
      id,
      [signed(id), undefined],
      expect.any(Number),
    );
    await requestAttachmentUrl(urls("video/mp4", signed(`${id}.thumbnail.webp`)), {}, id);
    expect(cache.remember).toHaveBeenLastCalledWith(
      cache.session,
      id,
      [undefined, signed(`${id}.thumbnail.webp`)],
      expect.any(Number),
    );
  });

  it("does not record URLs of an attachment whose original can still be replaced", async () => {
    for (const immutable of [false, undefined]) {
      await requestAttachmentUrl(
        client(async () => ({
          data: {
            download_url: signed(id),
            thumbnail_url: signed(`${id}.thumbnail.webp`),
            content_type: "image/png",
            immutable,
          },
        })),
        {},
        id,
      );
    }
    expect(cache.remember).not.toHaveBeenCalled();
  });

  it("forgets a 403/404 attachment in the cache captured before the request", async () => {
    const denied = client(async () => {
      throw Object.assign(new Error("forbidden"), { status: 403 });
    });
    await expect(requestAttachmentUrl(denied, {}, id)).rejects.toThrow("forbidden");
    expect(cache.forget).toHaveBeenCalledWith(id, cache.session);
  });
});
