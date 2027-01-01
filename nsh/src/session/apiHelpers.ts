import { normalizeChannelNoteSummary, normalizeUser } from "../types";
import type { Channel, ChannelNoteSummary, Row, User } from "../types";
import { ApiError } from "./contract";
import type { ApiResultInfo, NoteListResult } from "./contract";
import type { Signal } from "nsh";

export interface ApiHelpersDeps {
  apiFetch: (path: string, init?: RequestInit, retry?: boolean) => Promise<Response>;
  channels: Signal<Channel[]>;
  isCurrent: () => boolean;
  me: Signal<User | null>;
  schedulePersist: () => void;
  userRows: Map<string, User>;
  users: Signal<Record<string, User>>;
}

export interface ApiHelpers {
  actionError: (error: unknown) => ApiResultInfo;
  unwrapApiData: (raw: unknown) => unknown;
  rememberCurrentUser: (user: User) => void;
  refreshMeInternal: () => Promise<User | null>;
  listChannelNotesRequest: (channelId: string, options?: { limit?: number; after?: string }) => Promise<NoteListResult>;
}

export function createApiHelpers(deps: ApiHelpersDeps): ApiHelpers {
  const {
    me,
    users,
    channels,
    userRows,
    isCurrent,
    schedulePersist,
    apiFetch,
  } = deps;

  function actionError(error: unknown): ApiResultInfo {
    if (error instanceof ApiError) {
      const body = error.body;
      const connected =
        body && typeof body.connected === "boolean" ? body.connected : undefined;
      return {
        ok: false,
        error: error.message,
        status: error.status,
        code: error.code,
        connected,
      };
    }
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  function unwrapApiData(raw: unknown): unknown {
    if (raw && typeof raw === "object" && !Array.isArray(raw) && "data" in raw) {
      return (raw as Record<string, unknown>).data;
    }
    return raw;
  }

  function rememberCurrentUser(user: User) {
    if (!isCurrent()) return;
    me.set(user);
    userRows.set(user.id, user);
    const record: Record<string, User> = {};
    for (const [id, value] of userRows) record[id] = value;
    users.set(record);
    schedulePersist();
  }

  async function refreshMeInternal(): Promise<User | null> {
    try {
      const response = await apiFetch("/api/users/me");
      const raw: unknown = await response.json();
      const row: Row =
        raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Row) : {};
      const user = normalizeUser(row);
      if (!user || !isCurrent()) return null;
      rememberCurrentUser(user);
      return user;
    } catch {
      return null;
    }
  }

  async function listChannelNotesRequest(
    channelId: string,
    options?: { limit?: number; after?: string },
  ): Promise<NoteListResult> {
    try {
      const params = new URLSearchParams();
      if (options?.limit !== undefined) params.set("limit", String(options.limit));
      if (options?.after !== undefined) params.set("after", options.after);
      const query = params.toString();
      const response = await apiFetch(
        `/api/channels/${encodeURIComponent(channelId)}/notes${query ? `?${query}` : ""}`,
      );
      const data = unwrapApiData(await response.json());
      if (!Array.isArray(data)) throw new Error("Invalid notes response");
      const notes: ChannelNoteSummary[] = [];
      for (const entry of data) {
        const note = normalizeChannelNoteSummary(entry);
        if (note) notes.push(note);
      }
      return { ok: true, notes };
    } catch (error) {
      return actionError(error) as NoteListResult;
    }
  }

  return {
    actionError,
    unwrapApiData,
    rememberCurrentUser,
    refreshMeInternal,
    listChannelNotesRequest,
  };
}
