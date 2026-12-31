import type { Signal } from "nsh";
import { bytesToBase64 } from "../attachments";
import type { StoredAuth } from "../auth";
import { HomeLiveClient, homeLiveWebSocketUrl } from "../homeLive";
import { asString, normalizeHomePost, parseJsonObject } from "../types";
import type { HomePost } from "../types";
import type { Session } from "./contract";
import { t } from "nsh/i18n";

export interface HomeApiDeps {
  apiFetch: (path: string, init?: RequestInit, retry?: boolean) => Promise<Response>;
  auth: Signal<StoredAuth | null>;
  authHeaders: () => Promise<Record<string, string>>;
  notice: Signal<string | null>;
}

export function createHomeApi(deps: HomeApiDeps): Pick<Session, "followApubActor" | "unfollowApubActor" | "fetchHomeEntries" | "openHomeLive" | "fetchHomeThread" | "uploadHomeImage" | "discardHomeImage" | "createHomePost" | "editHomePost" | "deleteHomePost" | "setHomeReaction" | "toggleHomeRepost"> {
  const {
    apiFetch,
    auth,
    authHeaders,
    notice,
  } = deps;

  return {
    async followApubActor(actor) {
      try {
        await apiFetch("/api/activitypub/follows", {
          method: "POST",
          body: JSON.stringify({ actor }),
        });
        return { ok: true };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async unfollowApubActor(actor) {
      try {
        await apiFetch("/api/activitypub/follows", {
          method: "DELETE",
          body: JSON.stringify({ actor }),
        });
        return { ok: true };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async fetchHomeEntries(entries, timeline) {
      try {
        const response = await apiFetch("/api/home/entries", {
          method: "POST",
          body: JSON.stringify({ entries, timeline }),
        });
        const raw: unknown = await response.json();
        const posts = Array.isArray(raw)
          ? raw
              .map(normalizeHomePost)
              .filter((post): post is HomePost => post !== null)
          : [];
        return { ok: true, posts };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    openHomeLive(onRefresh) {
      const client = new HomeLiveClient({
        url() {
          const current = auth();
          if (!current) throw new Error("Not signed in");
          return homeLiveWebSocketUrl(current.apiBaseUrl);
        },
        headers: () => authHeaders(),
        onRefresh,
      });
      client.start();
      return { stop: () => client.stop() };
    },

    async fetchHomeThread(id) {
      try {
        const response = await apiFetch(`/api/home/${encodeURIComponent(id)}/thread`);
        const raw: unknown = await response.json();
        const posts = Array.isArray(raw)
          ? raw
              .map(normalizeHomePost)
              .filter((post): post is HomePost => post !== null)
          : [];
        return { ok: true, posts };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async uploadHomeImage(file) {
      const contentType = file.type.trim() || "application/octet-stream";
      const allowed = ["image/png", "image/jpeg", "image/gif", "image/webp"];
      if (!allowed.includes(contentType) || file.size <= 0 || file.size > 8 * 1024 * 1024) {
        const message = t("home.imageInvalid");
        notice.set(message);
        return { ok: false, error: message };
      }
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const data = bytesToBase64(bytes);
        const response = await apiFetch("/api/home/images", {
          method: "POST",
          body: JSON.stringify({ name: file.name, content_type: contentType, data }),
        });
        const raw: unknown = await response.json();
        const envelope = parseJsonObject(raw);
        const payload = parseJsonObject(envelope?.data) ?? envelope;
        const id = asString(payload?.id);
        if (!id) throw new Error("Invalid image response");
        const width = Number(asString(payload?.width) ?? "0");
        const height = Number(asString(payload?.height) ?? "0");
        return {
          ok: true,
          image: {
            id,
            width: Number.isFinite(width) ? width : 0,
            height: Number.isFinite(height) ? height : 0,
            blurhash: asString(payload?.blurhash) ?? "",
          },
        };
      } catch {
        const message = t("home.imageUploadFailed");
        notice.set(message);
        return { ok: false, error: message };
      }
    },

    async discardHomeImage(id) {
      try {
        await apiFetch(`/api/home/images/${encodeURIComponent(id)}`, { method: "DELETE" });
      } catch {
        // 下書きの破棄はベストエフォート。参照されない画像はサーバーが片付ける。
      }
    },

    async createHomePost(content, visibility, apub, inReplyTo, quotePostId, images) {
      const text = content.trim();
      const media = images ?? [];
      if (!text && media.length === 0) return { ok: false, error: "" };
      try {
        const response = await apiFetch("/api/home", {
          method: "POST",
          body: JSON.stringify({
            content: text,
            visibility,
            apub,
            ...(inReplyTo ? { in_reply_to: inReplyTo } : {}),
            ...(quotePostId ? { quote_post_id: quotePostId } : {}),
            ...(media.length > 0
              ? {
                  image_ids: media.map((item) => item.image_id),
                  image_descriptions: Object.fromEntries(
                    media
                      .filter((item) => (item.description ?? "").trim() !== "")
                      .map((item) => [item.image_id, (item.description ?? "").trim()]),
                  ),
                  sensitive_image_ids: media
                    .filter((item) => item.sensitive === true)
                    .map((item) => item.image_id),
                }
              : {}),
          }),
        });
        const raw: unknown = await response.json();
        const object =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : {};
        return { ok: true, id: asString(object.id) ?? undefined };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async editHomePost(id, content) {
      const text = content.trim();
      if (!text) return { ok: false, error: "" };
      try {
        await apiFetch(`/api/home/${encodeURIComponent(id)}`, {
          method: "PATCH",
          body: JSON.stringify({ content: text }),
        });
        return { ok: true };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        notice.set(message);
        return { ok: false, error: message };
      }
    },

    async deleteHomePost(id) {
      try {
        await apiFetch(`/api/home/${encodeURIComponent(id)}`, { method: "DELETE" });
        return { ok: true };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async setHomeReaction(postId, reaction, remove, emojiId) {
      try {
        await apiFetch("/api/activitypub/reactions", {
          method: remove ? "DELETE" : "POST",
          body: JSON.stringify({
            post_id: postId,
            reaction,
            ...(emojiId ? { emoji_id: emojiId } : {}),
          }),
        });
        notice.set(null);
        return { ok: true };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        notice.set(message);
        return { ok: false, error: message };
      }
    },

    async toggleHomeRepost(postId, reposted) {
      try {
        await apiFetch("/api/activitypub/reposts", {
          method: reposted ? "DELETE" : "POST",
          body: JSON.stringify({ post_id: postId }),
        });
        notice.set(null);
        return { ok: true };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        notice.set(message);
        return { ok: false, error: message };
      }
    },
  };
}
