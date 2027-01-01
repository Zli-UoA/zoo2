import type { Signal } from "nsh";
import { signal } from "nsh";
import { trimRustWhitespace } from "../notes";
import { asString, normalizeChannelNote, normalizeZeeeCatalogue, normalizeUser, parseJsonObject } from "../types";
import type { Channel, User } from "../types";
import { ApiError } from "./contract";
import type { ApiResultInfo, NoteListResult, NoteResult, Session, ZeeeCatalogueResult, ZeeeDisconnectResult, ZeeeOAuthResult } from "./contract";

export interface NotesApiDeps {
  actionError: (error: unknown) => ApiResultInfo;
  apiFetch: (path: string, init?: RequestInit, retry?: boolean) => Promise<Response>;
  channels: Signal<Channel[]>;
  listChannelNotesRequest: (
    channelId: string,
    options?: { limit?: number; after?: string },
  ) => Promise<NoteListResult>;
  me: Signal<User | null>;
  refreshMeInternal: () => Promise<User | null>;
  rememberCurrentUser: (user: User) => void;
  unwrapApiData: (raw: unknown) => unknown;
  users: Signal<Record<string, User>>;
}

export function createNotesApi(deps: NotesApiDeps): Pick<Session, "listChannelNotes" | "getChannelNote" | "createChannelNote" | "updateChannelNote" | "deleteChannelNote" | "reorderChannelNotes" | "startZeeeOAuth" | "disconnectZeee" | "listZeeeNotes" | "importZeeeNote" | "unlinkZeeeNote"> {
  const {
    actionError,
    apiFetch,
    channels,
    listChannelNotesRequest,
    me,
    refreshMeInternal,
    rememberCurrentUser,
    unwrapApiData,
    users,
  } = deps;

  return {
    async listChannelNotes(channelId, options) {
      return listChannelNotesRequest(channelId, options);
    },

    async getChannelNote(channelId, noteId) {
      try {
        const response = await apiFetch(
          `/api/channels/${encodeURIComponent(channelId)}/notes/${encodeURIComponent(noteId)}`,
        );
        const note = normalizeChannelNote(unwrapApiData(await response.json()));
        if (!note) throw new Error("Invalid note response");
        return { ok: true, note };
      } catch (error) {
        return actionError(error) as NoteResult;
      }
    },

    async createChannelNote(channelId, title, content) {
      try {
        const response = await apiFetch(
          `/api/channels/${encodeURIComponent(channelId)}/notes`,
          {
            method: "POST",
            body: JSON.stringify({ title: trimRustWhitespace(title), content }),
          },
        );
        const note = normalizeChannelNote(unwrapApiData(await response.json()));
        if (!note) throw new Error("Invalid note response");
        return { ok: true, note };
      } catch (error) {
        return actionError(error) as NoteResult;
      }
    },

    async updateChannelNote(channelId, noteId, title, content, version) {
      try {
        const response = await apiFetch(
          `/api/channels/${encodeURIComponent(channelId)}/notes/${encodeURIComponent(noteId)}`,
          {
            method: "PATCH",
            body: JSON.stringify({
              title: trimRustWhitespace(title),
              content,
              version,
            }),
          },
        );
        const note = normalizeChannelNote(unwrapApiData(await response.json()));
        if (!note) throw new Error("Invalid note response");
        return { ok: true, note };
      } catch (error) {
        return actionError(error) as NoteResult;
      }
    },

    async deleteChannelNote(channelId, noteId, version) {
      try {
        await apiFetch(
          `/api/channels/${encodeURIComponent(channelId)}/notes/${encodeURIComponent(noteId)}`,
          {
            method: "DELETE",
            body: JSON.stringify({ version, permanent: true }),
          },
        );
        return { ok: true };
      } catch (error) {
        return actionError(error);
      }
    },

    async reorderChannelNotes(channelId, expectedNoteIds, noteIds) {
      try {
        await apiFetch(
          `/api/channels/${encodeURIComponent(channelId)}/notes/order`,
          {
            method: "PATCH",
            body: JSON.stringify({
              expected_note_ids: expectedNoteIds,
              note_ids: noteIds,
            }),
          },
        );
        return { ok: true };
      } catch (error) {
        return actionError(error);
      }
    },

    async startZeeeOAuth(channelId) {
      try {
        const response = await apiFetch(
          `/api/channels/${encodeURIComponent(channelId)}/zeee-oauth`,
          { method: "POST" },
        );
        const data = parseJsonObject(unwrapApiData(await response.json()));
        const authorizeUrl = asString(data?.authorize_url);
        if (!authorizeUrl || !/^https?:\/\//i.test(authorizeUrl)) {
          throw new Error("Invalid Zeee authorization response");
        }
        return { ok: true, authorizeUrl };
      } catch (error) {
        return actionError(error) as ZeeeOAuthResult;
      }
    },

    async disconnectZeee() {
      let viewer: User;
      try {
        const response = await apiFetch("/api/users/me");
        const row = parseJsonObject(unwrapApiData(await response.json()));
        const user = row ? normalizeUser(row) : null;
        if (!user) throw new Error("Invalid user response");
        viewer = user;
        rememberCurrentUser(viewer);
      } catch (error) {
        return actionError(error) as ZeeeDisconnectResult;
      }
      if (viewer.zeee_connected !== true) {
        return {
          ok: true,
          revocationConfirmed: false,
          alreadyDisconnected: true,
        };
      }
      const path = viewer.zeee_revision
        ? `/api/zeee/oauth?expected_revision=${encodeURIComponent(viewer.zeee_revision)}`
        : "/api/zeee/oauth";
      let result: ZeeeDisconnectResult;
      try {
        const response = await apiFetch(path, { method: "DELETE" });
        const data = parseJsonObject(unwrapApiData(await response.json())) ?? {};
        result = {
          ok: true,
          revocationConfirmed: data.revocation_confirmed === true,
          alreadyDisconnected: data.already_disconnected === true,
        };
      } catch (error) {
        if (
          !(error instanceof ApiError) ||
          error.status === 408 ||
          error.status >= 500
        ) {
          return {
            ok: true,
            revocationConfirmed: false,
            statusUnknown: true,
          };
        }
        return actionError(error) as ZeeeDisconnectResult;
      }
      const refreshed = await refreshMeInternal();
      if (!refreshed) return { ...result, statusUnknown: true };
      if (refreshed.zeee_connected === true) return { ...result, reconnected: true };
      return result;
    },

    async listZeeeNotes(channelId, query, cursor, signal) {
      try {
        const params = new URLSearchParams({ query });
        if (cursor) params.set("cursor", cursor);
        const response = await apiFetch(
          `/api/channels/${encodeURIComponent(channelId)}/zeee-notes?${params.toString()}`,
          signal ? { signal } : {},
        );
        const catalogue = normalizeZeeeCatalogue(unwrapApiData(await response.json()));
        if (!catalogue) throw new Error("Invalid Zeee catalogue");
        return { ok: true, catalogue };
      } catch (error) {
        return actionError(error) as ZeeeCatalogueResult;
      }
    },

    async importZeeeNote(channelId, pageId) {
      try {
        const response = await apiFetch(
          `/api/channels/${encodeURIComponent(channelId)}/zeee-notes`,
          {
            method: "POST",
            body: JSON.stringify({ page_id: pageId }),
          },
        );
        const note = normalizeChannelNote(unwrapApiData(await response.json()));
        if (!note || note.channel_id !== channelId || note.zeee?.page_id !== pageId) {
          throw new Error("Invalid Zeee import response");
        }
        return { ok: true, note };
      } catch (error) {
        return actionError(error) as NoteResult;
      }
    },

    async unlinkZeeeNote(channelId, noteId, version) {
      try {
        const response = await apiFetch(
          `/api/channels/${encodeURIComponent(channelId)}/notes/${encodeURIComponent(noteId)}/zeee`,
          {
            method: "DELETE",
            body: JSON.stringify({ version }),
          },
        );
        const note = normalizeChannelNote(unwrapApiData(await response.json()));
        if (!note) throw new Error("Invalid note response");
        return { ok: true, note };
      } catch (error) {
        return actionError(error) as NoteResult;
      }
    },
  };
}
