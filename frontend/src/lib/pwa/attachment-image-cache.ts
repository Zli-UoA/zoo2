/**
 * Service Worker が覚える平文の添付画像（public/sw.js の `ATTACHMENT_IMAGE_CACHE`、#945）を、
 * ページから消す。
 *
 * - ログアウト（`removeOfflineDatabase`）とアカウント切替（`forgetAttachmentImagesOfOtherAccount`）では全部。
 *   ただしログアウトは、キャッシュの所有者がそのアカウントのとき（または所有者の印がないとき）だけ。
 * - `GET /api/attachments/{id}/url` が 403/404 を返した添付（退出・削除・権限の喪失）は、その添付の分。
 *
 * 署名付き URL を得られない添付は SW のキャッシュからも読まれないが、端末に残さないよう消す。
 *
 * キャッシュには、SW と取り決めた印を置く（public/sw.js の `ATTACHMENT_IMAGE_META`）。
 * - 所有者の印: ログイン中に置く。SW は印のないキャッシュに保存しないので、ログアウトで消したあと、
 *   開いたままの別タブが旧セッションの URL で画像を保存し直すことはない。
 * - 削除の印: 403/404 の添付に置く。SW は、取得中だったものも含めて、その添付を保存も配信もしない。
 * - 発行の印: `/url` が返した署名付き URL（完全な URL）と期限。SW は、印のある URL の要求にだけ、
 *   覚えた本体を返し、取得した本体を覚える。偽の URL や、ログアウト前に得た URL では使わない。
 */
export const ATTACHMENT_IMAGE_CACHE = "zoo-attachment-images-v1";
const ATTACHMENT_IMAGE_META = "https://zoo-attachment-images.invalid/";
const OWNER_MARK = `${ATTACHMENT_IMAGE_META}owner`;
const FORGOTTEN_MARK = `${ATTACHMENT_IMAGE_META}forgotten/`;
const ISSUED_MARK = `${ATTACHMENT_IMAGE_META}issued?url=`;
// SW が置く、CORS を許可しない配信元の印（1 時間）。
const NO_CORS_MARK = `${ATTACHMENT_IMAGE_META}no-cors?source=`;
const OWNER_KEY = "zoo:attachment-images-owner";
// public/sw.js と同じ値。
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const FORGOTTEN_TTL_MS = 60 * 60 * 1000;

function mark(value: string, headers: Record<string, string> = {}) {
  return new Response(value, {
    headers: { "content-type": "text/plain", "x-zoo-cached-at": String(Date.now()), ...headers },
  });
}

/** 発行の印のキー（public/sw.js の `attachmentIssuedKey` と同じ形）。 */
function issuedKey(url: string) {
  // ブラウザーが要求に使う形にそろえる。
  return `${ISSUED_MARK}${encodeURIComponent(new URL(url).href)}`;
}

function cacheStorage(): CacheStorage | null {
  // ストレージの制限で `caches` を読むだけで SecurityError になる環境がある。
  try {
    return typeof caches === "undefined" ? null : caches;
  } catch {
    return null;
  }
}

/**
 * このタブでログインしているアカウント（オフライン DB と同じ名前空間）。タブごとのモジュール状態で、
 * 別のタブが別のアカウントに切り替えても変わらない。共有のキャッシュの所有者と一致するときだけ、
 * このタブが得た URL を発行の印として記録する。
 */
let tabOwner: string | null = null;

/**
 * 覚えている添付画像を全部消す。消せなかったときは失敗を返す（ログアウトの再試行に使う）。
 * `caches` を読めない（SecurityError など）ときも失敗を返し、削除待ちの印を残させる。
 */
export function clearAttachmentImageCache(namespace?: string): Promise<void> {
  return withAttachmentImageLock(() =>
    namespace === undefined ? clearUnlocked() : clearOwnedUnlocked(namespace),
  );
}

/**
 * ログアウトしたアカウント（`namespace`）の画像を消す。キャッシュの所有者が別のアカウントなら
 * （別タブが切り替えた後に、古いタブでログアウトした）、消さない。切り替えのときに、前のアカウント
 * の画像は全部消してあり、残っているのは今のアカウントの画像と印なので。
 */
async function clearOwnedUnlocked(namespace: string): Promise<void> {
  if (typeof caches === "undefined") return;
  if (await caches.has(ATTACHMENT_IMAGE_CACHE)) {
    const cache = await caches.open(ATTACHMENT_IMAGE_CACHE);
    const owner = await (await cache.match(OWNER_MARK))?.text();
    if (owner && owner !== namespace) {
      if (tabOwner === namespace) tabOwner = null;
      return;
    }
  }
  await clearUnlocked();
}

async function clearUnlocked(): Promise<void> {
  tabOwner = null;
  if (typeof caches === "undefined") return;
  await caches.delete(ATTACHMENT_IMAGE_CACHE);
}

/**
 * キャッシュの印（所有者・削除・発行）を読んでから書くまでを、タブ間と SW で直列にする
 * （public/sw.js の `withAttachmentImageLock` と同じ名前の Web Lock）。
 * Web Locks が使えない環境では直列にできないので、所有者の印を置かず、画像を覚えない
 * （[forgetAttachmentImagesOfOtherAccount]）。消す処理だけは、そのまま実行する。
 */
const ATTACHMENT_IMAGE_LOCK = "zoo-attachment-images";
function lockManager(): LockManager | null {
  try {
    return (typeof navigator === "undefined" ? undefined : navigator.locks) ?? null;
  } catch {
    return null;
  }
}
function withAttachmentImageLock<T>(work: () => Promise<T>): Promise<T> {
  const locks = lockManager();
  return locks ? locks.request(ATTACHMENT_IMAGE_LOCK, work) : work();
}

/**
 * 1 件の添付の画像（原本とサムネイル）を消す。失敗しても投げない。
 * `session` は、403/404 を返した `/url` を要求した時点のキャッシュ（[openAttachmentImageSession]）。
 * その後にほかのタブが別のアカウントへ切り替えていたら、新しい所有者のキャッシュには触れない
 * （その利用者が閲覧できる同じ添付の画像まで消さない）。
 */
export function forgetAttachmentImages(
  attachmentId: string,
  session: AttachmentImageSession | null,
): Promise<void> {
  if (!session) return Promise.resolve();
  // Web Locks がなければ、SW の保存と直列にできないので、キャッシュごと消す（SW の保存は消した
  // キャッシュに書かれ、残らない）。
  if (!lockManager())
    return (async () => {
      if (await ownedBy(session)) await clearUnlocked();
    })().catch(() => undefined);
  return withAttachmentImageLock(() => forgetAttachmentImagesUnlocked(attachmentId, session)).catch(
    () => undefined,
  );
}

/** 控えたキャッシュの所有者の印が、控えたときのままか。 */
async function ownedBy({ cache, owner }: AttachmentImageSession) {
  return (await (await cache.match(OWNER_MARK))?.text()) === owner;
}

async function forgetAttachmentImagesUnlocked(
  attachmentId: string,
  session: AttachmentImageSession,
): Promise<void> {
  const storage = cacheStorage();
  if (!storage || !/^[0-9a-f-]{36}$/i.test(attachmentId)) return;
  try {
    // 所有者が変わった（ログアウト・アカウント切替で消された）キャッシュは、もう消すものがない。
    if (!(await ownedBy(session))) return;
    const { cache } = session;
    const id = attachmentId.toLowerCase();
    // 先に印を置き、取得中の画像が消したあとに保存されないようにする。印を書けない（容量不足など）
    // ときは、キャッシュごと消す（取得中の保存先も、削除済みのキャッシュになる）。
    try {
      await cache.put(`${FORGOTTEN_MARK}${id}`, mark(id));
    } catch {
      await storage.delete(ATTACHMENT_IMAGE_CACHE);
      return;
    }
    // 本体と、その添付の発行の印を消す。削除の印が（期限で）なくなっても、有効な発行の印が残って
    // いなければ SW は本体を保存し直さない（`/url` は 403/404 なので、新しい発行の印もできない。
    // 削除より前に始まった `/url` の遅い応答も、削除の印があるあいだは記録しない）。
    const suffixes = [`/${id}`, `/${id}.thumbnail.webp`];
    for (const request of await cache.keys()) {
      const target = request.url.startsWith(ISSUED_MARK)
        ? new URL(request.url).searchParams.get("url")
        : request.url.startsWith(ATTACHMENT_IMAGE_META)
          ? null
          : request.url;
      if (!target) continue;
      const path = new URL(target).pathname.toLowerCase();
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
export function forgetAttachmentImagesOfOtherAccount(namespace: string): Promise<void> {
  // Web Locks がなければ直列にできないので、画像を覚えない（所有者の印ごと消し、SW に保存させない）。
  if (!lockManager()) return clearUnlocked().catch(() => undefined);
  // 所有者の確認から、必要な全削除、印の更新までを、ほかのタブと SW の掃除・保存に割り込ませない。
  return withAttachmentImageLock(() => claimUnlocked(namespace)).catch(() => undefined);
}

async function claimUnlocked(namespace: string): Promise<void> {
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
      await clearUnlocked();
      localStorage.setItem(OWNER_KEY, namespace);
    }
    // 消したあとに、このタブのアカウントを覚える（clearAttachmentImageCache は忘れる）。
    tabOwner = namespace;
    const cache = await storage.open(ATTACHMENT_IMAGE_CACHE);
    const owner = await cache.match(OWNER_MARK);
    if ((await owner?.text()) !== namespace) await cache.put(OWNER_MARK, mark(namespace));
    // 画像を要求しない使い方が続いても、起動のたびに期限切れを消す。
    await pruneExpiredAttachmentImages(cache);
  } catch {
    // 印を置けなければ SW は画像を覚えない（表示は変わらない）。次の起動でまた試す。
  }
}

/** 7 日を過ぎた本体、1 時間を過ぎた削除の印と CORS 不可の印、期限の切れた発行の印を消す。 */
async function pruneExpiredAttachmentImages(cache: Cache) {
  const now = Date.now();
  for (const request of await cache.keys()) {
    if (request.url === OWNER_MARK) continue;
    const response = await cache.match(request);
    if (!response) continue;
    const savedAt = Number(response.headers.get("x-zoo-cached-at"));
    const expired = request.url.startsWith(ISSUED_MARK)
      ? !(Number(response.headers.get("x-zoo-expires-at")) > now)
      : request.url.startsWith(FORGOTTEN_MARK) || request.url.startsWith(NO_CORS_MARK)
        ? !(now - savedAt < FORGOTTEN_TTL_MS)
        : !(now - savedAt < MAX_AGE_MS);
    if (!expired) continue;
    // 読んでから消すまでに、削除の印が書き直されていたら（同じ添付がまた 403/404）、消さない。
    if (request.url.startsWith(FORGOTTEN_MARK)) {
      const latest = await cache.match(request);
      if (latest?.headers.get("x-zoo-cached-at") !== response.headers.get("x-zoo-cached-at"))
        continue;
    }
    await cache.delete(request);
  }
}

/**
 * SW が覚える画像の種類（public/sw.js の handleAttachmentImage と同じ）。原本の URL は、この種類の
 * ときだけ発行の印を置く（動画・音声などの URL を記録しない）。
 */
export function isCachedAttachmentImageType(contentType: string | undefined) {
  return /^image\/(png|jpeg|webp|gif|avif)(;|$)/i.test(contentType ?? "");
}

/** `/url` を要求した時点のログイン中のキャッシュ（[openAttachmentImageSession]）。 */
export type AttachmentImageSession = { cache: Cache; owner: string };

/**
 * `/url` を要求する前に呼び、その時点のキャッシュと所有者を控える。所有者の印が、このタブで
 * ログインしているアカウントと一致しなければ null。失敗しても投げない。
 */
export async function openAttachmentImageSession(): Promise<AttachmentImageSession | null> {
  try {
    const storage = cacheStorage();
    if (!storage || !(await storage.has(ATTACHMENT_IMAGE_CACHE))) return null;
    const cache = await storage.open(ATTACHMENT_IMAGE_CACHE);
    const owner = await (await cache.match(OWNER_MARK))?.text();
    // 別のタブが別のアカウントに切り替えたあとは、このタブ（前のアカウント）の URL を記録しない。
    return owner && owner === tabOwner ? { cache, owner } : null;
  } catch {
    return null;
  }
}

/**
 * `/url` が返した署名付き URL を、SW が覚えた画像を返してよい URL として記録する。要求の前に控えた
 * キャッシュに、所有者が変わっていないときだけ書く。応答を待つ間にログアウト・アカウント切替で
 * キャッシュが消されていれば、書き込み先は消したキャッシュになり、新しいアカウントのキャッシュには
 * 残らない。失敗しても投げない（SW はその URL ではキャッシュを使わない）。
 */
export async function rememberIssuedAttachmentUrls(
  session: AttachmentImageSession | null,
  attachmentId: string,
  urls: readonly (string | undefined)[],
  expiresAt: number,
): Promise<void> {
  if (!session || !(expiresAt > Date.now()) || !lockManager()) return;
  try {
    // 個別削除と直列にし、削除の印のある添付は記録しない（削除より前に始まった `/url` の応答が
    // 削除の後に届いても、消した発行の印を書き戻さない）。
    await withAttachmentImageLock(async () => {
      const { cache } = session;
      if (!(await ownedBy(session))) return;
      if (await cache.match(`${FORGOTTEN_MARK}${attachmentId.toLowerCase()}`)) return;
      for (const url of urls)
        if (url)
          await cache.put(issuedKey(url), mark("", { "x-zoo-expires-at": String(expiresAt) }));
    });
  } catch {
    // 記録できなければ、SW はその URL をストレージへそのまま送る。
  }
}
