import { attachmentUrlExpiresAt, shouldRefreshAttachmentUrl } from "../attachments";
import type { ApiClient } from "./client";
import {
  forgetAttachmentImages,
  isCachedAttachmentImageType,
  openAttachmentImageSession,
  rememberIssuedAttachmentUrls,
} from "../pwa/attachment-image-cache";
import type { AttachmentUrlResponse } from "./types";

/**
 * 添付の署名付き URL（`GET /api/attachments/{id}/url`）のキャッシュと、実行中の要求。
 *
 * `scope`（接続の設定）ごとに分け、同じ添付の URL の取得を 1 回にまとめる（docs/request-design.md）。
 * 平文の添付（`useAttachmentUrl`）と暗号化した添付（#364）で共有する。
 */
export type AttachmentUrlEntry = { url: string; thumbnailUrl?: string; expiresAt: number };

const urlCaches = new WeakMap<object, Map<string, AttachmentUrlEntry>>();
const urlRequests = new WeakMap<object, Map<string, Promise<AttachmentUrlEntry>>>();

function scoped<T>(maps: WeakMap<object, Map<string, T>>, scope: object): Map<string, T> {
  let map = maps.get(scope);
  if (!map) maps.set(scope, (map = new Map()));
  return map;
}

/** キャッシュにある URL（期限が近くても返す）。 */
export function cachedAttachmentUrl(scope: object, attachmentId: string) {
  return scoped(urlCaches, scope).get(attachmentId);
}

/** キャッシュの URL を捨てる（取得に失敗したときなど）。 */
export function forgetAttachmentUrl(scope: object, attachmentId: string) {
  scoped(urlCaches, scope).delete(attachmentId);
}

/** URL を取得し直す。同じ添付の取得が実行中なら、それを待つ。 */
export function requestAttachmentUrl(
  client: ApiClient,
  scope: object,
  attachmentId: string,
): Promise<AttachmentUrlEntry> {
  const requests = scoped(urlRequests, scope);
  let pending = requests.get(attachmentId);
  if (!pending) {
    // 要求の前に、今のログイン中のキャッシュを控える（応答を待つ間のアカウント切替に備える。#945）。
    const session = openAttachmentImageSession();
    pending = session
      .then(() =>
        client.requestWithTx<AttachmentUrlResponse>(
          `/api/attachments/${encodeURIComponent(attachmentId)}/url`,
          { method: "GET" },
        ),
      )
      .then(async ({ data }) => {
        const value = {
          url: data.download_url,
          thumbnailUrl: data.thumbnail_url,
          expiresAt: attachmentUrlExpiresAt(data.download_url),
        };
        // 画像を読み込む前に、Service Worker がこの URL にだけ覚えた画像を返せるよう記録する（#945）。
        // SW が覚えるのは画像だけなので、原本はその種類のときだけ記録する（サムネイルは常に画像）。
        // 原本をまだ上書きできる添付（アップロード用 URL の有効期間内）は記録しない。同じパスの本体が
        // 差し替わりうるので、SW は覚えも返しもせず、毎回ストレージから取る。
        if (data.immutable === true)
          await rememberIssuedAttachmentUrls(
            await session,
            attachmentId,
            [
              isCachedAttachmentImageType(data.content_type) ? value.url : undefined,
              value.thumbnailUrl,
            ],
            value.expiresAt,
          );
        scoped(urlCaches, scope).set(attachmentId, value);
        return value;
      })
      .catch(async (error: unknown) => {
        // 退出・削除などで見られなくなった添付は、Service Worker が覚えた画像も消す（#945）。
        // 要求の前に控えたキャッシュから消し、その後に切り替えた別のアカウントの画像には触れない。
        const status = (error as { status?: unknown } | null)?.status;
        if (status === 403 || status === 404)
          void forgetAttachmentImages(attachmentId, await session);
        throw error;
      })
      .finally(() => requests.delete(attachmentId));
    requests.set(attachmentId, pending);
  }
  return pending;
}

/** 期限まで余裕のある URL はキャッシュから返し、なければ取得する。 */
export async function resolveAttachmentUrl(
  client: ApiClient,
  scope: object,
  attachmentId: string,
): Promise<string> {
  const cached = cachedAttachmentUrl(scope, attachmentId);
  if (cached && !shouldRefreshAttachmentUrl(cached.expiresAt)) return cached.url;
  return (await requestAttachmentUrl(client, scope, attachmentId)).url;
}
