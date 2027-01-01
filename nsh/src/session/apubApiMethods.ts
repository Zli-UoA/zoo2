import { signal } from "nsh";
import { asString, normalizeApubAccount, normalizeApubFollow, normalizeApubProfile, normalizeApubSearchUser, normalizeApubStatus, normalizeHomePost, normalizeWorkspaceEmoji, parseJsonObject } from "../types";
import type { ApubFollow, ApubSearchUser, HomePost, User, WorkspaceEmoji } from "../types";
import type { Session } from "./contract";
import type { Signal } from "nsh";

export interface ApubApiMethodsDeps {
  apiFetch: (path: string, init?: RequestInit, retry?: boolean) => Promise<Response>;
  applyManagedEmojiCatalog: (emojis: WorkspaceEmoji[]) => void;
  apubSelfProfileVersion: Signal<number>;
  emojiOperationError: (error: unknown) => { ok: boolean; error: string; status?: number };
  isCurrent: () => boolean;
  parseManagedEmojis: (raw: unknown) => WorkspaceEmoji[] | null;
  safeEmojiUrl: (url: string) => string | null;
  users: Signal<Record<string, User>>;
}

export function createApubApiMethods(deps: ApubApiMethodsDeps): Pick<Session, "fetchHomeTimeline" | "fetchApubStatus" | "fetchApubFollows" | "searchApubUsers" | "fetchApubAccount" | "fetchApubProfile" | "updateApubProfile" | "fetchEmojiService" | "listManagedEmojis" | "uploadManagedEmoji" | "saveManagedEmoji" | "deleteManagedEmoji" | "syncManagedEmojis"> {
  const {
    apiFetch,
    applyManagedEmojiCatalog,
    apubSelfProfileVersion,
    emojiOperationError,
    isCurrent,
    parseManagedEmojis,
    safeEmojiUrl,
    users,
  } = deps;

  return {
    async fetchHomeTimeline(timeline, before, author, signal) {
      try {
        const params = new URLSearchParams();
        params.set("timeline", timeline);
        if (before) params.set("before", before);
        if (author) params.set("author", author);
        const response = await apiFetch(`/api/home?${params.toString()}`, {
          signal,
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

    async fetchApubStatus(signal) {
      try {
        const response = await apiFetch("/api/activitypub/status", { signal });
        const status = normalizeApubStatus(await response.json());
        if (!status) throw new Error("Invalid federation status response");
        return { ok: true, status };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async fetchApubFollows(signal) {
      try {
        const response = await apiFetch("/api/activitypub/follows", { signal });
        const raw: unknown = await response.json();
        if (!Array.isArray(raw)) throw new Error("Invalid follows response");
        const follows = raw
          .map(normalizeApubFollow)
          .filter((follow): follow is ApubFollow => follow !== null);
        return { ok: true, follows };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async searchApubUsers(query, signal) {
      try {
        const response = await apiFetch(
          `/api/activitypub/search?q=${encodeURIComponent(query)}`,
          { signal },
        );
        const raw: unknown = await response.json();
        if (!Array.isArray(raw)) throw new Error("Invalid user search response");
        const users = raw
          .map(normalizeApubSearchUser)
          .filter((user): user is ApubSearchUser => user !== null);
        return { ok: true, users };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async fetchApubAccount(actor, signal) {
      try {
        const response = await apiFetch(
          `/api/activitypub/accounts?actor=${encodeURIComponent(actor)}`,
          { signal },
        );
        const account = normalizeApubAccount(await response.json());
        if (!account) throw new Error("Invalid account response");
        return { ok: true, account };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async fetchApubProfile(signal) {
      try {
        const response = await apiFetch("/api/activitypub/profile", { signal });
        const profile = normalizeApubProfile(await response.json());
        if (!profile) throw new Error("Invalid profile response");
        return { ok: true, profile };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async updateApubProfile(displayName, summary) {
      try {
        const response = await apiFetch("/api/activitypub/profile", {
          method: "PUT",
          body: JSON.stringify({ display_name: displayName, summary }),
        });
        const profile = normalizeApubProfile(await response.json());
        if (!profile) throw new Error("Invalid profile response");
        apubSelfProfileVersion.update((version) => version + 1);
        return { ok: true, profile };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async fetchEmojiService(signal) {
      try {
        const response = await apiFetch("/api/emoji-service", { signal });
        const object = parseJsonObject(await response.json());
        if (!object || !("url" in object)) {
          throw new Error("Invalid emoji service response");
        }
        const url = asString(object.url);
        return { ok: true, url: url && url.trim() !== "" ? url : null };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async listManagedEmojis(signal) {
      try {
        const response = await apiFetch("/api/emojis", { signal });
        const emojis = parseManagedEmojis(await response.json());
        if (!emojis) throw new Error("Invalid emoji response");
        if (isCurrent()) applyManagedEmojiCatalog(emojis);
        return { ok: true, emojis };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async uploadManagedEmoji(input) {
      try {
        const response = await apiFetch("/api/emojis/upload", {
          method: "POST",
          body: JSON.stringify({
            name: input.name,
            previous_name: input.previousName ?? null,
            category: input.category,
            aliases: input.aliases,
            content_type: input.contentType,
            data: input.data,
          }),
        });
        const emoji = normalizeWorkspaceEmoji(await response.json());
        if (!emoji || !safeEmojiUrl(emoji.url)) {
          throw new Error("Invalid emoji response");
        }
        return { ok: true, emoji };
      } catch (error) {
        return emojiOperationError(error);
      }
    },

    async saveManagedEmoji(input) {
      try {
        const response = await apiFetch("/api/emojis", {
          method: "POST",
          body: JSON.stringify({
            name: input.name,
            previous_name: input.previousName ?? null,
            category: input.category,
            aliases: input.aliases,
            url: input.url,
          }),
        });
        const emoji = normalizeWorkspaceEmoji(await response.json());
        if (!emoji || !safeEmojiUrl(emoji.url)) {
          throw new Error("Invalid emoji response");
        }
        return { ok: true, emoji };
      } catch (error) {
        return emojiOperationError(error);
      }
    },

    async deleteManagedEmoji(name) {
      try {
        await apiFetch(`/api/emojis/${encodeURIComponent(name)}`, {
          method: "DELETE",
        });
        return { ok: true };
      } catch (error) {
        return emojiOperationError(error);
      }
    },

    async syncManagedEmojis() {
      try {
        await apiFetch("/api/emojis/sync", { method: "POST" });
        return { ok: true };
      } catch (error) {
        return emojiOperationError(error);
      }
    },
  };
}
