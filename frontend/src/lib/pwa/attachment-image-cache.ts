/**
 * Service Worker が覚える平文の添付画像（public/sw.js の `ATTACHMENT_IMAGE_CACHE`、#945）を、
 * ページから消す。
 *
 * - ログアウト（`removeOfflineDatabase`）とアカウント切替（`forgetAttachmentImagesOfOtherAccount`）では全部。
 * - `GET /api/attachments/{id}/url` が 403/404 を返した添付（退出・削除・権限の喪失）は、その添付の分。
 *
 * 署名付き URL を得られない添付は SW のキャッシュからも読まれないが、端末に残さないよう消す。
 *
 * キャッシュには、SW と取り決めた印を置く（public/sw.js の `ATTACHMENT_IMAGE_META`）。
 * - 所有者の印: ログイン中に置く。SW は印のないキャッシュに保存しないので、ログアウトで消したあと、
 *   開いたままの別タブが旧セッションの URL で画像を保存し直すことはない。
 * - 削除の印: 403/404 の添付に置く。SW は、取得中だったものも含めて、その添付を保存も配信もしない。
 */
export const ATTACHMENT_IMAGE_CACHE = "zoo-attachment-images-v1";
const ATTACHMENT_IMAGE_META = "https://zoo-attachment-images.invalid/";
const OWNER_MARK = `${ATTACHMENT_IMAGE_META}owner`;
const FORGOTTEN_MARK = `${ATTACHMENT_IMAGE_META}forgotten/`;
const OWNER_KEY = "zoo:attachment-images-owner";

function mark(value: string) {
  return new Response(value, {
    headers: { "content-type": "text/plain", "x-zoo-cached-at": String(Date.now()) },
  });
}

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
    const id = attachmentId.toLowerCase();
    // 先に印を置き、取得中の画像が消したあとに保存されないようにする。
    await cache.put(`${FORGOTTEN_MARK}${id}`, mark(id));
    const suffixes = [`/${id}`, `/${id}.thumbnail.webp`];
    for (const request of await cache.keys()) {
      if (request.url.startsWith(ATTACHMENT_IMAGE_META)) continue;
      const path = new URL(request.url).pathname.toLowerCase();
      if (suffixes.some((suffix) => path.endsWith(suffix))) await cache.delete(request);
    }
  } catch {
    // キャッシュが使えないときは、消すものもない。
  }
}

/**
 * 端末で前に使ったアカウントと違うときは、覚えている添付画像を消してから、今のアカウントを覚える。
 * そのうえで、キャッシュに所有者の印を置く（ログイン中だけ SW が画像を覚える）。
 * `namespace` はオフライン DB と同じ、アカウントごとの名前。
 */
export async function forgetAttachmentImagesOfOtherAccount(namespace: string): Promise<void> {
  const storage = cacheStorage();
  if (!storage) return;
  let previous: string | null = null;
  try {
    previous = localStorage.getItem(OWNER_KEY);
  } catch {
    return;
  }
  try {
    if (previous !== namespace) {
      await clearAttachmentImageCache();
      localStorage.setItem(OWNER_KEY, namespace);
    }
    const cache = await storage.open(ATTACHMENT_IMAGE_CACHE);
    const owner = await cache.match(OWNER_MARK);
    if ((await owner?.text()) !== namespace) await cache.put(OWNER_MARK, mark(namespace));
  } catch {
    // 印を置けなければ SW は画像を覚えない（表示は変わらない）。次の起動でまた試す。
  }
}
