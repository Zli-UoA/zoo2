import { describe, expect, it, vi } from "vite-plus/test";

import {
  DELETED_NOTE_RETENTION_MS,
  NOTE_CONTENT_MAX_CHARS,
  NOTE_TITLE_MAX_CHARS,
  buildActiveCursor,
  buildDeletedCursor,
  countCodePoints,
  createChannelNotesApi,
  getDeletedNoteExpiresAt,
  isAbortError,
  parseNoteTimestamp,
  trimRustWhitespace,
  validateNoteInput,
  type DeletedNoteSummary,
  type NoteDetail,
  type NoteSummary,
} from "./channelNotes";
import { ApiError, createApiClient, type FetchLike } from "./client";

const RUST_WHITE_SPACE_CHARS = [
  "\u0009",
  "\u000A",
  "\u000B",
  "\u000C",
  "\u000D",
  "\u0020",
  "\u0085",
  "\u00A0",
  "\u1680",
  "\u2000",
  "\u2001",
  "\u2002",
  "\u2003",
  "\u2004",
  "\u2005",
  "\u2006",
  "\u2007",
  "\u2008",
  "\u2009",
  "\u200A",
  "\u2028",
  "\u2029",
  "\u202F",
  "\u205F",
  "\u3000",
] as const;

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function makeSummary(overrides: Partial<NoteSummary> = {}): NoteSummary {
  return {
    id: "note-1",
    channel_id: "ch-1",
    title: "Runbook",
    position: 0,
    version: 1,
    created_user_id: "user-1",
    created_at: "2026-12-06T10:00:00",
    updated_at: "2026-12-06T10:00:00",
    order_token: "abc123",
    ...overrides,
  };
}

function makeDeletedSummary(overrides: Partial<DeletedNoteSummary> = {}): DeletedNoteSummary {
  return {
    id: "note-1",
    channel_id: "ch-1",
    title: "Deleted Runbook",
    position: 0,
    version: 2,
    created_user_id: "user-1",
    created_at: "2026-12-06T10:00:00",
    updated_at: "2026-12-06T11:00:00",
    deleted_at: "2026-12-06T12:00:00.123",
    ...overrides,
  };
}

function makeDetail(overrides: Partial<NoteDetail> = {}): NoteDetail {
  return {
    id: "note-1",
    channel_id: "ch-1",
    title: "Runbook",
    content: "body",
    position: 0,
    version: 1,
    created_user_id: "user-1",
    created_at: "2026-12-06T10:00:00",
    updated_at: "2026-12-06T10:00:00",
    ...overrides,
  };
}

describe("trimRustWhitespace & countCodePoints", () => {
  it("trims all 25 Unicode White_Space characters including U+0085 NEL", () => {
    for (const ch of RUST_WHITE_SPACE_CHARS) {
      expect(trimRustWhitespace(`${ch}hello${ch}`)).toBe("hello");
      expect(trimRustWhitespace(ch.repeat(3))).toBe("");
    }
    expect(
      trimRustWhitespace(
        `${RUST_WHITE_SPACE_CHARS.join("")}core${RUST_WHITE_SPACE_CHARS.join("")}`,
      ),
    ).toBe("core");
  });

  it("does NOT trim U+FEFF BOM or U+200B zero-width space (matching Rust str::trim)", () => {
    expect(trimRustWhitespace("\uFEFF")).toBe("\uFEFF");
    expect(trimRustWhitespace("\uFEFFhello\uFEFF")).toBe("\uFEFFhello\uFEFF");
    expect(trimRustWhitespace("\u200B")).toBe("\u200B");
    expect(trimRustWhitespace(" \uFEFF ")).toBe("\uFEFF");
  });

  it("counts Unicode scalar code points rather than UTF-16 code units", () => {
    expect(countCodePoints("")).toBe(0);
    expect(countCodePoints("abc")).toBe(3);
    expect(countCodePoints("😀")).toBe(1);
    expect(countCodePoints("😀".repeat(200))).toBe(200);
    expect(countCodePoints("日本語🎉")).toBe(4);
  });
});

describe("validateNoteInput", () => {
  it("accepts valid trimmed titles and empty or boundary-length content", () => {
    expect(validateNoteInput({ title: "  Runbook  ", content: "" })).toEqual({
      ok: true,
      trimmedTitle: "Runbook",
    });
    expect(
      validateNoteInput({ title: "\u0085a\u3000", content: "x".repeat(NOTE_CONTENT_MAX_CHARS) }),
    ).toEqual({
      ok: true,
      trimmedTitle: "a",
    });
    expect(validateNoteInput({ title: "\uFEFF", content: "" })).toEqual({
      ok: true,
      trimmedTitle: "\uFEFF",
    });
  });

  it("handles exact title length boundaries including astral surrogate pairs", () => {
    const exactAscii = "a".repeat(NOTE_TITLE_MAX_CHARS);
    expect(validateNoteInput({ title: `  ${exactAscii}  `, content: "" })).toEqual({
      ok: true,
      trimmedTitle: exactAscii,
    });

    const exactEmoji = "😀".repeat(NOTE_TITLE_MAX_CHARS);
    expect(validateNoteInput({ title: exactEmoji, content: "" })).toEqual({
      ok: true,
      trimmedTitle: exactEmoji,
    });

    expect(validateNoteInput({ title: "a".repeat(NOTE_TITLE_MAX_CHARS + 1), content: "" })).toEqual(
      {
        ok: false,
        error: "titleTooLong",
      },
    );

    expect(
      validateNoteInput({ title: "😀".repeat(NOTE_TITLE_MAX_CHARS + 1), content: "" }),
    ).toEqual({
      ok: false,
      error: "titleTooLong",
    });
  });

  it("rejects empty or Rust-whitespace-only titles", () => {
    expect(validateNoteInput({ title: "", content: "body" })).toEqual({
      ok: false,
      error: "titleRequired",
    });
    expect(validateNoteInput({ title: " \t\r\n\u0085\u3000", content: "body" })).toEqual({
      ok: false,
      error: "titleRequired",
    });
  });

  it("rejects NUL in raw title (even outside trimmed area) and in content", () => {
    expect(validateNoteInput({ title: "abc\0def", content: "" })).toEqual({
      ok: false,
      error: "nulNotAllowed",
    });
    expect(validateNoteInput({ title: "\0abc", content: "" })).toEqual({
      ok: false,
      error: "nulNotAllowed",
    });
    expect(validateNoteInput({ title: "valid", content: "before\0after" })).toEqual({
      ok: false,
      error: "nulNotAllowed",
    });
  });

  it("rejects content exceeding 100,000 code points including astral characters", () => {
    expect(
      validateNoteInput({ title: "valid", content: "x".repeat(NOTE_CONTENT_MAX_CHARS + 1) }),
    ).toEqual({
      ok: false,
      error: "contentTooLong",
    });

    expect(
      validateNoteInput({ title: "valid", content: "😀".repeat(NOTE_CONTENT_MAX_CHARS) }),
    ).toEqual({
      ok: true,
      trimmedTitle: "valid",
    });
  });

  it("enforces deterministic validation priority matching backend validate()", () => {
    expect(validateNoteInput({ title: "   ", content: "\0" })).toEqual({
      ok: false,
      error: "titleRequired",
    });
    expect(validateNoteInput({ title: "a".repeat(201), content: "\0" })).toEqual({
      ok: false,
      error: "titleTooLong",
    });
    expect(
      validateNoteInput({ title: "valid", content: `\0${"x".repeat(NOTE_CONTENT_MAX_CHARS + 5)}` }),
    ).toEqual({
      ok: false,
      error: "nulNotAllowed",
    });
  });

  it("satisfies metamorphic whitespace-wrapping and NUL-poisoning properties", () => {
    const rng = mulberry32(0xc0ffee01);
    const chars = ["a", "Z", "日", "😀", "-", "_"];

    for (let i = 0; i < 100; i += 1) {
      const len = 1 + Math.floor(rng() * 30);
      let core = "";
      for (let j = 0; j < len; j += 1) {
        core += chars[Math.floor(rng() * chars.length)];
      }
      const wsLeft = RUST_WHITE_SPACE_CHARS[Math.floor(rng() * RUST_WHITE_SPACE_CHARS.length)];
      const wsRight = RUST_WHITE_SPACE_CHARS[Math.floor(rng() * RUST_WHITE_SPACE_CHARS.length)];
      const base = validateNoteInput({ title: core, content: "ok" });
      const wrapped = validateNoteInput({ title: `${wsLeft}${core}${wsRight}`, content: "ok" });
      expect(wrapped).toEqual(base);

      const poisonedTitle = validateNoteInput({ title: `${core}\0`, content: "ok" });
      expect(poisonedTitle).toEqual({ ok: false, error: "nulNotAllowed" });
      const poisonedContent = validateNoteInput({ title: core, content: `ok\0` });
      expect(poisonedContent).toEqual({ ok: false, error: "nulNotAllowed" });
    }
  });
});

describe("cursors & timestamps", () => {
  it("builds active cursor preserving trailing space when id is empty and spaces inside id", () => {
    expect(buildActiveCursor({ order_token: "tok", position: 42, id: "note-1" })).toBe(
      "tok 42 note-1",
    );
    expect(buildActiveCursor({ order_token: "tok", position: 0, id: "" })).toBe("tok 0 ");
    expect(buildActiveCursor({ order_token: "tok", position: -5, id: "a b c" })).toBe(
      "tok -5 a b c",
    );
  });

  it("builds deleted cursor preserving trailing space when id is empty and spaces inside id", () => {
    expect(buildDeletedCursor({ deleted_at: "2026-12-06T12:00:00.000", id: "note-1" })).toBe(
      "2026-12-06T12:00:00.000 note-1",
    );
    expect(buildDeletedCursor({ deleted_at: "2026-12-06T12:00:00.000", id: "" })).toBe(
      "2026-12-06T12:00:00.000 ",
    );
    expect(
      buildDeletedCursor({ deleted_at: "2026-12-06T12:00:00.000", id: "id with spaces" }),
    ).toBe("2026-12-06T12:00:00.000 id with spaces");
  });

  it("round-trips cursors with Rust split_once(' ') semantics across random IDs", () => {
    const rng = mulberry32(0x12345678);
    const idAlphabet = ["a", "0", " ", "-", "_", "日本語", "😀"];

    for (let i = 0; i < 100; i += 1) {
      const idLen = Math.floor(rng() * 12);
      let id = "";
      for (let j = 0; j < idLen; j += 1) {
        id += idAlphabet[Math.floor(rng() * idAlphabet.length)];
      }
      const pos = Math.floor(rng() * 1000) - 500;
      const token = `tok${i}`;
      const activeCursor = buildActiveCursor({ order_token: token, position: pos, id });
      const firstSpace = activeCursor.indexOf(" ");
      const secondSpace = activeCursor.indexOf(" ", firstSpace + 1);
      expect(activeCursor.slice(0, firstSpace)).toBe(token);
      expect(Number(activeCursor.slice(firstSpace + 1, secondSpace))).toBe(pos);
      expect(activeCursor.slice(secondSpace + 1)).toBe(id);

      const deletedAt = "2026-12-06T03:04:05.678";
      const deletedCursor = buildDeletedCursor({ deleted_at: deletedAt, id });
      const dSpace = deletedCursor.indexOf(" ");
      expect(deletedCursor.slice(0, dSpace)).toBe(deletedAt);
      expect(deletedCursor.slice(dSpace + 1)).toBe(id);
    }
  });

  it("parses naive UTC timestamps and already-zoned timestamps without double-Z", () => {
    expect(parseNoteTimestamp("2026-12-06T12:34:56").toISOString()).toBe(
      "2026-12-06T12:34:56.000Z",
    );
    expect(parseNoteTimestamp("2026-12-06 12:34:56.789").toISOString()).toBe(
      "2026-12-06T12:34:56.789Z",
    );
    expect(parseNoteTimestamp("2026-12-06T12:34:56.789Z").toISOString()).toBe(
      "2026-12-06T12:34:56.789Z",
    );
    expect(parseNoteTimestamp("2026-12-06T21:34:56+09:00").toISOString()).toBe(
      "2026-12-06T12:34:56.000Z",
    );
  });

  it("computes deleted note expiry as exact UTC +24h (DST-invariant) and null on invalid input", () => {
    // Spanning US DST spring-forward date (2026-03-08)
    const deletedAt = "2026-03-08T01:30:00.250";
    const expiresAt = getDeletedNoteExpiresAt(deletedAt);
    expect(expiresAt).not.toBeNull();
    expect(expiresAt!.getTime() - parseNoteTimestamp(deletedAt).getTime()).toBe(
      DELETED_NOTE_RETENTION_MS,
    );
    expect(expiresAt!.toISOString()).toBe("2026-03-09T01:30:00.250Z");

    expect(getDeletedNoteExpiresAt("not-a-timestamp")).toBeNull();
    expect(getDeletedNoteExpiresAt("")).toBeNull();
  });
});

describe("isAbortError", () => {
  it("detects DOMException AbortError and plain Error named AbortError", () => {
    expect(isAbortError(new DOMException("aborted", "AbortError"))).toBe(true);
    expect(isAbortError(new DOMException("timeout", "TimeoutError"))).toBe(false);
    const err = new Error("cancelled");
    err.name = "AbortError";
    expect(isAbortError(err)).toBe(true);
    expect(isAbortError(new Error("network"))).toBe(false);
    expect(isAbortError(new ApiError(500, "boom"))).toBe(false);
    expect(isAbortError(null)).toBe(false);
    expect(isAbortError(undefined)).toBe(false);
    expect(isAbortError("AbortError")).toBe(false);
  });
});

describe("createChannelNotesApi", () => {
  it("calls all 8 endpoints with properly encoded paths, methods, queries, bodies, and AbortSignal", async () => {
    const calls: Array<{
      url: string;
      method: string;
      body: string | undefined;
      signal: AbortSignal | undefined;
    }> = [];
    const responses: Response[] = [
      jsonResponse({ data: [makeSummary()], txid: null }),
      jsonResponse({ data: [makeDeletedSummary()], txid: null }),
      jsonResponse({ data: makeDetail(), txid: null }),
      jsonResponse({ data: makeDetail({ deleted_at: "2026-12-06T12:00:00.000" }), txid: null }),
      jsonResponse({ data: makeDetail({ id: "created-1" }), txid: "tx-1" }),
      jsonResponse({ data: makeDetail({ version: 2 }), txid: "tx-2" }),
      jsonResponse({ data: { deleted: true }, txid: "tx-3" }),
      jsonResponse({ data: makeDetail({ version: 3 }), txid: "tx-4" }),
      jsonResponse({ data: { updated: true }, txid: "tx-5" }),
    ];

    const fetchMock: FetchLike = vi.fn(async (input: string, init?: RequestInit) => {
      calls.push({
        url: input,
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : undefined,
        signal: init?.signal ?? undefined,
      });
      const next = responses.shift();
      if (!next) throw new Error("Unexpected fetch call");
      return next;
    });

    const client = createApiClient({
      baseUrl: "https://zoo.example",
      fetch: fetchMock,
      telemetry: false,
      getToken: () => "tok-1",
    });
    const api = createChannelNotesApi(client);
    const controller = new AbortController();

    const list = await api.listNotes("ch/1", {
      limit: 50,
      after: "tok 10 note 1",
      signal: controller.signal,
    });
    expect(list).toHaveLength(1);

    const deleted = await api.listDeletedNotes("ch/1", {
      limit: 25,
      after: "2026-12-06T12:00:00.000 note-1",
      signal: controller.signal,
    });
    expect(deleted).toHaveLength(1);

    const detail = await api.getNote("ch/1", "note/with space#1", { signal: controller.signal });
    expect(detail.id).toBe("note-1");

    const deletedDetail = await api.getDeletedNote("ch/1", "note/with space#1", {
      signal: controller.signal,
    });
    expect(deletedDetail.deleted_at).toBe("2026-12-06T12:00:00.000");

    const created = await api.createNote(
      "ch/1",
      { title: "New", content: "Body" },
      { signal: controller.signal },
    );
    expect(created.id).toBe("created-1");

    const updated = await api.updateNote(
      "ch/1",
      "note/1",
      { title: "Up", content: "Body2", version: 1 },
      { signal: controller.signal },
    );
    expect(updated.version).toBe(2);

    const removed = await api.deleteNote(
      "ch/1",
      "note/1",
      { version: 2 },
      { signal: controller.signal },
    );
    expect(removed).toEqual({ deleted: true });

    const restored = await api.restoreNote("ch/1", "note/1", { signal: controller.signal });
    expect(restored.version).toBe(3);

    const reordered = await api.reorderNotes(
      "ch/1",
      { expected_note_ids: ["a", "b"], note_ids: ["b", "a"] },
      { signal: controller.signal },
    );
    expect(reordered).toEqual({ updated: true });

    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ["GET", "https://zoo.example/api/channels/ch%2F1/notes?limit=50&after=tok+10+note+1"],
      [
        "GET",
        "https://zoo.example/api/channels/ch%2F1/notes/deleted?limit=25&after=2026-12-06T12%3A00%3A00.000+note-1",
      ],
      ["GET", "https://zoo.example/api/channels/ch%2F1/notes/note%2Fwith%20space%231"],
      ["GET", "https://zoo.example/api/channels/ch%2F1/notes/deleted/note%2Fwith%20space%231"],
      ["POST", "https://zoo.example/api/channels/ch%2F1/notes"],
      ["PATCH", "https://zoo.example/api/channels/ch%2F1/notes/note%2F1"],
      ["DELETE", "https://zoo.example/api/channels/ch%2F1/notes/note%2F1"],
      ["POST", "https://zoo.example/api/channels/ch%2F1/notes/note%2F1/restore"],
      ["PATCH", "https://zoo.example/api/channels/ch%2F1/notes/order"],
    ]);

    expect(JSON.parse(calls[4]!.body!)).toEqual({ title: "New", content: "Body" });
    expect(JSON.parse(calls[5]!.body!)).toEqual({ title: "Up", content: "Body2", version: 1 });
    expect(JSON.parse(calls[6]!.body!)).toEqual({ version: 2 });
    expect(JSON.parse(calls[8]!.body!)).toEqual({
      expected_note_ids: ["a", "b"],
      note_ids: ["b", "a"],
    });
    for (const call of calls) {
      expect(call.signal).toBe(controller.signal);
    }
  });

  it("omits query string when omitted, and serializes limit-only or after-only queries accurately", async () => {
    const urls: string[] = [];
    const client = createApiClient({
      baseUrl: "https://zoo.example",
      telemetry: false,
      fetch: async (input) => {
        urls.push(input);
        return jsonResponse({ data: [], txid: null });
      },
    });
    const api = createChannelNotesApi(client);

    await api.listNotes("ch-1");
    await api.listNotes("ch-1", { limit: 10 });
    await api.listNotes("ch-1", { after: "tok 1 n1" });
    await api.listDeletedNotes("ch-1");

    expect(urls).toEqual([
      "https://zoo.example/api/channels/ch-1/notes",
      "https://zoo.example/api/channels/ch-1/notes?limit=10",
      "https://zoo.example/api/channels/ch-1/notes?after=tok+1+n1",
      "https://zoo.example/api/channels/ch-1/notes/deleted",
    ]);
  });

  it("propagates ApiError with status and Retry-After across HTTP error codes", async () => {
    for (const status of [400, 401, 403, 404, 408, 409, 429, 500, 503]) {
      const client = createApiClient({
        baseUrl: "https://zoo.example",
        telemetry: false,
        onUnauthorized: () => {},
        fetch: async () =>
          jsonResponse(
            { error: `HTTP ${status}` },
            status,
            status === 429 ? { "Retry-After": "12" } : undefined,
          ),
      });
      const api = createChannelNotesApi(client);

      await expect(api.listNotes("ch-1")).rejects.toSatisfy((error: unknown) => {
        if (!(error instanceof ApiError)) return false;
        if (error.status !== status) return false;
        if (status === 429 && error.retryAfter !== 12) return false;
        return true;
      });
    }
  });

  it("rejects malformed or non-JSON envelopes on GET list and detail endpoints", async () => {
    for (const raw of [
      "<html>502</html>",
      "{}",
      JSON.stringify({ data: "not-an-array", txid: null }),
    ]) {
      const client = createApiClient({
        baseUrl: "https://zoo.example",
        telemetry: false,
        fetch: async () => new Response(raw, { status: 200 }),
      });
      const api = createChannelNotesApi(client);
      await expect(api.listNotes("ch-1")).rejects.toThrow();
    }

    for (const badData of [null, [], "primitive", 42]) {
      const client = createApiClient({
        baseUrl: "https://zoo.example",
        telemetry: false,
        fetch: async () => jsonResponse({ data: badData, txid: null }),
      });
      const api = createChannelNotesApi(client);
      await expect(api.getNote("ch-1", "n1")).rejects.toThrow(
        "Expected an object in the API response",
      );
    }

    const badArrayClient = createApiClient({
      baseUrl: "https://zoo.example",
      telemetry: false,
      fetch: async () => jsonResponse({ data: {}, txid: null }),
    });
    await expect(createChannelNotesApi(badArrayClient).listNotes("ch-1")).rejects.toThrow(
      "Expected an array in the API response",
    );
  });

  it("rejects immediately when passed an already-aborted signal", async () => {
    const fetchMock = vi.fn();
    const client = createApiClient({
      baseUrl: "https://zoo.example",
      telemetry: false,
      fetch: fetchMock,
    });
    const api = createChannelNotesApi(client);
    const controller = new AbortController();
    controller.abort();

    await expect(api.listNotes("ch-1", { signal: controller.signal })).rejects.toSatisfy(
      isAbortError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
