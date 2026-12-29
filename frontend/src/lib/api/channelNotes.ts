import { getAuthSessionGeneration } from "../auth";
import type { CurrentUserStore } from "../currentUser";
import { parseUtcTimestamp } from "../timestamps";
import { ApiError, type ApiClient } from "./client";
import { apiPath } from "./path";

export const NOTE_TITLE_MAX_CHARS = 200;
export const NOTE_CONTENT_MAX_CHARS = 100_000;
export const MAX_ACTIVE_NOTES_PER_CHANNEL = 500;
export const DEFAULT_NOTES_PAGE_LIMIT = 50;
export const MAX_NOTES_PAGE_LIMIT = 200;

export interface NoteSummary {
  id: string;
  channel_id: string;
  title: string;
  position: number;
  version: number;
  created_user_id: string;
  created_at: string;
  updated_at: string;
  order_token: string;
}

export interface NoteDetail {
  zeee?: { page_id: string; failed: boolean } | null;
  id: string;
  channel_id: string;
  title: string;
  content: string;
  position: number;
  version: number;
  created_user_id: string;
  created_at: string;
  updated_at: string;
}

export type NoteValidationError =
  | "titleRequired"
  | "titleTooLong"
  | "contentTooLong"
  | "nulNotAllowed";

export type NoteValidationResult =
  | { ok: true; trimmedTitle: string }
  | { ok: false; error: NoteValidationError };

export interface NoteInput {
  title: string;
  content: string;
}

export interface UpdateNoteInput extends NoteInput {
  version: number;
}

export interface DeleteNoteInput {
  version: number;
}

export interface ReorderNotesInput {
  expected_note_ids: string[];
  note_ids: string[];
}

export interface ListNotesOptions {
  limit?: number;
  after?: string;
  signal?: AbortSignal;
}

export interface NoteRequestOptions {
  signal?: AbortSignal;
}

export interface ZeeeCatalogue {
  pages: { id: string; title: string; author: string; linked: boolean }[];
  cursor: string | null;
}

interface ZeeeDisconnectResult {
  revocation_confirmed: boolean;
  already_disconnected?: boolean;
  showRevocationWarning?: boolean;
  reconnected?: boolean;
  statusUnknown?: boolean;
}

export interface ChannelNotesApi {
  startZeeeOAuth(channelId: string, signal: AbortSignal): Promise<{ authorize_url: string }>;
  disconnectZeee(): Promise<ZeeeDisconnectResult>;
  listZeee(
    channelId: string,
    query: string,
    cursor: string | undefined,
    signal: AbortSignal,
  ): Promise<ZeeeCatalogue>;
  linkZeee(channelId: string, pageId: string, options?: NoteRequestOptions): Promise<NoteDetail>;
  unlinkZeee(channelId: string, noteId: string, version: number): Promise<NoteDetail>;
  listNotes(channelId: string, options?: ListNotesOptions): Promise<NoteSummary[]>;
  getNote(channelId: string, noteId: string, options?: NoteRequestOptions): Promise<NoteDetail>;
  createNote(
    channelId: string,
    input: NoteInput,
    options?: NoteRequestOptions,
  ): Promise<NoteDetail>;
  updateNote(
    channelId: string,
    noteId: string,
    input: UpdateNoteInput,
    options?: NoteRequestOptions,
  ): Promise<NoteDetail>;
  deleteNote(
    channelId: string,
    noteId: string,
    input: DeleteNoteInput,
    options?: NoteRequestOptions,
  ): Promise<{ deleted: true }>;
  reorderNotes(
    channelId: string,
    input: ReorderNotesInput,
    options?: NoteRequestOptions,
  ): Promise<{ updated: true }>;
}

/**
 * Rust の `str::trim` が空白として扱う 25 個の Unicode `White_Space`。
 * U+FEFF (BOM) と U+200B (zero-width space) は含めない。
 */
const RUST_WHITESPACE_CODE_POINTS = new Set([
  0x0009, 0x000a, 0x000b, 0x000c, 0x000d, 0x0020, 0x0085, 0x00a0, 0x1680, 0x2000, 0x2001, 0x2002,
  0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f,
  0x3000,
]);

export function trimRustWhitespace(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && RUST_WHITESPACE_CODE_POINTS.has(value.charCodeAt(start))) {
    start += 1;
  }
  while (end > start && RUST_WHITESPACE_CODE_POINTS.has(value.charCodeAt(end - 1))) {
    end -= 1;
  }
  return value.slice(start, end);
}

export function countCodePoints(value: string): number {
  return Array.from(value).length;
}

export function validateNoteInput(input: NoteInput): NoteValidationResult {
  const trimmedTitle = trimRustWhitespace(input.title);
  if (trimmedTitle.length === 0) {
    return { ok: false, error: "titleRequired" };
  }
  if (countCodePoints(trimmedTitle) > NOTE_TITLE_MAX_CHARS) {
    return { ok: false, error: "titleTooLong" };
  }
  if (input.title.includes("\0") || input.content.includes("\0")) {
    return { ok: false, error: "nulNotAllowed" };
  }
  if (countCodePoints(input.content) > NOTE_CONTENT_MAX_CHARS) {
    return { ok: false, error: "contentTooLong" };
  }
  return { ok: true, trimmedTitle };
}

export function buildActiveCursor(
  item: Pick<NoteSummary, "order_token" | "position" | "id">,
): string {
  return `${item.order_token} ${item.position} ${item.id}`;
}

export function parseNoteTimestamp(value: string): Date {
  return parseUtcTimestamp(value);
}

export function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

function listPath(path: string, options?: ListNotesOptions): string {
  if (options?.limit === undefined && options?.after === undefined) {
    return path;
  }
  const params = new URLSearchParams();
  if (options.limit !== undefined) params.set("limit", String(options.limit));
  if (options.after !== undefined) params.set("after", options.after);
  return `${path}?${params.toString()}`;
}

function expectArray<T>(value: unknown): T[] {
  if (!Array.isArray(value)) {
    throw new Error("Expected an array in the API response");
  }
  return value as T[];
}

function expectObject<T>(value: unknown): T {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Expected an object in the API response");
  }
  return value as T;
}

export function createChannelNotesApi(
  client: ApiClient,
  store?: Pick<
    CurrentUserStore,
    "getState" | "refresh" | "beginZeeeDisconnect" | "markZeeeDisconnected"
  >,
): ChannelNotesApi {
  return {
    startZeeeOAuth: (channelId, signal) =>
      client.request<{ authorize_url: string }>(apiPath`/api/channels/${channelId}/zeee-oauth`, {
        method: "POST",
        signal,
      }),
    disconnectZeee: async () => {
      const generation = getAuthSessionGeneration();
      const initialRevision = store?.getState().me?.zeee_revision;
      // Another tab may have reauthorized since this screen loaded.
      const viewer = await client.get<{
        id: string;
        zeee_connected?: boolean;
        zeee_revision?: string;
      }>("/api/users/me", {
        signal: AbortSignal.timeout(8_000),
      });
      if (
        generation !== getAuthSessionGeneration() ||
        (store && (!viewer?.id || viewer.id !== store.getState().me?.id))
      ) {
        throw new Error("Zeee disconnect session changed");
      }
      // A new grant can appear between this read and an unconditional DELETE.
      if (viewer.zeee_connected === false) {
        const displayed = store?.getState().me;
        if (store && displayed?.zeee_connected && displayed.zeee_revision !== initialRevision) {
          // A focus refresh may have already observed a newer authorization.
          await store.refresh();
          const current = store.getState();
          if (
            generation !== getAuthSessionGeneration() ||
            current.me?.id !== viewer.id ||
            current.error
          )
            throw new Error("Could not verify Zeee connection");
          if (current.me.zeee_connected) {
            return {
              already_disconnected: true,
              revocation_confirmed: false,
              reconnected: true,
              showRevocationWarning: false,
            };
          }
        }
        return {
          already_disconnected: true,
          revocation_confirmed: false,
          showRevocationWarning: store?.markZeeeDisconnected(undefined) ?? true,
        };
      }
      const revision = viewer.zeee_revision;
      const attempt = store?.beginZeeeDisconnect(revision ?? "");
      const path = revision
        ? "/api/zeee/oauth?expected_revision=" + encodeURIComponent(revision)
        : "/api/zeee/oauth";
      // Navigation may destroy this document before the fetch promise settles.
      const interrupted = () => attempt?.failed(false);
      if (attempt) window.addEventListener("pagehide", interrupted, { once: true });
      let result: ZeeeDisconnectResult;
      try {
        result = await client.request<ZeeeDisconnectResult>(path, {
          method: "DELETE",
        });
      } catch (error) {
        if (generation === getAuthSessionGeneration()) {
          attempt?.failed(
            error instanceof ApiError &&
              error.status >= 400 &&
              error.status < 500 &&
              error.status !== 408,
          );
        }
        throw error;
      } finally {
        if (attempt) window.removeEventListener("pagehide", interrupted);
      }
      const confirmed = result.already_disconnected
        ? undefined
        : result.revocation_confirmed === true;
      const outcome =
        generation === getAuthSessionGeneration() && attempt
          ? await attempt.complete(confirmed)
          : confirmed !== true;
      return {
        ...result,
        showRevocationWarning:
          outcome === "unknown" ? !!store?.getState().me?.zeeeRevocationUnknown : outcome === true,
        statusUnknown: outcome === "unknown",
        reconnected: outcome === "connected",
      };
    },
    listZeee: async (channelId, query, cursor, signal) => {
      const params = new URLSearchParams({ query });
      if (cursor) params.set("cursor", cursor);
      const { data } = await client.requestWithTx<ZeeeCatalogue>(
        apiPath`/api/channels/${channelId}/zeee-notes` + "?" + params,
        { method: "GET", signal },
      );
      return data;
    },
    linkZeee: async (channelId, pageId, options) => {
      const { data } = await client.requestWithTx<NoteDetail>(
        apiPath`/api/channels/${channelId}/zeee-notes`,
        { method: "POST", body: { page_id: pageId }, signal: options?.signal },
      );
      if (
        typeof data?.id !== "string" ||
        !data.id.trim() ||
        data.channel_id !== channelId ||
        data.zeee?.page_id !== pageId
      ) {
        throw new Error("Unexpected Zeee import response");
      }
      return data;
    },
    unlinkZeee: async (channelId, noteId, version) => {
      const { data } = await client.requestWithTx<NoteDetail>(
        apiPath`/api/channels/${channelId}/notes/${noteId}/zeee`,
        { method: "DELETE", body: { version } },
      );
      return data;
    },
    listNotes: async (channelId, options) => {
      const { data } = await client.requestWithTx<unknown>(
        listPath(apiPath`/api/channels/${channelId}/notes`, options),
        { method: "GET", signal: options?.signal },
      );
      return expectArray<NoteSummary>(data);
    },
    getNote: async (channelId, noteId, options) => {
      const { data } = await client.requestWithTx<unknown>(
        apiPath`/api/channels/${channelId}/notes/${noteId}`,
        { method: "GET", signal: options?.signal },
      );
      return expectObject<NoteDetail>(data);
    },
    createNote: async (channelId, input, options) => {
      const { data } = await client.requestWithTx<NoteDetail>(
        apiPath`/api/channels/${channelId}/notes`,
        {
          method: "POST",
          body: { title: input.title, content: input.content },
          signal: options?.signal,
        },
      );
      return data;
    },
    updateNote: async (channelId, noteId, input, options) => {
      const { data } = await client.requestWithTx<NoteDetail>(
        apiPath`/api/channels/${channelId}/notes/${noteId}`,
        {
          method: "PATCH",
          body: { title: input.title, content: input.content, version: input.version },
          signal: options?.signal,
        },
      );
      return data;
    },
    deleteNote: async (channelId, noteId, input, options) => {
      const { data } = await client.requestWithTx<{ deleted: true }>(
        apiPath`/api/channels/${channelId}/notes/${noteId}`,
        {
          method: "DELETE",
          body: { version: input.version, permanent: true },
          signal: options?.signal,
        },
      );
      return data;
    },
    reorderNotes: async (channelId, input, options) => {
      const { data } = await client.requestWithTx<{ updated: true }>(
        apiPath`/api/channels/${channelId}/notes/order`,
        {
          method: "PATCH",
          body: { expected_note_ids: input.expected_note_ids, note_ids: input.note_ids },
          signal: options?.signal,
        },
      );
      return data;
    },
  };
}
