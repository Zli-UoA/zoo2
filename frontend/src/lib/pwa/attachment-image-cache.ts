/**
 * Service Worker が覚える平文の添付画像（public/sw.js の `ATTACHMENT_IMAGE_CACHE`、#945）を、
 * ページから消す。
 *
 * - ログアウト（`removeOfflineDatabase`）とアカウント切替（`forgetAttachmentImagesOfOtherAccount`）では全部。
 * - `GET /api/attachments/{id}/url` が 403/404 を返した添付（退出・削除・権限の喪失）は、その添付の分。
 *
 * 署名付き URL を得られない添付は SW のキャッシュからも読まれないが、端末に残さないよう消す。
 */
export const ATTACHMENT_IMAGE_CACHE = "zoo-attachment-images-v1";
const OWNER_KEY = "zoo:attachment-images-owner";

function cacheStorage(): CacheStorage | null {
  return typeof caches === "undefined" ? null : caches;
}

/** 覚えている添付画像を全部消す。消せなかったときは失敗を返す（ログアウトの再試行に使う）。 */
export async function clearAttachmentImageCache(): Promise<void> {
  await cacheStorage()?.delete(ATTACHMENT_IMAGE_CACHE);
}

/** 1 件の添付の画像（原本とサムネイル）を消す。失敗しても投げない。 */
export async function forgetAttachmentImages(attachmentId: string): Promise<void> {
  const storage = cacheStorage();
  if (!storage || !/^[0-9a-f-]{36}$/i.test(attachmentId)) return;
  try {
    if (!(await storage.has(ATTACHMENT_IMAGE_CACHE))) return;
    const cache = await storage.open(ATTACHMENT_IMAGE_CACHE);
    const suffixes = [`/${attachmentId}`, `/${attachmentId}.thumbnail.webp`].map((value) =>
      value.toLowerCase(),
    );
    for (const request of await cache.keys()) {
      const path = new URL(request.url).pathname.toLowerCase();
      if (suffixes.some((suffix) => path.endsWith(suffix))) await cache.delete(request);
    }
  } catch {
    // キャッシュが使えないときは、消すものもない。
  }
}

/**
 * 端末で前に使ったアカウントと違うときは、覚えている添付画像を消してから、今のアカウントを覚える。
 * `namespace` はオフライン DB と同じ、アカウントごとの名前。
 */
export async function forgetAttachmentImagesOfOtherAccount(namespace: string): Promise<void> {
  let previous: string | null = null;
  try {
    previous = localStorage.getItem(OWNER_KEY);
  } catch {
    return;
  }
  if (previous === namespace) return;
  try {
    await clearAttachmentImageCache();
    localStorage.setItem(OWNER_KEY, namespace);
  } catch {
    // 次の起動でまた試す。
  }
}
