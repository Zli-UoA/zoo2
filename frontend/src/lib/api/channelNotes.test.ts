import { describe, expect, it, vi } from "vite-plus/test";

import {
  NOTE_CONTENT_MAX_CHARS,
  NOTE_TITLE_MAX_CHARS,
  buildActiveCursor,
  createChannelNotesApi,
  isAbortError,
  parseNoteTimestamp,
  validateNoteInput,
} from "./channelNotes";
import { ApiError, createApiClient } from "./client";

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

describe("Zeee import response", () => {
  const note = { id: "n1", channel_id: "ch", zeee: { page_id: "p1" } };
  it.each([
    {},
    { ...note, id: "" },
    { ...note, channel_id: "other" },
    { ...note, zeee: { page_id: "other" } },
  ])("rejects an unconfirmed import %j", async (data) => {
    const api = createChannelNotesApi(
      createApiClient({
        baseUrl: "https://zoo.example",
        telemetry: false,
        fetch: async () => jsonResponse({ data, txid: null }),
      }),
    );
    await expect(api.linkZeee("ch", "p1")).rejects.toThrow("Unexpected Zeee import response");
  });
});

describe("validateNoteInput", () => {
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
});

describe("createChannelNotesApi", () => {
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
