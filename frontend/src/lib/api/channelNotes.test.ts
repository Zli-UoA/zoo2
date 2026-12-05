import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  ApiError,
  createApiClient,
  type ApiClient,
  type ApiEnvelope,
  type FetchLike,
} from "./client";
import {
  activeNotesCursor,
  channelNoteExpiresAt,
  channelNoteTitle,
  createChannelNotesApi,
  deletedNotesCursor,
  deletedNotesPath,
  formatRestoreDeadline,
  isUnknownCreateOutcome,
  moveNote,
  NOTE_CREATE_TIMEOUT_MS,
  NOTE_UPDATE_TIMEOUT_MS,
  NoteCreateTimeoutError,
  NoteUpdateTimeoutError,
  notesPath,
  parseDeletedAtUtc,
  trimNoteTitleWhiteSpace,
  validateNoteDraft,
  type ChannelNoteSummary,
  type DeletedChannelNoteSummary,
} from "./channelNotes";

function note(overrides: Partial<ChannelNoteSummary> = {}): ChannelNoteSummary {
  return {
    id: "note-1",
    channel_id: "channel-1",
    title: "Runbook",
    position: 3,
    version: 2,
    created_user_id: "alice",
    created_at: "2026-11-28T01:02:03.000",
    updated_at: "2026-11-28T01:02:03.000",
    order_token: "token",
    ...overrides,
  };
}

function deleted(overrides: Partial<DeletedChannelNoteSummary> = {}): DeletedChannelNoteSummary {
  return {
    ...note(),
    deleted_at: "2026-11-28T01:02:03.456",
    ...overrides,
  };
}

describe("paths and cursors", () => {
  it("builds the active and deleted note paths", () => {
    expect(notesPath("c 1")).toBe("/api/channels/c%201/notes");
    expect(deletedNotesPath("c 1")).toBe("/api/channels/c%201/notes/deleted");
  });

  it("keeps the server cursor components in their original order", () => {
    expect(activeNotesCursor(note({ id: "note 1", position: 7, order_token: "abc" }))).toBe(
      "abc 7 note 1",
    );
    expect(activeNotesCursor(note({ id: "", position: 0, order_token: "abc" }))).toBe("abc 0 ");
    expect(
      deletedNotesCursor(deleted({ id: "note 1", deleted_at: "2026-11-28T01:02:03.456" })),
    ).toBe("2026-11-28T01:02:03.456 note 1");
  });
});

describe("deleted note deadline", () => {
  it("parses the API timestamp as UTC", () => {
    expect(parseDeletedAtUtc("2026-11-28T01:02:03.456").toISOString()).toBe(
      "2026-11-28T01:02:03.456Z",
    );
    expect(channelNoteExpiresAt(deleted()).toISOString()).toBe("2026-11-29T01:02:03.456Z");
  });

  it("rejects timestamps that the API does not produce", () => {
    expect(() => parseDeletedAtUtc("2026-11-28T01:02:03Z")).toThrow();
    expect(() => parseDeletedAtUtc("2026-99-28T01:02:03.456")).toThrow();
  });

  it("formats the restore deadline in UTC without shifting the value", () => {
    expect(formatRestoreDeadline("2026-11-28T23:30:00.000")).toBe("2026/11/29 23:30 UTC");
  });
});

describe("moveNote", () => {
  const items = ["a", "b", "c", "d"];
  it("moves an item down and up while preserving the others", () => {
    expect(moveNote(items, 0, 2)).toEqual(["b", "c", "a", "d"]);
    expect(moveNote(items, 3, 1)).toEqual(["a", "d", "b", "c"]);
    expect(moveNote(items, 1, 1)).toBe(items);
  });

  it("ignores out-of-range moves", () => {
    expect(moveNote(items, -1, 2)).toBe(items);
    expect(moveNote(items, 0, 4)).toBe(items);
  });
});

describe("validateNoteDraft", () => {
  it("accepts a title trimmed to the API limit and content at the limit", () => {
    // 前後の空白を除いてちょうど 200 文字。201 文字の拒否テストと合わせて上限の両側を確認する。
    expect(
      validateNoteDraft({ title: `  ${"x".repeat(200)}  `, content: "x".repeat(100_000) }),
    ).toBeNull();
  });

  it("uses the same Unicode White_Space boundaries as Rust trim", () => {
    // Rust は U+0085 を前後から除く（199 文字）。JS の trim だけだと 201 文字になる。
    expect(validateNoteDraft({ title: `\u0085${"x".repeat(199)}\u0085`, content: "" })).toBeNull();
    // Rust は U+FEFF を除かないので、単独でも 1 文字の有効なタイトル。
    expect(validateNoteDraft({ title: "\uFEFF", content: "" })).toBeNull();
    // U+FEFF を JS trim で落とすと 200 文字に見えるが、Rust では 201 文字。
    expect(validateNoteDraft({ title: `${"x".repeat(200)}\uFEFF`, content: "" })).toBe(
      "titleTooLong",
    );
    // U+0085 だけなら Rust では空。JS trim だけだと 1 文字に見える。
    expect(validateNoteDraft({ title: "\u0085", content: "" })).toBe("titleRequired");
  });

  it("reports the first invalid field using translation keys", () => {
    expect(validateNoteDraft({ title: "   ", content: "" })).toBe("titleRequired");
    expect(validateNoteDraft({ title: "x".repeat(201), content: "" })).toBe("titleTooLong");
    expect(validateNoteDraft({ title: "Runbook", content: "x".repeat(100_001) })).toBe(
      "contentTooLong",
    );
    expect(validateNoteDraft({ title: "Runbook", content: "a\0b" })).toBe("nul");
  });

  it("keeps a valid FEFF title in display fallback", () => {
    expect(trimNoteTitleWhiteSpace("\u0085\uFEFF\u0085")).toBe("\uFEFF");
    expect(channelNoteTitle("\uFEFF", "Untitled")).toBe("\uFEFF");
    expect(channelNoteTitle("\u0085", "Untitled")).toBe("Untitled");
  });
});

describe("isUnknownCreateOutcome", () => {
  it("treats network failures, 408, and 5xx as unknown", () => {
    expect(isUnknownCreateOutcome(new TypeError("Failed to fetch"))).toBe(true);
    expect(isUnknownCreateOutcome({ status: 408 })).toBe(true);
    expect(isUnknownCreateOutcome({ status: 500 })).toBe(true);
    expect(isUnknownCreateOutcome({ status: 503 })).toBe(true);
  });

  it("does not mark a definite rejection as unknown", () => {
    expect(isUnknownCreateOutcome({ status: 400 })).toBe(false);
    expect(isUnknownCreateOutcome({ status: 403 })).toBe(false);
    expect(isUnknownCreateOutcome({ status: 409 })).toBe(false);
  });

  it("treats a create deadline as unknown but a raw abort as a definite failure", () => {
    expect(isUnknownCreateOutcome(new NoteCreateTimeoutError())).toBe(true);
    expect(isUnknownCreateOutcome(new DOMException("Aborted", "AbortError"))).toBe(false);
  });
});

describe("createChannelNotesApi", () => {
  it("passes the page cursor through the query string", async () => {
    const requestWithTx = vi.fn(async () => ({ data: [], txid: null }) as ApiEnvelope<never>);
    const client = { requestWithTx } as unknown as ApiClient;
    const api = createChannelNotesApi(client);

    await api.list("channel-1", { after: "token 3 note 1", limit: 50 });
    expect(requestWithTx).toHaveBeenCalledWith(
      "/api/channels/channel-1/notes?limit=50&after=token%203%20note%201",
      { signal: undefined },
    );

    await api.listDeleted("channel-1", { after: "2026-11-28T01:02:03.456 note 1" });
    expect(requestWithTx).toHaveBeenLastCalledWith(
      "/api/channels/channel-1/notes/deleted?limit=50&after=2026-11-28T01%3A02%3A03.456%20note%201",
      { signal: undefined },
    );
  });

  it("sends versions for updates and deletes and reorders with expected ids", async () => {
    const requestWithTx = vi.fn(async () => ({ data: {}, txid: "1" }) as ApiEnvelope<never>);
    const client = { requestWithTx } as unknown as ApiClient;
    const api = createChannelNotesApi(client);

    await api.update("channel-1", "note 1", { title: "T", content: "C", version: 4 });
    expect(requestWithTx).toHaveBeenLastCalledWith("/api/channels/channel-1/notes/note%201", {
      method: "PATCH",
      body: { title: "T", content: "C", version: 4 },
      signal: expect.any(AbortSignal),
    });

    await api.remove("channel-1", "note 1", 4);
    expect(requestWithTx).toHaveBeenLastCalledWith("/api/channels/channel-1/notes/note%201", {
      method: "DELETE",
      body: { version: 4 },
    });

    await api.reorder("channel-1", { expectedNoteIds: ["a", "b"], noteIds: ["b", "a"] });
    expect(requestWithTx).toHaveBeenLastCalledWith("/api/channels/channel-1/notes/order", {
      method: "PATCH",
      body: { expected_note_ids: ["a", "b"], note_ids: ["b", "a"] },
    });
  });

  it("creates and restores without a version body", async () => {
    const requestWithTx = vi.fn(async () => ({ data: {}, txid: "1" }) as ApiEnvelope<never>);
    const client = { requestWithTx } as unknown as ApiClient;
    const api = createChannelNotesApi(client);

    await api.create("channel-1", { title: "T", content: "C" });
    expect(requestWithTx).toHaveBeenLastCalledWith("/api/channels/channel-1/notes", {
      method: "POST",
      body: { title: "T", content: "C" },
      signal: expect.any(AbortSignal),
    });

    await api.restore("channel-1", "note 1");
    expect(requestWithTx).toHaveBeenLastCalledWith(
      "/api/channels/channel-1/notes/note%201/restore",
      { method: "POST" },
    );

    await api.getDeleted("channel-1", "note 1");
    expect(requestWithTx).toHaveBeenLastCalledWith(
      "/api/channels/channel-1/notes/deleted/note%201",
      { method: "GET" },
    );
  });
});

describe("createChannelNotesApi create deadline", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function deadlineApi(fetchMock: FetchLike) {
    return createChannelNotesApi(
      createApiClient({ baseUrl: "http://localhost", fetch: fetchMock, telemetry: false }),
    );
  }

  it("reports an unknown outcome when headers arrive but the body never completes", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<FetchLike>(async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          // 応答ヘッダーは届いたが本文が終わらない。abort も無視する模擬。
          controller.enqueue(new TextEncoder().encode('{"data":'));
        },
      });
      return new Response(body, { status: 200, headers: { "Content-Type": "application/json" } });
    });
    const api = deadlineApi(fetchMock);
    const result = api.create("channel-1", { title: "T", content: "C" }).then(
      () => ({ status: "fulfilled" as const }),
      (error: unknown) => ({ status: "rejected" as const, error }),
    );

    // 送信と本文の読み取りが始まってから、期限の直前まで待つ。
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(NOTE_CREATE_TIMEOUT_MS - 1);
    await expect(Promise.race([result, Promise.resolve("pending" as const)])).resolves.toBe(
      "pending",
    );

    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    const settled = await Promise.race([result, Promise.resolve("pending" as const)]);
    if (settled === "pending") throw new Error("create did not settle at the deadline");
    expect(settled.status).toBe("rejected");
    if (settled.status !== "rejected") return;
    expect(settled.error).toBeInstanceOf(NoteCreateTimeoutError);
    expect(isUnknownCreateOutcome(settled.error)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts the request signal and ignores a late rejection if fetch ignores abort", async () => {
    vi.useFakeTimers();
    let requestSignal: AbortSignal | undefined;
    let rejectFetch!: (error: unknown) => void;
    const fetchMock = vi.fn<FetchLike>((_input, init) => {
      requestSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        rejectFetch = reject;
      });
    });
    const api = deadlineApi(fetchMock);
    const result = api.create("channel-1", { title: "T", content: "C" }).then(
      () => ({ status: "fulfilled" as const }),
      (error: unknown) => ({ status: "rejected" as const, error }),
    );

    await vi.advanceTimersByTimeAsync(0);
    expect(requestSignal).toBeInstanceOf(AbortSignal);
    expect(requestSignal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(NOTE_CREATE_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(0);
    const settled = await Promise.race([result, Promise.resolve("pending" as const)]);
    if (settled === "pending") throw new Error("create did not settle at the deadline");
    expect(settled.status).toBe("rejected");
    if (settled.status !== "rejected") return;
    expect(settled.error).toBeInstanceOf(NoteCreateTimeoutError);
    expect(requestSignal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    // 期限後に元の要求が拒否されても、abortable が受け取るので未処理の拒否にしない。
    rejectFetch(new TypeError("late failure"));
    await vi.advanceTimersByTimeAsync(0);
  });

  it("bounds the authentication wait before the request starts", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<FetchLike>(async () => new Response("{}", { status: 200 }));
    const api = createChannelNotesApi(
      createApiClient({
        baseUrl: "http://localhost",
        getToken: () => new Promise<string | null>(() => {}),
        fetch: fetchMock,
        telemetry: false,
      }),
    );
    const result = api.create("channel-1", { title: "T", content: "C" }).then(
      () => ({ status: "fulfilled" as const }),
      (error: unknown) => ({ status: "rejected" as const, error }),
    );

    await vi.advanceTimersByTimeAsync(NOTE_CREATE_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(0);
    const settled = await Promise.race([result, Promise.resolve("pending" as const)]);
    if (settled === "pending") throw new Error("create did not settle at the deadline");
    expect(settled.status).toBe("rejected");
    if (settled.status !== "rejected") return;
    expect(settled.error).toBeInstanceOf(NoteCreateTimeoutError);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("returns a successful create before the deadline and clears the timer", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<FetchLike>(
      async () =>
        new Response(
          JSON.stringify({
            data: {
              id: "note-1",
              channel_id: "channel-1",
              title: "T",
              content: "C",
              position: 1,
              version: 1,
              created_user_id: "alice",
              created_at: "2026-11-28T01:02:03.000",
              updated_at: "2026-11-28T01:02:03.000",
            },
            txid: "1",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );
    const api = deadlineApi(fetchMock);
    const pending = api.create("channel-1", { title: "T", content: "C" });
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(pending).resolves.toMatchObject({ id: "note-1" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps a definitive rejection unchanged and clears the timer", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<FetchLike>(
      async () => new Response(JSON.stringify({ error: "conflict" }), { status: 409 }),
    );
    const api = deadlineApi(fetchMock);
    const error = await api.create("channel-1", { title: "T", content: "C" }).then(
      () => null,
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(ApiError);
    if (!(error instanceof ApiError)) return;
    expect(error.status).toBe(409);
    expect(isUnknownCreateOutcome(error)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("createChannelNotesApi update deadline", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function deadlineApi(fetchMock: FetchLike) {
    return createChannelNotesApi(
      createApiClient({ baseUrl: "http://localhost", fetch: fetchMock, telemetry: false }),
    );
  }

  it("reports an unknown outcome when headers arrive but the PATCH body never completes", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<FetchLike>(async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          // 応答ヘッダーは届いたが本文が終わらない。abort も無視する模擬。
          controller.enqueue(new TextEncoder().encode('{"data":'));
        },
      });
      return new Response(body, { status: 200, headers: { "Content-Type": "application/json" } });
    });
    const api = deadlineApi(fetchMock);
    const result = api.update("channel-1", "note-1", { title: "T", content: "C", version: 3 }).then(
      () => ({ status: "fulfilled" as const }),
      (error: unknown) => ({ status: "rejected" as const, error }),
    );

    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(NOTE_UPDATE_TIMEOUT_MS - 1);
    await expect(Promise.race([result, Promise.resolve("pending" as const)])).resolves.toBe(
      "pending",
    );

    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    const settled = await Promise.race([result, Promise.resolve("pending" as const)]);
    if (settled === "pending") throw new Error("update did not settle at the deadline");
    expect(settled.status).toBe("rejected");
    if (settled.status !== "rejected") return;
    expect(settled.error).toBeInstanceOf(NoteUpdateTimeoutError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts the PATCH signal and ignores a late rejection if fetch ignores abort", async () => {
    vi.useFakeTimers();
    let requestSignal: AbortSignal | undefined;
    let rejectFetch!: (error: unknown) => void;
    const fetchMock = vi.fn<FetchLike>((_input, init) => {
      requestSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        rejectFetch = reject;
      });
    });
    const api = deadlineApi(fetchMock);
    const result = api.update("channel-1", "note-1", { title: "T", content: "C", version: 3 }).then(
      () => ({ status: "fulfilled" as const }),
      (error: unknown) => ({ status: "rejected" as const, error }),
    );

    await vi.advanceTimersByTimeAsync(0);
    expect(requestSignal).toBeInstanceOf(AbortSignal);
    expect(requestSignal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(NOTE_UPDATE_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(0);
    const settled = await Promise.race([result, Promise.resolve("pending" as const)]);
    if (settled === "pending") throw new Error("update did not settle at the deadline");
    expect(settled.status).toBe("rejected");
    if (settled.status !== "rejected") return;
    expect(settled.error).toBeInstanceOf(NoteUpdateTimeoutError);
    expect(requestSignal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    // 期限後に元の要求が拒否されても、abortable が受け取るので未処理の拒否にしない。
    rejectFetch(new TypeError("late failure"));
    await vi.advanceTimersByTimeAsync(0);
  });

  it("keeps the timed-out result rejected when the underlying PATCH completes late", async () => {
    vi.useFakeTimers();
    let bodyController!: ReadableStreamDefaultController<Uint8Array>;
    const fetchMock = vi.fn<FetchLike>(async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          bodyController = controller;
        },
      });
      return new Response(body, { status: 200, headers: { "Content-Type": "application/json" } });
    });
    const api = deadlineApi(fetchMock);
    let resolved = false;
    const result = api.update("channel-1", "note-1", { title: "T", content: "C", version: 3 }).then(
      () => {
        resolved = true;
      },
      (error: unknown) => error,
    );

    await vi.advanceTimersByTimeAsync(NOTE_UPDATE_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(0);
    const settled = await Promise.race([result, Promise.resolve("pending" as const)]);
    expect(settled).toBeInstanceOf(NoteUpdateTimeoutError);
    expect(resolved).toBe(false);

    // 期限後に本文が完了しても、時間切れの結果を成功へ変えない。
    bodyController.enqueue(new TextEncoder().encode('{"data":{},"txid":null}'));
    bodyController.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(resolved).toBe(false);
  });

  it("returns a successful update before the deadline and clears the timer", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<FetchLike>(
      async () =>
        new Response(
          JSON.stringify({
            data: {
              id: "note-1",
              channel_id: "channel-1",
              title: "T",
              content: "C",
              position: 1,
              version: 4,
              created_user_id: "alice",
              created_at: "2026-11-28T01:02:03.000",
              updated_at: "2026-11-28T01:02:03.000",
            },
            txid: "1",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );
    const api = deadlineApi(fetchMock);
    const pending = api.update("channel-1", "note-1", { title: "T", content: "C", version: 3 });
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(pending).resolves.toMatchObject({ id: "note-1", version: 4 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps a 409 rejection unchanged and clears the timer", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<FetchLike>(
      async () => new Response(JSON.stringify({ error: "conflict" }), { status: 409 }),
    );
    const api = deadlineApi(fetchMock);
    const error = await api
      .update("channel-1", "note-1", { title: "T", content: "C", version: 3 })
      .then(
        () => null,
        (reason: unknown) => reason,
      );

    expect(error).toBeInstanceOf(ApiError);
    if (!(error instanceof ApiError)) return;
    expect(error.status).toBe(409);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
