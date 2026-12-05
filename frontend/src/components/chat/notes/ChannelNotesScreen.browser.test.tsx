import "../../../styles.css";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useLayoutEffect, type ComponentProps } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { http, HttpResponse } from "msw";
import { page } from "vite-plus/test/browser/context";

import {
  NoteUpdateTimeoutError,
  type ChannelNote,
  type ChannelNoteSummary,
  type DeletedChannelNote,
  type DeletedChannelNoteSummary,
} from "../../../lib/api/channelNotes";
import { DEFAULT_CONFIG } from "../../../lib/config";
import { resetNotesCreateBlockedForTests } from "../../../lib/notesCreateGuard";
import { mockServer, startMockServer } from "../../../test/browser-setup";
import { LocaleProvider } from "../../i18n/LocaleProvider";
import { ChannelNotesScreen } from "./ChannelNotesScreen";

const navigation = vi.hoisted(() => ({
  shouldBlock: null as (() => boolean) | null,
}));

/**
 * ヘルパーの最終確認後、呼び出し元の `await` が再開するまでの間へ処理を差し込む。
 * 実装はそのまま使い、マイクロタスクの境界だけをテストから制御する。
 */
const activePagesControl = vi.hoisted(() => ({
  afterFetchAll: null as (() => void | Promise<void>) | null,
}));
vi.mock("./activeNotePages", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./activeNotePages")>();
  return {
    ...actual,
    fetchAllActiveNotePages: async (
      ...args: Parameters<typeof actual.fetchAllActiveNotePages>
    ): Promise<Awaited<ReturnType<typeof actual.fetchAllActiveNotePages>>> => {
      const result = await actual.fetchAllActiveNotePages(...args);
      const afterFetchAll = activePagesControl.afterFetchAll;
      activePagesControl.afterFetchAll = null;
      await afterFetchAll?.();
      return result;
    },
  };
});

/**
 * 製品の API クライアントをそのまま使い、削除確認の開始だけを API 呼び出し境界で
 * 観測する。MSW ハンドラーへの到達は、認証ヘッダーの準備中に中断されると
 * 起きないため、開始の証拠に使わない。
 */
const notesApiControl = vi.hoisted(() => ({
  onGetDeleted: null as (() => void) | null,
  updateError: null as Error | null,
  updates: 0,
}));
vi.mock("../../../lib/api/channelNotes", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/api/channelNotes")>();
  return {
    ...actual,
    createChannelNotesApi: (client: Parameters<typeof actual.createChannelNotesApi>[0]) => {
      const api = actual.createChannelNotesApi(client);
      return {
        ...api,
        getDeleted: (...args: Parameters<typeof api.getDeleted>) => {
          notesApiControl.onGetDeleted?.();
          return api.getDeleted(...args);
        },
        update: (...args: Parameters<typeof api.update>) => {
          notesApiControl.updates += 1;
          const error = notesApiControl.updateError;
          if (error) {
            notesApiControl.updateError = null;
            return Promise.reject(error);
          }
          return api.update(...args);
        },
      };
    },
  };
});

/**
 * 認証ヘッダーの準備だけを保留し、送信前の中断順序を実装に依存せず固定する。
 * 製品コードにテスト専用のフラグは置かない。
 */
const authGate = vi.hoisted(() => ({
  enabled: false,
  started: 0,
  released: false,
  waiters: [] as Array<() => void>,
}));
vi.mock("../../../lib/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/auth")>();
  return {
    ...actual,
    getToken: async (...args: Parameters<typeof actual.getToken>) => {
      if (authGate.enabled) {
        authGate.started += 1;
        await new Promise<void>((resolve) => {
          if (authGate.released) resolve();
          else authGate.waiters.push(resolve);
        });
      }
      return actual.getToken(...args);
    },
  };
});

function releaseAuthGate() {
  authGate.released = true;
  const waiters = authGate.waiters;
  authGate.waiters = [];
  for (const release of waiters) release();
}

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useBlocker: (options?: { shouldBlockFn?: () => boolean }) => {
    navigation.shouldBlock = options?.shouldBlockFn ?? null;
  },
}));

vi.mock("../../../lib/electric/collections-context", async (importOriginal) => {
  // 毎 render で新しい config を返すと API の useMemo が変わり、一覧 effect が
  // 再起動して Maximum update depth になる。モジュールで 1 度だけ作る。
  const config = { ...DEFAULT_CONFIG, telemetryEnabled: false };
  return {
    ...(await importOriginal<typeof import("../../../lib/electric/collections-context")>()),
    useCollections: () => ({ config }),
  };
});

const CHANNEL = "11111111-1111-4111-8111-111111111111";
const TIMESTAMP = "2026-11-28T01:02:03.000";
const clipboard = { writeText: vi.fn(async () => {}) };

function summary(index: number, overrides: Partial<ChannelNoteSummary> = {}): ChannelNoteSummary {
  return {
    id: `note-${index}`,
    channel_id: CHANNEL,
    title: `Note ${index}`,
    position: index,
    version: 1,
    created_user_id: "alice",
    created_at: TIMESTAMP,
    updated_at: TIMESTAMP,
    order_token: "token-a",
    ...overrides,
  };
}

function noteBody(id: string, content: string, overrides: Partial<ChannelNote> = {}): ChannelNote {
  return {
    id,
    channel_id: CHANNEL,
    title: `Note ${id}`,
    content,
    position: 0,
    version: 1,
    created_user_id: "alice",
    created_at: TIMESTAMP,
    updated_at: TIMESTAMP,
    ...overrides,
  };
}

function deletedSummary(
  id: string,
  overrides: Partial<DeletedChannelNoteSummary> = {},
): DeletedChannelNoteSummary {
  return {
    ...summary(0, { id, title: `Deleted ${id}` }),
    deleted_at: "2026-11-27T12:00:00.000",
    ...overrides,
  };
}

function deletedBody(id: string, content: string): DeletedChannelNote {
  return {
    ...noteBody(id, content),
    deleted_at: "2026-11-27T12:00:00.000",
  };
}

function envelope<T>(data: T) {
  return HttpResponse.json({ data, txid: null });
}

/** 保留中の microtask と React の更新を流す。実時間は待たず、遅延応答の後始末に使う。 */
async function flushUpdates() {
  await act(async () => {
    await Promise.resolve();
  });
}

interface FetchCall {
  method: string;
  url: string;
  signal: AbortSignal | null;
  /** fetch の失敗、またはクライアント側の応答読み取り完了まで解決しない。 */
  done: Promise<void>;
}

/**
 * クライアント側の fetch を観測する。MSW のハンドラーが応答を返したかではなく、
 * ページが応答を読み終えたか（空本文を含む）、中断されたかを待てるようにする。
 * スパイは afterEach の vi.restoreAllMocks() で戻す。
 */
function spyFetch(): FetchCall[] {
  const calls: FetchCall[] = [];
  const original = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const signal = init?.signal ?? (input instanceof Request ? input.signal : null);
    let settle!: () => void;
    const done = new Promise<void>((resolve) => {
      settle = resolve;
    });
    calls.push({
      method: request.method.toUpperCase(),
      url: request.url,
      signal: signal ?? null,
      done,
    });
    let response: Response;
    try {
      response = await original(input, init);
    } catch (error) {
      settle();
      throw error;
    }
    // API クライアントは空本文の応答も含めて必ず text() を呼ぶ。
    // その完了（または中断による reject）まで done を解決しない。
    return new Proxy(response, {
      get(target, property) {
        if (property === "text" || property === "json") {
          return async () => {
            try {
              return property === "text" ? await target.text() : await target.json();
            } finally {
              settle();
            }
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Response;
  });
  return calls;
}

/** fetch のクライアント側完了と呼び出し元の後続処理を待ち、React 更新を流す。 */
async function settleFetch(call: FetchCall) {
  await act(async () => {
    await call.done;
    await Promise.resolve();
    await Promise.resolve();
  });
  await flushUpdates();
}

/** 保存完了後は編集画面が閉じてから、保存した本文を確かめる。 */
async function expectSavedBody(text: string) {
  await waitFor(() => expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull());
  expect(await screen.findByText(text)).toBeVisible();
}

function renderNotes(
  overrides: Partial<ComponentProps<typeof ChannelNotesScreen>> = {},
): ReturnType<typeof render> & { props: ComponentProps<typeof ChannelNotesScreen> } {
  const props: ComponentProps<typeof ChannelNotesScreen> = {
    channelId: CHANNEL,
    currentUserId: "alice",
    canRead: true,
    canWrite: true,
    isMember: true,
    isArchived: false,
    ...overrides,
  };
  const view = render(
    <LocaleProvider>
      <div style={{ display: "flex", height: 700, width: 1024 }}>
        <ChannelNotesScreen {...props} />
      </div>
    </LocaleProvider>,
  );
  return { ...view, props };
}

function updateProps(
  view: ReturnType<typeof renderNotes>,
  overrides: Partial<ComponentProps<typeof ChannelNotesScreen>>,
) {
  const props = { ...view.props, ...overrides };
  view.rerender(
    <LocaleProvider>
      <div style={{ display: "flex", height: 700, width: 1024 }}>
        <ChannelNotesScreen {...props} />
      </div>
    </LocaleProvider>,
  );
  view.props = props;
}

/**
 * 同じ commit の layout フェーズで DOM を観測する。passive effect の後片付けより
 * 前に、権限変更が描画へ反映されているかを確かめるために使う。
 */
function MembershipCommitProbe({
  isMember,
  onCommit,
}: {
  isMember: boolean;
  onCommit: () => void;
}) {
  useLayoutEffect(() => {
    if (!isMember) onCommit();
  }, [isMember, onCommit]);
  return null;
}

beforeEach(async () => {
  resetNotesCreateBlockedForTests();
  notesApiControl.onGetDeleted = null;
  notesApiControl.updateError = null;
  notesApiControl.updates = 0;
  authGate.enabled = false;
  authGate.started = 0;
  authGate.released = false;
  authGate.waiters = [];
  await startMockServer();
  await page.viewport(1024, 800);
  navigation.shouldBlock = null;
  clipboard.writeText.mockClear();
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: clipboard,
  });
});

afterEach(() => {
  activePagesControl.afterFetchAll = null;
  notesApiControl.onGetDeleted = null;
  notesApiControl.updateError = null;
  notesApiControl.updates = 0;
  releaseAuthGate();
  authGate.enabled = false;
  vi.restoreAllMocks();
});

it("shows the note list and fetches only the selected note body", async () => {
  const listRequests: string[] = [];
  const detailRequests: string[] = [];
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", ({ request }) => {
      listRequests.push(new URL(request.url).search);
      return envelope([summary(0), summary(1)]);
    }),
    http.get("*/api/channels/:channelId/notes/:noteId", ({ params }) => {
      detailRequests.push(String(params.noteId));
      return envelope(noteBody(String(params.noteId), `Body ${String(params.noteId)}`));
    }),
  );

  renderNotes();
  await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));

  expect(await screen.findByText("Body note-0")).toBeVisible();
  expect(listRequests).toEqual(["?limit=50"]);
  expect(detailRequests).toEqual(["note-0"]);
  expect(screen.queryByText("Body note-1")).toBeNull();
});

it("switches from the list to the body and back on a narrow screen", async () => {
  await page.viewport(390, 844);
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(noteBody("note-0", "Mobile body")),
    ),
  );

  renderNotes();
  expect(screen.queryByRole("button", { name: "ノート一覧に戻る" })).toBeNull();
  await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
  expect(await screen.findByText("Mobile body")).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "ノート一覧に戻る" }));
  expect(await screen.findByRole("button", { name: "Note 0" })).toBeVisible();
  expect(screen.queryByText("Mobile body")).toBeNull();
});

it("keeps the server order and uses the last item as the page cursor", async () => {
  const cursors: string[] = [];
  const firstPage = Array.from({ length: 50 }, (_, index) =>
    summary(index, { order_token: "token-a" }),
  );
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", ({ request }) => {
      const url = new URL(request.url);
      const after = url.searchParams.get("after");
      cursors.push(after ?? "");
      return after
        ? envelope([
            summary(50, { order_token: "token-b" }),
            summary(51, { order_token: "token-b" }),
          ])
        : envelope(firstPage);
    }),
  );

  renderNotes();
  await screen.findByRole("button", { name: "Note 0" });
  await userEvent.click(screen.getByRole("button", { name: "さらに読み込む" }));

  expect(await screen.findByRole("button", { name: "Note 51" })).toBeVisible();
  expect(cursors).toEqual(["", "token-a 49 note-49"]);
  const titles = screen.getAllByRole("listitem").map((item) => item.textContent);
  expect(titles[0]).toContain("Note 0");
  expect(titles.at(-1)).toContain("Note 51");
});

it("reloads from the first page when the page cursor becomes stale", async () => {
  let firstPageRequests = 0;
  let secondPageRequests = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", ({ request }) => {
      const url = new URL(request.url);
      if (!url.searchParams.get("after")) {
        firstPageRequests += 1;
        return envelope(
          firstPageRequests === 1
            ? Array.from({ length: 50 }, (_, index) => summary(index))
            : [summary(0, { title: "Reloaded note" })],
        );
      }
      secondPageRequests += 1;
      return new HttpResponse(null, { status: 409 });
    }),
  );

  renderNotes();
  await screen.findByRole("button", { name: "Note 0" });
  await userEvent.click(screen.getByRole("button", { name: "さらに読み込む" }));

  expect(
    await screen.findByText("一覧が更新されたため、先頭から読み込み直しました。"),
  ).toBeVisible();
  expect(await screen.findByRole("button", { name: "Reloaded note" })).toBeVisible();
  expect(secondPageRequests).toBe(1);
  expect(firstPageRequests).toBe(2);
});

it("does not announce a load-more reload when the first page retry fails", async () => {
  let firstPageRequests = 0;
  let secondPageRequests = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", ({ request }) => {
      const url = new URL(request.url);
      if (!url.searchParams.get("after")) {
        firstPageRequests += 1;
        if (firstPageRequests >= 2) return new HttpResponse(null, { status: 503 });
        return envelope(Array.from({ length: 50 }, (_, index) => summary(index)));
      }
      secondPageRequests += 1;
      return new HttpResponse(null, { status: 409 });
    }),
  );

  renderNotes();
  await screen.findByRole("button", { name: "Note 0" });
  await userEvent.click(screen.getByRole("button", { name: "さらに読み込む" }));

  const alert = await screen.findByRole("alert");
  expect(within(alert).getByText("ノートを読み込めませんでした。")).toBeVisible();
  expect(screen.queryByText("一覧が更新されたため、先頭から読み込み直しました。")).toBeNull();
  expect(secondPageRequests).toBe(1);
  expect(firstPageRequests).toBe(2);
});

it("saves a new note once with the raw title and keeps a FEFF title visible", async () => {
  const posts: Array<{ title: string; content: string }> = [];
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([])),
    http.post("*/api/channels/:channelId/notes", async ({ request }) => {
      const body = (await request.json()) as { title: string; content: string };
      posts.push(body);
      await pending;
      return envelope(noteBody("created", body.content, { title: "\uFEFF" }));
    }),
  );

  renderNotes();
  const newNote = await screen.findByRole("button", { name: "新規ノート" });
  await waitFor(() => expect(newNote).not.toBeDisabled());
  await userEvent.click(newNote);
  await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "\uFEFF");
  await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Created body");
  const save = screen.getByRole("button", { name: "保存" });
  try {
    fireEvent.click(save);
    fireEvent.click(save);

    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({ title: "\uFEFF", content: "Created body" });
    expect((save as HTMLButtonElement).disabled).toBe(true);
  } finally {
    release();
  }
  await expectSavedBody("Created body");
  const contentRegion = screen.getByRole("region", { name: "ノート本文" });
  expect(within(contentRegion).getByRole("heading").textContent).toBe("\uFEFF");
});

it("keeps the draft when create reaches the 500-note limit", async () => {
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([])),
    http.post("*/api/channels/:channelId/notes", () => new HttpResponse(null, { status: 409 })),
  );
  renderNotes();
  const newNote = await screen.findByRole("button", { name: "新規ノート" });
  await waitFor(() => expect(newNote).not.toBeDisabled());
  await userEvent.click(newNote);
  await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
  await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));

  expect(
    await screen.findByText("有効なノートが上限（500件）に達しているため作成できません。"),
  ).toBeVisible();
  expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Draft body");
});

it("fails closed and drops the cached list and draft when a stale create returns 404", async () => {
  let listRequests = 0;
  let posts = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => {
      listRequests += 1;
      return envelope([summary(0)]);
    }),
    http.post("*/api/channels/:channelId/notes", () => {
      posts += 1;
      return new HttpResponse(null, { status: 404 });
    }),
  );

  renderNotes();
  const newNote = await screen.findByRole("button", { name: "新規ノート" });
  await waitFor(() => expect(newNote).not.toBeDisabled());
  await userEvent.click(newNote);
  await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
  await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));

  // props の参加状態が古くても、作成の 404 は閲覧不能として既存の境界で失効させる。
  expect(
    await screen.findByText(
      "このチャンネルのノートを閲覧できません。権限が変わった可能性があります。",
    ),
  ).toBeVisible();
  expect(screen.queryByRole("textbox", { name: "タイトル" })).toBeNull();
  expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Note 0" })).toBeNull();
  expect(screen.queryByText("保存できませんでした。下書きは残っています。")).toBeNull();
  // 確定した失敗を未確定の作成として扱い、一覧の全ページ確認を始めない。
  expect(listRequests).toBe(1);
  expect(posts).toBe(1);
});

it("keeps a copyable create draft when a stale create is denied but the list is readable", async () => {
  let listRequests = 0;
  let posts = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => {
      listRequests += 1;
      return envelope([summary(0)]);
    }),
    http.post("*/api/channels/:channelId/notes", async ({ request }) => {
      posts += 1;
      if (posts === 1) return new HttpResponse(null, { status: 403 });
      const body = (await request.json()) as { title: string; content: string };
      return envelope(noteBody("created", body.content, { title: body.title }));
    }),
  );

  const view = renderNotes();
  const newNote = await screen.findByRole("button", { name: "新規ノート" });
  await waitFor(() => expect(newNote).not.toBeDisabled());
  await userEvent.click(newNote);
  await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
  await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));

  // 公開チャンネルでは書き込みだけを失うことがあるため、有効一覧を確認する。
  expect(
    await screen.findByText("書き込み権限がなくなりました。下書きはこの画面に残っています。"),
  ).toBeVisible();
  await waitFor(() => expect(listRequests).toBe(2));
  expect(await screen.findByRole("button", { name: "Note 0" })).toBeVisible();
  const title = screen.getByRole("textbox", { name: "タイトル" }) as HTMLInputElement;
  const content = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
  expect(title).toHaveValue("Runbook");
  expect(content).toHaveValue("Draft body");
  expect(title.readOnly).toBe(true);
  expect(content.readOnly).toBe(true);
  // 権限の props が追いつく前に、保存・再送・新規として保存を見せない。
  expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
  expect(screen.queryByRole("button", { name: "重複を承知で再送" })).toBeNull();
  expect(screen.queryByRole("button", { name: "新規ノートとして保存" })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "下書きをコピー" }));
  expect(clipboard.writeText).toHaveBeenCalledWith("Runbook\n\nDraft body");
  expect(posts).toBe(1);

  // 権限の props が同期して戻ったら、同じ下書きの保存を再開できる。
  updateProps(view, { canWrite: false });
  await waitFor(() =>
    expect((screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement).readOnly).toBe(
      true,
    ),
  );
  updateProps(view, { canWrite: true });
  const save = await screen.findByRole("button", { name: "保存" });
  await waitFor(() => expect(save).not.toBeDisabled());
  await userEvent.click(save);
  await expectSavedBody("Draft body");
  expect(posts).toBe(2);
});

it.each([
  { scenario: "recovers after a successful recheck", retryOnMobile: false },
  { scenario: "checks again after returning to the tab", recheckOnVisibility: true },
  { scenario: "retries a failed recheck on mobile with the draft open", retryOnMobile: true },
])(
  "$scenario before explicitly resuming a create draft after 403",
  async ({ retryOnMobile, recheckOnVisibility }) => {
    if (retryOnMobile) await page.viewport(390, 844);
    let listRequests = 0;
    let posts = 0;
    let releaseRecheck!: () => void;
    const recheck = new Promise<void>((resolve) => {
      releaseRecheck = resolve;
    });
    let releaseVisibilityRecheck!: () => void;
    const visibilityRecheck = new Promise<void>((resolve) => {
      releaseVisibilityRecheck = resolve;
    });
    mockServer.use(
      http.get("*/api/channels/:channelId/notes", async () => {
        listRequests += 1;
        if (listRequests === 2) {
          await recheck;
          if (retryOnMobile) return new HttpResponse(null, { status: 503 });
        }
        if (recheckOnVisibility && listRequests === 3) {
          await visibilityRecheck;
          return new HttpResponse(null, { status: 503 });
        }
        return envelope([summary(0)]);
      }),
      http.post("*/api/channels/:channelId/notes", async ({ request }) => {
        posts += 1;
        if (posts === 1) return new HttpResponse(null, { status: 403 });
        const body = (await request.json()) as { title: string; content: string };
        return envelope(noteBody("created", body.content, { title: body.title }));
      }),
    );

    // canWrite の props は true のまま変えない。POST の 403 だけが書き込み喪失を伝える。
    renderNotes();
    const newNote = await screen.findByRole("button", { name: "新規ノート" });
    await waitFor(() => expect(newNote).not.toBeDisabled());
    await userEvent.click(newNote);
    await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));

    try {
      expect(
        await screen.findByText("書き込み権限がなくなりました。下書きはこの画面に残っています。"),
      ).toBeVisible();
      await waitFor(() => expect(listRequests).toBe(2));
      // 一覧の再確認が終わるまでは、書き込みを再開する操作も出さない。
      expect(screen.queryByRole("button", { name: "書き込みを再開" })).toBeNull();
      // 通常の保存・新規として保存は自動で戻さない。
      expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
      expect(screen.queryByRole("button", { name: "新規ノートとして保存" })).toBeNull();
      const content = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
      expect(content).toHaveValue("Draft body");
      expect(content.readOnly).toBe(true);
      expect(posts).toBe(1);

      releaseRecheck();
      if (retryOnMobile) {
        await userEvent.click(await screen.findByRole("button", { name: "再試行" }));
        expect(content).toHaveValue("Draft body");
        expect(content.readOnly).toBe(true);
      }
      let resume = await screen.findByRole("button", { name: "書き込みを再開" });
      if (recheckOnVisibility) {
        const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
        try {
          await act(() => document.dispatchEvent(new Event("visibilitychange")));
          await waitFor(() => expect(listRequests).toBe(3));
          expect(screen.queryByRole("button", { name: "書き込みを再開" })).toBeNull();
          releaseVisibilityRecheck();
          const retry = await screen.findByRole("button", { name: "再試行" });
          expect(screen.queryByRole("button", { name: "書き込みを再開" })).toBeNull();
          expect(content).toHaveValue("Draft body");
          await userEvent.click(retry);
          resume = await screen.findByRole("button", { name: "書き込みを再開" });
        } finally {
          visibility.mockRestore();
          releaseVisibilityRecheck();
        }
      }
      // 一覧を取得できただけでは保存を再開せず、POST も自動では送らない。
      expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
      expect(posts).toBe(1);
      await waitFor(() => expect(resume).toBeEnabled());
      await userEvent.click(resume);

      const save = await screen.findByRole("button", { name: "保存" });
      await waitFor(() => expect(save).not.toBeDisabled());
      expect(content.readOnly).toBe(false);
      expect(posts).toBe(1);
      await userEvent.click(save);
      await expectSavedBody("Draft body");
      expect(posts).toBe(2);
    } finally {
      releaseRecheck();
    }
  },
);

it("keeps a create draft and offers the explicit resume again after a repeated 403", async () => {
  let posts = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.post("*/api/channels/:channelId/notes", async ({ request }) => {
      posts += 1;
      if (posts <= 2) return new HttpResponse(null, { status: 403 });
      const body = (await request.json()) as { title: string; content: string };
      return envelope(noteBody("created", body.content, { title: body.title }));
    }),
  );

  renderNotes();
  const newNote = await screen.findByRole("button", { name: "新規ノート" });
  await waitFor(() => expect(newNote).not.toBeDisabled());
  await userEvent.click(newNote);
  await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
  await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));

  expect(
    await screen.findByText("書き込み権限がなくなりました。下書きはこの画面に残っています。"),
  ).toBeVisible();
  await userEvent.click(await screen.findByRole("button", { name: "書き込みを再開" }));
  await userEvent.click(await screen.findByRole("button", { name: "保存" }));

  // 再試行も 403 なら下書きを保ち、一覧の再確認後にもう一度だけ明示操作を出す。
  await waitFor(() => expect(posts).toBe(2));
  expect(
    await screen.findByText("書き込み権限がなくなりました。下書きはこの画面に残っています。"),
  ).toBeVisible();
  expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
  const content = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
  expect(content).toHaveValue("Draft body");
  const retry = await screen.findByRole("button", { name: "書き込みを再開" });
  await waitFor(() => expect(retry).toBeEnabled());
  await userEvent.click(retry);
  const save = await screen.findByRole("button", { name: "保存" });
  await waitFor(() => expect(save).not.toBeDisabled());
  await userEvent.click(save);

  await expectSavedBody("Draft body");
  expect(posts).toBe(3);
});

it.each([403, 404] as const)(
  "fails closed when a create 403 cannot recheck the list (%s)",
  async (listStatus) => {
    let listRequests = 0;
    mockServer.use(
      http.get("*/api/channels/:channelId/notes", () => {
        listRequests += 1;
        return listRequests === 1
          ? envelope([summary(0)])
          : new HttpResponse(null, { status: listStatus });
      }),
      http.post("*/api/channels/:channelId/notes", () => new HttpResponse(null, { status: 403 })),
    );

    renderNotes();
    const newNote = await screen.findByRole("button", { name: "新規ノート" });
    await waitFor(() => expect(newNote).not.toBeDisabled());
    await userEvent.click(newNote);
    await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));

    expect(
      await screen.findByText(
        "このチャンネルのノートを閲覧できません。権限が変わった可能性があります。",
      ),
    ).toBeVisible();
    expect(listRequests).toBe(2);
    expect(screen.queryByRole("textbox", { name: "タイトル" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Note 0" })).toBeNull();
    expect(
      screen.queryByText("書き込み権限がなくなりました。下書きはこの画面に残っています。"),
    ).toBeNull();
    expect(screen.queryByText("保存できませんでした。下書きは残っています。")).toBeNull();
  },
);

it("keeps a draft after an unknown create result and only resends on request", async () => {
  let posts = 0;
  let lists = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => {
      lists += 1;
      return envelope([]);
    }),
    http.post("*/api/channels/:channelId/notes", async ({ request }) => {
      posts += 1;
      const body = (await request.json()) as { title: string; content: string };
      if (posts === 1) return new HttpResponse(null, { status: 503 });
      return envelope(noteBody("created", body.content));
    }),
  );

  renderNotes();
  const newNote = await screen.findByRole("button", { name: "新規ノート" });
  await waitFor(() => expect(newNote).not.toBeDisabled());
  await userEvent.click(newNote);
  await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
  await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));

  expect(
    await screen.findByText(
      "作成結果を確認できませんでした。自動では再送しません。一覧を再取得しました。",
    ),
  ).toBeVisible();
  expect(screen.getByRole("textbox", { name: "タイトル" })).toHaveValue("Runbook");
  expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Draft body");
  await waitFor(() => expect(lists).toBeGreaterThanOrEqual(2));
  expect(posts).toBe(1);

  await userEvent.click(screen.getByRole("button", { name: "重複を承知で再送" }));
  await waitFor(() => expect(posts).toBe(2));
  await expectSavedBody("Draft body");
});

it("keeps a draft copyable and cancelable when a manual create resend is forbidden", async () => {
  let posts = 0;
  let lists = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => {
      lists += 1;
      return envelope([summary(lists)]);
    }),
    http.post("*/api/channels/:channelId/notes", () => {
      posts += 1;
      return new HttpResponse(null, { status: posts === 1 ? 503 : 403 });
    }),
  );

  renderNotes();
  const newNote = await screen.findByRole("button", { name: "新規ノート" });
  await waitFor(() => expect(newNote).toBeEnabled());
  await userEvent.click(newNote);
  await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
  await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));

  const resend = await screen.findByRole("button", { name: "重複を承知で再送" });
  await waitFor(() => expect(resend).toBeEnabled());
  expect(posts).toBe(1);
  await userEvent.click(resend);

  expect(await screen.findByRole("button", { name: "Note 3" })).toBeVisible();
  const cancel = screen.getByRole("button", { name: "キャンセル" });
  expect(cancel).toBeEnabled();
  await userEvent.click(screen.getByRole("button", { name: "下書きをコピー" }));
  expect(clipboard.writeText).toHaveBeenCalledWith("Runbook\n\nDraft body");
  expect(screen.queryByRole("button", { name: "重複を承知で再送" })).toBeNull();
  expect(posts).toBe(2);

  // 一覧を確認できても通常の再送は自動で戻さず、明示的な再開操作を挟む。
  const resume = await screen.findByRole("button", { name: "書き込みを再開" });
  expect(posts).toBe(2);
  await userEvent.click(resume);
  expect(await screen.findByRole("button", { name: "重複を承知で再送" })).toBeEnabled();
  expect(posts).toBe(2);
});

it("drops the deleted list and a delayed deleted body when membership is lost", async () => {
  await page.viewport(390, 844);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls = spyFetch();
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/deleted", () => envelope([deletedSummary("del-1")])),
    http.get("*/api/channels/:channelId/notes/deleted/:noteId", async () => {
      await pending;
      return envelope(deletedBody("del-1", "Deleted body"));
    }),
  );

  const view = renderNotes();
  try {
    await userEvent.click(await screen.findByRole("button", { name: "削除済み" }));
    await userEvent.click(await screen.findByRole("button", { name: /Deleted del-1/ }));
    await waitFor(() =>
      expect(calls.filter((call) => call.url.endsWith("/notes/deleted/del-1"))).toHaveLength(1),
    );
    const deletedBodyCall = calls.find((call) => call.url.endsWith("/notes/deleted/del-1"))!;

    updateProps(view, { isMember: false, canWrite: false });
    expect(await screen.findByRole("button", { name: "Note 0" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /Deleted del-1/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "削除済み" })).toBeNull();

    await waitFor(() => expect(deletedBodyCall.signal?.aborted).toBe(true));
    release();
    await settleFetch(deletedBodyCall);
    expect(screen.queryByText("Deleted body")).toBeNull();
  } finally {
    release();
  }
});

it.each([
  { label: "mobile", width: 390, height: 844 },
  { label: "desktop", width: 1280, height: 800 },
])(
  "removes deleted content in the same commit when membership is lost ($label)",
  async ({ width, height }) => {
    await page.viewport(width, height);
    mockServer.use(
      http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
      http.get("*/api/channels/:channelId/notes/deleted", () =>
        envelope([deletedSummary("del-1")]),
      ),
      http.get("*/api/channels/:channelId/notes/deleted/:noteId", () =>
        envelope(deletedBody("del-1", "Deleted body")),
      ),
    );

    const commits: Array<{
      deletedBody: boolean;
      deletedButton: boolean;
      activeNote: boolean;
    }> = [];
    const memberView = (isMember: boolean) => (
      <LocaleProvider>
        <div style={{ display: "flex", height: 700, width: 1024 }}>
          <ChannelNotesScreen
            channelId={CHANNEL}
            currentUserId="alice"
            canRead
            canWrite={isMember}
            isMember={isMember}
            isArchived={false}
          />
          <MembershipCommitProbe
            isMember={isMember}
            onCommit={() => {
              commits.push({
                deletedBody: screen.queryByText("Deleted body") !== null,
                deletedButton: screen.queryByRole("button", { name: /Deleted del-1/ }) !== null,
                activeNote: screen.queryByRole("button", { name: "Note 0" }) !== null,
              });
            }}
          />
        </div>
      </LocaleProvider>
    );

    const view = render(memberView(true));
    await userEvent.click(await screen.findByRole("button", { name: "削除済み" }));
    await userEvent.click(await screen.findByRole("button", { name: /Deleted del-1/ }));
    expect(await screen.findByText("Deleted body")).toBeVisible();

    view.rerender(memberView(false));

    // passive effect の後片付けを待たず、同じ commit の DOM から消えている。
    expect(commits).toHaveLength(1);
    expect(commits[0]).toEqual({
      deletedBody: false,
      deletedButton: false,
      activeNote: true,
    });
    expect(screen.queryByText("Deleted body")).toBeNull();
    expect(screen.queryByRole("button", { name: /Deleted del-1/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Note 0" })).toBeVisible();
  },
);

it("keeps a conflicted draft and overwrites only after explicit confirmation", async () => {
  const patches: Array<{ title: string; content: string; version: number }> = [];
  let conflicted = false;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(
        noteBody("note-0", conflicted ? "Latest body" : "Base body", {
          title: "Note 0",
          version: conflicted ? 2 : 1,
        }),
      ),
    ),
    http.patch("*/api/channels/:channelId/notes/:noteId", async ({ request }) => {
      const body = (await request.json()) as {
        title: string;
        content: string;
        version: number;
      };
      patches.push(body);
      if (patches.length === 1) {
        conflicted = true;
        return new HttpResponse(null, { status: 409 });
      }
      return envelope(noteBody("note-0", body.content, { version: 3 }));
    }),
  );

  const view = renderNotes();
  await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
  await userEvent.click(await screen.findByRole("button", { name: "編集" }));
  const textarea = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
  await userEvent.clear(textarea);
  await userEvent.type(textarea, "Draft body");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));

  expect(
    await screen.findByText("他の参加者が先に更新しました。最新の内容と下書きを確認してください。"),
  ).toBeVisible();
  expect(await screen.findByText("Latest body")).toBeVisible();
  expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Draft body");
  expect(patches).toHaveLength(1);

  const overwrite = screen.getByRole("button", { name: "この下書きで上書き保存" });
  updateProps(view, { canWrite: false });
  expect(overwrite).toBeDisabled();
  expect(patches).toHaveLength(1);

  updateProps(view, { canWrite: true });
  expect(overwrite).toBeEnabled();
  await userEvent.click(overwrite);
  await expectSavedBody("Draft body");
  expect(patches).toHaveLength(2);
  expect(patches[1]).toEqual({ title: "Note 0", content: "Draft body", version: 2 });
});

it("retries only the latest GET when a conflict's latest fetch fails", async () => {
  const patches: Array<{ title: string; content: string; version: number }> = [];
  let noteGets = 0;
  let retryStarted = false;
  let releaseRetry!: () => void;
  const pendingRetry = new Promise<void>((resolve) => {
    releaseRetry = resolve;
  });
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", async () => {
      noteGets += 1;
      if (noteGets === 1) {
        return envelope(noteBody("note-0", "Base body", { title: "Note 0", version: 1 }));
      }
      if (noteGets === 2) return new HttpResponse(null, { status: 503 });
      retryStarted = true;
      await pendingRetry;
      return envelope(noteBody("note-0", "Latest body", { title: "Note 0", version: 2 }));
    }),
    http.patch("*/api/channels/:channelId/notes/:noteId", async ({ request }) => {
      const body = (await request.json()) as {
        title: string;
        content: string;
        version: number;
      };
      patches.push(body);
      if (patches.length === 1) return new HttpResponse(null, { status: 409 });
      return envelope(noteBody("note-0", body.content, { title: body.title, version: 3 }));
    }),
  );

  const view = renderNotes();
  try {
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    await userEvent.click(await screen.findByRole("button", { name: "編集" }));
    const textarea = screen.getByRole("textbox", { name: "本文" });
    await userEvent.clear(textarea);
    await userEvent.type(textarea, "Draft body");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));

    expect(
      await screen.findByText(
        "他の参加者が先に更新しました。最新の内容を取得できませんでした。下書きは残っています。最新の内容を再読み込みしてください。",
      ),
    ).toBeVisible();
    expect(screen.queryByRole("region", { name: "最新の内容" })).toBeNull();
    expect(textarea).toHaveValue("Draft body");
    expect(textarea).toHaveProperty("readOnly", false);
    expect(patches).toHaveLength(1);
    // 最新版を取得できるまでは、旧版での PATCH を再送させない。
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();

    await userEvent.click(screen.getByRole("button", { name: "最新の内容を再読み込み" }));
    await waitFor(() => expect(retryStarted).toBe(true));
    expect(await screen.findByText("最新の内容を読み込み中…")).toBeVisible();
    expect(screen.queryByRole("button", { name: "最新の内容を再読み込み" })).toBeNull();
    expect(textarea).toHaveValue("Draft body");
    expect(patches).toHaveLength(1);
    // 再取得中は追加の GET を重ねない。
    expect(noteGets).toBe(3);

    releaseRetry();
    expect(
      await screen.findByText(
        "他の参加者が先に更新しました。最新の内容と下書きを確認してください。",
      ),
    ).toBeVisible();
    expect(await screen.findByText("Latest body")).toBeVisible();
    expect(patches).toHaveLength(1);
    expect(noteGets).toBe(3);

    // 取得できた最新版を比較に使い、上書きは明示操作のときだけ送る。
    await userEvent.click(screen.getByRole("button", { name: "この下書きで上書き保存" }));
    await expectSavedBody("Draft body");
    expect(patches).toHaveLength(2);
    expect(patches[1]).toEqual({ title: "Note 0", content: "Draft body", version: 2 });
  } finally {
    releaseRetry();
    view.unmount();
  }
});

it("clears an older latest comparison when a new latest fetch fails", async () => {
  const patches: Array<{ version: number }> = [];
  let noteGets = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", () => {
      noteGets += 1;
      if (noteGets === 1) return envelope(noteBody("note-0", "Base body", { title: "Note 0" }));
      if (noteGets === 2) {
        return envelope(noteBody("note-0", "Latest body", { title: "Note 0", version: 2 }));
      }
      if (noteGets === 3) return new HttpResponse(null, { status: 503 });
      return envelope(noteBody("note-0", "Newer body", { title: "Note 0", version: 3 }));
    }),
    http.patch("*/api/channels/:channelId/notes/:noteId", async ({ request }) => {
      patches.push((await request.json()) as { version: number });
      return new HttpResponse(null, { status: 409 });
    }),
  );

  renderNotes();
  await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
  await userEvent.click(await screen.findByRole("button", { name: "編集" }));
  await userEvent.type(screen.getByRole("textbox", { name: "本文" }), " Draft");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));

  expect(await screen.findByText("Latest body")).toBeVisible();
  expect(screen.getByRole("button", { name: "この下書きで上書き保存" })).toBeVisible();

  // 旧版のまま再保存して再び 409 になり、今度は最新版の取得も失敗する。
  await userEvent.click(screen.getByRole("button", { name: "保存" }));
  expect(
    await screen.findByText(
      "他の参加者が先に更新しました。最新の内容を取得できませんでした。下書きは残っています。最新の内容を再読み込みしてください。",
    ),
  ).toBeVisible();
  // 取得に失敗したときは、以前の latest を比較・上書きの根拠に残さない。
  expect(screen.queryByText("Latest body")).toBeNull();
  expect(screen.queryByRole("button", { name: "この下書きで上書き保存" })).toBeNull();
  expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Base body Draft");
  expect(patches).toHaveLength(2);

  await userEvent.click(screen.getByRole("button", { name: "最新の内容を再読み込み" }));
  expect(await screen.findByText("Newer body")).toBeVisible();
  expect(screen.getByRole("button", { name: "この下書きで上書き保存" })).toBeVisible();
  expect(patches).toHaveLength(2);
});

it("confirms deletion when retrying a failed latest fetch returns 404", async () => {
  const patches: Array<{ version: number }> = [];
  let noteGets = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", () => {
      noteGets += 1;
      if (noteGets === 1) return envelope(noteBody("note-0", "Base body", { title: "Note 0" }));
      if (noteGets === 2) return new HttpResponse(null, { status: 503 });
      return new HttpResponse(null, { status: 404 });
    }),
    http.get("*/api/channels/:channelId/notes/deleted/:noteId", () =>
      envelope(deletedBody("note-0", "Base body")),
    ),
    http.patch("*/api/channels/:channelId/notes/:noteId", async ({ request }) => {
      patches.push((await request.json()) as { version: number });
      return new HttpResponse(null, { status: 409 });
    }),
  );

  const view = renderNotes();
  try {
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    await userEvent.click(await screen.findByRole("button", { name: "編集" }));
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), " Draft");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));

    expect(
      await screen.findByText(
        "他の参加者が先に更新しました。最新の内容を取得できませんでした。下書きは残っています。最新の内容を再読み込みしてください。",
      ),
    ).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "最新の内容を再読み込み" }));

    expect(
      await screen.findByText("編集中のノートは削除されました。新規ノートとして保存できます。"),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "新規ノートとして保存" })).toBeVisible();
    expect(
      screen.queryByText(
        "他の参加者が先に更新しました。最新の内容を取得できませんでした。下書きは残っています。最新の内容を再読み込みしてください。",
      ),
    ).toBeNull();
    expect(
      screen.queryByText("他の参加者が先に更新しました。最新の内容と下書きを確認してください。"),
    ).toBeNull();
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Base body Draft");
    expect(patches).toHaveLength(1);
  } finally {
    view.unmount();
  }
});

it("retries the latest GET after write recovery instead of resending the stale version", async () => {
  let noteGets = 0;
  const patches: Array<{ version: number }> = [];
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", () => {
      noteGets += 1;
      if (noteGets === 1) return envelope(noteBody("note-0", "Base body", { title: "Note 0" }));
      if (noteGets === 2) return new HttpResponse(null, { status: 403 });
      if (noteGets === 3) return new HttpResponse(null, { status: 503 });
      return envelope(noteBody("note-0", "Latest body", { title: "Note 0", version: 2 }));
    }),
    http.patch("*/api/channels/:channelId/notes/:noteId", async ({ request }) => {
      const body = (await request.json()) as { content: string; version: number };
      patches.push(body);
      if (patches.length === 1) return new HttpResponse(null, { status: 409 });
      return envelope(noteBody("note-0", body.content, { title: "Note 0", version: 3 }));
    }),
  );

  renderNotes();
  await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
  await userEvent.click(await screen.findByRole("button", { name: "編集" }));
  await userEvent.type(screen.getByRole("textbox", { name: "本文" }), " Draft");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));

  expect(
    await screen.findByText("書き込み権限がなくなりました。下書きはこの画面に残っています。"),
  ).toBeVisible();
  expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Base body Draft");
  expect(patches).toHaveLength(1);

  const resume = await screen.findByRole("button", { name: "書き込みを再開" });
  await waitFor(() => expect(resume).not.toBeDisabled());
  await userEvent.click(resume);

  // 一覧の確認は本文・版の根拠にしない。再開後は旧版 PATCH ではなく GET だけをやり直す。
  expect(screen.getByRole("textbox", { name: "本文" })).toHaveProperty("readOnly", false);
  expect(
    screen.getByText(
      "他の参加者が先に更新しました。最新の内容を取得できませんでした。下書きは残っています。最新の内容を再読み込みしてください。",
    ),
  ).toBeVisible();
  const save = screen.getByRole("button", { name: "保存" });
  expect(save).toBeDisabled();
  expect(patches).toHaveLength(1);

  // 再取得も失敗した間は比較・上書きを出さず、同じ GET をやり直せる。
  await userEvent.click(screen.getByRole("button", { name: "最新の内容を再読み込み" }));
  expect(
    await screen.findByText(
      "他の参加者が先に更新しました。最新の内容を取得できませんでした。下書きは残っています。最新の内容を再読み込みしてください。",
    ),
  ).toBeVisible();
  expect(patches).toHaveLength(1);

  await userEvent.click(screen.getByRole("button", { name: "最新の内容を再読み込み" }));
  expect(await screen.findByText("Latest body")).toBeVisible();
  expect(patches).toHaveLength(1);
  expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Base body Draft");

  await userEvent.click(screen.getByRole("button", { name: "この下書きで上書き保存" }));
  await expectSavedBody("Base body Draft");
  expect(patches).toHaveLength(2);
  expect(patches[1]!.version).toBe(2);
});

it("retries the latest GET again after a retried latest fetch is denied", async () => {
  const patches: Array<{ version: number }> = [];
  let noteGets = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", () => {
      noteGets += 1;
      if (noteGets === 1) return envelope(noteBody("note-0", "Base body", { title: "Note 0" }));
      if (noteGets === 2) return new HttpResponse(null, { status: 503 });
      if (noteGets === 3) return new HttpResponse(null, { status: 403 });
      return envelope(noteBody("note-0", "Latest body", { title: "Note 0", version: 2 }));
    }),
    http.patch("*/api/channels/:channelId/notes/:noteId", async ({ request }) => {
      const body = (await request.json()) as { content: string; version: number };
      patches.push(body);
      if (patches.length === 1) return new HttpResponse(null, { status: 409 });
      return envelope(noteBody("note-0", body.content, { title: "Note 0", version: 3 }));
    }),
  );

  const view = renderNotes();
  try {
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    await userEvent.click(await screen.findByRole("button", { name: "編集" }));
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), " Draft");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));

    expect(
      await screen.findByText(
        "他の参加者が先に更新しました。最新の内容を取得できませんでした。下書きは残っています。最新の内容を再読み込みしてください。",
      ),
    ).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "最新の内容を再読み込み" }));

    expect(
      await screen.findByText("書き込み権限がなくなりました。下書きはこの画面に残っています。"),
    ).toBeVisible();
    expect(screen.queryByRole("region", { name: "最新の内容" })).toBeNull();
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveProperty("readOnly", true);
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Base body Draft");
    expect(patches).toHaveLength(1);

    const resume = await screen.findByRole("button", { name: "書き込みを再開" });
    await waitFor(() => expect(resume).not.toBeDisabled());
    await userEvent.click(resume);
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveProperty("readOnly", false);
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Base body Draft");
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
    expect(patches).toHaveLength(1);

    // 再開後も旧版の PATCH を送らず、GET の成功後だけ比較と上書きを出す。
    await userEvent.click(screen.getByRole("button", { name: "最新の内容を再読み込み" }));
    expect(await screen.findByText("Latest body")).toBeVisible();
    expect(patches).toHaveLength(1);
    await userEvent.click(screen.getByRole("button", { name: "この下書きで上書き保存" }));
    await expectSavedBody("Base body Draft");
    expect(patches).toHaveLength(2);
    expect(patches[1]!.version).toBe(2);
  } finally {
    view.unmount();
  }
});

it("confirms deletion when a latest GET after write recovery returns 404", async () => {
  let noteGets = 0;
  let patches = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", () => {
      noteGets += 1;
      if (noteGets === 1) return envelope(noteBody("note-0", "Base body", { title: "Note 0" }));
      if (noteGets === 2) return new HttpResponse(null, { status: 403 });
      return new HttpResponse(null, { status: 404 });
    }),
    http.get("*/api/channels/:channelId/notes/deleted/:noteId", () =>
      envelope(deletedBody("note-0", "Base body")),
    ),
    http.patch("*/api/channels/:channelId/notes/:noteId", () => {
      patches += 1;
      return new HttpResponse(null, { status: 409 });
    }),
  );

  renderNotes();
  await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
  await userEvent.click(await screen.findByRole("button", { name: "編集" }));
  await userEvent.type(screen.getByRole("textbox", { name: "本文" }), " Draft");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));

  expect(
    await screen.findByText("書き込み権限がなくなりました。下書きはこの画面に残っています。"),
  ).toBeVisible();
  const resume = await screen.findByRole("button", { name: "書き込みを再開" });
  await waitFor(() => expect(resume).not.toBeDisabled());
  await userEvent.click(resume);

  await userEvent.click(screen.getByRole("button", { name: "最新の内容を再読み込み" }));
  expect(
    await screen.findByText("編集中のノートは削除されました。新規ノートとして保存できます。"),
  ).toBeVisible();
  expect(screen.queryByRole("button", { name: "この下書きで上書き保存" })).toBeNull();
  expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Base body Draft");
  expect(screen.getByRole("button", { name: "新規ノートとして保存" })).toBeVisible();
  expect(patches).toBe(1);
});

it("ignores a late retried latest response after switching notes", async () => {
  const patches: Array<{ version: number }> = [];
  const calls = spyFetch();
  let note0Gets = 0;
  let retryStarted = false;
  let releaseRetry!: () => void;
  const pendingRetry = new Promise<void>((resolve) => {
    releaseRetry = resolve;
  });
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0), summary(1)])),
    http.get("*/api/channels/:channelId/notes/:noteId", async ({ params }) => {
      if (params.noteId === "note-1") {
        return envelope(noteBody("note-1", "Other body", { title: "Note 1" }));
      }
      note0Gets += 1;
      if (note0Gets === 1) {
        return envelope(noteBody("note-0", "Base body", { title: "Note 0" }));
      }
      if (note0Gets === 2) return new HttpResponse(null, { status: 503 });
      retryStarted = true;
      await pendingRetry;
      return envelope(noteBody("note-0", "Latest body", { title: "Note 0", version: 2 }));
    }),
    http.patch("*/api/channels/:channelId/notes/:noteId", async ({ request }) => {
      patches.push((await request.json()) as { version: number });
      return new HttpResponse(null, { status: 409 });
    }),
  );

  const view = renderNotes();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  try {
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    await userEvent.click(await screen.findByRole("button", { name: "編集" }));
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), " Draft");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));

    expect(
      await screen.findByText(
        "他の参加者が先に更新しました。最新の内容を取得できませんでした。下書きは残っています。最新の内容を再読み込みしてください。",
      ),
    ).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "最新の内容を再読み込み" }));
    await waitFor(() => expect(retryStarted).toBe(true));
    const retryCall = calls.filter((call) => call.url.endsWith("/notes/note-0")).at(-1)!;

    // 最新版の取得中に下書きを破棄して別のノートへ移る。
    await userEvent.click(screen.getByRole("button", { name: "キャンセル" }));
    expect(confirm).toHaveBeenCalled();
    await userEvent.click(await screen.findByRole("button", { name: "Note 1" }));
    expect(await screen.findByText("Other body")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "編集" }));
    const textarea = screen.getByRole("textbox", { name: "本文" });
    await userEvent.clear(textarea);
    await userEvent.type(textarea, "Other draft");

    releaseRetry();
    await settleFetch(retryCall);
    // 遅れて届いた古いノートの最新版を、新しい下書き・本文へ反映しない。
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Other draft");
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveProperty("readOnly", false);
    expect(screen.queryByText("Latest body")).toBeNull();
    expect(screen.queryByRole("region", { name: "最新の内容" })).toBeNull();
    expect(patches).toHaveLength(1);
  } finally {
    releaseRetry();
    view.unmount();
  }
});

it("keeps the draft editable and aborts a pending 409 latest fetch on discard", async () => {
  let releasePatch!: () => void;
  const pendingPatch = new Promise<void>((resolve) => {
    releasePatch = resolve;
  });
  let releaseLatest!: () => void;
  const pendingLatest = new Promise<void>((resolve) => {
    releaseLatest = resolve;
  });
  let patchStarted = false;
  let latestStarted = false;
  let noteGets = 0;
  const calls = spyFetch();
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0), summary(1)])),
    http.get("*/api/channels/:channelId/notes/:noteId", async () => {
      noteGets += 1;
      if (noteGets === 1) return envelope(noteBody("note-0", "Base body", { title: "Note 0" }));
      if (noteGets === 2) {
        latestStarted = true;
        await pendingLatest;
        return envelope(noteBody("note-0", "Latest body", { title: "Note 0", version: 2 }));
      }
      return envelope(noteBody("note-0", "Base body", { title: "Note 0" }));
    }),
    http.patch("*/api/channels/:channelId/notes/:noteId", async ({ request }) => {
      patchStarted = true;
      await request.json();
      await pendingPatch;
      return new HttpResponse(null, { status: 409 });
    }),
  );

  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const view = renderNotes();
  try {
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    await userEvent.click(await screen.findByRole("button", { name: "編集" }));
    const textarea = screen.getByRole("textbox", { name: "本文" });
    await userEvent.clear(textarea);
    await userEvent.type(textarea, "Draft body");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(patchStarted).toBe(true));

    // PATCH の送信中は従来どおり編集・破棄・移動をロックする。
    expect(textarea).toHaveProperty("readOnly", true);
    expect(screen.getByRole("button", { name: "キャンセル" })).toBeDisabled();
    expect(navigation.shouldBlock?.()).toBe(true);

    // 409 で PATCH が確定したら、最新版 GET は無応答のまま送信ロックから切り離す。
    releasePatch();
    await waitFor(() => expect(latestStarted).toBe(true));
    const latestCall = calls
      .filter((call) => call.method === "GET" && call.url.endsWith("/notes/note-0"))
      .at(-1)!;
    expect(screen.queryByRole("button", { name: "保存中…" })).toBeNull();
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
    expect(screen.getByText("最新の内容を読み込み中…")).toBeVisible();
    expect(textarea).toHaveProperty("readOnly", false);
    const cancel = screen.getByRole("button", { name: "キャンセル" });
    expect(cancel).not.toBeDisabled();
    await userEvent.type(textarea, "!");
    expect(textarea).toHaveValue("Draft body!");

    // 破棄を断った間は移動も下書きも維持し、GET は中断しない。
    expect(navigation.shouldBlock?.()).toBe(true);
    await userEvent.click(cancel);
    expect(confirm).toHaveBeenCalled();
    expect(textarea).toHaveValue("Draft body!");
    expect(latestCall.signal?.aborted).toBe(false);

    // 破棄を承認したキャンセルは、その場で GET を中断できる。
    confirm.mockReturnValue(true);
    expect(navigation.shouldBlock?.()).toBe(false);
    await userEvent.click(cancel);
    expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull();
    await waitFor(() => expect(latestCall.signal?.aborted).toBe(true));

    // 同じノートを開き直した新しい編集セッションへ、古い最新版を反映しない。
    await userEvent.click(screen.getByRole("button", { name: "編集" }));
    const secondDraft = screen.getByRole("textbox", { name: "本文" });
    await userEvent.clear(secondDraft);
    await userEvent.type(secondDraft, "Second draft");
    releaseLatest();
    await settleFetch(latestCall);
    expect(secondDraft).toHaveValue("Second draft");
    expect(secondDraft).toHaveProperty("readOnly", false);
    expect(screen.queryByText("Latest body")).toBeNull();
    expect(screen.queryByRole("region", { name: "最新の内容" })).toBeNull();
  } finally {
    releasePatch();
    releaseLatest();
    confirm.mockRestore();
    view.unmount();
  }
});

it("aborts a pending 409 latest fetch when another note is selected", async () => {
  let releaseLatest!: () => void;
  const pendingLatest = new Promise<void>((resolve) => {
    releaseLatest = resolve;
  });
  let latestStarted = false;
  let note0Gets = 0;
  const calls = spyFetch();
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0), summary(1)])),
    http.get("*/api/channels/:channelId/notes/:noteId", async ({ params }) => {
      if (params.noteId === "note-1") {
        return envelope(noteBody("note-1", "Other body", { title: "Note 1" }));
      }
      note0Gets += 1;
      if (note0Gets === 1) return envelope(noteBody("note-0", "Base body", { title: "Note 0" }));
      latestStarted = true;
      await pendingLatest;
      return envelope(noteBody("note-0", "Latest body", { title: "Note 0", version: 2 }));
    }),
    http.patch(
      "*/api/channels/:channelId/notes/:noteId",
      () => new HttpResponse(null, { status: 409 }),
    ),
  );

  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  const view = renderNotes();
  try {
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    await userEvent.click(await screen.findByRole("button", { name: "編集" }));
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), " Draft");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(latestStarted).toBe(true));
    const latestCall = calls
      .filter((call) => call.method === "GET" && call.url.endsWith("/notes/note-0"))
      .at(-1)!;

    // 下書きの破棄を承認した選択は、古いノートの最新版 GET を中断する。
    await userEvent.click(screen.getByRole("button", { name: "Note 1" }));
    expect(await screen.findByText("Other body")).toBeVisible();
    await waitFor(() => expect(latestCall.signal?.aborted).toBe(true));

    await userEvent.click(screen.getByRole("button", { name: "編集" }));
    const textarea = screen.getByRole("textbox", { name: "本文" });
    await userEvent.clear(textarea);
    await userEvent.type(textarea, "Other draft");
    releaseLatest();
    await settleFetch(latestCall);

    // 遅れて届いた古いノートの最新版を、表示中の別ノートと下書きへ適用しない。
    expect(textarea).toHaveValue("Other draft");
    expect(screen.queryByText("Latest body")).toBeNull();
    expect(screen.queryByRole("region", { name: "最新の内容" })).toBeNull();
  } finally {
    releaseLatest();
    confirm.mockRestore();
    view.unmount();
  }
});

it("releases the overwrite lock before an overwrite 409 latest fetch resolves", async () => {
  let releaseOverwrite!: () => void;
  const pendingOverwrite = new Promise<void>((resolve) => {
    releaseOverwrite = resolve;
  });
  let releaseLatest!: () => void;
  const pendingLatest = new Promise<void>((resolve) => {
    releaseLatest = resolve;
  });
  let overwriteStarted = false;
  let latestStarted = false;
  const patches: Array<{ version: number }> = [];
  let noteGets = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", async () => {
      noteGets += 1;
      if (noteGets === 1) return envelope(noteBody("note-0", "Base body", { title: "Note 0" }));
      if (noteGets === 2) {
        return envelope(noteBody("note-0", "Latest body", { title: "Note 0", version: 2 }));
      }
      latestStarted = true;
      await pendingLatest;
      return envelope(noteBody("note-0", "Newest body", { title: "Note 0", version: 3 }));
    }),
    http.patch("*/api/channels/:channelId/notes/:noteId", async ({ request }) => {
      patches.push((await request.json()) as { version: number });
      if (patches.length === 1) return new HttpResponse(null, { status: 409 });
      overwriteStarted = true;
      await pendingOverwrite;
      return new HttpResponse(null, { status: 409 });
    }),
  );

  const view = renderNotes();
  try {
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    await userEvent.click(await screen.findByRole("button", { name: "編集" }));
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), " Draft");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByText("Latest body")).toBeVisible();
    expect(patches).toHaveLength(1);

    await userEvent.click(screen.getByRole("button", { name: "この下書きで上書き保存" }));
    await waitFor(() => expect(overwriteStarted).toBe(true));
    // 上書きの PATCH 送信中は従来どおり破棄できない。
    expect(screen.getByRole("button", { name: "キャンセル" })).toBeDisabled();

    // PATCH が再び 409 になると、最新版 GET は送信ロックから切り離される。
    releaseOverwrite();
    await waitFor(() => expect(latestStarted).toBe(true));
    expect(screen.queryByRole("button", { name: "保存中…" })).toBeNull();
    expect(screen.getByRole("button", { name: "キャンセル" })).not.toBeDisabled();
    expect(screen.getByText("最新の内容を読み込み中…")).toBeVisible();

    releaseLatest();
    expect(await screen.findByText("Newest body")).toBeVisible();
    expect(screen.queryByText("Latest body")).toBeNull();
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Base body Draft");
    expect(patches).toHaveLength(2);
  } finally {
    releaseOverwrite();
    releaseLatest();
    view.unmount();
  }
});

it("ignores a late retried latest response after the channel changes", async () => {
  const calls = spyFetch();
  let noteGets = 0;
  let retryStarted = false;
  let releaseRetry!: () => void;
  const pendingRetry = new Promise<void>((resolve) => {
    releaseRetry = resolve;
  });
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", async () => {
      noteGets += 1;
      if (noteGets === 1) return envelope(noteBody("note-0", "Base body", { title: "Note 0" }));
      if (noteGets === 2) return new HttpResponse(null, { status: 503 });
      retryStarted = true;
      await pendingRetry;
      return envelope(noteBody("note-0", "Latest body", { title: "Note 0", version: 2 }));
    }),
    http.patch(
      "*/api/channels/:channelId/notes/:noteId",
      () => new HttpResponse(null, { status: 409 }),
    ),
  );

  const view = renderNotes();
  try {
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    await userEvent.click(await screen.findByRole("button", { name: "編集" }));
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), " Draft");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));

    expect(
      await screen.findByText(
        "他の参加者が先に更新しました。最新の内容を取得できませんでした。下書きは残っています。最新の内容を再読み込みしてください。",
      ),
    ).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "最新の内容を再読み込み" }));
    await waitFor(() => expect(retryStarted).toBe(true));
    const retryCall = calls.filter((call) => call.url.endsWith("/notes/note-0")).at(-1)!;

    // 再取得中にチャンネル（セッション）が変わり、画面が初期化される。
    updateProps(view, { channelId: "22222222-2222-4222-8222-222222222222" });
    expect(await screen.findByRole("button", { name: "Note 0" })).toBeVisible();
    expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull();

    releaseRetry();
    await settleFetch(retryCall);
    expect(screen.queryByText("Latest body")).toBeNull();
    expect(screen.queryByRole("region", { name: "最新の内容" })).toBeNull();
    expect(
      screen.queryByText(
        "他の参加者が先に更新しました。最新の内容を取得できませんでした。下書きは残っています。最新の内容を再読み込みしてください。",
      ),
    ).toBeNull();
  } finally {
    releaseRetry();
    view.unmount();
  }
});

it.each([
  [
    "successful",
    () => envelope(deletedBody("note-0", "Base body")),
    "編集中のノートは削除されました。新規ノートとして保存できます。",
  ],
  [
    "failed",
    () => new HttpResponse(null, { status: 503 }),
    "保存できませんでした。下書きは残っています。",
  ],
] as const)(
  "does not apply a late %s deletion confirmation to another note's draft",
  async (_label, deletionResponse, lateMessage) => {
    const calls = spyFetch();
    let note0Gets = 0;
    let confirmationStarted = false;
    let releaseConfirmation!: () => void;
    const pendingConfirmation = new Promise<void>((resolve) => {
      releaseConfirmation = resolve;
    });
    mockServer.use(
      http.get("*/api/channels/:channelId/notes", () => envelope([summary(0), summary(1)])),
      http.get("*/api/channels/:channelId/notes/:noteId", ({ params }) => {
        if (params.noteId === "note-1") {
          return envelope(noteBody("note-1", "Other body", { title: "Note 1" }));
        }
        note0Gets += 1;
        if (note0Gets === 1) {
          return envelope(noteBody("note-0", "Base body", { title: "Note 0" }));
        }
        if (note0Gets === 2) return new HttpResponse(null, { status: 503 });
        return new HttpResponse(null, { status: 404 });
      }),
      http.get("*/api/channels/:channelId/notes/deleted/note-0", async () => {
        confirmationStarted = true;
        await pendingConfirmation;
        return deletionResponse();
      }),
      http.patch(
        "*/api/channels/:channelId/notes/:noteId",
        () => new HttpResponse(null, { status: 409 }),
      ),
    );

    const view = renderNotes();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    try {
      await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
      await userEvent.click(await screen.findByRole("button", { name: "編集" }));
      await userEvent.type(screen.getByRole("textbox", { name: "本文" }), " Draft");
      await userEvent.click(screen.getByRole("button", { name: "保存" }));
      expect(
        await screen.findByText(
          "他の参加者が先に更新しました。最新の内容を取得できませんでした。下書きは残っています。最新の内容を再読み込みしてください。",
        ),
      ).toBeVisible();
      await userEvent.click(screen.getByRole("button", { name: "最新の内容を再読み込み" }));
      await waitFor(() => expect(confirmationStarted).toBe(true));
      const confirmation = calls.find((call) => call.url.endsWith("/notes/deleted/note-0"))!;

      // 削除確認の応答を待たずに下書きを破棄し、別のノートを編集する。
      await userEvent.click(screen.getByRole("button", { name: "キャンセル" }));
      expect(confirm).toHaveBeenCalledTimes(1);
      await userEvent.click(await screen.findByRole("button", { name: "Note 1" }));
      expect(await screen.findByText("Other body")).toBeVisible();
      await userEvent.click(screen.getByRole("button", { name: "編集" }));
      const textarea = screen.getByRole("textbox", { name: "本文" });
      await userEvent.clear(textarea);
      await userEvent.type(textarea, "Other draft");

      releaseConfirmation();
      await settleFetch(confirmation);

      // 古い確認結果が、いま編集中のノート B の表示・下書き・保存状態を変えない。
      expect(screen.getByRole("textbox", { name: "タイトル" })).toHaveValue("Note 1");
      expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Other draft");
      expect(screen.getByRole("textbox", { name: "本文" })).toHaveProperty("readOnly", false);
      expect(screen.queryByText(lateMessage)).toBeNull();
      expect(screen.queryByRole("button", { name: "新規ノートとして保存" })).toBeNull();
      expect(screen.queryByText("最新の内容")).toBeNull();
      expect(screen.getByRole("button", { name: "保存" })).not.toBeDisabled();
      expect(confirmation.signal?.aborted).toBe(true);
    } finally {
      releaseConfirmation();
      view.unmount();
    }
  },
);

it.each([
  [404, "cancel"],
  [404, "select"],
  [409, "cancel"],
  [409, "select"],
] as const)("allows %s-save deletion confirmation to end by %s", async (status, action) => {
  const calls = spyFetch();
  let patched = false;
  let confirming = false;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0), summary(1)])),
    http.get("*/api/channels/:channelId/notes/note-0", () =>
      patched
        ? new HttpResponse(null, { status: 404 })
        : envelope(noteBody("note-0", "Base body", { title: "Note 0" })),
    ),
    http.get("*/api/channels/:channelId/notes/note-1", () =>
      envelope(noteBody("note-1", "Other body", { title: "Note 1" })),
    ),
    http.patch("*/api/channels/:channelId/notes/note-0", () => {
      patched = true;
      return new HttpResponse(null, { status });
    }),
    http.get("*/api/channels/:channelId/notes/deleted/note-0", async () => {
      confirming = true;
      await pending;
      return envelope(deletedBody("note-0", "Base body"));
    }),
  );
  const view = renderNotes();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  try {
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    await userEvent.click(await screen.findByRole("button", { name: "編集" }));
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), " Draft");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(confirming).toBe(true));
    const request = calls.find((call) => call.url.endsWith("/notes/deleted/note-0"))!;
    if (action === "cancel") {
      await userEvent.click(screen.getByRole("button", { name: "キャンセル" }));
      expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull();
    }
    await userEvent.click(screen.getByRole("button", { name: "Note 1" }));
    expect(await screen.findByText("Other body")).toBeVisible();
    expect(confirm).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole("button", { name: "編集" }));
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), " New draft");
    release();
    await settleFetch(request);
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Other body New draft");
    expect(screen.queryByRole("button", { name: "新規ノートとして保存" })).toBeNull();
    expect(screen.getByRole("button", { name: "保存" })).toBeEnabled();
    expect(request.signal?.aborted).toBe(true);
  } finally {
    release();
    view.unmount();
  }
});

it("does not apply an older deletion confirmation after re-editing the same note", async () => {
  const calls = spyFetch();
  let noteGets = 0;
  let confirmationStarted = false;
  let releaseConfirmation!: () => void;
  const pendingConfirmation = new Promise<void>((resolve) => {
    releaseConfirmation = resolve;
  });
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", () => {
      noteGets += 1;
      if (noteGets === 1) return envelope(noteBody("note-0", "Base body", { title: "Note 0" }));
      if (noteGets === 2) return new HttpResponse(null, { status: 503 });
      if (noteGets === 3) return new HttpResponse(null, { status: 404 });
      return envelope(noteBody("note-0", "Base body", { title: "Note 0" }));
    }),
    http.get("*/api/channels/:channelId/notes/deleted/note-0", async () => {
      confirmationStarted = true;
      await pendingConfirmation;
      return envelope(deletedBody("note-0", "Base body"));
    }),
    http.patch(
      "*/api/channels/:channelId/notes/:noteId",
      () => new HttpResponse(null, { status: 409 }),
    ),
  );

  const view = renderNotes();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  try {
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    await userEvent.click(await screen.findByRole("button", { name: "編集" }));
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), " First draft");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(
      await screen.findByText(
        "他の参加者が先に更新しました。最新の内容を取得できませんでした。下書きは残っています。最新の内容を再読み込みしてください。",
      ),
    ).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "最新の内容を再読み込み" }));
    await waitFor(() => expect(confirmationStarted).toBe(true));
    const confirmation = calls.find((call) => call.url.endsWith("/notes/deleted/note-0"))!;

    // 同じノートを破棄してから開き直して編集する。対象 ID は同じでも編集セッションは別になる。
    await userEvent.click(screen.getByRole("button", { name: "キャンセル" }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(
      await screen.findByText(
        "ノートが見つかりません。削除されたか、閲覧権限が変わった可能性があります。",
      ),
    ).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Note 0" }));
    expect(await screen.findByText("Base body")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "編集" }));
    const textarea = screen.getByRole("textbox", { name: "本文" });
    await userEvent.clear(textarea);
    await userEvent.type(textarea, "Second draft");

    releaseConfirmation();
    await settleFetch(confirmation);

    expect(screen.getByRole("textbox", { name: "タイトル" })).toHaveValue("Note 0");
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Second draft");
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveProperty("readOnly", false);
    expect(
      screen.queryByText("編集中のノートは削除されました。新規ノートとして保存できます。"),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: "新規ノートとして保存" })).toBeNull();
    expect(
      screen.queryByText(
        "ノートが見つかりません。削除されたか、閲覧権限が変わった可能性があります。",
      ),
    ).toBeNull();
    expect(screen.getByRole("button", { name: "保存" })).not.toBeDisabled();
    expect(confirmation.signal?.aborted).toBe(true);
  } finally {
    releaseConfirmation();
    view.unmount();
  }
});

it("blocks saving while a deletion confirmation is pending", async () => {
  const patches: Array<{ title: string; content: string; version: number }> = [];
  let noteGets = 0;
  let confirmationStarted = false;
  let releaseConfirmation!: () => void;
  const pendingConfirmation = new Promise<void>((resolve) => {
    releaseConfirmation = resolve;
  });
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", () => {
      noteGets += 1;
      if (noteGets === 1) return envelope(noteBody("note-0", "Base body", { title: "Note 0" }));
      if (noteGets === 2) return new HttpResponse(null, { status: 503 });
      return new HttpResponse(null, { status: 404 });
    }),
    http.get("*/api/channels/:channelId/notes/deleted/note-0", async () => {
      confirmationStarted = true;
      await pendingConfirmation;
      return envelope(deletedBody("note-0", "Base body"));
    }),
    http.patch("*/api/channels/:channelId/notes/:noteId", async ({ request }) => {
      patches.push((await request.json()) as { title: string; content: string; version: number });
      return new HttpResponse(null, { status: 409 });
    }),
  );

  const view = renderNotes();
  try {
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    await userEvent.click(await screen.findByRole("button", { name: "編集" }));
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), " Draft");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(
      await screen.findByText(
        "他の参加者が先に更新しました。最新の内容を取得できませんでした。下書きは残っています。最新の内容を再読み込みしてください。",
      ),
    ).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "最新の内容を再読み込み" }));
    await waitFor(() => expect(confirmationStarted).toBe(true));
    expect(await screen.findByText("ノートが削除されたか確認中…")).toBeVisible();

    // 削除確認が終わるまでは、同じ下書きを旧版のまま PATCH しない。
    const save = screen.getByRole("button", { name: "保存" });
    expect(save).toBeDisabled();
    fireEvent.click(save);
    await flushUpdates();
    expect(patches).toHaveLength(1);
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Base body Draft");
  } finally {
    releaseConfirmation();
    view.unmount();
  }
});

it("starts a new retry without waiting for an abandoned latest request", async () => {
  const patches: Array<{ version: number }> = [];
  const calls = spyFetch();
  let note0Gets = 0;
  let note1Gets = 0;
  let retry0Started = false;
  let retry1Started = false;
  let releaseRetry0!: () => void;
  const pendingRetry0 = new Promise<void>((resolve) => {
    releaseRetry0 = resolve;
  });
  let releaseRetry1!: () => void;
  const pendingRetry1 = new Promise<void>((resolve) => {
    releaseRetry1 = resolve;
  });
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0), summary(1)])),
    http.get("*/api/channels/:channelId/notes/:noteId", async ({ params }) => {
      if (params.noteId === "note-1") {
        note1Gets += 1;
        if (note1Gets === 1) {
          return envelope(noteBody("note-1", "Other body", { title: "Note 1" }));
        }
        if (note1Gets === 2) return new HttpResponse(null, { status: 503 });
        retry1Started = true;
        await pendingRetry1;
        return envelope(noteBody("note-1", "Other latest", { title: "Note 1", version: 2 }));
      }
      note0Gets += 1;
      if (note0Gets === 1) return envelope(noteBody("note-0", "Base body", { title: "Note 0" }));
      if (note0Gets === 2) return new HttpResponse(null, { status: 503 });
      retry0Started = true;
      await pendingRetry0;
      return envelope(noteBody("note-0", "Old latest", { title: "Note 0", version: 2 }));
    }),
    http.patch("*/api/channels/:channelId/notes/:noteId", async ({ request }) => {
      patches.push((await request.json()) as { version: number });
      return new HttpResponse(null, { status: 409 });
    }),
  );

  const view = renderNotes();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  try {
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    await userEvent.click(await screen.findByRole("button", { name: "編集" }));
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), " First draft");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(
      await screen.findByText(
        "他の参加者が先に更新しました。最新の内容を取得できませんでした。下書きは残っています。最新の内容を再読み込みしてください。",
      ),
    ).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "最新の内容を再読み込み" }));
    await waitFor(() => expect(retry0Started).toBe(true));
    const oldRetry = calls.filter((call) => call.url.endsWith("/notes/note-0")).at(-1)!;

    // 旧ノートの再取得を破棄して、別のノートで新しい競合と再取得を始める。
    await userEvent.click(screen.getByRole("button", { name: "キャンセル" }));
    expect(confirm).toHaveBeenCalledTimes(1);
    await userEvent.click(await screen.findByRole("button", { name: "Note 1" }));
    expect(await screen.findByText("Other body")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "編集" }));
    const textarea = screen.getByRole("textbox", { name: "本文" });
    await userEvent.clear(textarea);
    await userEvent.type(textarea, "Other draft");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(
      await screen.findByText(
        "他の参加者が先に更新しました。最新の内容を取得できませんでした。下書きは残っています。最新の内容を再読み込みしてください。",
      ),
    ).toBeVisible();

    // 旧ノートの再取得が未完了でも、新しいノートの再取得を待たせない。
    await userEvent.click(screen.getByRole("button", { name: "最新の内容を再読み込み" }));
    await waitFor(() => expect(retry1Started).toBe(true));
    expect(oldRetry.signal?.aborted).toBe(true);

    // 先に古い応答が届いても、新しい再取得の進行表示を解除しない。
    const oldSettled = settleFetch(oldRetry);
    releaseRetry0();
    await oldSettled;
    expect(screen.getByText("最新の内容を読み込み中…")).toBeVisible();

    releaseRetry1();
    expect(await screen.findByText("Other latest")).toBeVisible();
    expect(screen.getByRole("button", { name: "この下書きで上書き保存" })).toBeVisible();
    expect(note1Gets).toBe(3);
    expect(patches).toHaveLength(2);
  } finally {
    releaseRetry0();
    releaseRetry1();
    view.unmount();
  }
});

it("does not show a deleted note as active after cancelling an edit confirmed by 404", async () => {
  let deleted = false;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope(deleted ? [] : [summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(noteBody("note-0", "Base body", { title: "Note 0" })),
    ),
    http.patch("*/api/channels/:channelId/notes/:noteId", () => {
      deleted = true;
      return new HttpResponse(null, { status: 404 });
    }),
    http.get("*/api/channels/:channelId/notes/deleted/:noteId", () =>
      envelope(deletedBody("note-0", "Base body")),
    ),
  );
  renderNotes();
  await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
  await userEvent.click(await screen.findByRole("button", { name: "編集" }));
  await userEvent.type(screen.getByRole("textbox", { name: "本文" }), " Draft");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));
  expect(await screen.findByRole("button", { name: "新規ノートとして保存" })).toBeVisible();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  await userEvent.click(screen.getByRole("button", { name: "キャンセル" }));
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull();
  expect(screen.queryByRole("button", { name: "編集" })).toBeNull();
  expect(screen.queryByRole("button", { name: "削除" })).toBeNull();
  expect(screen.queryByText("Base body")).toBeNull();
});

it.each(["direct 404", "409 then latest 404", "retry latest 404"] as const)(
  "drops the stale active detail while a deleted check is pending after %s",
  async (scenario) => {
    let releaseDeleted!: () => void;
    const pendingDeleted = new Promise<void>((resolve) => {
      releaseDeleted = resolve;
    });
    let deletedStarted = false;
    let listed = true;
    let patches = 0;
    let noteGets = 0;
    mockServer.use(
      http.get("*/api/channels/:channelId/notes", () => envelope(listed ? [summary(0)] : [])),
      http.get("*/api/channels/:channelId/notes/:noteId", () => {
        noteGets += 1;
        if (scenario === "409 then latest 404" && patches > 0) {
          return new HttpResponse(null, { status: 404 });
        }
        if (scenario === "retry latest 404" && patches > 0) {
          if (noteGets === 2) return new HttpResponse(null, { status: 503 });
          return new HttpResponse(null, { status: 404 });
        }
        return envelope(noteBody("note-0", "Base body", { title: "Note 0" }));
      }),
      http.patch("*/api/channels/:channelId/notes/:noteId", () => {
        patches += 1;
        listed = false;
        return new HttpResponse(null, {
          status: scenario === "direct 404" ? 404 : 409,
        });
      }),
      http.get("*/api/channels/:channelId/notes/deleted/:noteId", async () => {
        deletedStarted = true;
        await pendingDeleted;
        return new HttpResponse(null, { status: 503 });
      }),
    );

    const view = renderNotes();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    try {
      await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
      expect(await screen.findByText("Base body")).toBeVisible();
      await userEvent.click(screen.getByRole("button", { name: "編集" }));
      await userEvent.type(screen.getByRole("textbox", { name: "本文" }), " Draft");
      await userEvent.click(screen.getByRole("button", { name: "保存" }));

      if (scenario === "retry latest 404") {
        // 409 の最新版 GET が失敗した後、明示的な再取得が 404 になる経路。
        expect(
          await screen.findByText(
            "他の参加者が先に更新しました。最新の内容を取得できませんでした。下書きは残っています。最新の内容を再読み込みしてください。",
          ),
        ).toBeVisible();
        await userEvent.click(screen.getByRole("button", { name: "最新の内容を再読み込み" }));
      }
      await waitFor(() => expect(deletedStarted).toBe(true));
      expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Base body Draft");
      expect(screen.getByText("ノートが削除されたか確認中…")).toBeVisible();
      expect(screen.queryByRole("button", { name: "新規ノートとして保存" })).toBeNull();

      // 404 の時点で旧本文と旧 GET は無効。下書きを閉じても編集・削除は戻らない。
      await userEvent.click(screen.getByRole("button", { name: "キャンセル" }));
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull();
      expect(screen.queryByText("Base body")).toBeNull();
      expect(screen.queryByRole("button", { name: "編集" })).toBeNull();
      expect(screen.queryByRole("button", { name: "削除" })).toBeNull();
      expect(
        await screen.findByText(
          "ノートが見つかりません。削除されたか、閲覧権限が変わった可能性があります。",
        ),
      ).toBeVisible();
      expect(screen.queryByRole("button", { name: "新規ノートとして保存" })).toBeNull();

      // 削除済み確認が失敗しても、遅れて旧本文を表示し直さない。
      releaseDeleted();
      await flushUpdates();
      expect(screen.queryByText("Base body")).toBeNull();
      expect(screen.queryByRole("button", { name: "編集" })).toBeNull();
      expect(screen.queryByRole("button", { name: "削除" })).toBeNull();
      expect(screen.queryByRole("button", { name: "新規ノートとして保存" })).toBeNull();
    } finally {
      releaseDeleted();
      confirm.mockRestore();
      view.unmount();
    }
  },
);

it("removes an older conflict comparison when the note is confirmed deleted", async () => {
  let patches = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope(patches > 1 ? [] : [summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(
        noteBody("note-0", patches ? "Latest body" : "Base body", {
          title: "Note 0",
          version: patches ? 2 : 1,
        }),
      ),
    ),
    http.patch("*/api/channels/:channelId/notes/:noteId", () => {
      patches += 1;
      return new HttpResponse(null, { status: patches === 1 ? 409 : 404 });
    }),
    http.get("*/api/channels/:channelId/notes/deleted/:noteId", () =>
      envelope(deletedBody("note-0", "Latest body")),
    ),
  );
  renderNotes();
  await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
  await userEvent.click(await screen.findByRole("button", { name: "編集" }));
  await userEvent.type(screen.getByRole("textbox", { name: "本文" }), " Draft");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));
  expect(await screen.findByText("Latest body")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "保存" }));
  expect(await screen.findByRole("button", { name: "新規ノートとして保存" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "この下書きで上書き保存" })).toBeNull();
  expect(screen.queryByRole("button", { name: "最新の内容を読み込む" })).toBeNull();
  expect(screen.queryByText("Latest body")).toBeNull();
  expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Base body Draft");
  expect(patches).toBe(2);
});

it("keeps a conflict unresolved after membership interrupts deletion confirmation", async () => {
  let noteGets = 0;
  let patches = 0;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls = spyFetch();
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", () => {
      noteGets += 1;
      if (noteGets === 2) return new HttpResponse(null, { status: 404 });
      return envelope(
        noteBody("note-0", noteGets === 1 ? "Base body" : "Latest body", {
          title: "Note 0",
          version: noteGets === 1 ? 1 : 2,
        }),
      );
    }),
    http.patch("*/api/channels/:channelId/notes/:noteId", () => {
      patches += 1;
      return new HttpResponse(null, { status: 409 });
    }),
    http.get("*/api/channels/:channelId/notes/deleted/:noteId", async () => {
      await pending;
      return envelope(deletedBody("note-0", "Base body"));
    }),
  );
  const view = renderNotes();
  try {
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    await userEvent.click(await screen.findByRole("button", { name: "編集" }));
    const textarea = screen.getByRole("textbox", { name: "本文" });
    await userEvent.clear(textarea);
    await userEvent.type(textarea, "Draft body");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(calls.filter((call) => call.url.endsWith("/notes/deleted/note-0"))).toHaveLength(1),
    );
    const confirmation = calls.find((call) => call.url.endsWith("/notes/deleted/note-0"))!;
    updateProps(view, { isMember: false, canWrite: false });
    await waitFor(() => expect(confirmation.signal?.aborted).toBe(true));
    release();
    await settleFetch(confirmation);
    updateProps(view, { isMember: true, canWrite: true });
    await waitFor(() =>
      expect(
        screen.queryByText("書き込み権限がなくなりました。下書きはこの画面に残っています。"),
      ).toBeNull(),
    );
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Draft body");
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "最新の内容を再読み込み" }));
    expect(await screen.findByText("Latest body")).toBeVisible();
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Draft body");
    expect(screen.getByRole("button", { name: "この下書きで上書き保存" })).toBeVisible();
    expect(patches).toBe(1);
  } finally {
    release();
    view.unmount();
  }
});

it("keeps a 409 conflict unresolved when the latest and deleted checks fail", async () => {
  let releaseDeleted!: () => void;
  const pendingDeleted = new Promise<void>((resolve) => {
    releaseDeleted = resolve;
  });
  let noteGets = 0;
  let patches = 0;
  let retryStarted = false;
  let releaseRetry!: () => void;
  const pendingRetry = new Promise<void>((resolve) => {
    releaseRetry = resolve;
  });
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", async () => {
      noteGets += 1;
      if (noteGets === 1) {
        return envelope(noteBody("note-0", "Base body", { title: "Note 0", version: 1 }));
      }
      if (noteGets === 2) return new HttpResponse(null, { status: 404 });
      retryStarted = true;
      await pendingRetry;
      return envelope(noteBody("note-0", "Latest body", { title: "Note 0", version: 2 }));
    }),
    http.patch("*/api/channels/:channelId/notes/:noteId", () => {
      patches += 1;
      return new HttpResponse(null, { status: 409 });
    }),
    http.get("*/api/channels/:channelId/notes/deleted/:noteId", async () => {
      await pendingDeleted;
      return new HttpResponse(null, { status: 503 });
    }),
  );

  const view = renderNotes();
  try {
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    await userEvent.click(await screen.findByRole("button", { name: "編集" }));
    const textarea = screen.getByRole("textbox", { name: "本文" });
    await userEvent.clear(textarea);
    await userEvent.type(textarea, "Draft body");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));

    // 409 の最新版 GET は 404、続く削除済み本文の確認は 503。競合は未解決のまま。
    expect(
      await screen.findByText(
        "他の参加者が先に更新しました。最新の内容を取得できませんでした。下書きは残っています。最新の内容を再読み込みしてください。",
      ),
    ).toBeVisible();
    expect(textarea).toHaveValue("Draft body");
    const save = screen.getByRole("button", { name: "保存" });
    expect(save).toBeDisabled();
    const retry = screen.getByRole("button", { name: "最新の内容を再読み込み" });
    expect(retry).toBeVisible();
    expect(retry).toBeDisabled();
    releaseDeleted();
    await waitFor(() => expect(retry).toBeEnabled());
    expect(patches).toBe(1);

    // 旧版の PATCH ではなく、最新版の GET だけを明示的に再試行する。
    await userEvent.click(screen.getByRole("button", { name: "最新の内容を再読み込み" }));
    await waitFor(() => expect(retryStarted).toBe(true));
    expect(screen.getByText("最新の内容を読み込み中…")).toBeVisible();
    expect(save).toBeDisabled();
    expect(patches).toBe(1);

    releaseRetry();
    expect(await screen.findByText("Latest body")).toBeVisible();
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Draft body");
    expect(screen.getByRole("button", { name: "この下書きで上書き保存" })).toBeVisible();
    expect(patches).toBe(1);
  } finally {
    releaseDeleted();
    releaseRetry();
    view.unmount();
  }
});

it.each([403, 503] as const)(
  "clears an older conflict comparison while a deleted check returns %s after an edit 404",
  async (deletedStatus) => {
    let releaseDeletedCheck!: () => void;
    const pendingDeletedCheck = new Promise<void>((resolve) => {
      releaseDeletedCheck = resolve;
    });
    let deletedCheckStarted = false;
    let patches = 0;
    mockServer.use(
      http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
      http.get("*/api/channels/:channelId/notes/:noteId", () =>
        envelope(
          noteBody("note-0", patches ? "Latest body" : "Base body", {
            title: "Note 0",
            version: patches ? 2 : 1,
          }),
        ),
      ),
      http.patch("*/api/channels/:channelId/notes/:noteId", () => {
        patches += 1;
        return new HttpResponse(null, { status: patches === 1 ? 409 : 404 });
      }),
      http.get("*/api/channels/:channelId/notes/deleted/:noteId", async () => {
        deletedCheckStarted = true;
        await pendingDeletedCheck;
        return new HttpResponse(null, { status: deletedStatus });
      }),
    );

    const view = renderNotes();
    try {
      await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
      await userEvent.click(await screen.findByRole("button", { name: "編集" }));
      await userEvent.type(screen.getByRole("textbox", { name: "本文" }), " Draft");
      await userEvent.click(screen.getByRole("button", { name: "保存" }));

      // 最初の 409 で版 2 を表示し、その比較を次の保存の前提にする。
      expect(await screen.findByText("Latest body")).toBeVisible();
      expect(screen.getByRole("button", { name: "この下書きで上書き保存" })).toBeVisible();
      expect(
        screen.getByRole("button", { name: "最新の内容を読み込む（下書きを破棄）" }),
      ).toBeVisible();

      await userEvent.click(screen.getByRole("button", { name: "保存" }));
      await waitFor(() => expect(deletedCheckStarted).toBe(true));

      // 削除確認を始めた時点で、前回の版 2 は比較・上書きの根拠から外す。
      expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Base body Draft");
      expect(screen.queryByRole("button", { name: "この下書きで上書き保存" })).toBeNull();
      expect(
        screen.queryByRole("button", { name: "最新の内容を読み込む（下書きを破棄）" }),
      ).toBeNull();
      expect(screen.queryByRole("region", { name: "最新の内容" })).toBeNull();
      expect(screen.getByText("ノートが削除されたか確認中…")).toBeVisible();

      releaseDeletedCheck();
      await waitFor(() => expect(screen.queryByText("ノートが削除されたか確認中…")).toBeNull());
      // 確認に失敗しても下書きは残し、古い比較だけを閉じたままにする。
      expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Base body Draft");
      expect(screen.queryByRole("button", { name: "この下書きで上書き保存" })).toBeNull();
      expect(
        screen.queryByRole("button", { name: "最新の内容を読み込む（下書きを破棄）" }),
      ).toBeNull();
      expect(screen.queryByRole("region", { name: "最新の内容" })).toBeNull();
      if (deletedStatus === 503) {
        expect(
          await screen.findByText("保存できませんでした。下書きは残っています。"),
        ).toBeVisible();
      } else {
        expect(
          await screen.findByText("書き込み権限がなくなりました。下書きはこの画面に残っています。"),
        ).toBeVisible();
      }
    } finally {
      releaseDeletedCheck();
      view.unmount();
    }
  },
);

it("clears an older conflict comparison when membership is lost before an edit 404", async () => {
  let patches = 0;
  let deletedChecks = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(
        noteBody("note-0", patches ? "Latest body" : "Base body", {
          title: "Note 0",
          version: patches ? 2 : 1,
        }),
      ),
    ),
    http.patch("*/api/channels/:channelId/notes/:noteId", () => {
      patches += 1;
      return new HttpResponse(null, { status: patches === 1 ? 409 : 404 });
    }),
    http.get("*/api/channels/:channelId/notes/deleted/:noteId", () => {
      deletedChecks += 1;
      return envelope(deletedBody("note-0", "Base body"));
    }),
  );

  const view = renderNotes();
  try {
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    await userEvent.click(await screen.findByRole("button", { name: "編集" }));
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), " Draft");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByText("Latest body")).toBeVisible();

    // 参加状態を失った後の 404 は削除済み取得を始めない。古い比較だけを閉じる。
    updateProps(view, { isMember: false });
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(
      await screen.findByText(
        /ノートを取得できませんでした。削除されたか、閲覧権限が変わった可能性があります。/,
      ),
    ).toBeVisible();
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Base body Draft");
    expect(screen.queryByRole("button", { name: "この下書きで上書き保存" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "最新の内容を読み込む（下書きを破棄）" }),
    ).toBeNull();
    expect(screen.queryByRole("region", { name: "最新の内容" })).toBeNull();
    expect(deletedChecks).toBe(0);
  } finally {
    view.unmount();
  }
});

it.each([
  { scenario: "a direct 404", patchStatus: 404, deletedStatus: 200 },
  { scenario: "a 409 whose latest body is already gone", patchStatus: 409, deletedStatus: 200 },
  { scenario: "a deleted confirmation 403", patchStatus: 404, deletedStatus: 403 },
  { scenario: "a deleted confirmation 503", patchStatus: 404, deletedStatus: 503 },
  { scenario: "a 400 from the pending update", patchStatus: 400, deletedStatus: null },
] as const)(
  "keeps the editor unlocked when a write-recovery list check races $scenario",
  async ({ patchStatus, deletedStatus }) => {
    let releaseRestore!: () => void;
    const pendingRestore = new Promise<void>((resolve) => {
      releaseRestore = resolve;
    });
    let releasePatch!: () => void;
    const pendingPatch = new Promise<void>((resolve) => {
      releasePatch = resolve;
    });
    let restoring = false;
    let patching = false;
    let patchAttempted = false;
    let restoreDenied = false;
    let listRequests = 0;
    const calls = spyFetch();
    mockServer.use(
      http.get("*/api/channels/:channelId/notes", () => {
        listRequests += 1;
        // 復元 403 後の再確認だけが返すタイトルで、一覧の反映完了を待つ。
        return envelope([
          summary(0, { title: restoreDenied ? "Rechecked Note 0" : "Note 0" }),
          summary(1),
        ]);
      }),
      http.get("*/api/channels/:channelId/notes/deleted", () =>
        envelope([deletedSummary("del-1")]),
      ),
      http.get("*/api/channels/:channelId/notes/:noteId", () => {
        if (patchAttempted && patchStatus === 409) {
          return new HttpResponse(null, { status: 404 });
        }
        return envelope(noteBody("note-0", "Base body", { title: "Note 0" }));
      }),
      ...(deletedStatus === null
        ? []
        : [
            http.get("*/api/channels/:channelId/notes/deleted/:noteId", () =>
              deletedStatus === 200
                ? envelope(deletedBody("note-0", "Base body"))
                : new HttpResponse(null, { status: deletedStatus }),
            ),
          ]),
      http.post("*/api/channels/:channelId/notes/:noteId/restore", async () => {
        restoring = true;
        await pendingRestore;
        restoreDenied = true;
        return new HttpResponse(null, { status: 403 });
      }),
      http.patch("*/api/channels/:channelId/notes/:noteId", async () => {
        patching = true;
        patchAttempted = true;
        await pendingPatch;
        return new HttpResponse(null, { status: patchStatus });
      }),
    );
    const view = renderNotes();
    try {
      await userEvent.click(await screen.findByRole("button", { name: "削除済み" }));
      const row = (await screen.findByRole("button", { name: /Deleted del-1/ })).closest(
        "li",
      ) as HTMLElement;
      await userEvent.click(within(row).getByRole("button", { name: "復元" }));
      await waitFor(() => expect(restoring).toBe(true));
      await userEvent.click(screen.getByRole("button", { name: "有効なノート" }));
      await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
      expect(await screen.findByText("Base body")).toBeVisible();
      await userEvent.click(screen.getByRole("button", { name: "編集" }));
      await userEvent.type(screen.getByRole("textbox", { name: "本文" }), " Draft");
      await userEvent.click(screen.getByRole("button", { name: "保存" }));
      await waitFor(() => expect(patching).toBe(true));

      // 送信中の PATCH より先に復元が 403 になり、有効一覧の再確認が成功する。
      releaseRestore();
      await screen.findByText("書き込み権限がなくなりました。下書きはこの画面に残っています。");
      // 再確認だけが返すタイトルが表示されるまで待ち、一覧の反映完了を確かめる。
      expect(await screen.findByRole("button", { name: "Rechecked Note 0" })).toBeVisible();
      // 一覧確認が済んでも、PATCH が保存中の間は再開ハンドラーを呼べるボタンを出さない。
      expect(screen.queryByRole("button", { name: "書き込みを再開" })).toBeNull();

      // その後に PATCH の失敗と削除確認が完了する。確認結果や保存ロックの解除を、
      // 直後に始まる一覧再確認が古い editor の複製で上書きしない。
      releasePatch();
      if (deletedStatus === null) {
        expect(
          await screen.findByText("保存できませんでした。下書きは残っています。"),
        ).toBeVisible();
      } else {
        await waitFor(() =>
          expect(
            calls.filter(
              (call) => call.method === "GET" && call.url.endsWith("/notes/deleted/note-0"),
            ),
          ).toHaveLength(1),
        );
        const confirmation = calls.find(
          (call) => call.method === "GET" && call.url.endsWith("/notes/deleted/note-0"),
        )!;
        await settleFetch(confirmation);
      }

      expect(screen.queryByText("ノートが削除されたか確認中…")).toBeNull();
      expect(screen.getByRole("button", { name: "キャンセル" })).not.toBeDisabled();
      expect(screen.queryByRole("button", { name: "この下書きで上書き保存" })).toBeNull();
      expect(
        screen.queryByRole("button", { name: "最新の内容を読み込む（下書きを破棄）" }),
      ).toBeNull();
      if (deletedStatus !== 200) {
        expect(screen.queryByRole("button", { name: "新規ノートとして保存" })).toBeNull();
        if (deletedStatus === 503 || patchStatus === 400) {
          expect(
            await screen.findByText("保存できませんでした。下書きは残っています。"),
          ).toBeVisible();
        }
      }

      // 一覧確認で成立した明示的な再開だけが、実際の保存操作を戻す。
      const resume = await screen.findByRole("button", { name: "書き込みを再開" });
      expect(resume).not.toBeDisabled();
      await userEvent.click(resume);
      expect(screen.getByRole("textbox", { name: "本文" })).toHaveProperty("readOnly", false);
      expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Base body Draft");
      expect(screen.getByRole("button", { name: "保存" })).not.toBeDisabled();
      if (deletedStatus === 200) {
        expect(await screen.findByRole("button", { name: "新規ノートとして保存" })).toBeVisible();
      }
    } finally {
      releaseRestore();
      releasePatch();
      view.unmount();
    }
  },
);

it("composes a pending delete check with a same-batch restore denial", async () => {
  let releasePatchText!: () => void;
  const pendingPatchText = new Promise<void>((resolve) => {
    releasePatchText = resolve;
  });
  let releaseRestoreText!: () => void;
  const pendingRestoreText = new Promise<void>((resolve) => {
    releaseRestoreText = resolve;
  });
  let patchTextRequested = false;
  let restoreTextRequested = false;
  let releaseDeleted!: () => void;
  const pendingDeleted = new Promise<void>((resolve) => {
    releaseDeleted = resolve;
  });
  let restoreRequests = 0;
  let patchStarted = false;
  let deletedApiCalls = 0;
  let deletedFetchStarts = 0;
  let deletedHandlerReached = false;
  let listed = true;
  notesApiControl.onGetDeleted = () => {
    deletedApiCalls += 1;
  };
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope(listed ? [summary(0)] : [])),
    http.get("*/api/channels/:channelId/notes/deleted", () => envelope([deletedSummary("del-1")])),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(noteBody("note-0", "Base body", { title: "Note 0" })),
    ),
    http.post("*/api/channels/:channelId/notes/:noteId/restore", () => {
      restoreRequests += 1;
      return new HttpResponse(null, { status: 403 });
    }),
    http.patch("*/api/channels/:channelId/notes/:noteId", () => {
      patchStarted = true;
      listed = false;
      return new HttpResponse(null, { status: 404 });
    }),
    http.get("*/api/channels/:channelId/notes/deleted/:noteId", async () => {
      deletedHandlerReached = true;
      await pendingDeleted;
      return new HttpResponse(null, { status: 503 });
    }),
  );

  // 実 MSW の応答本文の読み取りだけを保留し、PATCH 404 と復元 403 を
  // 同じ描画前に順番どおり処理させる。
  const originalFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    if (
      request.method.toUpperCase() === "GET" &&
      new URL(request.url).pathname.endsWith("/notes/deleted/note-0")
    ) {
      deletedFetchStarts += 1;
    }
    const response = await originalFetch(input, init);
    const isPatch = request.method.toUpperCase() === "PATCH";
    const isRestore = request.method.toUpperCase() === "POST" && request.url.endsWith("/restore");
    if (!isPatch && !isRestore) return response;
    return new Proxy(response, {
      get(target, property) {
        if (property === "text" || property === "json") {
          return async () => {
            if (isPatch) {
              patchTextRequested = true;
              await pendingPatchText;
            } else {
              restoreTextRequested = true;
              await pendingRestoreText;
            }
            return property === "text" ? target.text() : target.json();
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Response;
  });

  const view = renderNotes();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  try {
    await userEvent.click(await screen.findByRole("button", { name: "削除済み" }));
    const row = (await screen.findByRole("button", { name: /Deleted del-1/ })).closest(
      "li",
    ) as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: "復元" }));
    await waitFor(() => expect(restoreRequests).toBe(1));

    await userEvent.click(screen.getByRole("button", { name: "有効なノート" }));
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    expect(await screen.findByText("Base body")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "編集" }));
    await userEvent.clear(screen.getByRole("textbox", { name: "本文" }));
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(patchStarted).toBe(true));
    await waitFor(() => expect(patchTextRequested && restoreTextRequested).toBe(true));

    // PATCH 404 の削除確認、続いて復元 403 を同じ描画前に解放する。
    // 認証ヘッダーの準備を保留し、復元 403 が確認 GET を送信前に中断する順序を固定する。
    authGate.enabled = true;
    await act(async () => {
      releasePatchText();
      releaseRestoreText();
      await Promise.resolve();
    });
    // 開始は API 呼び出し境界で観測する。MSW への到達は、認証ヘッダー待ちの
    // 中断では起きないため、開始の証拠にしない。
    await waitFor(() => expect(deletedApiCalls).toBe(1));
    await waitFor(() => expect(authGate.started).toBeGreaterThanOrEqual(1));
    expect(deletedFetchStarts).toBe(0);
    expect(deletedHandlerReached).toBe(false);

    expect(
      screen.getByText("書き込み権限がなくなりました。下書きはこの画面に残っています。"),
    ).toBeVisible();
    expect(screen.queryByText("ノートが削除されたか確認中…")).toBeNull();
    expect(screen.queryByRole("button", { name: "保存中…" })).toBeNull();
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Draft body");
    const cancel = screen.getByRole("button", { name: "キャンセル" });
    expect(cancel).not.toBeDisabled();

    // 復元 403 後の有効一覧の再確認を進め、明示的な再開導線を確かめる。
    releaseAuthGate();
    authGate.enabled = false;
    const resume = await screen.findByRole("button", { name: "書き込みを再開" });
    expect(resume).not.toBeDisabled();

    // 中断された削除確認の finally が、新しい下書きやロックを戻さない。
    releaseDeleted();
    await flushUpdates();
    expect(cancel).not.toBeDisabled();
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Draft body");
    expect(screen.queryByRole("button", { name: "新規ノートとして保存" })).toBeNull();
    // 中断された GET は送信されず、MSW の応答も後から届かない。
    expect(deletedFetchStarts).toBe(0);
    expect(deletedHandlerReached).toBe(false);

    await userEvent.click(cancel);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull();
  } finally {
    releasePatchText();
    releaseRestoreText();
    releaseDeleted();
    authGate.enabled = false;
    releaseAuthGate();
    confirm.mockRestore();
    view.unmount();
  }
});

it("offers saving as a new note when an edit 404 is confirmed as deleted", async () => {
  const posts: Array<{ title: string; content: string }> = [];
  const patches: Array<{ title: string; content: string; version: number }> = [];
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(noteBody("note-0", "Base body", { title: "Note 0" })),
    ),
    http.patch("*/api/channels/:channelId/notes/:noteId", async ({ request }) => {
      patches.push((await request.json()) as { title: string; content: string; version: number });
      return new HttpResponse(null, { status: 404 });
    }),
    http.get("*/api/channels/:channelId/notes/deleted/:noteId", () =>
      envelope(deletedBody("note-0", "Base body")),
    ),
    http.post("*/api/channels/:channelId/notes", async ({ request }) => {
      posts.push((await request.json()) as { title: string; content: string });
      return envelope(noteBody("created", "Draft body"));
    }),
  );

  renderNotes();
  await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
  await userEvent.click(await screen.findByRole("button", { name: "編集" }));
  const textarea = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
  await userEvent.clear(textarea);
  await userEvent.type(textarea, "Draft body");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));

  expect(
    await screen.findByText("編集中のノートは削除されました。新規ノートとして保存できます。"),
  ).toBeVisible();
  expect(patches).toEqual([{ title: "Note 0", content: "Draft body", version: 1 }]);

  await userEvent.click(screen.getByRole("button", { name: "新規ノートとして保存" }));
  await waitFor(() => expect(posts).toHaveLength(1));
  expect(posts[0]).toEqual({ title: "Note 0", content: "Draft body" });
  await expectSavedBody("Draft body");
});

it("clears the deleted source when a conflict loads a restored active note", async () => {
  let restored = false;
  const patches: Array<{ title: string; content: string; version: number }> = [];
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(
        restored
          ? noteBody("note-0", "Latest body", { title: "Note 0", version: 2 })
          : noteBody("note-0", "Base body", { title: "Note 0" }),
      ),
    ),
    http.patch("*/api/channels/:channelId/notes/:noteId", async ({ request }) => {
      patches.push((await request.json()) as { title: string; content: string; version: number });
      return new HttpResponse(null, { status: patches.length === 1 ? 404 : 409 });
    }),
    http.get("*/api/channels/:channelId/notes/deleted/:noteId", () =>
      envelope(deletedBody("note-0", "Base body")),
    ),
  );

  renderNotes();
  await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
  await userEvent.click(await screen.findByRole("button", { name: "編集" }));
  const textarea = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
  await userEvent.clear(textarea);
  await userEvent.type(textarea, "Draft body");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));

  expect(
    await screen.findByText("編集中のノートは削除されました。新規ノートとして保存できます。"),
  ).toBeVisible();
  expect(screen.getByRole("button", { name: "新規ノートとして保存" })).toBeVisible();

  // 別の参加者がノートを復元して更新したため、次の保存は旧版との競合になる。
  restored = true;
  await userEvent.click(screen.getByRole("button", { name: "保存" }));

  expect(
    await screen.findByText("他の参加者が先に更新しました。最新の内容と下書きを確認してください。"),
  ).toBeVisible();
  expect(await screen.findByText("Latest body")).toBeVisible();
  // 有効な最新版を読み込めたので、削除済み案内と新規保存は残さない。
  expect(
    screen.queryByText("編集中のノートは削除されました。新規ノートとして保存できます。"),
  ).toBeNull();
  expect(screen.queryByRole("button", { name: "新規ノートとして保存" })).toBeNull();
  expect(patches).toEqual([
    { title: "Note 0", content: "Draft body", version: 1 },
    { title: "Note 0", content: "Draft body", version: 1 },
  ]);
});

it("clears a confirmed deleted source when the next deletion check 404s", async () => {
  let deletedChecks = 0;
  let patches = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(noteBody("note-0", "Base body", { title: "Note 0" })),
    ),
    http.patch("*/api/channels/:channelId/notes/:noteId", () => {
      patches += 1;
      return new HttpResponse(null, { status: 404 });
    }),
    http.get("*/api/channels/:channelId/notes/deleted/:noteId", () => {
      deletedChecks += 1;
      return deletedChecks === 1
        ? envelope(deletedBody("note-0", "Base body"))
        : new HttpResponse(null, { status: 404 });
    }),
  );

  renderNotes();
  await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
  await userEvent.click(await screen.findByRole("button", { name: "編集" }));
  const textarea = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
  await userEvent.clear(textarea);
  await userEvent.type(textarea, "Draft body");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));

  expect(
    await screen.findByText("編集中のノートは削除されました。新規ノートとして保存できます。"),
  ).toBeVisible();
  expect(screen.getByRole("button", { name: "新規ノートとして保存" })).toBeVisible();

  // 別の参加者が復元した後、通常の保存は再び 404 になり、削除済み本文も 404 になる。
  await userEvent.click(screen.getByRole("button", { name: "保存" }));

  expect(
    await screen.findByText(
      "ノートを取得できませんでした。削除されたか、閲覧権限が変わった可能性があります。",
    ),
  ).toBeVisible();
  // 今回の確認は削除を確定していないため、前回の削除結果を複製の根拠にしない。
  expect(
    screen.queryByText("編集中のノートは削除されました。新規ノートとして保存できます。"),
  ).toBeNull();
  expect(screen.queryByRole("button", { name: "新規ノートとして保存" })).toBeNull();
  expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Draft body");
  expect(patches).toBe(2);
  expect(deletedChecks).toBe(2);
});

it("resends a deleted edit as a new note after an unknown create", async () => {
  let listRequests = 0;
  let posts = 0;
  const patches: Array<{ title: string; content: string; version: number }> = [];
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => {
      listRequests += 1;
      // 3 回目以降は作成結果不明の確認と、作成成功後の再取得。新規ノートはまだ無い。
      return listRequests >= 3 ? envelope([]) : envelope([summary(0)]);
    }),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(noteBody("note-0", "Base body", { title: "Note 0" })),
    ),
    http.patch("*/api/channels/:channelId/notes/:noteId", async ({ request }) => {
      patches.push((await request.json()) as { title: string; content: string; version: number });
      return new HttpResponse(null, { status: 404 });
    }),
    http.get("*/api/channels/:channelId/notes/deleted/:noteId", () =>
      envelope(deletedBody("note-0", "Base body")),
    ),
    http.post("*/api/channels/:channelId/notes", async ({ request }) => {
      posts += 1;
      const body = (await request.json()) as { title: string; content: string };
      if (posts === 1) return new HttpResponse(null, { status: 503 });
      return envelope(noteBody("created", body.content, { title: body.title }));
    }),
  );

  renderNotes();
  await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
  expect(await screen.findByText("Base body")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "編集" }));
  const textarea = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
  await userEvent.clear(textarea);
  await userEvent.type(textarea, "Draft body");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));

  expect(
    await screen.findByText("編集中のノートは削除されました。新規ノートとして保存できます。"),
  ).toBeVisible();
  expect(patches).toEqual([{ title: "Note 0", content: "Draft body", version: 1 }]);

  await userEvent.click(screen.getByRole("button", { name: "新規ノートとして保存" }));

  expect(
    await screen.findByText(
      "作成結果を確認できませんでした。自動では再送しません。一覧を再取得しました。",
    ),
  ).toBeVisible();
  const resend = screen.getByRole("button", { name: "重複を承知で再送" });
  await waitFor(() => expect(resend).not.toBeDisabled());
  expect(posts).toBe(1);
  await userEvent.click(resend);

  await expectSavedBody("Draft body");
  expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull();
  expect(posts).toBe(2);
});

it("shows only resend after saving a deleted edit as new has an unknown outcome", async () => {
  const listRequests: string[] = [];
  let posts = 0;
  let patches = 0;
  const firstPage = Array.from({ length: 50 }, (_, index) => summary(index));
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", ({ request }) => {
      const after = new URL(request.url).searchParams.get("after");
      listRequests.push(after ?? "");
      return envelope(after ? [summary(50, { order_token: "token-b" })] : firstPage);
    }),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(noteBody("note-0", "Base body", { title: "Note 0" })),
    ),
    http.patch("*/api/channels/:channelId/notes/:noteId", async ({ request }) => {
      patches += 1;
      await request.json();
      return new HttpResponse(null, { status: 404 });
    }),
    http.get("*/api/channels/:channelId/notes/deleted/:noteId", () =>
      envelope(deletedBody("note-0", "Base body")),
    ),
    http.post("*/api/channels/:channelId/notes", async ({ request }) => {
      posts += 1;
      const body = (await request.json()) as { title: string; content: string };
      if (posts === 1) return new HttpResponse(null, { status: 503 });
      return envelope(noteBody("created", body.content, { title: body.title }));
    }),
  );

  renderNotes();
  await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
  expect(await screen.findByText("Base body")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "編集" }));
  const textarea = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
  await userEvent.clear(textarea);
  await userEvent.type(textarea, "Draft body");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));

  expect(
    await screen.findByText("編集中のノートは削除されました。新規ノートとして保存できます。"),
  ).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "新規ノートとして保存" }));

  expect(
    await screen.findByText(
      "作成結果を確認できませんでした。自動では再送しません。一覧を再取得しました。",
    ),
  ).toBeVisible();
  // 結果不明の確認は先頭 50 件で止めず、新規ノートが入る末尾のページまで読む。
  expect(listRequests.filter(Boolean)).toEqual(["token-a 49 note-49"]);
  expect(await screen.findByRole("button", { name: "Note 50" })).toBeVisible();

  // 結果不明になった後は、複製操作ではなく既存の再送操作だけを残す。
  expect(screen.queryByRole("button", { name: "新規ノートとして保存" })).toBeNull();
  const resend = screen.getByRole("button", { name: "重複を承知で再送" });
  await waitFor(() => expect(resend).not.toBeDisabled());
  expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Draft body");
  expect(posts).toBe(1);
  expect(patches).toBe(1);

  await userEvent.click(resend);
  await expectSavedBody("Draft body");
  expect(posts).toBe(2);
});

it("keeps the draft and does not retry a PATCH whose result timed out", async () => {
  const patches: Array<{ title: string; content: string; version: number }> = [];
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(noteBody("note-0", "Base body", { title: "Note 0" })),
    ),
    http.patch("*/api/channels/:channelId/notes/:noteId", async ({ request }) => {
      const body = (await request.json()) as {
        title: string;
        content: string;
        version: number;
      };
      patches.push(body);
      return envelope(noteBody("note-0", body.content, { title: body.title, version: 2 }));
    }),
  );
  notesApiControl.updateError = new NoteUpdateTimeoutError();

  renderNotes();
  await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
  expect(await screen.findByText("Base body")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "編集" }));
  const textarea = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
  await userEvent.clear(textarea);
  await userEvent.type(textarea, "Draft body");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));

  expect(
    await screen.findByText(
      "保存結果を確認できませんでした。自動では再送していません。下書きは残っています。",
    ),
  ).toBeVisible();
  expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Draft body");
  expect(screen.getByRole("button", { name: "保存" })).not.toBeDisabled();
  expect(notesApiControl.updates).toBe(1);
  expect(patches).toEqual([]);

  // 時間が経っても自動では PATCH を送らない。
  await flushUpdates();
  expect(notesApiControl.updates).toBe(1);
  expect(patches).toEqual([]);

  // 保存ロックは解除され、利用者の明示操作では同じ版のまま再保存できる。
  await userEvent.click(screen.getByRole("button", { name: "保存" }));
  await expectSavedBody("Draft body");
  expect(notesApiControl.updates).toBe(2);
  expect(patches).toEqual([{ title: "Note 0", content: "Draft body", version: 1 }]);
});

it("keeps resending a deleted edit as a create POST even after leaving and rejoining", async () => {
  let listRequests = 0;
  let posts = 0;
  let patches = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => {
      listRequests += 1;
      return listRequests >= 3 ? envelope([]) : envelope([summary(0)]);
    }),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(noteBody("note-0", "Base body", { title: "Note 0" })),
    ),
    http.patch("*/api/channels/:channelId/notes/:noteId", () => {
      patches += 1;
      return new HttpResponse(null, { status: 404 });
    }),
    http.get("*/api/channels/:channelId/notes/deleted/:noteId", () =>
      envelope(deletedBody("note-0", "Base body")),
    ),
    http.post("*/api/channels/:channelId/notes", async ({ request }) => {
      posts += 1;
      const body = (await request.json()) as { title: string; content: string };
      if (posts === 1) return new HttpResponse(null, { status: 503 });
      return envelope(noteBody("created", body.content, { title: body.title }));
    }),
  );

  const view = renderNotes();
  await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
  expect(await screen.findByText("Base body")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "編集" }));
  const textarea = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
  await userEvent.clear(textarea);
  await userEvent.type(textarea, "Draft body");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));

  expect(
    await screen.findByText("編集中のノートは削除されました。新規ノートとして保存できます。"),
  ).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "新規ノートとして保存" }));
  expect(
    await screen.findByText(
      "作成結果を確認できませんでした。自動では再送しません。一覧を再取得しました。",
    ),
  ).toBeVisible();

  // 一度離脱して deletedSource が消えたあと再参加しても、再送は作成 POST のまま送られる。
  updateProps(view, { isMember: false, canWrite: false });
  expect(
    await screen.findByText("書き込み権限がなくなりました。下書きはこの画面に残っています。"),
  ).toBeVisible();
  updateProps(view, { isMember: true, canWrite: true });
  const resend = await screen.findByRole("button", { name: "重複を承知で再送" });
  await waitFor(() => expect(resend).not.toBeDisabled());
  await userEvent.click(resend);

  await expectSavedBody("Draft body");
  expect(posts).toBe(2);
  expect(patches).toBe(1);
});

it("aborts the deleted check, refreshes the active list, and keeps the draft when membership is lost mid-save", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls = spyFetch();
  let activeLists = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => {
      activeLists += 1;
      return envelope(activeLists === 1 ? [summary(0)] : []);
    }),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(noteBody("note-0", "Base body", { title: "Note 0" })),
    ),
    http.patch(
      "*/api/channels/:channelId/notes/:noteId",
      () => new HttpResponse(null, { status: 404 }),
    ),
    http.get("*/api/channels/:channelId/notes/deleted/:noteId", async () => {
      await pending;
      return envelope(deletedBody("note-0", "Base body"));
    }),
  );

  const view = renderNotes();
  try {
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    await userEvent.click(await screen.findByRole("button", { name: "編集" }));
    const textarea = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
    await userEvent.clear(textarea);
    await userEvent.type(textarea, "Draft body");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() =>
      expect(calls.filter((call) => call.url.endsWith("/notes/deleted/note-0"))).toHaveLength(1),
    );
    const confirmCall = calls.find((call) => call.url.endsWith("/notes/deleted/note-0"))!;

    updateProps(view, { isMember: false, canWrite: false });
    await waitFor(() => expect(confirmCall.signal?.aborted).toBe(true));

    release();
    await settleFetch(confirmCall);

    // 削除済み確認は中断されても、現在の閲覧セッションの有効一覧は取り直される。
    await waitFor(() => expect(screen.queryByRole("button", { name: "Note 0" })).toBeNull());
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Draft body");
    expect(screen.getByRole("button", { name: "キャンセル" })).not.toBeDisabled();
    expect(
      screen.getByText("書き込み権限がなくなりました。下書きはこの画面に残っています。"),
    ).toBeVisible();
    // 書き込み権限だけを戻しても、中断済みの削除確認結果は適用されていない。
    updateProps(view, { isMember: false, canWrite: true });
    await waitFor(() =>
      expect(
        screen.queryByText("書き込み権限がなくなりました。下書きはこの画面に残っています。"),
      ).toBeNull(),
    );
    expect(
      screen.queryByText("編集中のノートは削除されました。新規ノートとして保存できます。"),
    ).toBeNull();
  } finally {
    release();
  }
});

it.each([true, false])(
  "keeps the deleted-check error state when the write permission is still %s after an edit 404",
  async (writeStillAllowed) => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls = spyFetch();
    const deletedCalls = () => calls.filter((call) => call.url.endsWith("/notes/deleted/note-0"));
    mockServer.use(
      http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
      http.get("*/api/channels/:channelId/notes/:noteId", () =>
        envelope(noteBody("note-0", "Base body", { title: "Note 0" })),
      ),
      http.patch(
        "*/api/channels/:channelId/notes/:noteId",
        () => new HttpResponse(null, { status: 404 }),
      ),
      http.get("*/api/channels/:channelId/notes/deleted/:noteId", async () => {
        await pending;
        return new HttpResponse(null, { status: 503 });
      }),
    );

    const view = renderNotes();
    try {
      await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
      await userEvent.click(await screen.findByRole("button", { name: "編集" }));
      const textarea = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
      await userEvent.clear(textarea);
      await userEvent.type(textarea, "Draft body");
      await userEvent.click(screen.getByRole("button", { name: "保存" }));

      await waitFor(() => expect(deletedCalls()).toHaveLength(1));
      const deletedCheck = deletedCalls()[0]!;
      if (!writeStillAllowed) updateProps(view, { canWrite: false });

      release();
      await settleFetch(deletedCheck);

      expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Draft body");
      if (writeStillAllowed) {
        // 権限が残っている場合は、取得失敗の案内を従来どおり表示する。
        expect(
          await screen.findByText("保存できませんでした。下書きは残っています。"),
        ).toBeVisible();
        expect(textarea.readOnly).toBe(false);
        expect(screen.queryByRole("button", { name: "下書きをコピー" })).toBeNull();
      } else {
        // 削除確認の 503 が、権限変更で立てた writeLost を解除しない。
        expect(
          await screen.findByText("書き込み権限がなくなりました。下書きはこの画面に残っています。"),
        ).toBeVisible();
        expect(textarea.readOnly).toBe(true);
        await userEvent.click(screen.getByRole("button", { name: "下書きをコピー" }));
        expect(clipboard.writeText).toHaveBeenCalledWith("Note 0\n\nDraft body");
      }
    } finally {
      release();
    }
  },
);

it("keeps the editor data locked while a save is in flight", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let patchBody: { title: string; content: string; version: number } | null = null;
  let patchStarted = false;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0), summary(1)])),
    http.get("*/api/channels/:channelId/notes/:noteId", ({ params }) =>
      envelope(noteBody(String(params.noteId), "Base body", { title: "Note 0" })),
    ),
    http.patch("*/api/channels/:channelId/notes/:noteId", async ({ request }) => {
      const body = (await request.json()) as {
        title: string;
        content: string;
        version: number;
      };
      patchBody = body;
      patchStarted = true;
      await pending;
      return envelope(noteBody("note-0", body.content, { version: 2 }));
    }),
  );

  renderNotes();
  await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
  await userEvent.click(await screen.findByRole("button", { name: "編集" }));
  const textarea = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
  await userEvent.clear(textarea);
  await userEvent.type(textarea, "Draft body");
  try {
    await userEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(patchStarted).toBe(true));
    expect(textarea.readOnly).toBe(true);
    expect(screen.getByRole("button", { name: "キャンセル" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Note 1" })).toBeDisabled();
    await userEvent.type(textarea, " ignored");
    expect(textarea).toHaveValue("Draft body");
    expect(patchBody).toEqual({ title: "Note 0", content: "Draft body", version: 1 });
  } finally {
    release();
  }
  await expectSavedBody("Draft body");
});

it("keeps a saving editor locked when write access drops and returns before the request completes", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let patchStarted = false;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(noteBody("note-0", "Base body", { title: "Note 0" })),
    ),
    http.patch("*/api/channels/:channelId/notes/:noteId", async ({ request }) => {
      const body = (await request.json()) as {
        title: string;
        content: string;
        version: number;
      };
      patchStarted = true;
      await pending;
      return envelope(noteBody("note-0", body.content, { title: body.title, version: 2 }));
    }),
  );

  try {
    const view = renderNotes();
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    await userEvent.click(await screen.findByRole("button", { name: "編集" }));
    const title = screen.getByRole("textbox", { name: "タイトル" }) as HTMLInputElement;
    const content = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
    await userEvent.clear(content);
    await userEvent.type(content, "Draft body");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(patchStarted).toBe(true));

    updateProps(view, { canWrite: false });
    expect(
      await screen.findByText("書き込み権限がなくなりました。下書きはこの画面に残っています。"),
    ).toBeVisible();
    expect(content.readOnly).toBe(true);

    updateProps(view, { canWrite: true });
    await waitFor(() =>
      expect(
        screen.queryByText("書き込み権限がなくなりました。下書きはこの画面に残っています。"),
      ).toBeNull(),
    );
    expect(title.readOnly).toBe(true);
    expect(content.readOnly).toBe(true);
    expect(screen.getByRole("button", { name: "保存中…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "キャンセル" })).toBeDisabled();

    await userEvent.type(content, " ignored");
    expect(content).toHaveValue("Draft body");

    release();
    await expectSavedBody("Draft body");
  } finally {
    release();
  }
});

it("keeps a copyable draft when only write access is lost and clears it when read access is lost", async () => {
  mockServer.use(http.get("*/api/channels/:channelId/notes", () => envelope([])));
  const view = renderNotes();
  const newNote = await screen.findByRole("button", { name: "新規ノート" });
  await waitFor(() => expect(newNote).not.toBeDisabled());
  await userEvent.click(newNote);
  await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
  await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");

  updateProps(view, { isMember: false, canWrite: false });
  expect(
    await screen.findByText("書き込み権限がなくなりました。下書きはこの画面に残っています。"),
  ).toBeVisible();
  expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Draft body");
  expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "下書きをコピー" }));
  expect(clipboard.writeText).toHaveBeenCalledWith("Runbook\n\nDraft body");

  updateProps(view, { canRead: false });
  expect(screen.getByRole("alert")).toHaveTextContent(
    "このチャンネルのノートを閲覧する権限がなくなりました。",
  );
  expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull();
});

it("enables refresh from the current list without opening deleted notes", async () => {
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([])),
    http.get("*/api/channels/:channelId/notes/deleted", () => envelope([])),
  );

  renderNotes();
  await screen.findByText("ノートはありません。");
  expect(screen.getByRole("button", { name: "ノートを再読み込み" })).not.toBeDisabled();
});

it.each(["active", "deleted"] as const)(
  "keeps the %s list visible and offers retry when refreshing fails",
  async (kind) => {
    let requests = 0;
    mockServer.use(
      http.get("*/api/channels/:channelId/notes", () => {
        if (kind !== "active") return envelope([]);
        requests += 1;
        if (requests === 2) return new HttpResponse(null, { status: 503 });
        return envelope(
          Array.from({ length: 50 }, (_, index) =>
            summary(index, { title: requests === 1 ? `Stale ${index}` : `Fresh ${index}` }),
          ),
        );
      }),
      http.get("*/api/channels/:channelId/notes/deleted", () => {
        requests += 1;
        if (requests === 2) return new HttpResponse(null, { status: 503 });
        return envelope(
          Array.from({ length: 50 }, (_, index) =>
            deletedSummary(`del-${index}`, {
              title: requests === 1 ? `Stale ${index}` : `Fresh ${index}`,
            }),
          ),
        );
      }),
    );

    renderNotes();
    if (kind === "deleted") {
      await userEvent.click(screen.getByRole("button", { name: "削除済み" }));
    }
    expect(await screen.findByRole("button", { name: /Stale 0/ })).toBeVisible();
    expect(screen.getByRole("button", { name: "さらに読み込む" })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "ノートを再読み込み" }));

    const alert = await screen.findByRole("alert");
    expect(
      within(alert).getByText(
        kind === "active"
          ? "ノートを読み込めませんでした。"
          : "削除済みノートを読み込めませんでした。",
      ),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: /Stale 0/ })).toBeVisible();
    expect(screen.queryByRole("button", { name: "さらに読み込む" })).toBeNull();
    await userEvent.click(within(alert).getByRole("button", { name: "再試行" }));
    expect(await screen.findByRole("button", { name: /Fresh 0/ })).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "さらに読み込む" })).toBeVisible();
  },
);

it("drops a delayed save after an active-list denial and releases the save lock", async () => {
  let releaseOldSave!: () => void;
  const oldSavePending = new Promise<void>((resolve) => {
    releaseOldSave = resolve;
  });
  const calls = spyFetch();
  const patchCalls = () => calls.filter((call) => call.method === "PATCH");
  let activeLists = 0;
  let patchRequests = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => {
      activeLists += 1;
      return activeLists === 2 ? new HttpResponse(null, { status: 403 }) : envelope([summary(0)]);
    }),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(noteBody("note-0", "Base body", { title: "Note 0" })),
    ),
    http.patch("*/api/channels/:channelId/notes/:noteId", async ({ request }) => {
      patchRequests += 1;
      const body = (await request.json()) as { content: string };
      if (patchRequests === 1) await oldSavePending;
      return envelope(
        noteBody("note-0", body.content, { title: "Note 0", version: patchRequests + 1 }),
      );
    }),
  );

  renderNotes();
  try {
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    expect(await screen.findByText("Base body")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "編集" }));
    const oldBody = screen.getByRole("textbox", { name: "本文" });
    await userEvent.clear(oldBody);
    await userEvent.type(oldBody, "Old draft");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(patchRequests).toBe(1));

    await userEvent.click(screen.getByRole("button", { name: "ノートを再読み込み" }));
    const alert = await screen.findByRole("alert");
    expect(
      within(alert).getByText(
        "このチャンネルのノートを閲覧できません。権限が変わった可能性があります。",
      ),
    ).toBeVisible();
    expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull();

    // 拒否後に一覧を復旧し、古い保存が終わる前に次の保存を始められる。
    await userEvent.click(within(alert).getByRole("button", { name: "再試行" }));
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    expect(await screen.findByText("Base body")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "編集" }));
    const newBody = screen.getByRole("textbox", { name: "本文" });
    await userEvent.clear(newBody);
    await userEvent.type(newBody, "New draft");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(patchRequests).toBe(2));
    await expectSavedBody("New draft");

    // 拒否前に送った保存が後から成功しても、表示中の本文を戻さない。
    releaseOldSave();
    await settleFetch(patchCalls()[0]!);
    expect(screen.queryByText("Old draft")).toBeNull();
    expect(screen.getByText("New draft")).toBeVisible();
  } finally {
    releaseOldSave();
  }
});

it.each(["success", "unknown"] as const)(
  "confirms every page before releasing create after a list denial (%s)",
  async (postResult) => {
    let releaseCreate!: () => void;
    const pendingCreate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    let releaseSecondPage!: () => void;
    const pendingSecondPage = new Promise<void>((resolve) => {
      releaseSecondPage = resolve;
    });
    const calls = spyFetch();
    const postCalls = () => calls.filter((call) => call.method === "POST");
    const firstPage = Array.from({ length: 50 }, (_, index) => summary(index));
    let listRequests = 0;
    let secondPageRequests = 0;
    let posts = 0;
    let created = false;
    mockServer.use(
      http.get("*/api/channels/:channelId/notes", async ({ request }) => {
        listRequests += 1;
        if (listRequests === 2) return new HttpResponse(null, { status: 403 });
        if (!new URL(request.url).searchParams.get("after")) return envelope(firstPage);
        secondPageRequests += 1;
        // 作成が確定した後の全ページ確認だけを保留し、解除のタイミングを観測する。
        if (secondPageRequests === 2) await pendingSecondPage;
        return envelope(created ? [summary(50, { title: "Runbook", order_token: "token-b" })] : []);
      }),
      http.post("*/api/channels/:channelId/notes", async ({ request }) => {
        posts += 1;
        const body = (await request.json()) as { title: string; content: string };
        if (posts === 1) {
          await pendingCreate;
          created = true;
          if (postResult === "unknown") return new HttpResponse(null, { status: 503 });
        }
        return envelope(
          noteBody(posts === 1 ? "created" : "created-2", body.content, { title: body.title }),
        );
      }),
    );

    renderNotes();
    try {
      const newNote = await screen.findByRole("button", { name: "新規ノート" });
      await waitFor(() => expect(newNote).not.toBeDisabled());
      await userEvent.click(newNote);
      await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
      await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
      await userEvent.click(screen.getByRole("button", { name: "保存" }));
      await waitFor(() => expect(posts).toBe(1));

      // 一覧の拒否で、先行する作成 POST を残したまま下書きと本文を消す。
      await userEvent.click(screen.getByRole("button", { name: "ノートを再読み込み" }));
      const alert = await screen.findByRole("alert");
      expect(
        within(alert).getByText(
          "このチャンネルのノートを閲覧できません。権限が変わった可能性があります。",
        ),
      ).toBeVisible();
      expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull();

      // 一覧が復旧しても、POST が未確定の間に始まった全ページ確認では解除しない。
      await userEvent.click(within(alert).getByRole("button", { name: "再試行" }));
      expect(await screen.findByRole("button", { name: "Note 0" })).toBeVisible();
      await waitFor(() => expect(secondPageRequests).toBe(1));
      await flushUpdates();
      expect(screen.getByRole("button", { name: "新規ノート" })).toBeDisabled();
      expect(screen.queryByRole("button", { name: "Runbook" })).toBeNull();

      // 応答後は末尾まで確認し終えるまで解除せず、確認後に 51 件目を一覧へ含める。
      releaseCreate();
      await settleFetch(postCalls()[0]!);
      await waitFor(() => expect(secondPageRequests).toBe(2));
      await flushUpdates();
      expect(screen.getByRole("button", { name: "新規ノート" })).toBeDisabled();
      expect(screen.queryByRole("button", { name: "Runbook" })).toBeNull();
      releaseSecondPage();
      expect(await screen.findByRole("button", { name: "Runbook" })).toBeVisible();
      expect(screen.getByRole("button", { name: "Note 0" })).toBeVisible();
      const resumedNew = screen.getByRole("button", { name: "新規ノート" });
      await waitFor(() => expect(resumedNew).not.toBeDisabled());

      await userEvent.click(resumedNew);
      await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Second");
      await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Second body");
      await userEvent.click(screen.getByRole("button", { name: "保存" }));
      await waitFor(() => expect(posts).toBe(2));
      await expectSavedBody("Second body");
    } finally {
      releaseCreate();
      releaseSecondPage();
    }
  },
);

it("does not apply an all-pages result after a newer confirmation starts", async () => {
  let releaseCreate!: () => void;
  const pendingCreate = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  let releaseNewCheck!: () => void;
  const pendingNewCheck = new Promise<void>((resolve) => {
    releaseNewCheck = resolve;
  });
  let releaseOldTail!: () => void;
  const pendingOldTail = new Promise<void>((resolve) => {
    releaseOldTail = resolve;
  });
  let oldTailStarted = false;
  let markNewCheckStarted!: () => void;
  const newCheckStarted = new Promise<void>((resolve) => {
    markNewCheckStarted = resolve;
  });
  const firstPage = Array.from({ length: 50 }, (_, index) => summary(index));
  let listRequests = 0;
  let posts = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", async ({ request }) => {
      listRequests += 1;
      const after = new URL(request.url).searchParams.get("after");
      // 2 回目は一覧の拒否。4 回目は古い全ページ確認の末尾で、明示的に保留する。
      if (listRequests === 2) return new HttpResponse(null, { status: 403 });
      if (listRequests === 4) {
        oldTailStarted = true;
        await pendingOldTail;
        return envelope([summary(50, { title: "Stale tail" })]);
      }
      // 5 回目以降は、作成 POST の完了後に始まる新しい確認。
      if (listRequests >= 5) {
        if (listRequests === 5) markNewCheckStarted();
        await pendingNewCheck;
        return after ? envelope([summary(80)]) : envelope(firstPage);
      }
      return after ? envelope([summary(50)]) : envelope(firstPage);
    }),
    http.post("*/api/channels/:channelId/notes", async ({ request }) => {
      posts += 1;
      await request.json();
      await pendingCreate;
      return new HttpResponse(null, { status: 503 });
    }),
  );

  renderNotes();
  try {
    const newNote = await screen.findByRole("button", { name: "新規ノート" });
    await waitFor(() => expect(newNote).not.toBeDisabled());
    await userEvent.click(newNote);
    await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(posts).toBe(1));

    // 一覧の拒否で下書きを失効させ、作成 POST を未確定のまま残す。
    await userEvent.click(screen.getByRole("button", { name: "ノートを再読み込み" }));
    const alert = await screen.findByRole("alert");
    // 全ページ確認が終わった直後、呼び出し元が一覧を反映する前に POST を完了させ、
    // その finally から新しい確認を始める。
    activePagesControl.afterFetchAll = async () => {
      releaseCreate();
      await newCheckStarted;
    };
    await userEvent.click(within(alert).getByRole("button", { name: "再試行" }));
    await waitFor(() => expect(oldTailStarted).toBe(true));

    // 古い末尾応答を明示的に解放し、新しい確認を保留したまま適用判定まで進める。
    await act(async () => {
      releaseOldTail();
      await newCheckStarted;
      await Promise.resolve();
      await Promise.resolve();
    });
    await flushUpdates();
    // 新しい確認が終わるまで、古い全ページ結果を ready として表示しない。
    expect(screen.queryByRole("button", { name: "Note 0" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Stale tail" })).toBeNull();
    const blockedNew = screen.getByRole("button", { name: "新規ノート" });
    expect(blockedNew).toBeDisabled();

    releaseNewCheck();
    expect(await screen.findByRole("button", { name: "Note 0" })).toBeVisible();
    await waitFor(() => expect(blockedNew).not.toBeDisabled());
  } finally {
    activePagesControl.afterFetchAll = null;
    releaseCreate();
    releaseNewCheck();
    releaseOldTail();
  }
});

it("keeps creation blocked when the unknown outcome check loses read access", async () => {
  let releaseSecondPage!: () => void;
  const pendingSecondPage = new Promise<void>((resolve) => {
    releaseSecondPage = resolve;
  });
  const firstPage = Array.from({ length: 50 }, (_, index) => summary(index));
  let listRequests = 0;
  let secondPageRequests = 0;
  let posts = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", async ({ request }) => {
      listRequests += 1;
      if (listRequests === 2) return new HttpResponse(null, { status: 403 });
      if (!new URL(request.url).searchParams.get("after")) return envelope(firstPage);
      secondPageRequests += 1;
      await pendingSecondPage;
      return envelope([summary(50, { title: "Runbook" })]);
    }),
    http.post("*/api/channels/:channelId/notes", () => {
      posts += 1;
      return new HttpResponse(null, { status: 503 });
    }),
  );

  renderNotes();
  try {
    const newNote = await screen.findByRole("button", { name: "新規ノート" });
    await waitFor(() => expect(newNote).not.toBeDisabled());
    await userEvent.click(newNote);
    await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));

    const denial = await screen.findByText(
      "このチャンネルのノートを閲覧できません。権限が変わった可能性があります。",
    );
    expect(denial).toBeVisible();
    expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull();
    expect(screen.getByRole("button", { name: "新規ノート" })).toBeDisabled();

    await userEvent.click(screen.getByRole("button", { name: "再試行" }));
    await waitFor(() => expect(secondPageRequests).toBe(1));
    expect(screen.getByRole("button", { name: "新規ノート" })).toBeDisabled();
    releaseSecondPage();

    expect(await screen.findByRole("button", { name: "Runbook" })).toBeVisible();
    expect(screen.getByRole("button", { name: "新規ノート" })).not.toBeDisabled();
    expect(posts).toBe(1);
  } finally {
    releaseSecondPage();
  }
});

it("keeps the confirmation duty after discarding the draft before a read denial", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  let releaseDeniedPage!: () => void;
  const deniedPage = new Promise<void>((resolve) => {
    releaseDeniedPage = resolve;
  });
  let releaseSecondPage!: () => void;
  const secondPage = new Promise<void>((resolve) => {
    releaseSecondPage = resolve;
  });
  const firstPage = Array.from({ length: 50 }, (_, index) => summary(index));
  let secondPageRequests = 0;
  let posts = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", async ({ request }) => {
      if (!new URL(request.url).searchParams.get("after")) return envelope(firstPage);
      secondPageRequests += 1;
      // 1 回目は下書きを破棄した後の確認。2 回目は権限回復後の全ページ確認。
      if (secondPageRequests === 1) {
        await deniedPage;
        return new HttpResponse(null, { status: 403 });
      }
      await secondPage;
      return envelope([summary(50, { title: "Runbook", order_token: "token-b" })]);
    }),
    http.post("*/api/channels/:channelId/notes", () => {
      posts += 1;
      return new HttpResponse(null, { status: 503 });
    }),
  );

  renderNotes();
  try {
    const newNote = await screen.findByRole("button", { name: "新規ノート" });
    await waitFor(() => expect(newNote).not.toBeDisabled());
    await userEvent.click(newNote);
    await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));

    // 作成結果の確認が 2 ページ目で止まっている間に、下書きを破棄する。
    const content = screen.getByRole("region", { name: "ノート本文" });
    expect(
      await within(content).findByText(
        "作成結果を確認できませんでした。一覧でノートを確認しています…",
      ),
    ).toBeVisible();
    await waitFor(() => expect(secondPageRequests).toBe(1));
    await userEvent.click(screen.getByRole("button", { name: "キャンセル" }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull();

    // 破棄の後に確認が 403 になっても、作成結果の確認義務は残す。
    releaseDeniedPage();
    expect(
      await screen.findByText(
        "このチャンネルのノートを閲覧できません。権限が変わった可能性があります。",
      ),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "新規ノート" })).toBeDisabled();

    // 権限が戻っても先頭 50 件だけで解除せず、51 件目まで確認する。
    const alert = screen.getByRole("alert");
    await userEvent.click(within(alert).getByRole("button", { name: "再試行" }));
    await waitFor(() => expect(secondPageRequests).toBe(2));
    expect(screen.getByRole("button", { name: "新規ノート" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Runbook" })).toBeNull();

    releaseSecondPage();
    expect(await screen.findByRole("button", { name: "Runbook" })).toBeVisible();
    expect(screen.getByRole("button", { name: "新規ノート" })).not.toBeDisabled();
    expect(posts).toBe(1);
  } finally {
    releaseDeniedPage();
    releaseSecondPage();
  }
});

it("keeps save as new disabled while creation is blocked but allows an existing note update", async () => {
  let releaseCreate!: () => void;
  const pendingCreate = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  const calls = spyFetch();
  const postCalls = () => calls.filter((call) => call.method === "POST");
  const firstPage = Array.from({ length: 50 }, (_, index) => summary(index));
  let listRequests = 0;
  let posts = 0;
  let created = false;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", ({ request }) => {
      listRequests += 1;
      if (listRequests === 2) return new HttpResponse(null, { status: 403 });
      if (!new URL(request.url).searchParams.get("after")) return envelope(firstPage);
      return envelope(created ? [summary(50, { title: "Runbook", order_token: "token-b" })] : []);
    }),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(noteBody("note-0", "Base body", { title: "Note 0" })),
    ),
    http.get("*/api/channels/:channelId/notes/deleted/:noteId", () =>
      envelope(deletedBody("note-0", "Base body")),
    ),
    http.patch(
      "*/api/channels/:channelId/notes/:noteId",
      () => new HttpResponse(null, { status: 404 }),
    ),
    http.post("*/api/channels/:channelId/notes", async ({ request }) => {
      posts += 1;
      const body = (await request.json()) as { title: string; content: string };
      await pendingCreate;
      created = true;
      return envelope(noteBody("created", body.content, { title: body.title }));
    }),
  );

  renderNotes();
  try {
    const newNote = await screen.findByRole("button", { name: "新規ノート" });
    await waitFor(() => expect(newNote).not.toBeDisabled());
    await userEvent.click(newNote);
    await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(posts).toBe(1));

    await userEvent.click(screen.getByRole("button", { name: "ノートを再読み込み" }));
    const alert = await screen.findByRole("alert");
    await userEvent.click(within(alert).getByRole("button", { name: "再試行" }));
    expect(await screen.findByRole("button", { name: "Note 0" })).toBeVisible();
    expect(screen.getByRole("button", { name: "新規ノート" })).toBeDisabled();

    // ブロック中でも既存ノートの編集は開け、PATCH は作成ではないため保存できる。
    await userEvent.click(screen.getByRole("button", { name: "Note 0" }));
    expect(await screen.findByText("Base body")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "編集" }));
    const body = screen.getByRole("textbox", { name: "本文" });
    await userEvent.clear(body);
    await userEvent.type(body, "Edited body");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));

    expect(
      await screen.findByText("編集中のノートは削除されました。新規ノートとして保存できます。"),
    ).toBeVisible();
    const saveAsNew = screen.getByRole("button", { name: "新規ノートとして保存" });
    expect(saveAsNew).toBeDisabled();
    expect(screen.getByRole("button", { name: "保存" })).not.toBeDisabled();

    // 作成が確定して全ページを確認できたら、同じ編集画面のまま保存を再開できる。
    releaseCreate();
    await settleFetch(postCalls()[0]!);
    expect(await screen.findByRole("button", { name: "Runbook" })).toBeVisible();
    await waitFor(() => expect(saveAsNew).not.toBeDisabled());
    expect(screen.getByRole("button", { name: "Runbook" })).toBeVisible();
  } finally {
    releaseCreate();
  }
});

it("does not carry a create guard across a channel switch", async () => {
  const otherChannel = "22222222-2222-4222-8222-222222222222";
  let releaseCreate!: () => void;
  const pendingCreate = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  const calls = spyFetch();
  const postCalls = () => calls.filter((call) => call.method === "POST");
  let channelLists = 0;
  let otherChannelLists = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", ({ params }) => {
      if (params.channelId === otherChannel) {
        otherChannelLists += 1;
        return envelope([summary(10, { channel_id: otherChannel, title: "Other note" })]);
      }
      channelLists += 1;
      return channelLists === 2 ? new HttpResponse(null, { status: 403 }) : envelope([summary(0)]);
    }),
    http.post("*/api/channels/:channelId/notes", async ({ request }) => {
      const body = (await request.json()) as { title: string; content: string };
      await pendingCreate;
      return envelope(noteBody("created", body.content, { title: body.title }));
    }),
  );

  const view = renderNotes();
  try {
    const newNote = await screen.findByRole("button", { name: "新規ノート" });
    await waitFor(() => expect(newNote).not.toBeDisabled());
    await userEvent.click(newNote);
    await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(postCalls()).toHaveLength(1));

    await userEvent.click(screen.getByRole("button", { name: "ノートを再読み込み" }));
    expect(
      await screen.findByText(
        "このチャンネルのノートを閲覧できません。権限が変わった可能性があります。",
      ),
    ).toBeVisible();

    // チャンネルを切り替えると、前のチャンネルの作成待ちは引き継がない。
    updateProps(view, { channelId: otherChannel });
    expect(await screen.findByRole("button", { name: "Other note" })).toBeVisible();
    const otherNewNote = screen.getByRole("button", { name: "新規ノート" });
    await waitFor(() => expect(otherNewNote).not.toBeDisabled());

    releaseCreate();
    await settleFetch(postCalls()[0]!);
    await flushUpdates();
    expect(otherChannelLists).toBe(1);
    expect(screen.queryByText("Draft body")).toBeNull();
    expect(screen.getByRole("button", { name: "Other note" })).toBeVisible();
    expect(screen.getByRole("button", { name: "新規ノート" })).not.toBeDisabled();

    await userEvent.click(screen.getByRole("button", { name: "新規ノート" }));
    expect(await screen.findByRole("textbox", { name: "タイトル" })).toHaveValue("");
  } finally {
    releaseCreate();
  }
});

it("clears the active list and open note when a refresh returns 404", async () => {
  let activeLists = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => {
      activeLists += 1;
      return activeLists === 1 ? envelope([summary(0)]) : new HttpResponse(null, { status: 404 });
    }),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(noteBody("note-0", "Open body", { title: "Note 0" })),
    ),
  );

  renderNotes();
  await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
  expect(await screen.findByText("Open body")).toBeVisible();

  // canRead は true のままでも、取得した 404 で一覧と本文の対象外にする。
  await userEvent.click(screen.getByRole("button", { name: "ノートを再読み込み" }));

  expect(
    await screen.findByText(
      "このチャンネルのノートを閲覧できません。権限が変わった可能性があります。",
    ),
  ).toBeVisible();
  expect(screen.queryByRole("button", { name: "Note 0" })).toBeNull();
  expect(screen.queryByText("Open body")).toBeNull();
  expect(screen.queryByRole("button", { name: "編集" })).toBeNull();
});

it("clears a draft and the cached list when a refresh returns 403", async () => {
  let activeLists = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => {
      activeLists += 1;
      return activeLists === 1 ? envelope([summary(0)]) : new HttpResponse(null, { status: 403 });
    }),
  );

  renderNotes();
  const newNote = await screen.findByRole("button", { name: "新規ノート" });
  await waitFor(() => expect(newNote).not.toBeDisabled());
  await userEvent.click(newNote);
  await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
  await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");

  await userEvent.click(screen.getByRole("button", { name: "ノートを再読み込み" }));

  expect(
    await screen.findByText(
      "このチャンネルのノートを閲覧できません。権限が変わった可能性があります。",
    ),
  ).toBeVisible();
  expect(screen.queryByRole("textbox", { name: "タイトル" })).toBeNull();
  expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Note 0" })).toBeNull();
});

it("clears the cached list when loading more returns 404", async () => {
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", ({ request }) => {
      const after = new URL(request.url).searchParams.get("after");
      if (after) return new HttpResponse(null, { status: 404 });
      return envelope(Array.from({ length: 50 }, (_, index) => summary(index)));
    }),
  );

  renderNotes();
  expect(await screen.findByRole("button", { name: "Note 0" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "さらに読み込む" }));

  expect(
    await screen.findByText(
      "このチャンネルのノートを閲覧できません。権限が変わった可能性があります。",
    ),
  ).toBeVisible();
  expect(screen.queryByRole("button", { name: "Note 0" })).toBeNull();
  expect(screen.queryByRole("button", { name: "さらに読み込む" })).toBeNull();
});

it("clears the deleted list and deleted body when a deleted refresh returns 403", async () => {
  let deletedLists = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/deleted", () => {
      deletedLists += 1;
      return deletedLists === 1
        ? envelope([deletedSummary("del-1")])
        : new HttpResponse(null, { status: 403 });
    }),
    http.get("*/api/channels/:channelId/notes/deleted/:noteId", () =>
      envelope(deletedBody("del-1", "Deleted body")),
    ),
  );

  renderNotes();
  await userEvent.click(await screen.findByRole("button", { name: "削除済み" }));
  await userEvent.click(await screen.findByRole("button", { name: /Deleted del-1/ }));
  expect(await screen.findByText("Deleted body")).toBeVisible();

  // isMember は true のままでも、取得した 403 で削除済みの対象外にする。
  await userEvent.click(screen.getByRole("button", { name: "ノートを再読み込み" }));

  expect(await screen.findByText("削除済みノートは参加者だけが閲覧できます。")).toBeVisible();
  expect(screen.queryByRole("button", { name: /Deleted del-1/ })).toBeNull();
  expect(screen.queryByText("Deleted body")).toBeNull();

  // 参加だけを失った公開チャンネルでは、有効一覧と作成入口を残す。
  await userEvent.click(screen.getByRole("button", { name: "有効なノート" }));
  expect(await screen.findByRole("button", { name: "Note 0" })).toBeVisible();
  expect(screen.getByRole("button", { name: "新規ノート" })).toBeEnabled();
});

it("invalidates the loaded deleted list when an edit save deletion check is 403", async () => {
  let deletedListDenied = false;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/deleted", () =>
      deletedListDenied
        ? new HttpResponse(null, { status: 503 })
        : envelope([deletedSummary("del-1")]),
    ),
    http.get("*/api/channels/:channelId/notes/deleted/del-1", () =>
      envelope(deletedBody("del-1", "Deleted body")),
    ),
    http.get(
      "*/api/channels/:channelId/notes/deleted/note-0",
      () => new HttpResponse(null, { status: 403 }),
    ),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(noteBody("note-0", "Base body", { title: "Note 0" })),
    ),
    http.patch(
      "*/api/channels/:channelId/notes/:noteId",
      () => new HttpResponse(null, { status: 404 }),
    ),
  );

  const view = renderNotes();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  try {
    await userEvent.click(await screen.findByRole("button", { name: "削除済み" }));
    await userEvent.click(await screen.findByRole("button", { name: /Deleted del-1/ }));
    expect(await screen.findByText("Deleted body")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "有効なノート" }));
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    await userEvent.click(await screen.findByRole("button", { name: "編集" }));
    const textarea = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
    await userEvent.clear(textarea);
    await userEvent.type(textarea, "Draft body");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));

    // 有効ノートの編集保存 404 に続く削除確認が 403 になる。
    expect(
      await screen.findByText("書き込み権限がなくなりました。下書きはこの画面に残っています。"),
    ).toBeVisible();
    expect(textarea).toHaveValue("Draft body");
    expect(textarea.readOnly).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "下書きをコピー" }));
    expect(clipboard.writeText).toHaveBeenCalledWith("Note 0\n\nDraft body");

    // 参加者限定で取得済みのタイトルは、次の一覧取得が 503 でも復活させない。
    deletedListDenied = true;
    await userEvent.click(screen.getByRole("button", { name: "削除済み" }));
    expect(await screen.findByText("削除済みノートを読み込めませんでした。")).toBeVisible();
    expect(screen.queryByRole("button", { name: /Deleted del-1/ })).toBeNull();
    expect(screen.queryByText("Deleted body")).toBeNull();
    // 503 は参加拒否ではないため、参加者限定の案内へは置き換えない。
    expect(screen.queryByText("削除済みノートは参加者だけが閲覧できます。")).toBeNull();
  } finally {
    confirm.mockRestore();
    view.unmount();
  }
});

it("clears a loaded deleted list when its body returns 403 while a list refresh is pending", async () => {
  let deletedListRequests = 0;
  let allowDeletedList = false;
  let releaseStaleList!: () => void;
  const staleListPending = new Promise<void>((resolve) => {
    releaseStaleList = resolve;
  });
  let deletedDetailRequests = 0;
  let releaseStaleDetail!: () => void;
  const staleDetailPending = new Promise<void>((resolve) => {
    releaseStaleDetail = resolve;
  });
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/deleted", async () => {
      deletedListRequests += 1;
      if (deletedListRequests === 1 || allowDeletedList) {
        return envelope([deletedSummary("del-1")]);
      }
      // 詳細 403 より前に始まった再読み込み。中断後も応答だけは遅れて届く。
      await staleListPending;
      return envelope([deletedSummary("del-1")]);
    }),
    http.get("*/api/channels/:channelId/notes/deleted/:noteId", async () => {
      deletedDetailRequests += 1;
      if (deletedDetailRequests === 1) {
        // 403 より前に始まった本文取得。中断後も応答だけは遅れて届く。
        await staleDetailPending;
        return envelope(deletedBody("del-1", "Deleted body"));
      }
      return new HttpResponse(null, { status: 403 });
    }),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(noteBody("note-0", "Base body", { title: "Note 0" })),
    ),
  );

  const calls = spyFetch();
  const deletedListCalls = () =>
    calls.filter(
      (call) => call.method === "GET" && new URL(call.url).pathname.endsWith("/notes/deleted"),
    );
  const deletedDetailCalls = () =>
    calls.filter(
      (call) =>
        call.method === "GET" && new URL(call.url).pathname.endsWith("/notes/deleted/del-1"),
    );
  const view = renderNotes();
  try {
    await userEvent.click(await screen.findByRole("button", { name: "削除済み" }));
    const row = await screen.findByRole("button", { name: /Deleted del-1/ });
    // 遅い一覧再読み込みを始めた後、同じノートを開き直して 403 を受ける。
    await userEvent.click(screen.getByRole("button", { name: "ノートを再読み込み" }));
    await waitFor(() => expect(deletedListRequests).toBe(2));
    const staleList = deletedListCalls()[1]!;
    await userEvent.click(row);
    await waitFor(() => expect(deletedDetailRequests).toBe(1));
    const staleDetail = deletedDetailCalls()[0]!;
    await userEvent.click(row);
    await waitFor(() => expect(deletedDetailRequests).toBe(2));

    // 一覧の再取得が 503 で止まっていても、参加者限定のタイトルと本文は即座に失効する。
    await waitFor(() => expect(screen.queryByRole("button", { name: /Deleted del-1/ })).toBeNull());
    expect(await screen.findByText("削除済みノートは参加者だけが閲覧できます。")).toBeVisible();
    expect(screen.queryByText("Deleted body")).toBeNull();

    // 中断済みの遅い一覧が成功応答で届いても、タイトルを復活させない。
    // 応答前に不在を確認するのではなく、中断とクライアント側の終了を待ってから確かめる。
    await waitFor(() => expect(staleList.signal?.aborted).toBe(true));
    await waitFor(() => expect(staleDetail.signal?.aborted).toBe(true));
    releaseStaleList();
    await settleFetch(staleList);
    expect(screen.queryByRole("button", { name: /Deleted del-1/ })).toBeNull();

    // 中断済みの古い本文が遅れて届いても、一覧・本文を復活させない。
    releaseStaleDetail();
    await settleFetch(staleDetail);
    expect(screen.queryByText("Deleted body")).toBeNull();
    expect(screen.queryByRole("button", { name: /Deleted del-1/ })).toBeNull();

    // 公開チャンネルの有効一覧と下書きは残る。詳細 403 はチャンネル全体の失効にしない。
    await userEvent.click(screen.getByRole("button", { name: "有効なノート" }));
    expect(await screen.findByRole("button", { name: "Note 0" })).toBeVisible();
    expect(
      screen.queryByText(
        "このチャンネルのノートを閲覧できません。権限が変わった可能性があります。",
      ),
    ).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Note 0" }));
    await userEvent.click(await screen.findByRole("button", { name: "編集" }));
    const textarea = screen.getByRole("textbox", { name: "本文" });
    await userEvent.clear(textarea);
    await userEvent.type(textarea, "Draft body");
    expect(textarea).toHaveValue("Draft body");

    // 参加が戻り一覧が再取得できるようになれば、明示操作で削除済み一覧へ戻れる。
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    allowDeletedList = true;
    await userEvent.click(screen.getByRole("button", { name: "削除済み" }));
    expect(await screen.findByRole("button", { name: /Deleted del-1/ })).toBeVisible();
    confirm.mockRestore();
  } finally {
    releaseStaleList();
    releaseStaleDetail();
    view.unmount();
  }
});

it("clears the active list and creation entry when a deleted refresh returns 404", async () => {
  let deletedLists = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/deleted", () => {
      deletedLists += 1;
      return deletedLists === 1
        ? envelope([deletedSummary("del-1")])
        : new HttpResponse(null, { status: 404 });
    }),
    http.get("*/api/channels/:channelId/notes/deleted/:noteId", () =>
      envelope(deletedBody("del-1", "Deleted body")),
    ),
  );

  renderNotes();
  await screen.findByRole("button", { name: "Note 0" });
  await userEvent.click(screen.getByRole("button", { name: "削除済み" }));
  await userEvent.click(await screen.findByRole("button", { name: /Deleted del-1/ }));
  expect(await screen.findByText("Deleted body")).toBeVisible();

  // 削除済み一覧の 404 はチャンネル全体の閲覧拒否として、有効一覧と本文も失効させる。
  await userEvent.click(screen.getByRole("button", { name: "ノートを再読み込み" }));

  expect(
    await screen.findByText(
      "このチャンネルのノートを閲覧できません。権限が変わった可能性があります。",
    ),
  ).toBeVisible();
  expect(screen.queryByText("Deleted body")).toBeNull();
  expect(screen.queryByRole("button", { name: /Deleted del-1/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "Note 0" })).toBeNull();
  expect(screen.getByRole("button", { name: "新規ノート" })).toBeDisabled();
  expect(screen.queryByText("削除済みノートは参加者だけが閲覧できます。")).toBeNull();
});

it("shows the UTC restore deadline, reads a deleted body, and opens the restored note", async () => {
  let restoreRequests = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/deleted", () => envelope([deletedSummary("del-1")])),
    http.get("*/api/channels/:channelId/notes/deleted/:noteId", () =>
      envelope(deletedBody("del-1", "Deleted body")),
    ),
    http.post("*/api/channels/:channelId/notes/:noteId/restore", () => {
      restoreRequests += 1;
      return envelope(noteBody("del-1", "Restored body", { title: "Deleted del-1" }));
    }),
  );

  renderNotes();
  await userEvent.click(await screen.findByRole("button", { name: "削除済み" }));
  expect(await screen.findByText("復元期限: 2026/11/28 12:00 UTC")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: /Deleted del-1/ }));
  expect(await screen.findByText("Deleted body")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "復元" }));

  expect(await screen.findByText("Restored body")).toBeVisible();
  expect(restoreRequests).toBe(1);
  expect(screen.queryByRole("button", { name: /Deleted del-1/ })).toBeNull();
});

it("does not start a deleted GET after membership is lost during restore", async () => {
  let releaseRestore!: () => void;
  const pending = new Promise<void>((resolve) => {
    releaseRestore = resolve;
  });
  const calls = spyFetch();
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/deleted", () => envelope([deletedSummary("del-1")])),
    http.post("*/api/channels/:channelId/notes/:noteId/restore", async () => {
      await pending;
      return envelope(noteBody("del-1", "Restored body", { title: "Deleted del-1" }));
    }),
  );

  const view = renderNotes();
  try {
    await userEvent.click(await screen.findByRole("button", { name: "削除済み" }));
    await screen.findByRole("button", { name: /Deleted del-1/ });
    await userEvent.click(screen.getByRole("button", { name: "復元" }));
    await waitFor(() =>
      expect(
        calls.filter((call) => call.method === "POST" && call.url.endsWith("/restore")),
      ).toHaveLength(1),
    );

    // 公開チャンネルの閲覧権限は残したまま、参加状態だけを失う。
    updateProps(view, { isMember: false });
    await waitFor(() => expect(screen.queryByRole("button", { name: /Deleted del-1/ })).toBeNull());
    const deletedGets = () =>
      calls.filter(
        (call) => call.method === "GET" && new URL(call.url).pathname.endsWith("/notes/deleted"),
      ).length;
    const beforeRestoreFinished = deletedGets();

    releaseRestore();
    await waitFor(() =>
      expect(
        calls.filter(
          (call) => call.method === "GET" && new URL(call.url).pathname.endsWith("/notes"),
        ).length,
      ).toBeGreaterThanOrEqual(2),
    );
    await flushUpdates();
    expect(deletedGets()).toBe(beforeRestoreFinished);
    expect(screen.queryByText("Restored body")).toBeNull();
    expect(screen.queryByRole("button", { name: /Deleted del-1/ })).toBeNull();

    // 再参加すれば、削除済み一覧は通常どおり取得できる。
    updateProps(view, { isMember: true });
    await userEvent.click(await screen.findByRole("button", { name: "削除済み" }));
    expect(await screen.findByRole("button", { name: /Deleted del-1/ })).toBeVisible();
    expect(deletedGets()).toBeGreaterThan(beforeRestoreFinished);
  } finally {
    releaseRestore();
    view.unmount();
  }
});

it("refreshes both lists and avoids claiming a reason when restore returns 404", async () => {
  const calls = spyFetch();
  let deletedRequests = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/deleted", () => {
      deletedRequests += 1;
      return envelope(deletedRequests === 1 ? [deletedSummary("del-1")] : []);
    }),
    http.post(
      "*/api/channels/:channelId/notes/:noteId/restore",
      () => new HttpResponse(null, { status: 404 }),
    ),
  );

  renderNotes();
  await userEvent.click(await screen.findByRole("button", { name: "削除済み" }));
  await userEvent.click(await screen.findByRole("button", { name: "復元" }));

  expect(
    await screen.findByText(
      "復元できませんでした。期限切れか、既に復元・削除された可能性があります。",
    ),
  ).toBeVisible();
  await waitFor(() => expect(screen.queryByRole("button", { name: /Deleted del-1/ })).toBeNull());
  await waitFor(() =>
    expect(
      calls.filter((call) => call.method === "GET" && new URL(call.url).pathname.endsWith("/notes"))
        .length,
    ).toBeGreaterThanOrEqual(2),
  );
  const activeRefresh = calls
    .filter((call) => call.method === "GET" && new URL(call.url).pathname.endsWith("/notes"))
    .at(-1)!;
  await settleFetch(activeRefresh);
});

it("keeps another deleted note open when a list restore returns 404", async () => {
  const calls = spyFetch();
  let deletedListRequests = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/deleted", () => {
      deletedListRequests += 1;
      return envelope(
        deletedListRequests === 1
          ? [deletedSummary("del-1"), deletedSummary("del-2")]
          : [deletedSummary("del-2")],
      );
    }),
    http.get("*/api/channels/:channelId/notes/deleted/:noteId", ({ params }) =>
      envelope(
        deletedBody(
          String(params.noteId),
          params.noteId === "del-2" ? "Second body" : "First body",
        ),
      ),
    ),
    http.post(
      "*/api/channels/:channelId/notes/:noteId/restore",
      () => new HttpResponse(null, { status: 404 }),
    ),
  );

  renderNotes();
  await userEvent.click(await screen.findByRole("button", { name: "削除済み" }));
  // 別のノート B の本文を開いたまま、一覧のノート A を復元する。
  await userEvent.click(await screen.findByRole("button", { name: /Deleted del-2/ }));
  expect(await screen.findByText("Second body")).toBeVisible();
  const firstRow = screen
    .getByRole("button", { name: /Deleted del-1/ })
    .closest("li") as HTMLElement;
  await userEvent.click(within(firstRow).getByRole("button", { name: "復元" }));

  expect(
    await screen.findByText(
      "復元できませんでした。期限切れか、既に復元・削除された可能性があります。",
    ),
  ).toBeVisible();
  // 一覧の再取得が終わっても、表示中の B の本文と選択を閉じない。
  await waitFor(() => expect(deletedListRequests).toBeGreaterThanOrEqual(2));
  const deletedRefresh = calls
    .filter(
      (call) => call.method === "GET" && new URL(call.url).pathname.endsWith("/notes/deleted"),
    )
    .at(-1)!;
  await settleFetch(deletedRefresh);
  expect(screen.getByText("Second body")).toBeVisible();
  expect(screen.queryByText("ノートを選択してください。")).toBeNull();
  expect(screen.getByRole("button", { name: "有効なノート" })).toBeVisible();
});

it.each(["success", "404"] as const)(
  "keeps a newer deleted selection while a restore finishes with %s",
  async (outcome) => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls = spyFetch();
    let deletedListRequests = 0;
    mockServer.use(
      http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
      http.get("*/api/channels/:channelId/notes/deleted", () => {
        deletedListRequests += 1;
        return envelope(
          deletedListRequests >= 2
            ? [deletedSummary("del-2")]
            : [deletedSummary("del-1"), deletedSummary("del-2")],
        );
      }),
      http.get("*/api/channels/:channelId/notes/deleted/:noteId", ({ params }) =>
        envelope(
          deletedBody(
            String(params.noteId),
            params.noteId === "del-2" ? "Second body" : "First body",
          ),
        ),
      ),
      http.post("*/api/channels/:channelId/notes/:noteId/restore", async () => {
        await pending;
        return outcome === "success"
          ? envelope(noteBody("del-1", "Restored body"))
          : new HttpResponse(null, { status: 404 });
      }),
    );

    renderNotes();
    try {
      await userEvent.click(await screen.findByRole("button", { name: "削除済み" }));
      await userEvent.click(await screen.findByRole("button", { name: /Deleted del-1/ }));
      const firstRow = screen
        .getByRole("button", { name: /Deleted del-1/ })
        .closest("li") as HTMLElement;
      await userEvent.click(within(firstRow).getByRole("button", { name: "復元" }));

      await userEvent.click(screen.getByRole("button", { name: /Deleted del-2/ }));
      expect(await screen.findByText("Second body")).toBeVisible();

      release();
      // 復元応答後は有効一覧の再取得がクライアント側で終わるまで待ち、その後に
      // 選択が切り替わっていないことを見る。
      await waitFor(() =>
        expect(
          calls.filter((call) => call.method === "GET" && call.url.endsWith("/notes?limit=50")),
        ).toHaveLength(2),
      );
      const activeRefresh = calls.filter(
        (call) => call.method === "GET" && call.url.endsWith("/notes?limit=50"),
      )[1]!;
      await settleFetch(activeRefresh);
      await waitFor(() =>
        expect(screen.queryByRole("button", { name: /Deleted del-1/ })).toBeNull(),
      );
      expect(screen.getByText("Second body")).toBeVisible();
      expect(screen.getByRole("button", { name: /Deleted del-2/ })).toBeVisible();
      expect(screen.queryByText("Restored body")).toBeNull();
    } finally {
      release();
    }
  },
);

it("handles the restore capacity limit", async () => {
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/deleted", () => envelope([deletedSummary("del-1")])),
    http.post(
      "*/api/channels/:channelId/notes/:noteId/restore",
      () => new HttpResponse(null, { status: 409 }),
    ),
  );

  renderNotes();
  await userEvent.click(await screen.findByRole("button", { name: "削除済み" }));
  await userEvent.click(await screen.findByRole("button", { name: "復元" }));

  expect(
    await screen.findByText("有効なノートが上限（500件）に達しているため復元できません。"),
  ).toBeVisible();
});

it("treats a restore 403 as write-permission loss and discards the deleted body", async () => {
  let releaseBody!: () => void;
  const pendingBody = new Promise<void>((resolve) => {
    releaseBody = resolve;
  });
  let bodyRequests = 0;
  let restoreRequests = 0;
  const calls = spyFetch();
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/deleted", () => envelope([deletedSummary("del-1")])),
    http.get("*/api/channels/:channelId/notes/deleted/:noteId", async () => {
      bodyRequests += 1;
      if (bodyRequests === 1) await pendingBody;
      return envelope(deletedBody("del-1", "Deleted body"));
    }),
    http.post("*/api/channels/:channelId/notes/:noteId/restore", () => {
      restoreRequests += 1;
      return restoreRequests === 1
        ? new HttpResponse(null, { status: 403 })
        : envelope(noteBody("del-1", "Restored body", { title: "Deleted del-1" }));
    }),
  );

  const view = renderNotes();
  try {
    await userEvent.click(await screen.findByRole("button", { name: "削除済み" }));
    await userEvent.click(await screen.findByRole("button", { name: /Deleted del-1/ }));
    await waitFor(() =>
      expect(calls.filter((call) => call.url.endsWith("/notes/deleted/del-1"))).toHaveLength(1),
    );
    const bodyCall = calls.find((call) => call.url.endsWith("/notes/deleted/del-1"))!;
    await userEvent.click(screen.getByRole("button", { name: "復元" }));

    // isMember / canWrite の props は true のままでも、拒否応答を書き込み喪失として扱う。
    expect(await screen.findByText("このノートを変更する権限がありません。")).toBeVisible();
    expect(
      screen.queryByText("書き込み権限がなくなりました。下書きはこの画面に残っています。"),
    ).toBeNull();
    expect(await screen.findByText("削除済みノートは参加者だけが閲覧できます。")).toBeVisible();
    expect(screen.queryByRole("button", { name: /Deleted del-1/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "復元" })).toBeNull();
    expect(screen.queryByText("Deleted body")).toBeNull();
    await waitFor(() => expect(bodyCall.signal?.aborted).toBe(true));

    // 拒否より前に始まった削除済み本文の取得が遅れて届いても、表示へ戻さない。
    releaseBody();
    await settleFetch(bodyCall);
    expect(screen.queryByText("Deleted body")).toBeNull();

    // 公開チャンネルの閲覧は残るため、有効一覧へ戻れる。
    await userEvent.click(screen.getByRole("button", { name: "有効なノート" }));
    expect(await screen.findByRole("button", { name: "Note 0" })).toBeVisible();

    // 参加状態が追いつき、再参加した後は、削除済み一覧と復元の通常経路が回復する。
    updateProps(view, { isMember: false, canWrite: false });
    updateProps(view, { isMember: true, canWrite: true });
    await userEvent.click(await screen.findByRole("button", { name: "削除済み" }));
    const row = (await screen.findByRole("button", { name: /Deleted del-1/ })).closest(
      "li",
    ) as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: "復元" }));
    expect(await screen.findByText("Restored body")).toBeVisible();
    expect(restoreRequests).toBe(2);
  } finally {
    releaseBody();
    view.unmount();
  }
});

it("starts write recovery from a narrow editor after a restore 403", async () => {
  await page.viewport(390, 844);
  let releaseRestore!: () => void;
  const pendingRestore = new Promise<void>((resolve) => {
    releaseRestore = resolve;
  });
  let restoreRequests = 0;
  let listRequests = 0;
  let patches = 0;
  let posts = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => {
      listRequests += 1;
      return envelope([summary(0)]);
    }),
    http.get("*/api/channels/:channelId/notes/deleted", () => envelope([deletedSummary("del-1")])),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(noteBody("note-0", "Base body", { title: "Note 0" })),
    ),
    http.post("*/api/channels/:channelId/notes/:noteId/restore", async () => {
      restoreRequests += 1;
      await pendingRestore;
      return new HttpResponse(null, { status: 403 });
    }),
    http.patch("*/api/channels/:channelId/notes/:noteId", () => {
      patches += 1;
      return envelope(noteBody("note-0", "Saved body"));
    }),
    http.post("*/api/channels/:channelId/notes", () => {
      posts += 1;
      return envelope(noteBody("created", "Created body"));
    }),
  );

  const view = renderNotes();
  try {
    await userEvent.click(await screen.findByRole("button", { name: "削除済み" }));
    const row = (await screen.findByRole("button", { name: /Deleted del-1/ })).closest(
      "li",
    ) as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: "復元" }));
    await waitFor(() => expect(restoreRequests).toBe(1));

    // 復元の応答前に有効一覧へ戻り、別のノートを編集して下書きを作る。
    await userEvent.click(screen.getByRole("button", { name: "有効なノート" }));
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    expect(await screen.findByText("Base body")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "編集" }));
    await userEvent.clear(screen.getByRole("textbox", { name: "本文" }));
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
    const listBefore = listRequests;

    releaseRestore();
    expect(
      await screen.findByText("書き込み権限がなくなりました。下書きはこの画面に残っています。"),
    ).toBeVisible();
    expect(
      screen.getAllByText("書き込み権限がなくなりました。下書きはこの画面に残っています。"),
    ).toHaveLength(1);
    // 狭い画面では一覧ペインが無い。編集画面のまま一覧を再確認し、明示的な再開を出す。
    expect(screen.queryByRole("button", { name: "Note 0" })).toBeNull();
    await waitFor(() => expect(listRequests).toBeGreaterThan(listBefore));
    const resume = await screen.findByRole("button", { name: "書き込みを再開" });
    await waitFor(() => expect(resume).not.toBeDisabled());
    // 一覧を読めても書き込みは再開しない。下書きは読み取り専用のまま残す。
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveProperty("readOnly", true);
    expect(
      screen.getAllByText("書き込み権限がなくなりました。下書きはこの画面に残っています。"),
    ).toHaveLength(1);
    expect(patches).toBe(0);
    expect(posts).toBe(0);

    await userEvent.click(resume);
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveProperty("readOnly", false);
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Draft body");
    expect(
      screen.queryByText("書き込み権限がなくなりました。下書きはこの画面に残っています。"),
    ).toBeNull();
    expect(patches).toBe(0);
    expect(posts).toBe(0);
  } finally {
    releaseRestore();
    view.unmount();
  }
});

it("hides write recovery while another note save is still in flight", async () => {
  let releaseRestore!: () => void;
  const pendingRestore = new Promise<void>((resolve) => {
    releaseRestore = resolve;
  });
  let releasePatch!: () => void;
  const pendingPatch = new Promise<void>((resolve) => {
    releasePatch = resolve;
  });
  let restoreRequests = 0;
  let patchStarted = false;
  let restoreDenied = false;
  let patches = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => {
      // 復元 403 後の再確認だけが返すタイトルで、一覧の反映完了を待つ。
      return envelope([summary(0, { title: restoreDenied ? "Rechecked Note 0" : "Note 0" })]);
    }),
    http.get("*/api/channels/:channelId/notes/deleted", () => envelope([deletedSummary("del-1")])),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(noteBody("note-0", "Base body", { title: "Note 0" })),
    ),
    http.post("*/api/channels/:channelId/notes/:noteId/restore", async () => {
      restoreRequests += 1;
      await pendingRestore;
      restoreDenied = true;
      return new HttpResponse(null, { status: 403 });
    }),
    http.patch("*/api/channels/:channelId/notes/:noteId", async () => {
      patches += 1;
      patchStarted = true;
      await pendingPatch;
      return new HttpResponse(null, { status: 503 });
    }),
  );

  const view = renderNotes();
  try {
    await userEvent.click(await screen.findByRole("button", { name: "削除済み" }));
    const row = (await screen.findByRole("button", { name: /Deleted del-1/ })).closest(
      "li",
    ) as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: "復元" }));
    await waitFor(() => expect(restoreRequests).toBe(1));

    // 復元の応答前に有効一覧へ戻り、別のノートの PATCH を保留させる。
    await userEvent.click(screen.getByRole("button", { name: "有効なノート" }));
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    expect(await screen.findByText("Base body")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "編集" }));
    await userEvent.clear(screen.getByRole("textbox", { name: "本文" }));
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(patchStarted).toBe(true));

    // 一覧の再確認は成功するが、PATCH はまだ保存中。再開ボタンを出すとハンドラーが拒否する。
    releaseRestore();
    expect(
      await screen.findByText("書き込み権限がなくなりました。下書きはこの画面に残っています。"),
    ).toBeVisible();
    // 再確認だけが返すタイトルが表示されるまで待ち、一覧の反映完了を確かめる。
    expect(await screen.findByRole("button", { name: "Rechecked Note 0" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "書き込みを再開" })).toBeNull();
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveProperty("readOnly", true);
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Draft body");
    expect(patches).toBe(1);

    // PATCH が失敗して保存が終わり、下書きが残ったら、再確認済みの再開を出す。
    releasePatch();
    const resume = await screen.findByRole("button", { name: "書き込みを再開" });
    expect(resume).not.toBeDisabled();
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Draft body");
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveProperty("readOnly", true);

    await userEvent.click(resume);
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveProperty("readOnly", false);
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Draft body");
    expect(screen.getByRole("button", { name: "保存" })).not.toBeDisabled();
    expect(patches).toBe(1);
  } finally {
    releaseRestore();
    releasePatch();
    view.unmount();
  }
});

it("keeps a narrow restore-403 draft and retries a failed list check without saving", async () => {
  await page.viewport(390, 844);
  let releaseRestore!: () => void;
  const pendingRestore = new Promise<void>((resolve) => {
    releaseRestore = resolve;
  });
  let releaseFailure!: () => void;
  const pendingFailure = new Promise<void>((resolve) => {
    releaseFailure = resolve;
  });
  let restoreRequests = 0;
  let listRequests = 0;
  let patches = 0;
  let posts = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", async () => {
      listRequests += 1;
      if (listRequests === 2) {
        await pendingFailure;
        return new HttpResponse(null, { status: 503 });
      }
      return envelope([summary(0)]);
    }),
    http.get("*/api/channels/:channelId/notes/deleted", () => envelope([deletedSummary("del-1")])),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(noteBody("note-0", "Base body", { title: "Note 0" })),
    ),
    http.post("*/api/channels/:channelId/notes/:noteId/restore", async () => {
      restoreRequests += 1;
      await pendingRestore;
      return new HttpResponse(null, { status: 403 });
    }),
    http.patch("*/api/channels/:channelId/notes/:noteId", () => {
      patches += 1;
      return envelope(noteBody("note-0", "Saved body"));
    }),
    http.post("*/api/channels/:channelId/notes", () => {
      posts += 1;
      return envelope(noteBody("created", "Created body"));
    }),
  );

  const view = renderNotes();
  try {
    await userEvent.click(await screen.findByRole("button", { name: "削除済み" }));
    const row = (await screen.findByRole("button", { name: /Deleted del-1/ })).closest(
      "li",
    ) as HTMLElement;
    await userEvent.click(within(row).getByRole("button", { name: "復元" }));
    await waitFor(() => expect(restoreRequests).toBe(1));
    await userEvent.click(screen.getByRole("button", { name: "有効なノート" }));
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    expect(await screen.findByText("Base body")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "編集" }));
    await userEvent.clear(screen.getByRole("textbox", { name: "本文" }));
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");

    releaseRestore();
    expect(
      await screen.findByText("書き込み権限がなくなりました。下書きはこの画面に残っています。"),
    ).toBeVisible();
    // 一覧の再確認が終わるまでは書き込みを再開させない。
    await waitFor(() => expect(listRequests).toBe(2));
    expect(screen.queryByRole("button", { name: "書き込みを再開" })).toBeNull();
    releaseFailure();

    const alert = await screen.findByRole("alert");
    const retry = await within(alert).findByRole("button", { name: "再試行" });
    expect(
      within(alert).getByText("書き込み権限がなくなりました。下書きはこの画面に残っています。"),
    ).toBeVisible();
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveProperty("readOnly", true);
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Draft body");
    expect(patches).toBe(0);
    expect(posts).toBe(0);

    await userEvent.click(retry);
    const resume = await screen.findByRole("button", { name: "書き込みを再開" });
    await waitFor(() => expect(resume).not.toBeDisabled());
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Draft body");
    expect(patches).toBe(0);
    expect(posts).toBe(0);

    await userEvent.click(resume);
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveProperty("readOnly", false);
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Draft body");
  } finally {
    releaseRestore();
    releaseFailure();
    view.unmount();
  }
});

it("keeps write loss when an older deletion confirmation settles after restore 403", async () => {
  let releaseRestore!: () => void;
  const pendingRestore = new Promise<void>((resolve) => {
    releaseRestore = resolve;
  });
  let releaseConfirmation!: () => void;
  const pendingConfirmation = new Promise<void>((resolve) => {
    releaseConfirmation = resolve;
  });
  let restoring = false;
  let confirming = false;
  const calls = spyFetch();
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/note-0", () =>
      envelope(noteBody("note-0", "Base body", { title: "Note 0" })),
    ),
    http.get("*/api/channels/:channelId/notes/deleted", () => envelope([deletedSummary("del-1")])),
    http.post("*/api/channels/:channelId/notes/:noteId/restore", async () => {
      restoring = true;
      await pendingRestore;
      return new HttpResponse(null, { status: 403 });
    }),
    http.patch(
      "*/api/channels/:channelId/notes/:noteId",
      () => new HttpResponse(null, { status: 404 }),
    ),
    http.get("*/api/channels/:channelId/notes/deleted/note-0", async () => {
      confirming = true;
      await pendingConfirmation;
      return envelope(deletedBody("note-0", "Base body"));
    }),
  );
  const view = renderNotes();
  try {
    await userEvent.click(await screen.findByRole("button", { name: "削除済み" }));
    const row = (await screen.findByRole("button", { name: /Deleted del-1/ })).closest("li")!;
    await userEvent.click(within(row).getByRole("button", { name: "復元" }));
    await waitFor(() => expect(restoring).toBe(true));
    await userEvent.click(screen.getByRole("button", { name: "有効なノート" }));
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    await userEvent.click(await screen.findByRole("button", { name: "編集" }));
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), " Draft");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(confirming).toBe(true));
    const confirmation = calls.find((call) => call.url.endsWith("/notes/deleted/note-0"))!;

    releaseRestore();
    await waitFor(() =>
      expect(
        screen.getAllByText("書き込み権限がなくなりました。下書きはこの画面に残っています。")
          .length,
      ).toBe(1),
    );
    // 一覧の自動再確認が完了してから、中断済みの古い削除確認を遅れて完了させる。
    await screen.findByRole("button", { name: "書き込みを再開" });
    releaseConfirmation();
    await settleFetch(confirmation);
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Base body Draft");
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveProperty("readOnly", true);
    expect(screen.queryByRole("button", { name: "新規ノートとして保存" })).toBeNull();
    expect(confirmation.signal?.aborted).toBe(true);

    // 古い確認の中断応答が後から来ても、一覧確認で成立した明示的な再開は妨げない。
    const resume = screen.getByRole("button", { name: "書き込みを再開" });
    expect(resume).not.toBeDisabled();
    await userEvent.click(resume);
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveProperty("readOnly", false);
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Base body Draft");
    expect(
      screen.queryByText("書き込み権限がなくなりました。下書きはこの画面に残っています。"),
    ).toBeNull();
  } finally {
    releaseRestore();
    releaseConfirmation();
    view.unmount();
  }
});

it("keeps narrow write recovery when a stale deletion confirmation settles after the list refresh", async () => {
  await page.viewport(390, 844);
  let releaseRestore!: () => void;
  const pendingRestore = new Promise<void>((resolve) => {
    releaseRestore = resolve;
  });
  let releaseConfirmation!: () => void;
  const pendingConfirmation = new Promise<void>((resolve) => {
    releaseConfirmation = resolve;
  });
  let restoring = false;
  let confirming = false;
  const calls = spyFetch();
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/deleted", () => envelope([deletedSummary("del-1")])),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(noteBody("note-0", "Base body", { title: "Note 0" })),
    ),
    http.post("*/api/channels/:channelId/notes/:noteId/restore", async () => {
      restoring = true;
      await pendingRestore;
      return new HttpResponse(null, { status: 403 });
    }),
    http.patch(
      "*/api/channels/:channelId/notes/:noteId",
      () => new HttpResponse(null, { status: 404 }),
    ),
    http.get("*/api/channels/:channelId/notes/deleted/:noteId", async () => {
      confirming = true;
      await pendingConfirmation;
      return envelope(deletedBody("note-0", "Base body"));
    }),
  );
  const view = renderNotes();
  try {
    await userEvent.click(await screen.findByRole("button", { name: "削除済み" }));
    const row = (await screen.findByRole("button", { name: /Deleted del-1/ })).closest("li")!;
    await userEvent.click(within(row).getByRole("button", { name: "復元" }));
    await waitFor(() => expect(restoring).toBe(true));
    await userEvent.click(screen.getByRole("button", { name: "有効なノート" }));
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    await userEvent.click(await screen.findByRole("button", { name: "編集" }));
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), " Draft");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(confirming).toBe(true));
    const confirmation = calls.find((call) => call.url.endsWith("/notes/deleted/note-0"))!;

    releaseRestore();
    // 古い削除確認が保留中でも、一覧の再確認成功後に明示的な再開を出す。
    const resume = await screen.findByRole("button", { name: "書き込みを再開" });
    expect(resume).toBeVisible();
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Base body Draft");

    // 古い削除確認は中断済み。遅れて中断応答が届いても、後から成立した
    // 一覧確認の「再開可能」を取り消さない。
    releaseConfirmation();
    await settleFetch(confirmation);
    expect(
      screen.getAllByText("書き込み権限がなくなりました。下書きはこの画面に残っています。"),
    ).toHaveLength(1);
    const resumeAfter = screen.getByRole("button", { name: "書き込みを再開" });
    expect(resumeAfter).not.toBeDisabled();
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveProperty("readOnly", true);

    await userEvent.click(resumeAfter);
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveProperty("readOnly", false);
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Base body Draft");
    expect(
      screen.queryByText("書き込み権限がなくなりました。下書きはこの画面に残っています。"),
    ).toBeNull();
  } finally {
    releaseRestore();
    releaseConfirmation();
    view.unmount();
  }
});

it("collects every page for reorder and saves the expected and new ids", async () => {
  const expectedIds = Array.from({ length: 52 }, (_, index) => `note-${index}`);
  const movedIds = ["note-1", "note-0", ...expectedIds.slice(2)];
  const firstPage = Array.from({ length: 50 }, (_, index) => summary(index));
  const secondPage = [summary(50), summary(51)];
  let pageOneRequests = 0;
  let secondPageRequests = 0;
  const reorderBodies: Array<{ expected_note_ids: string[]; note_ids: string[] }> = [];
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", ({ request }) => {
      const url = new URL(request.url);
      if (url.searchParams.get("after")) {
        secondPageRequests += 1;
        // 並べ替え準備のページ取得だけ 1 回 409 にし、先頭からの再取得を確認する。
        if (secondPageRequests === 1) return new HttpResponse(null, { status: 409 });
        return envelope(secondPage);
      }
      pageOneRequests += 1;
      return envelope(firstPage);
    }),
    http.patch("*/api/channels/:channelId/notes/order", async ({ request }) => {
      reorderBodies.push(
        (await request.json()) as { expected_note_ids: string[]; note_ids: string[] },
      );
      return envelope({ updated: true });
    }),
  );

  renderNotes();
  const reorderButton = await screen.findByRole("button", { name: "並べ替え" });
  await waitFor(() => expect(reorderButton).not.toBeDisabled());
  await userEvent.click(reorderButton);
  expect(await screen.findByText("1. Note 0")).toBeVisible();
  expect(await screen.findByText("52. Note 51")).toBeVisible();
  expect(pageOneRequests).toBeGreaterThanOrEqual(2);
  expect(secondPageRequests).toBe(2);

  await userEvent.click(screen.getByRole("button", { name: "下へ移動: Note 0" }));
  expect(await screen.findByText("1. Note 1")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "順序を保存" }));

  expect(await screen.findByText("並び順を保存しました。")).toBeVisible();
  expect(reorderBodies).toHaveLength(1);
  expect(reorderBodies[0]!.expected_note_ids).toEqual(expectedIds);
  expect(reorderBodies[0]!.note_ids).toEqual(movedIds);
});

/** DragEvent のコンストラクタは dataTransfer を protected mode にするため、
 * setData した型が後続イベントに残らない。型を保つ DataTransfer をそのまま
 * 渡せるよう、汎用 Event に dataTransfer を定義してディスパッチする。 */
function fireReorderDrag(
  target: Element,
  type: "dragstart" | "dragover" | "drop" | "dragend",
  dataTransfer: DataTransfer,
): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
  fireEvent(target, event);
  return event;
}

it("blocks editor changes while reorder preparation is in flight", async () => {
  let releasePages!: () => void;
  const pagesPending = new Promise<void>((resolve) => {
    releasePages = resolve;
  });
  const patches: unknown[] = [];
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0), summary(1)])),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(noteBody("note-0", "Base body")),
    ),
    http.patch("*/api/channels/:channelId/notes/:noteId", async ({ request }) => {
      patches.push(await request.json());
      return envelope(noteBody("note-0", "Saved body"));
    }),
  );
  const view = renderNotes();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  try {
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    await userEvent.click(await screen.findByRole("button", { name: "編集" }));
    const textarea = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
    await userEvent.clear(textarea);
    await userEvent.type(textarea, "Unsaved text");

    activePagesControl.afterFetchAll = async () => {
      await pagesPending;
    };
    await userEvent.click(screen.getByRole("button", { name: "並べ替え" }));
    expect(await screen.findByRole("button", { name: "ノートを読み込み中…" })).toBeVisible();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(textarea.readOnly).toBe(true);
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "キャンセル" })).toBeDisabled();

    await userEvent.type(textarea, "X");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    fireEvent.click(screen.getByRole("button", { name: "キャンセル" }));
    expect(textarea.value).toBe("Unsaved text");
    expect(screen.getByRole("textbox", { name: "本文" })).toBe(textarea);
    expect(patches).toHaveLength(0);

    releasePages();
    expect(await screen.findByText("1. Note 0")).toBeVisible();
    expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull();
  } finally {
    releasePages();
    view.unmount();
  }
});

it("keeps the editor usable when reorder preparation fails", async () => {
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0), summary(1)])),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(noteBody("note-0", "Base body")),
    ),
  );
  const view = renderNotes();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  try {
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    await userEvent.click(await screen.findByRole("button", { name: "編集" }));
    const textarea = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
    await userEvent.clear(textarea);
    await userEvent.type(textarea, "Unsaved text");

    activePagesControl.afterFetchAll = async () => {
      throw new Error("page load failed");
    };
    await userEvent.click(screen.getByRole("button", { name: "並べ替え" }));

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "並べ替え" })).not.toBeDisabled(),
    );
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(textarea.readOnly).toBe(false);
    expect(screen.getByRole("button", { name: "保存" })).not.toBeDisabled();
    expect(screen.getByRole("button", { name: "キャンセル" })).not.toBeDisabled();
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Unsaved text");
  } finally {
    view.unmount();
  }
});

it("keeps the draft when reorder confirmation is rejected", async () => {
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0), summary(1)])),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(noteBody("note-0", "Base body")),
    ),
  );
  const view = renderNotes();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  try {
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    await userEvent.click(await screen.findByRole("button", { name: "編集" }));
    await userEvent.clear(screen.getByRole("textbox", { name: "本文" }));
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Unsaved text");

    await userEvent.click(screen.getByRole("button", { name: "並べ替え" }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Unsaved text");
    expect(screen.getByRole("button", { name: "並べ替え" })).not.toBeDisabled();
    expect(screen.queryByText("1. Note 0")).toBeNull();
  } finally {
    view.unmount();
  }
});

it("reorders by dragging on desktop and saves the dropped order", async () => {
  const items = [summary(0), summary(1), summary(2)];
  const bodies: Array<{ expected_note_ids: string[]; note_ids: string[] }> = [];
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope(items)),
    http.patch("*/api/channels/:channelId/notes/order", async ({ request }) => {
      bodies.push((await request.json()) as { expected_note_ids: string[]; note_ids: string[] });
      return envelope({ updated: true });
    }),
  );
  renderNotes();
  const reorderButton = await screen.findByRole("button", { name: "並べ替え" });
  await waitFor(() => expect(reorderButton).not.toBeDisabled());
  await userEvent.click(reorderButton);
  await screen.findByText("1. Note 0");

  const rows = screen.getAllByRole("listitem");
  const dataTransfer = new DataTransfer();
  fireReorderDrag(rows[0]!, "dragstart", dataTransfer);
  expect(Array.from(dataTransfer.types)).toContain("application/x-zoo-channel-note-reorder");
  const dragOverEvent = fireReorderDrag(rows[2]!, "dragover", dataTransfer);
  expect(dragOverEvent.defaultPrevented).toBe(true);
  fireReorderDrag(rows[2]!, "drop", dataTransfer);
  expect(await screen.findByText("3. Note 0")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "順序を保存" }));

  expect(await screen.findByText("並び順を保存しました。")).toBeVisible();
  expect(bodies).toHaveLength(1);
  expect(bodies[0]!.note_ids).toEqual(["note-1", "note-2", "note-0"]);
});

it("ignores an external drop after a drag ends without dropping", async () => {
  const items = [summary(0), summary(1), summary(2)];
  mockServer.use(http.get("*/api/channels/:channelId/notes", () => envelope(items)));
  renderNotes();
  const reorderButton = await screen.findByRole("button", { name: "並べ替え" });
  await waitFor(() => expect(reorderButton).not.toBeDisabled());
  await userEvent.click(reorderButton);
  await screen.findByText("1. Note 0");

  const rows = screen.getAllByRole("listitem");
  const internalTransfer = new DataTransfer();
  fireReorderDrag(rows[0]!, "dragstart", internalTransfer);
  // ドロップせずにドラッグを終える。次の外部ドラッグへ並べ替え元を残さない。
  fireReorderDrag(rows[0]!, "dragend", internalTransfer);

  const externalTransfer = new DataTransfer();
  externalTransfer.setData("text/plain", "note-0");
  const externalOverEvent = fireReorderDrag(rows[2]!, "dragover", externalTransfer);
  expect(externalOverEvent.defaultPrevented).toBe(false);
  fireReorderDrag(rows[2]!, "drop", externalTransfer);

  expect(screen.getByText("1. Note 0")).toBeVisible();
  expect(screen.queryByText("3. Note 0")).toBeNull();
});

it("disables editing actions while the reorder snapshot is loading", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let listRequests = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", async () => {
      listRequests += 1;
      // 1 回目は初期一覧。2 回目（並べ替えの全ページ取得）だけ遅らせる。
      if (listRequests === 2) await pending;
      return envelope([summary(0), summary(1)]);
    }),
  );

  renderNotes();
  const reorderButton = await screen.findByRole("button", { name: "並べ替え" });
  await waitFor(() => expect(reorderButton).not.toBeDisabled());
  try {
    await userEvent.click(reorderButton);
    await waitFor(() => expect(listRequests).toBe(2));
    expect(screen.getByRole("button", { name: "新規ノート" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Note 0" })).toBeDisabled();
  } finally {
    release();
  }
  expect(await screen.findByText("1. Note 0")).toBeVisible();
  expect(screen.queryByRole("textbox", { name: "タイトル" })).toBeNull();
});

it("disables the detail edit and delete actions while the reorder snapshot loads", async () => {
  await page.viewport(1280, 800);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let listRequests = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", async () => {
      listRequests += 1;
      // 2 回目（並べ替えの全ページ取得）だけ遅らせ、その後に失敗させる。
      if (listRequests === 2) {
        await pending;
        return new HttpResponse(null, { status: 503 });
      }
      return envelope([summary(0), summary(1)]);
    }),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(noteBody("note-0", "Base body", { title: "Note 0" })),
    ),
  );

  renderNotes();
  try {
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    expect(await screen.findByText("Base body")).toBeVisible();

    const reorderButton = screen.getByRole("button", { name: "並べ替え" });
    await waitFor(() => expect(reorderButton).not.toBeDisabled());
    await userEvent.click(reorderButton);
    await waitFor(() => expect(listRequests).toBe(2));

    const edit = screen.getByRole("button", { name: "編集" });
    const deleteButton = screen.getByRole("button", { name: "削除" });
    expect(edit).toBeDisabled();
    expect(deleteButton).toBeDisabled();
  } finally {
    release();
  }

  expect(await screen.findByText("並べ替えの準備でノートを読み込めませんでした。")).toBeVisible();
  const edit = screen.getByRole("button", { name: "編集" });
  const deleteButton = screen.getByRole("button", { name: "削除" });
  await waitFor(() => expect(edit).not.toBeDisabled());
  expect(deleteButton).not.toBeDisabled();
});

it("reloads the latest order after a reorder 409 without reapplying the old move", async () => {
  const original = [summary(0), summary(1), summary(2)];
  const latest = [summary(2), summary(1), summary(0)];
  let reorderRequests = 0;
  let orderChanged = false;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope(orderChanged ? latest : original)),
    http.patch("*/api/channels/:channelId/notes/order", () => {
      reorderRequests += 1;
      // 409 を返した時点で次の取得が新しい順序になる。alert 後に handler を
      // 差し替えると、再取得のタイミングがテストの待ちに依存する。
      orderChanged = true;
      return new HttpResponse(null, { status: 409 });
    }),
  );

  renderNotes();
  const reorderButton = await screen.findByRole("button", { name: "並べ替え" });
  await waitFor(() => expect(reorderButton).not.toBeDisabled());
  await userEvent.click(reorderButton);
  await screen.findByText("1. Note 0");
  await userEvent.click(screen.getByRole("button", { name: "下へ移動: Note 0" }));
  await userEvent.click(screen.getByRole("button", { name: "順序を保存" }));

  expect(
    await screen.findByText(
      "他の参加者が並び順を変更しました。最新の順序を表示しました。もう一度並べ替えて保存してください。",
    ),
  ).toBeVisible();
  expect(reorderRequests).toBe(1);
  await waitFor(() => expect(screen.getByText("1. Note 2")).toBeVisible());
  expect(screen.getByText("3. Note 0")).toBeVisible();
});

it("clears the list and draft when the reorder load is denied", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  let lists = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => {
      lists += 1;
      return lists === 1
        ? envelope([summary(0), summary(1)])
        : new HttpResponse(null, { status: 404 });
    }),
  );

  renderNotes();
  const newNote = await screen.findByRole("button", { name: "新規ノート" });
  await waitFor(() => expect(newNote).not.toBeDisabled());
  await userEvent.click(newNote);
  await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
  await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");

  await userEvent.click(screen.getByRole("button", { name: "並べ替え" }));
  expect(confirm).toHaveBeenCalled();

  expect(
    await screen.findByText(
      "このチャンネルのノートを閲覧できません。権限が変わった可能性があります。",
    ),
  ).toBeVisible();
  expect(screen.queryByText("並べ替えの準備でノートを読み込めませんでした。")).toBeNull();
  expect(screen.queryByRole("button", { name: "Note 0" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Note 1" })).toBeNull();
  expect(screen.queryByRole("textbox", { name: "タイトル" })).toBeNull();
  expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull();
});

it("shows the load error when reorder preparation exhausts 409 retries", async () => {
  const firstPage = Array.from({ length: 50 }, (_, index) => summary(index));
  let secondPageRequests = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", ({ request }) => {
      if (new URL(request.url).searchParams.get("after")) {
        secondPageRequests += 1;
        return new HttpResponse(null, { status: 409 });
      }
      return envelope(firstPage);
    }),
  );

  renderNotes();
  const reorderButton = await screen.findByRole("button", { name: "並べ替え" });
  await waitFor(() => expect(reorderButton).not.toBeDisabled());
  await userEvent.click(reorderButton);

  expect(await screen.findByText("並べ替えの準備でノートを読み込めませんでした。")).toBeVisible();
  expect(screen.queryByText(/最新の順序を表示しました/)).toBeNull();
  expect(secondPageRequests).toBe(3);
  expect(screen.getByRole("button", { name: "Note 0" })).toBeVisible();
});

it("keeps the reorder screen when the post-409 reload returns 503", async () => {
  let lists = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => {
      lists += 1;
      if (lists === 3) return new HttpResponse(null, { status: 503 });
      if (lists === 4) return envelope([summary(1), summary(0)]);
      return envelope([summary(0), summary(1)]);
    }),
    http.patch(
      "*/api/channels/:channelId/notes/order",
      () => new HttpResponse(null, { status: 409 }),
    ),
  );

  renderNotes();
  const reorderButton = await screen.findByRole("button", { name: "並べ替え" });
  await waitFor(() => expect(reorderButton).not.toBeDisabled());
  await userEvent.click(reorderButton);
  await screen.findByText("1. Note 0");
  await userEvent.click(screen.getByRole("button", { name: "下へ移動: Note 0" }));
  await userEvent.click(screen.getByRole("button", { name: "順序を保存" }));

  expect(await screen.findByText("並べ替えの準備でノートを読み込めませんでした。")).toBeVisible();
  expect(lists).toBe(3);
  expect(screen.getByText("1. Note 1")).toBeVisible();
  // 最新順を取得できるまでは、古い expectedIds のまま再保存させない。
  expect(screen.getByRole("button", { name: "順序を保存" })).toBeDisabled();
  const retry = screen.getByRole("button", { name: "再試行" });
  expect(retry).toBeVisible();
  expect(
    screen.queryByText("このチャンネルのノートを閲覧できません。権限が変わった可能性があります。"),
  ).toBeNull();

  // 明示的な再試行でだけ最新順を取り直し、古い移動を再適用しない。
  await userEvent.click(retry);
  expect(
    await screen.findByText(
      "他の参加者が並び順を変更しました。最新の順序を表示しました。もう一度並べ替えて保存してください。",
    ),
  ).toBeVisible();
  expect(lists).toBe(4);
  expect(screen.getByText("1. Note 1")).toBeVisible();
  expect(screen.queryByText("並べ替えの準備でノートを読み込めませんでした。")).toBeNull();
});

it("clears the list and reorder screen when the post-409 reload is denied", async () => {
  let lists = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => {
      lists += 1;
      return lists === 3
        ? new HttpResponse(null, { status: 404 })
        : envelope([summary(0), summary(1)]);
    }),
    http.patch(
      "*/api/channels/:channelId/notes/order",
      () => new HttpResponse(null, { status: 409 }),
    ),
  );

  renderNotes();
  const reorderButton = await screen.findByRole("button", { name: "並べ替え" });
  await waitFor(() => expect(reorderButton).not.toBeDisabled());
  await userEvent.click(reorderButton);
  await screen.findByText("1. Note 0");
  await userEvent.click(screen.getByRole("button", { name: "下へ移動: Note 0" }));
  await userEvent.click(screen.getByRole("button", { name: "順序を保存" }));

  expect(
    await screen.findByText(
      "このチャンネルのノートを閲覧できません。権限が変わった可能性があります。",
    ),
  ).toBeVisible();
  expect(lists).toBe(3);
  expect(screen.queryByText("1. Note 0")).toBeNull();
  expect(screen.queryByText("1. Note 1")).toBeNull();
  expect(screen.queryByText("並べ替えの準備でノートを読み込めませんでした。")).toBeNull();
  expect(screen.queryByRole("button", { name: "Note 0" })).toBeNull();
});

it.each(["prop", "patch"] as const)(
  "uses the reorder-specific notice when write permission is lost (%s)",
  async (mode) => {
    mockServer.use(
      http.get("*/api/channels/:channelId/notes", () => envelope([summary(0), summary(1)])),
      http.patch(
        "*/api/channels/:channelId/notes/order",
        () => new HttpResponse(null, { status: 403 }),
      ),
    );

    const view = renderNotes();
    const reorderButton = await screen.findByRole("button", { name: "並べ替え" });
    await waitFor(() => expect(reorderButton).not.toBeDisabled());
    await userEvent.click(reorderButton);
    await screen.findByText("1. Note 0");
    await userEvent.click(screen.getByRole("button", { name: "下へ移動: Note 0" }));

    if (mode === "prop") {
      updateProps(view, { canWrite: false });
    } else {
      await userEvent.click(screen.getByRole("button", { name: "順序を保存" }));
    }

    expect(
      await screen.findByText("書き込み権限がなくなったため、並べ替えを終了しました。"),
    ).toBeVisible();
    expect(
      screen.queryByText("書き込み権限がなくなりました。下書きはこの画面に残っています。"),
    ).toBeNull();
    expect(screen.queryByText("1. Note 0")).toBeNull();
  },
);

it("blocks discarding a reorder while its save is in flight", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  let releaseSave!: () => void;
  const pendingSave = new Promise<void>((resolve) => {
    releaseSave = resolve;
  });
  let patches = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () =>
      envelope([summary(0), summary(1), summary(2)]),
    ),
    http.patch("*/api/channels/:channelId/notes/order", async () => {
      patches += 1;
      await pendingSave;
      return envelope({ updated: true });
    }),
  );

  renderNotes();
  const reorderButton = await screen.findByRole("button", { name: "並べ替え" });
  await waitFor(() => expect(reorderButton).not.toBeDisabled());
  await userEvent.click(reorderButton);
  await screen.findByText("1. Note 0");
  await userEvent.click(screen.getByRole("button", { name: "下へ移動: Note 0" }));
  try {
    await userEvent.click(screen.getByRole("button", { name: "順序を保存" }));
    await waitFor(() => expect(patches).toBe(1));

    const newNote = screen.getByRole("button", { name: "新規ノート" });
    const deleted = screen.getByRole("button", { name: "削除済み" });
    const cancel = screen.getByRole("button", { name: "並べ替えをやめる" });
    const save = screen.getByRole("button", { name: "保存中…" });
    const move = screen.getByRole("button", { name: "下へ移動: Note 1" });
    expect(newNote).toBeDisabled();
    expect(deleted).toBeDisabled();
    expect(cancel).toBeDisabled();
    expect(save).toBeDisabled();
    expect(move).toBeDisabled();

    fireEvent.click(newNote);
    fireEvent.click(deleted);
    fireEvent.click(cancel);
    expect(confirm).not.toHaveBeenCalled();
    expect(screen.getByText("1. Note 1")).toBeVisible();
  } finally {
    releaseSave();
  }
  expect(await screen.findByText("並び順を保存しました。")).toBeVisible();
});

it("keeps the navigation guard busy until a reorder save finishes after the screen closes", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  const onBusyChange = vi.fn();
  let releaseSave!: () => void;
  const pendingSave = new Promise<void>((resolve) => {
    releaseSave = resolve;
  });
  let patches = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () =>
      envelope([summary(0), summary(1), summary(2)]),
    ),
    http.patch("*/api/channels/:channelId/notes/order", async () => {
      patches += 1;
      await pendingSave;
      return envelope({ updated: true });
    }),
  );

  const view = renderNotes({ onBusyChange });
  try {
    const reorderButton = await screen.findByRole("button", { name: "並べ替え" });
    await waitFor(() => expect(reorderButton).not.toBeDisabled());
    await userEvent.click(reorderButton);
    await screen.findByText("1. Note 0");
    await userEvent.click(screen.getByRole("button", { name: "下へ移動: Note 0" }));
    await userEvent.click(screen.getByRole("button", { name: "順序を保存" }));
    await waitFor(() => expect(patches).toBe(1));
    expect(onBusyChange).toHaveBeenLastCalledWith(true);

    // 保存中に書き込み権限だけを失うと並べ替え画面は閉じるが、PATCH はまだ進行中。
    updateProps(view, { canWrite: false });
    expect(
      await screen.findByText("書き込み権限がなくなったため、並べ替えを終了しました。"),
    ).toBeVisible();
    expect(onBusyChange).toHaveBeenLastCalledWith(true);
    // 画面は閉じても PATCH が終わるまでは画面遷移を許可しない。
    expect(navigation.shouldBlock?.()).toBe(true);

    updateProps(view, { canWrite: true });
    const newNote = screen.getByRole("button", { name: "新規ノート" });
    expect(newNote).toBeDisabled();
    fireEvent.click(newNote);
    expect(screen.queryByRole("textbox", { name: "タイトル" })).toBeNull();
    expect(confirm).not.toHaveBeenCalled();

    releaseSave();
    await waitFor(() => expect(onBusyChange).toHaveBeenLastCalledWith(false));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "新規ノート" })).not.toBeDisabled(),
    );
    expect(navigation.shouldBlock?.()).toBe(false);
  } finally {
    releaseSave();
  }
});

it("waits for a discarded reorder save to settle before starting a new one", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  const calls = spyFetch();
  const items = [summary(0), summary(1), summary(2)];
  let releaseSave!: () => void;
  const pendingSave = new Promise<void>((resolve) => {
    releaseSave = resolve;
  });
  let releaseReorderLoad!: () => void;
  const pendingReorderLoad = new Promise<void>((resolve) => {
    releaseReorderLoad = resolve;
  });
  let listRequests = 0;
  let patches = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", async () => {
      listRequests += 1;
      // 3 回目は、破棄した並べ替えの後に始めた新しい並べ替えの全ページ取得。
      if (listRequests === 3) {
        await pendingReorderLoad;
      }
      return envelope(items);
    }),
    http.patch("*/api/channels/:channelId/notes/order", async () => {
      patches += 1;
      // 1 回目は破棄済みの並べ替えの保存。新しい並べ替えの取得中に 409 を返す。
      if (patches === 1) {
        await pendingSave;
        return new HttpResponse(null, { status: 409 });
      }
      return envelope({ updated: true });
    }),
  );

  const view = renderNotes();
  const reorderButton = await screen.findByRole("button", { name: "並べ替え" });
  await waitFor(() => expect(reorderButton).not.toBeDisabled());
  await userEvent.click(reorderButton);
  await screen.findByText("1. Note 0");
  await userEvent.click(screen.getByRole("button", { name: "下へ移動: Note 0" }));
  try {
    await userEvent.click(screen.getByRole("button", { name: "順序を保存" }));
    await waitFor(() => expect(patches).toBe(1));
    const stalePatch = calls.find(
      (call) => call.method === "PATCH" && call.url.endsWith("/notes/order"),
    )!;

    // PATCH 中は画面を破棄できないため、書き込み権限を失って閉じ、戻してから
    // 応答を待つ。保存が終わるまでは新しい並べ替えも始められない。
    updateProps(view, { canWrite: false });
    expect(confirm).not.toHaveBeenCalled();
    expect(screen.queryByText("1. Note 0")).toBeNull();

    updateProps(view, { canWrite: true });
    const blockedReorder = screen.getByRole("button", { name: "並べ替え" });
    expect(blockedReorder).toBeDisabled();

    releaseSave();
    await settleFetch(stalePatch);
    await waitFor(() => expect(blockedReorder).not.toBeDisabled());
    // 破棄した保存の 409 は再取得を始めない。
    expect(listRequests).toBe(2);
    expect(
      screen.queryByText(
        "他の参加者が並び順を変更しました。最新の順序を表示しました。もう一度並べ替えて保存してください。",
      ),
    ).toBeNull();

    await userEvent.click(blockedReorder);
    await waitFor(() => expect(listRequests).toBe(3));
    const newReorderGet = calls
      .filter((call) => call.method === "GET" && new URL(call.url).pathname.endsWith("/notes"))
      .at(-1)!;
    expect(newReorderGet.signal?.aborted).toBe(false);

    releaseReorderLoad();
    expect(await screen.findByText("1. Note 0")).toBeVisible();
    expect(screen.queryByText("並べ替えの準備でノートを読み込めませんでした。")).toBeNull();
    expect(listRequests).toBe(3);
    // 破棄した保存の後始末が、新しい並べ替えの保存ロックを残さない。
    await userEvent.click(screen.getByRole("button", { name: "下へ移動: Note 0" }));
    await userEvent.click(screen.getByRole("button", { name: "順序を保存" }));
    expect(await screen.findByText("並び順を保存しました。")).toBeVisible();
    expect(patches).toBe(2);
  } finally {
    releaseSave();
    releaseReorderLoad();
  }
});

it("keeps reorder when the new-note discard is cancelled and closes it on confirmation", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0), summary(1)])),
  );

  renderNotes();
  const reorderButton = await screen.findByRole("button", { name: "並べ替え" });
  await waitFor(() => expect(reorderButton).not.toBeDisabled());
  await userEvent.click(reorderButton);
  await screen.findByText("1. Note 0");
  await userEvent.click(screen.getByRole("button", { name: "下へ移動: Note 0" }));
  expect(await screen.findByText("1. Note 1")).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "新規ノート" }));
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(screen.getByText("1. Note 1")).toBeVisible();
  expect(screen.queryByRole("textbox", { name: "タイトル" })).toBeNull();

  confirm.mockReturnValue(true);
  await userEvent.click(screen.getByRole("button", { name: "新規ノート" }));
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(screen.queryByText("1. Note 1")).toBeNull();
  expect(screen.getByRole("textbox", { name: "タイトル" })).toHaveValue("");
  expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("");
});

it("clears an in-flight reorder load on session reset and keeps controls usable", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls = spyFetch();
  const listCalls = () =>
    calls.filter((call) => call.method === "GET" && call.url.endsWith("/notes?limit=50"));
  let listRequests = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", async () => {
      listRequests += 1;
      // 2 回目は並べ替え準備の全ページ取得。セッションリセット後まで保留する。
      if (listRequests === 2) await pending;
      return envelope([summary(0), summary(1)]);
    }),
  );

  const view = renderNotes();
  try {
    const reorderButton = await screen.findByRole("button", { name: "並べ替え" });
    await waitFor(() => expect(reorderButton).not.toBeDisabled());
    await userEvent.click(reorderButton);
    await waitFor(() => expect(listCalls()).toHaveLength(2));
    const reorderLoad = listCalls()[1]!;
    expect(screen.getByRole("button", { name: "新規ノート" })).toBeDisabled();

    updateProps(view, { canRead: false });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "このチャンネルのノートを閲覧する権限がなくなりました。",
    );

    updateProps(view, { canRead: true });
    const newNote = await screen.findByRole("button", { name: "新規ノート" });
    await waitFor(() => expect(newNote).not.toBeDisabled());
    expect(screen.getByRole("button", { name: "並べ替え" })).not.toBeDisabled();

    await waitFor(() => expect(reorderLoad.signal?.aborted).toBe(true));
    release();
    await settleFetch(reorderLoad);
    expect(screen.queryByText("1. Note 0")).toBeNull();

    // 古い要求のロックが残っていないので、もう一度並べ替えを開始できる。
    await userEvent.click(screen.getByRole("button", { name: "並べ替え" }));
    expect(await screen.findByText("1. Note 0")).toBeVisible();
  } finally {
    release();
  }
});

it("releases the delete lock on session reset so the note can be deleted again", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls = spyFetch();
  let deletes = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0), summary(1)])),
    http.get("*/api/channels/:channelId/notes/:noteId", ({ params }) =>
      envelope(
        params.noteId === "note-1"
          ? noteBody("note-1", "Second body", { title: "Note 1" })
          : noteBody("note-0", "Base body", { title: "Note 0" }),
      ),
    ),
    http.delete("*/api/channels/:channelId/notes/:noteId", async () => {
      deletes += 1;
      if (deletes === 1) await pending;
      return envelope({ deleted: true });
    }),
  );

  const view = renderNotes();
  try {
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    expect(await screen.findByText("Base body")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "削除" }));
    let dialog = await screen.findByRole("alertdialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "削除" }));
    await waitFor(() => expect(deletes).toBe(1));
    const staleDelete = calls.find((call) => call.method === "DELETE")!;

    updateProps(view, { canRead: false });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "このチャンネルのノートを閲覧する権限がなくなりました。",
    );

    updateProps(view, { canRead: true });
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    expect(await screen.findByText("Base body")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "削除" }));
    dialog = await screen.findByRole("alertdialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "削除" }));
    await waitFor(() => expect(deletes).toBe(2));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

    // 古い DELETE を解放する前に別のノートを開き、遅延応答が新しい選択を消さないことを確かめる。
    await userEvent.click(screen.getByRole("button", { name: "Note 1" }));
    expect(await screen.findByText("Second body")).toBeVisible();

    release();
    await settleFetch(staleDelete);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByText("Second body")).toBeVisible();
  } finally {
    release();
  }
});

it("checks the list with a preserved draft after an unknown create on a narrow screen", async () => {
  await page.viewport(390, 844);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls = spyFetch();
  const listCalls = () =>
    calls.filter((call) => call.method === "GET" && call.url.endsWith("/notes?limit=50"));
  let listRequests = 0;
  let posts = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", async () => {
      listRequests += 1;
      // 作成後の確認取得だけ保留し、一覧の完了前に再送できないことを確かめる。
      if (listRequests === 2) await pending;
      return envelope([]);
    }),
    http.post("*/api/channels/:channelId/notes", async ({ request }) => {
      posts += 1;
      const body = (await request.json()) as { title: string; content: string };
      if (posts === 1) return new HttpResponse(null, { status: 503 });
      return envelope(noteBody("created", body.content, { title: body.title }));
    }),
  );

  renderNotes();
  try {
    const newNote = await screen.findByRole("button", { name: "新規ノート" });
    await waitFor(() => expect(newNote).not.toBeDisabled());
    await userEvent.click(newNote);
    await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));

    const content = screen.getByRole("region", { name: "ノート本文" });
    expect(
      await within(content).findByText(
        "作成結果を確認できませんでした。一覧でノートを確認しています…",
      ),
    ).toBeVisible();
    await waitFor(() => expect(listCalls()).toHaveLength(2));
    const listCheck = listCalls()[1]!;
    expect(screen.getByRole("button", { name: "重複を承知で再送" })).toBeDisabled();

    await userEvent.click(screen.getByRole("button", { name: "下書きを残したまま一覧を確認" }));
    expect(screen.queryByRole("textbox", { name: "タイトル" })).toBeNull();
    expect(
      screen.getByText("下書きはこの画面に残っています。一覧で作成結果を確認できます。"),
    ).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "下書きに戻る" }));
    expect(screen.getByRole("textbox", { name: "タイトル" })).toHaveValue("Runbook");
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Draft body");

    release();
    await settleFetch(listCheck);
    expect(
      await screen.findByText(
        "作成結果を確認できませんでした。自動では再送しません。一覧を再取得しました。",
      ),
    ).toBeVisible();
    const resend = screen.getByRole("button", { name: "重複を承知で再送" });
    await waitFor(() => expect(resend).not.toBeDisabled());
    await userEvent.click(resend);
    await expectSavedBody("Draft body");
    expect(posts).toBe(2);
  } finally {
    release();
  }
});

it("previews an unknown-create candidate without discarding the narrow draft", async () => {
  await page.viewport(390, 844);
  let posts = 0;
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () =>
      envelope([
        summary(0, { id: "candidate-a", title: "Runbook" }),
        summary(1, { id: "candidate-b", title: "Runbook" }),
      ]),
    ),
    http.get("*/api/channels/:channelId/notes/:noteId", ({ params }) =>
      envelope(
        noteBody(String(params.noteId), `Candidate ${String(params.noteId)} body`, {
          title: "Runbook",
        }),
      ),
    ),
    http.post("*/api/channels/:channelId/notes", () => {
      posts += 1;
      return new HttpResponse(null, { status: 503 });
    }),
  );

  renderNotes();
  try {
    const newNote = await screen.findByRole("button", { name: "新規ノート" });
    await waitFor(() => expect(newNote).not.toBeDisabled());
    await userEvent.click(newNote);
    await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await screen.findByRole("button", { name: "重複を承知で再送" });

    await userEvent.click(screen.getByRole("button", { name: "下書きを残したまま一覧を確認" }));
    const list = screen.getByRole("list", { name: "ノート" });
    await userEvent.click(within(list).getAllByRole("button", { name: "Runbook" })[0]!);

    // 同じタイトルの候補を、下書きの破棄確認なしで読み取り専用に開く。
    expect(await screen.findByText("Candidate candidate-a body")).toBeVisible();
    expect(confirm).not.toHaveBeenCalled();
    expect(
      screen.getByText("作成結果の候補を表示しています。この画面では編集できません。"),
    ).toBeVisible();
    expect(screen.queryByRole("textbox", { name: "タイトル" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull();
    expect(screen.queryByRole("button", { name: "編集" })).toBeNull();
    expect(screen.queryByRole("button", { name: "削除" })).toBeNull();
    expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
    expect(screen.queryByRole("button", { name: "重複を承知で再送" })).toBeNull();
    expect(posts).toBe(1);

    await userEvent.click(screen.getByRole("button", { name: "下書きに戻る" }));
    expect(screen.getByRole("textbox", { name: "タイトル" })).toHaveValue("Runbook");
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Draft body");
    expect(posts).toBe(1);
  } finally {
    confirm.mockRestore();
  }
});

it("previews an unknown-create candidate without discarding the desktop draft", async () => {
  let posts = 0;
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () =>
      envelope([
        summary(0, { id: "candidate-a", title: "Runbook" }),
        summary(1, { id: "candidate-b", title: "Runbook" }),
      ]),
    ),
    http.get("*/api/channels/:channelId/notes/:noteId", ({ params }) =>
      envelope(
        noteBody(String(params.noteId), `Candidate ${String(params.noteId)} body`, {
          title: "Runbook",
        }),
      ),
    ),
    http.post("*/api/channels/:channelId/notes", () => {
      posts += 1;
      return new HttpResponse(null, { status: 503 });
    }),
  );

  renderNotes();
  try {
    const newNote = await screen.findByRole("button", { name: "新規ノート" });
    await waitFor(() => expect(newNote).not.toBeDisabled());
    await userEvent.click(newNote);
    await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await screen.findByRole("button", { name: "重複を承知で再送" });

    const list = screen.getByRole("list", { name: "ノート" });
    await userEvent.click(within(list).getAllByRole("button", { name: "Runbook" })[1]!);

    expect(await screen.findByText("Candidate candidate-b body")).toBeVisible();
    expect(confirm).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox", { name: "タイトル" })).toBeNull();
    expect(screen.queryByRole("button", { name: "編集" })).toBeNull();
    expect(screen.queryByRole("button", { name: "削除" })).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "下書きに戻る" }));
    expect(screen.getByRole("textbox", { name: "タイトル" })).toHaveValue("Runbook");
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Draft body");
    expect(posts).toBe(1);
  } finally {
    confirm.mockRestore();
  }
});

it("cancels a draft while an unknown-create list check is pending", async () => {
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  let releaseCheck!: () => void;
  const pendingCheck = new Promise<void>((resolve) => {
    releaseCheck = resolve;
  });
  const calls = spyFetch();
  const listCalls = () =>
    calls.filter((call) => call.method === "GET" && call.url.endsWith("/notes?limit=50"));
  let listRequests = 0;
  const checkingNotice = "作成結果を確認できませんでした。一覧でノートを確認しています…";
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", async () => {
      listRequests += 1;
      // 2 回目は作成結果不明の後の一覧確認。下書きを閉じるまで保留する。
      if (listRequests === 2) await pendingCheck;
      return envelope([]);
    }),
    http.post("*/api/channels/:channelId/notes", () => new HttpResponse(null, { status: 503 })),
  );

  renderNotes();
  try {
    const newNote = await screen.findByRole("button", { name: "新規ノート" });
    await waitFor(() => expect(newNote).not.toBeDisabled());
    await userEvent.click(newNote);
    await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));

    const content = screen.getByRole("region", { name: "ノート本文" });
    expect(await within(content).findByText(checkingNotice)).toBeVisible();
    await waitFor(() => expect(listCalls()).toHaveLength(2));
    const listCheck = listCalls()[1]!;

    // 破棄を断ったら、下書きも確認中の案内もそのまま残す。
    await userEvent.click(screen.getByRole("button", { name: "キャンセル" }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("textbox", { name: "タイトル" })).toHaveValue("Runbook");
    expect(within(content).getByText(checkingNotice)).toBeVisible();

    // 承知で閉じたら、下書きと案内をすぐに消す。
    confirm.mockReturnValue(true);
    await userEvent.click(screen.getByRole("button", { name: "キャンセル" }));
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("textbox", { name: "タイトル" })).toBeNull();
    expect(screen.queryByText(checkingNotice)).toBeNull();

    releaseCheck();
    await settleFetch(listCheck);
    expect(screen.queryByRole("textbox", { name: "タイトル" })).toBeNull();
    expect(screen.queryByText(checkingNotice)).toBeNull();
    expect(
      screen.queryByText(
        "作成結果を確認できませんでした。自動では再送しません。一覧を再取得しました。",
      ),
    ).toBeNull();
  } finally {
    releaseCheck();
  }
});

it("checks every page for the created note before enabling resend", async () => {
  const listRequests: string[] = [];
  let posts = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", ({ request }) => {
      const after = new URL(request.url).searchParams.get("after");
      listRequests.push(after ?? "");
      return envelope(
        after ? [summary(50)] : Array.from({ length: 50 }, (_, index) => summary(index)),
      );
    }),
    http.post("*/api/channels/:channelId/notes", async ({ request }) => {
      posts += 1;
      const body = (await request.json()) as { title: string; content: string };
      if (posts === 1) return new HttpResponse(null, { status: 503 });
      return envelope(noteBody("created", body.content, { title: body.title }));
    }),
  );

  renderNotes();
  await screen.findByRole("button", { name: "Note 0" });
  await userEvent.click(screen.getByRole("button", { name: "新規ノート" }));
  await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
  await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));

  const resend = await screen.findByRole("button", { name: "重複を承知で再送" });
  await waitFor(() => expect(resend).not.toBeDisabled());
  // 先頭ページだけでは末尾の新規ノートを確認できないため、2 ページ目まで取得する。
  expect(listRequests).toEqual(["", "", "token-a 49 note-49"]);
  expect(await screen.findByRole("button", { name: "Note 50" })).toBeVisible();
});

it("rescans every page when refreshing a ready unknown create", async () => {
  const calls = spyFetch();
  let listRequests = 0;
  let secondPageRequests = 0;
  let releaseRefresh!: () => void;
  const pendingRefresh = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  const firstPage = Array.from({ length: 50 }, (_, index) => summary(index));
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", async ({ request }) => {
      listRequests += 1;
      const after = new URL(request.url).searchParams.get("after");
      if (!after) return envelope(firstPage);
      secondPageRequests += 1;
      // 2 回目の 2 ページ目は、ready からの更新で全ページを確認するまで保留する。
      if (secondPageRequests === 2) await pendingRefresh;
      return envelope([summary(50)]);
    }),
    http.post("*/api/channels/:channelId/notes", () => new HttpResponse(null, { status: 503 })),
  );

  renderNotes();
  await screen.findByRole("button", { name: "Note 0" });
  await userEvent.click(screen.getByRole("button", { name: "新規ノート" }));
  await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
  await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));

  const resend = await screen.findByRole("button", { name: "重複を承知で再送" });
  await waitFor(() => expect(resend).not.toBeDisabled());
  expect(await screen.findByRole("button", { name: "Note 50" })).toBeVisible();
  expect(secondPageRequests).toBe(1);

  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  try {
    await userEvent.click(screen.getByRole("button", { name: "ノートを再読み込み" }));
    await waitFor(() => expect(secondPageRequests).toBe(2));
    // 全ページを確認し終えるまでは再送できない。
    expect(resend).toBeDisabled();
    expect(screen.getByRole("button", { name: "Note 50" })).toBeVisible();
    const inFlightPage = calls
      .filter((call) => new URL(call.url).searchParams.has("after"))
      .at(-1)!;
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await flushUpdates();
    expect(listRequests).toBe(5);
    expect(inFlightPage.signal?.aborted).toBe(false);
  } finally {
    releaseRefresh();
    visibility.mockRestore();
  }

  await waitFor(() => expect(resend).not.toBeDisabled());
  await waitFor(() => expect(listRequests).toBe(7));
  expect(screen.getByRole("button", { name: "Note 50" })).toBeVisible();
});

it("blocks resend when refreshing a ready unknown create fails", async () => {
  let secondPageRequests = 0;
  const firstPage = Array.from({ length: 50 }, (_, index) => summary(index));
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", ({ request }) => {
      const after = new URL(request.url).searchParams.get("after");
      if (!after) return envelope(firstPage);
      secondPageRequests += 1;
      return secondPageRequests === 2
        ? new HttpResponse(null, { status: 503 })
        : envelope([summary(50)]);
    }),
    http.post("*/api/channels/:channelId/notes", () => new HttpResponse(null, { status: 503 })),
  );

  renderNotes();
  await screen.findByRole("button", { name: "Note 0" });
  await userEvent.click(screen.getByRole("button", { name: "新規ノート" }));
  await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
  await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));

  const resend = await screen.findByRole("button", { name: "重複を承知で再送" });
  await waitFor(() => expect(resend).not.toBeDisabled());
  expect(await screen.findByRole("button", { name: "Note 50" })).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "ノートを再読み込み" }));

  const failure =
    "作成結果を確認できませんでした。一覧を再取得できなかったため、確認が終わるまで再送できません。";
  const content = screen.getByRole("region", { name: "ノート本文" });
  expect(await within(content).findByText(failure)).toBeVisible();
  expect(screen.getByRole("button", { name: "重複を承知で再送" })).toBeDisabled();
  expect(within(content).getByRole("button", { name: "再試行" })).toBeVisible();
  expect(secondPageRequests).toBe(2);
});

it("keeps resend blocked when a later page fails during the unknown-create check", async () => {
  const listRequests: string[] = [];
  let posts = 0;
  let secondPageRequests = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", ({ request }) => {
      const after = new URL(request.url).searchParams.get("after");
      listRequests.push(after ?? "");
      if (!after) return envelope(Array.from({ length: 50 }, (_, index) => summary(index)));
      secondPageRequests += 1;
      return secondPageRequests === 1
        ? new HttpResponse(null, { status: 503 })
        : envelope([summary(50)]);
    }),
    http.post("*/api/channels/:channelId/notes", async ({ request }) => {
      posts += 1;
      const body = (await request.json()) as { title: string; content: string };
      if (posts === 1) return new HttpResponse(null, { status: 503 });
      return envelope(noteBody("created", body.content, { title: body.title }));
    }),
  );

  renderNotes();
  await screen.findByRole("button", { name: "Note 0" });
  await userEvent.click(screen.getByRole("button", { name: "新規ノート" }));
  await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
  await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));

  const failure =
    "作成結果を確認できませんでした。一覧を再取得できなかったため、確認が終わるまで再送できません。";
  expect((await screen.findAllByText(failure)).length).toBeGreaterThanOrEqual(1);
  expect(
    screen.queryByText(
      "作成結果を確認できませんでした。自動では再送しません。一覧を再取得しました。",
    ),
  ).toBeNull();
  const resend = screen.getByRole("button", { name: "重複を承知で再送" });
  expect(resend).toBeDisabled();
  expect(listRequests).toEqual(["", "", "token-a 49 note-49"]);

  // 失敗したページから再試行でき、全ページを確認できたら再送できる。
  const content = screen.getByRole("region", { name: "ノート本文" });
  await userEvent.click(within(content).getByRole("button", { name: "再試行" }));
  await waitFor(() => expect(resend).not.toBeDisabled());
  expect(listRequests).toEqual(["", "", "token-a 49 note-49", "", "token-a 49 note-49"]);
  expect(await screen.findByRole("button", { name: "Note 50" })).toBeVisible();
});

it("keeps resend disabled when the post-create list refresh fails and unlocks it on retry", async () => {
  let listRequests = 0;
  let posts = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => {
      listRequests += 1;
      if (listRequests === 2) return new HttpResponse(null, { status: 503 });
      return envelope([]);
    }),
    http.post("*/api/channels/:channelId/notes", async ({ request }) => {
      posts += 1;
      const body = (await request.json()) as { title: string; content: string };
      if (posts === 1) return new HttpResponse(null, { status: 503 });
      return envelope(noteBody("created", body.content, { title: body.title }));
    }),
  );

  renderNotes();
  const newNote = await screen.findByRole("button", { name: "新規ノート" });
  await waitFor(() => expect(newNote).not.toBeDisabled());
  await userEvent.click(newNote);
  await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
  await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));

  const failure =
    "作成結果を確認できませんでした。一覧を再取得できなかったため、確認が終わるまで再送できません。";
  expect((await screen.findAllByText(failure)).length).toBeGreaterThanOrEqual(1);
  expect(
    screen.queryByText(
      "作成結果を確認できませんでした。自動では再送しません。一覧を再取得しました。",
    ),
  ).toBeNull();
  expect(screen.getByRole("button", { name: "重複を承知で再送" })).toBeDisabled();

  const content = screen.getByRole("region", { name: "ノート本文" });
  await userEvent.click(within(content).getByRole("button", { name: "再試行" }));

  expect(
    await screen.findByText(
      "作成結果を確認できませんでした。自動では再送しません。一覧を再取得しました。",
    ),
  ).toBeVisible();
  const resend = screen.getByRole("button", { name: "重複を承知で再送" });
  await waitFor(() => expect(resend).not.toBeDisabled());
  await userEvent.click(resend);
  await expectSavedBody("Draft body");
  expect(posts).toBe(2);
});

it("keeps the unknown-create retry locked while an explicit resend is pending", async () => {
  let releaseResend!: () => void;
  const resendPending = new Promise<void>((resolve) => {
    releaseResend = resolve;
  });
  let listRequests = 0;
  let posts = 0;
  let created = false;
  const calls = spyFetch();
  const postCalls = () => calls.filter((call) => call.method === "POST");
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => {
      listRequests += 1;
      if (listRequests === 3) return new HttpResponse(null, { status: 503 });
      return envelope(created ? [summary(0, { title: "Runbook" })] : []);
    }),
    http.post("*/api/channels/:channelId/notes", async ({ request }) => {
      posts += 1;
      const body = (await request.json()) as { title: string; content: string };
      if (posts === 1) return new HttpResponse(null, { status: 503 });
      if (posts === 2) {
        await resendPending;
        created = true;
        return envelope(noteBody("created", body.content, { title: body.title }));
      }
      return envelope(noteBody("created-2", body.content, { title: body.title }));
    }),
  );

  renderNotes();
  try {
    const newNote = await screen.findByRole("button", { name: "新規ノート" });
    await waitFor(() => expect(newNote).not.toBeDisabled());
    await userEvent.click(newNote);
    await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(posts).toBe(1));

    // 作成結果不明の確認が済み、明示的な再送だけができる状態にする。
    const resend = await screen.findByRole("button", { name: "重複を承知で再送" });
    await waitFor(() => expect(resend).not.toBeDisabled());
    await userEvent.click(resend);
    await waitFor(() => expect(posts).toBe(2));

    // 再送 POST を保留したまま、一覧の再取得だけを失敗させる。
    await userEvent.click(screen.getByRole("button", { name: "ノートを再読み込み" }));
    const content = screen.getByRole("region", { name: "ノート本文" });
    const retry = await within(content).findByRole("button", { name: "再試行" });
    // 無効状態をすり抜けても、ハンドラーは送信中の POST を一覧取得で解除しない。
    fireEvent.click(retry);
    await flushUpdates();
    const textarea = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
    expect(textarea).toHaveValue("Draft body");
    expect(textarea.readOnly).toBe(true);
    await userEvent.type(textarea, " ignored");
    expect(textarea).toHaveValue("Draft body");
    expect(retry).toBeDisabled();
    expect(listRequests).toBe(3);

    // POST が成功して編集画面が閉じた後は、通常の作成を再開できる。
    releaseResend();
    await settleFetch(postCalls()[1]!);
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "本文" })).toBeNull());
    expect(await screen.findByRole("button", { name: "Runbook" })).toBeVisible();
    const recovered = screen.getByRole("button", { name: "新規ノート" });
    await waitFor(() => expect(recovered).not.toBeDisabled());
    await userEvent.click(recovered);
    await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Second");
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Second body");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await expectSavedBody("Second body");
    expect(posts).toBe(3);
  } finally {
    releaseResend();
  }
});

it("falls back to an explicit retry when a queued list refresh fails", async () => {
  let releaseFirstCheck!: () => void;
  const firstCheck = new Promise<void>((resolve) => {
    releaseFirstCheck = resolve;
  });
  let listRequests = 0;
  let posts = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", async () => {
      listRequests += 1;
      const current = listRequests;
      // 2 回目は作成直後の確認、3 回目はタブ復帰で予約した再取得。
      if (current === 2) await firstCheck;
      if (current === 3) return new HttpResponse(null, { status: 503 });
      return envelope([]);
    }),
    http.post("*/api/channels/:channelId/notes", async ({ request }) => {
      posts += 1;
      const body = (await request.json()) as { title: string; content: string };
      if (posts === 1) return new HttpResponse(null, { status: 503 });
      return envelope(noteBody("created", body.content, { title: body.title }));
    }),
  );

  renderNotes();
  const newNote = await screen.findByRole("button", { name: "新規ノート" });
  await waitFor(() => expect(newNote).not.toBeDisabled());
  await userEvent.click(newNote);
  await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
  await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
  const visibilityDesc = Object.getOwnPropertyDescriptor(document, "visibilityState");
  try {
    await userEvent.click(screen.getByRole("button", { name: "保存" }));

    const content = screen.getByRole("region", { name: "ノート本文" });
    expect(
      await within(content).findByText(
        "作成結果を確認できませんでした。一覧でノートを確認しています…",
      ),
    ).toBeVisible();
    await waitFor(() => expect(listRequests).toBe(2));
    // 一覧の確認中でも保存のロックは解放され、下書きから離れられる。
    expect(screen.getByRole("button", { name: "キャンセル" })).not.toBeDisabled();

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    await flushUpdates();
    expect(listRequests).toBe(2);
    releaseFirstCheck();
    await waitFor(() => expect(listRequests).toBe(3));
    // 予約した取得が失敗しても確認中で止まらず、再試行できる状態になる。
    expect(
      await within(content).findByText(
        "作成結果を確認できませんでした。一覧を再取得できなかったため、確認が終わるまで再送できません。",
      ),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "重複を承知で再送" })).toBeDisabled();

    await userEvent.click(within(content).getByRole("button", { name: "再試行" }));
    await waitFor(() => expect(listRequests).toBe(4));
    expect(
      await screen.findByText(
        "作成結果を確認できませんでした。自動では再送しません。一覧を再取得しました。",
      ),
    ).toBeVisible();
    const resend = screen.getByRole("button", { name: "重複を承知で再送" });
    await waitFor(() => expect(resend).not.toBeDisabled());
    await userEvent.click(resend);
    await expectSavedBody("Draft body");
    expect(posts).toBe(2);
  } finally {
    releaseFirstCheck();
    if (visibilityDesc) {
      Object.defineProperty(document, "visibilityState", visibilityDesc);
    } else {
      delete (document as unknown as { visibilityState?: string }).visibilityState;
    }
  }
});

it("keeps the verified last page when a tab resume queues a refresh after the create check", async () => {
  let releaseTail!: () => void;
  const pendingTail = new Promise<void>((resolve) => {
    releaseTail = resolve;
  });
  const firstPage = Array.from({ length: 50 }, (_, index) => summary(index));
  let listRequests = 0;
  let posts = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", async ({ request }) => {
      listRequests += 1;
      const after = new URL(request.url).searchParams.get("after");
      if (!after) return envelope(firstPage);
      // 作成結果の全ページ確認の末尾だけを保留し、その間にタブ復帰を起こす。
      if (listRequests === 3) await pendingTail;
      return envelope([summary(50, { title: "Runbook", order_token: "token-b" })]);
    }),
    http.post("*/api/channels/:channelId/notes", async ({ request }) => {
      posts += 1;
      await request.json();
      return new HttpResponse(null, { status: 503 });
    }),
  );

  const visibilityDesc = Object.getOwnPropertyDescriptor(document, "visibilityState");
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
  renderNotes();
  try {
    await screen.findByRole("button", { name: "Note 0" });
    const newNote = screen.getByRole("button", { name: "新規ノート" });
    await waitFor(() => expect(newNote).not.toBeDisabled());
    await userEvent.click(newNote);
    await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
    await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(posts).toBe(1));
    await waitFor(() => expect(listRequests).toBe(3));

    // 全ページ確認中に下書きを破棄し、同じ確認が終わる前にタブ復帰の更新を予約する。
    await userEvent.click(screen.getByRole("button", { name: "キャンセル" }));
    expect(confirm).toHaveBeenCalledTimes(1);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    releaseTail();
    // 予約した更新も、直前の確認と同じ全ページ範囲を引き継ぐ。
    await waitFor(() => expect(listRequests).toBeGreaterThanOrEqual(5));
    expect(await screen.findByRole("button", { name: "Runbook" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Note 0" })).toBeVisible();
    const resumedNew = screen.getByRole("button", { name: "新規ノート" });
    await waitFor(() => expect(resumedNew).not.toBeDisabled());
  } finally {
    releaseTail();
    confirm.mockRestore();
    if (visibilityDesc) {
      Object.defineProperty(document, "visibilityState", visibilityDesc);
    } else {
      delete (document as unknown as { visibilityState?: string }).visibilityState;
    }
  }
});

it("validates the draft before overwriting the latest version", async () => {
  const patches: Array<{ title: string; content: string; version: number }> = [];
  let conflicted = false;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(
        noteBody("note-0", conflicted ? "Latest body" : "Base body", {
          title: "Note 0",
          version: conflicted ? 2 : 1,
        }),
      ),
    ),
    http.patch("*/api/channels/:channelId/notes/:noteId", async ({ request }) => {
      const body = (await request.json()) as {
        title: string;
        content: string;
        version: number;
      };
      patches.push(body);
      if (patches.length === 1) {
        conflicted = true;
        return new HttpResponse(null, { status: 409 });
      }
      return envelope(noteBody("note-0", body.content, { title: body.title, version: 3 }));
    }),
  );

  renderNotes();
  await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
  await userEvent.click(await screen.findByRole("button", { name: "編集" }));
  const textarea = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
  await userEvent.clear(textarea);
  await userEvent.type(textarea, "Draft body");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));

  expect(
    await screen.findByText("他の参加者が先に更新しました。最新の内容と下書きを確認してください。"),
  ).toBeVisible();
  expect(await screen.findByText("Latest body")).toBeVisible();

  const title = screen.getByRole("textbox", { name: "タイトル" });
  await userEvent.clear(title);
  await userEvent.click(screen.getByRole("button", { name: "この下書きで上書き保存" }));

  expect(await screen.findByText("タイトルを入力してください。")).toBeVisible();
  expect(screen.getByRole("region", { name: "最新の内容" })).toBeVisible();
  expect(patches).toHaveLength(1);

  await userEvent.type(title, "Overwritten");
  await userEvent.click(screen.getByRole("button", { name: "この下書きで上書き保存" }));
  await waitFor(() => expect(patches).toHaveLength(2));
  expect(patches[1]).toEqual({ title: "Overwritten", content: "Draft body", version: 2 });
  await expectSavedBody("Draft body");
});

it("shows the adopted latest version after cancelling and saves with its version", async () => {
  const patches: Array<{ version: number }> = [];
  let conflicted = false;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(
        noteBody("note-0", conflicted ? "Version 2 body" : "Version 1 body", {
          title: "Note 0",
          version: conflicted ? 2 : 1,
        }),
      ),
    ),
    http.patch("*/api/channels/:channelId/notes/:noteId", async ({ request }) => {
      const body = (await request.json()) as {
        title: string;
        content: string;
        version: number;
      };
      patches.push({ version: body.version });
      if (patches.length === 1) {
        conflicted = true;
        return new HttpResponse(null, { status: 409 });
      }
      return envelope(noteBody("note-0", body.content, { title: body.title, version: 3 }));
    }),
  );

  renderNotes();
  await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
  expect(await screen.findByText("Version 1 body")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "編集" }));
  const content = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
  await userEvent.clear(content);
  await userEvent.type(content, "Draft body");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));

  expect(
    await screen.findByText("他の参加者が先に更新しました。最新の内容と下書きを確認してください。"),
  ).toBeVisible();
  await userEvent.click(
    screen.getByRole("button", { name: "最新の内容を読み込む（下書きを破棄）" }),
  );
  await userEvent.click(screen.getByRole("button", { name: "キャンセル" }));

  // 採用した最新版が本文表示にも反映され、古い v1 に戻らない。
  expect(await screen.findByText("Version 2 body")).toBeVisible();
  expect(screen.queryByText("Version 1 body")).toBeNull();

  await userEvent.click(screen.getByRole("button", { name: "編集" }));
  await userEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(patches).toHaveLength(2));
  expect(patches[1]).toEqual({ version: 2 });
});

it("shows the latest note body after cancelling a conflicted edit", async () => {
  let conflicted = false;
  const patches: Array<{ title: string; content: string; version: number }> = [];
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(
        noteBody("note-0", conflicted ? "Latest body" : "Base body", {
          title: conflicted ? "Latest title" : "Note 0",
          version: conflicted ? 2 : 1,
        }),
      ),
    ),
    http.patch("*/api/channels/:channelId/notes/:noteId", async ({ request }) => {
      const body = (await request.json()) as {
        title: string;
        content: string;
        version: number;
      };
      patches.push(body);
      if (patches.length === 1) {
        conflicted = true;
        return new HttpResponse(null, { status: 409 });
      }
      return envelope(
        noteBody("note-0", body.content, { title: body.title, version: body.version + 1 }),
      );
    }),
  );

  const view = renderNotes();
  vi.spyOn(window, "confirm").mockReturnValue(true);
  try {
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    expect(await screen.findByText("Base body")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "編集" }));
    const textarea = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
    await userEvent.clear(textarea);
    await userEvent.type(textarea, "Draft body");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));

    expect(
      await screen.findByText(
        "他の参加者が先に更新しました。最新の内容と下書きを確認してください。",
      ),
    ).toBeVisible();
    expect(await screen.findByText("Latest body")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "キャンセル" }));
    expect(await screen.findByText("Latest body")).toBeVisible();
    expect(screen.getByText("Latest title")).toBeVisible();
    expect(screen.queryByText("Base body")).toBeNull();

    // 再編集は、表示中の最新版を base version として保存する。
    await userEvent.click(screen.getByRole("button", { name: "編集" }));
    expect(screen.getByRole("textbox", { name: "本文" })).toHaveValue("Latest body");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(patches).toHaveLength(2));
    expect(patches[1]).toEqual({
      title: "Latest title",
      content: "Latest body",
      version: 2,
    });
  } finally {
    view.unmount();
  }
});

it("keeps saved content when a silent detail refresh started before the edit returns stale data", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls = spyFetch();
  const detailCalls = () =>
    calls.filter((call) => call.method === "GET" && call.url.endsWith("/notes/note-0"));
  let detailRequests = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", async () => {
      detailRequests += 1;
      if (detailRequests > 1) await pending;
      return envelope(noteBody("note-0", "Version 1 body", { title: "Note 0" }));
    }),
    http.patch("*/api/channels/:channelId/notes/:noteId", async ({ request }) => {
      const body = (await request.json()) as {
        title: string;
        content: string;
        version: number;
      };
      return envelope(noteBody("note-0", body.content, { title: body.title, version: 2 }));
    }),
  );

  const visibilityDesc = Object.getOwnPropertyDescriptor(document, "visibilityState");
  try {
    renderNotes();
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    expect(await screen.findByText("Version 1 body")).toBeVisible();
    expect(detailRequests).toBe(1);

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(detailCalls()).toHaveLength(2));
    const staleDetail = detailCalls()[1]!;

    await userEvent.click(screen.getByRole("button", { name: "編集" }));
    const content = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
    await userEvent.clear(content);
    await userEvent.type(content, "Version 2 body");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await expectSavedBody("Version 2 body");

    await waitFor(() => expect(staleDetail.signal?.aborted).toBe(true));
    release();
    await settleFetch(staleDetail);
    expect(screen.getByText("Version 2 body")).toBeVisible();
    expect(screen.queryByText("Version 1 body")).toBeNull();
  } finally {
    release();
    if (visibilityDesc) {
      Object.defineProperty(document, "visibilityState", visibilityDesc);
    } else {
      delete (document as unknown as { visibilityState?: string }).visibilityState;
    }
  }
});

it("keeps the detail pane empty when a silent detail fetch resolves after going back from 404", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls = spyFetch();
  const detailCalls = () =>
    calls.filter((call) => call.method === "GET" && call.url.endsWith("/notes/note-0"));
  let details = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", async () => {
      details += 1;
      if (details === 1) return new HttpResponse(null, { status: 404 });
      await pending;
      return envelope(noteBody("note-0", "Restored body", { title: "Note 0" }));
    }),
  );

  const visibilityDesc = Object.getOwnPropertyDescriptor(document, "visibilityState");
  try {
    renderNotes();
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    expect(
      await screen.findByText(
        "ノートが見つかりません。削除されたか、閲覧権限が変わった可能性があります。",
      ),
    ).toBeVisible();

    // 別の参加者が復元した後、タブ復帰の無通知取得が成功する前に一覧へ戻る。
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(details).toBe(2));
    const staleDetail = detailCalls()[1]!;

    await userEvent.click(screen.getByRole("button", { name: "ノート一覧に戻る" }));
    await waitFor(() => expect(staleDetail.signal?.aborted).toBe(true));
    expect(screen.getByText("ノートを選択してください。")).toBeVisible();

    release();
    await settleFetch(staleDetail);
    // 選択を解除した後に届いた本文を再表示せず、編集も開始できない。
    expect(screen.queryByText("Restored body")).toBeNull();
    expect(screen.getByText("ノートを選択してください。")).toBeVisible();
    expect(screen.queryByRole("button", { name: "編集" })).toBeNull();
  } finally {
    release();
    if (visibilityDesc) {
      Object.defineProperty(document, "visibilityState", visibilityDesc);
    } else {
      delete (document as unknown as { visibilityState?: string }).visibilityState;
    }
  }
});

it("drops a pending silent detail fetch when the note is deleted", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls = spyFetch();
  const detailCalls = () =>
    calls.filter((call) => call.method === "GET" && call.url.endsWith("/notes/note-0"));
  let details = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", async () => {
      details += 1;
      if (details > 1) await pending;
      return envelope(noteBody("note-0", "Version 1 body", { title: "Note 0" }));
    }),
    http.delete("*/api/channels/:channelId/notes/:noteId", () => envelope({ deleted: true })),
  );

  const visibilityDesc = Object.getOwnPropertyDescriptor(document, "visibilityState");
  try {
    renderNotes();
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    expect(await screen.findByText("Version 1 body")).toBeVisible();

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(detailCalls()).toHaveLength(2));
    const staleDetail = detailCalls()[1]!;

    await userEvent.click(screen.getByRole("button", { name: "削除" }));
    const dialog = await screen.findByRole("alertdialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "削除" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

    await waitFor(() => expect(staleDetail.signal?.aborted).toBe(true));
    release();
    await settleFetch(staleDetail);
    // 削除前に始まった無通知の取得が、削除済みの本文を戻さない。
    expect(screen.queryByText("Version 1 body")).toBeNull();
    expect(screen.getByText("ノートを選択してください。")).toBeVisible();
  } finally {
    release();
    if (visibilityDesc) {
      Object.defineProperty(document, "visibilityState", visibilityDesc);
    } else {
      delete (document as unknown as { visibilityState?: string }).visibilityState;
    }
  }
});

it("deletes with the version captured when the delete dialog opened", async () => {
  const deletes: Array<{ version: number }> = [];
  let detailRequests = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", () => {
      detailRequests += 1;
      return envelope(
        noteBody("note-0", detailRequests === 1 ? "Version 1 body" : "Version 2 body", {
          title: "Note 0",
          version: detailRequests === 1 ? 1 : 2,
        }),
      );
    }),
    http.delete("*/api/channels/:channelId/notes/:noteId", async ({ request }) => {
      deletes.push((await request.json()) as { version: number });
      return new HttpResponse(null, { status: 409 });
    }),
  );

  const visibilityDesc = Object.getOwnPropertyDescriptor(document, "visibilityState");
  try {
    renderNotes();
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    expect(await screen.findByText("Version 1 body")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "削除" }));
    expect(await screen.findByRole("alertdialog")).toBeVisible();

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(detailRequests).toBe(2));
    expect(await screen.findByText("Version 2 body")).toBeVisible();

    // ダイアログを開いた時点の版（1）で削除し、裏で更新された 2 は使わない。
    await userEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", { name: "削除" }),
    );
    await waitFor(() => expect(deletes).toHaveLength(1));
    expect(deletes[0]).toEqual({ version: 1 });

    expect(
      await screen.findByText(
        "他の参加者が更新したため削除できませんでした。最新の内容を確認してください。",
      ),
    ).toBeVisible();
    await waitFor(() => expect(detailRequests).toBe(3));
    expect(screen.getByText("Version 2 body")).toBeVisible();
  } finally {
    if (visibilityDesc) {
      Object.defineProperty(document, "visibilityState", visibilityDesc);
    } else {
      delete (document as unknown as { visibilityState?: string }).visibilityState;
    }
  }
});

it("releases the delete lock after 409 while the latest detail is pending", async () => {
  const calls = spyFetch();
  let releaseLatest!: () => void;
  const pendingLatest = new Promise<void>((resolve) => {
    releaseLatest = resolve;
  });
  let note0Gets = 0;
  let deletes = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0), summary(1)])),
    http.get("*/api/channels/:channelId/notes/note-0", async () => {
      note0Gets += 1;
      if (note0Gets === 1) {
        return envelope(noteBody("note-0", "Version 1 body", { title: "Note 0", version: 1 }));
      }
      await pendingLatest;
      return envelope(noteBody("note-0", "Version 2 body", { title: "Note 0", version: 2 }));
    }),
    http.get("*/api/channels/:channelId/notes/note-1", () =>
      envelope(noteBody("note-1", "Other body", { title: "Note 1" })),
    ),
    http.delete("*/api/channels/:channelId/notes/:noteId", () => {
      deletes += 1;
      return new HttpResponse(null, { status: 409 });
    }),
  );

  renderNotes();
  try {
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    expect(await screen.findByText("Version 1 body")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "削除" }));
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "削除" }),
    );

    expect(
      await screen.findByText(
        "他の参加者が更新したため削除できませんでした。最新の内容を確認してください。",
      ),
    ).toBeVisible();
    await waitFor(() => expect(note0Gets).toBe(2));
    const latestCall = calls
      .filter((call) => call.method === "GET" && call.url.endsWith("/notes/note-0"))
      .at(-1)!;

    // 本文の再取得中でも、削除の送信ロックは残さない。選択はできる。
    const otherNote = screen.getByRole("button", { name: "Note 1" });
    expect(otherNote).not.toBeDisabled();
    // ただし、旧版のまま同じ削除を再送することはできない。
    const deleteButton = screen.getByRole("button", { name: "削除" });
    expect(deleteButton).toBeDisabled();
    fireEvent.click(deleteButton);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(deletes).toBe(1);

    // 別のノートを選ぶと、前の選択に属する最新本文の取得は中断される。
    await userEvent.click(otherNote);
    expect(await screen.findByText("Other body")).toBeVisible();
    await waitFor(() => expect(latestCall.signal?.aborted).toBe(true));
    releaseLatest();
    await settleFetch(latestCall);
    expect(screen.getByText("Other body")).toBeVisible();
    expect(screen.queryByText("Version 2 body")).toBeNull();
  } finally {
    releaseLatest();
  }
});

it("clears the selection and pending detail fetch when delete returns 404", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls = spyFetch();
  const detailCalls = () =>
    calls.filter((call) => call.method === "GET" && call.url.endsWith("/notes/note-0"));
  let detailRequests = 0;
  let activeLists = 0;
  let deleted = false;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => {
      activeLists += 1;
      // 削除後の再取得では行を外し、画面への反映まで待てるようにする。
      return envelope(deleted ? [] : [summary(0)]);
    }),
    http.get("*/api/channels/:channelId/notes/:noteId", async () => {
      detailRequests += 1;
      if (detailRequests > 1) await pending;
      return envelope(noteBody("note-0", "Version 1 body", { title: "Note 0" }));
    }),
    http.delete("*/api/channels/:channelId/notes/:noteId", () => {
      deleted = true;
      return new HttpResponse(null, { status: 404 });
    }),
  );

  const visibilityDesc = Object.getOwnPropertyDescriptor(document, "visibilityState");
  try {
    renderNotes();
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    expect(await screen.findByText("Version 1 body")).toBeVisible();

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(detailCalls()).toHaveLength(2));
    const staleDetail = detailCalls()[1]!;

    // タブ復帰による一覧取得を DELETE 後の再取得と区別する。
    await waitFor(() => expect(activeLists).toBeGreaterThanOrEqual(2));
    await userEvent.click(screen.getByRole("button", { name: "削除" }));
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "削除" }),
    );

    expect(
      await screen.findByText(
        "ノートを取得できませんでした。削除されたか、閲覧権限が変わった可能性があります。",
      ),
    ).toBeVisible();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.queryByText("Version 1 body")).toBeNull();
    expect(screen.queryByRole("button", { name: "編集" })).toBeNull();
    expect(screen.queryByRole("button", { name: "削除" })).toBeNull();
    expect(screen.getByText("ノートを選択してください。")).toBeVisible();
    await waitFor(() => expect(staleDetail.signal?.aborted).toBe(true));
    // 再取得が完了して削除済みの行が消えるまで待ち、リクエスト開始の有無に依存しない。
    await waitFor(() => expect(screen.queryByRole("button", { name: "Note 0" })).toBeNull());
    expect(activeLists).toBeGreaterThanOrEqual(3);

    release();
    await settleFetch(staleDetail);
    expect(screen.queryByText("Version 1 body")).toBeNull();
    expect(screen.getByText("ノートを選択してください。")).toBeVisible();
  } finally {
    release();
    if (visibilityDesc) {
      Object.defineProperty(document, "visibilityState", visibilityDesc);
    } else {
      delete (document as unknown as { visibilityState?: string }).visibilityState;
    }
  }
});

it("keeps the delete dialog open with a retryable delete failure message", async () => {
  let deletes = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(noteBody("note-0", "Base body", { title: "Note 0" })),
    ),
    http.delete("*/api/channels/:channelId/notes/:noteId", () => {
      deletes += 1;
      return deletes === 1 ? new HttpResponse(null, { status: 503 }) : envelope({ deleted: true });
    }),
  );

  renderNotes();
  await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
  expect(await screen.findByText("Base body")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "削除" }));
  await userEvent.click(
    within(await screen.findByRole("alertdialog")).getByRole("button", { name: "削除" }),
  );

  expect(
    await screen.findByText("ノートを削除できませんでした。もう一度お試しください。"),
  ).toBeVisible();
  const dialog = screen.getByRole("alertdialog");
  expect(dialog).toBeVisible();
  expect(within(dialog).getByRole("button", { name: "削除" })).not.toBeDisabled();
  expect(within(dialog).getByRole("button", { name: "キャンセル" })).not.toBeDisabled();
  expect(screen.getByText("Base body")).toBeVisible();

  // ダイアログを閉じずに再試行でき、成功したら通常どおり閉じる。
  await userEvent.click(within(dialog).getByRole("button", { name: "削除" }));
  await waitFor(() => expect(deletes).toBe(2));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(await screen.findByText("ノートを削除しました。")).toBeVisible();
});

it("rejects a new draft until a pending delete settles after write access returns", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls = spyFetch();
  let deletes = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(noteBody("note-0", "Base body", { title: "Note 0" })),
    ),
    http.delete("*/api/channels/:channelId/notes/:noteId", async () => {
      deletes += 1;
      await pending;
      return envelope({ deleted: true });
    }),
  );

  const view = renderNotes();
  try {
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    expect(await screen.findByText("Base body")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "削除" }));
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "削除" }),
    );
    await waitFor(() => expect(deletes).toBe(1));
    const staleDelete = calls.find((call) => call.method === "DELETE")!;

    // 応答待ちに書き込み権限が外れると確認ダイアログは閉じるが、削除はまだ進行中。
    updateProps(view, { canWrite: false });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    updateProps(view, { canWrite: true });

    // 削除中は、応答を待つ間だけ実際にブロックする操作を無効にする。
    const newNote = screen.getByRole("button", { name: "新規ノート" });
    const edit = screen.getByRole("button", { name: "編集" });
    const deleteButton = screen.getByRole("button", { name: "削除" });
    const openNote = screen.getByRole("button", { name: "Note 0" });
    const deleted = screen.getByRole("button", { name: "削除済み" });
    const reorder = screen.getByRole("button", { name: "並べ替え" });
    expect(newNote).toBeDisabled();
    expect(edit).toBeDisabled();
    expect(deleteButton).toBeDisabled();
    expect(openNote).toBeDisabled();
    expect(deleted).toBeDisabled();
    expect(reorder).toBeDisabled();
    fireEvent.click(newNote);
    expect(screen.queryByRole("textbox", { name: "タイトル" })).toBeNull();

    release();
    await settleFetch(staleDelete);
    expect(await screen.findByText("ノートを削除しました。")).toBeVisible();
    expect(screen.queryByRole("textbox", { name: "タイトル" })).toBeNull();

    // 削除が完了すれば、新しい下書きを開始できる。
    const nextNewNote = screen.getByRole("button", { name: "新規ノート" });
    await waitFor(() => expect(nextNewNote).not.toBeDisabled());
    await userEvent.click(nextNewNote);
    expect(await screen.findByRole("textbox", { name: "タイトル" })).toBeVisible();
  } finally {
    release();
  }
});

it("ignores a delayed deleted body after a successful restore", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls = spyFetch();
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/deleted", () => envelope([deletedSummary("del-1")])),
    http.get("*/api/channels/:channelId/notes/deleted/:noteId", async () => {
      await pending;
      return envelope(deletedBody("del-1", "Deleted body"));
    }),
    http.post("*/api/channels/:channelId/notes/:noteId/restore", () =>
      envelope(noteBody("del-1", "Restored body", { title: "Deleted del-1" })),
    ),
  );

  renderNotes();
  try {
    await userEvent.click(await screen.findByRole("button", { name: "削除済み" }));
    await userEvent.click(await screen.findByRole("button", { name: /Deleted del-1/ }));
    await waitFor(() =>
      expect(calls.filter((call) => call.url.endsWith("/notes/deleted/del-1"))).toHaveLength(1),
    );
    const deletedBodyCall = calls.find((call) => call.url.endsWith("/notes/deleted/del-1"))!;
    await userEvent.click(screen.getByRole("button", { name: "復元" }));

    expect(await screen.findByText("Restored body")).toBeVisible();
    await waitFor(() => expect(deletedBodyCall.signal?.aborted).toBe(true));
    release();
    await settleFetch(deletedBodyCall);
    expect(screen.getByText("Restored body")).toBeVisible();
    expect(screen.queryByText("Deleted body")).toBeNull();
  } finally {
    release();
  }
});

it("does not reopen the restored note when the deleted view was toggled during restore", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/deleted", () => envelope([deletedSummary("del-1")])),
    http.post("*/api/channels/:channelId/notes/:noteId/restore", async () => {
      await pending;
      return envelope(noteBody("del-1", "Restored body", { title: "Deleted del-1" }));
    }),
  );

  renderNotes();
  try {
    await userEvent.click(await screen.findByRole("button", { name: "削除済み" }));
    await screen.findByRole("button", { name: /Deleted del-1/ });
    await userEvent.click(screen.getByRole("button", { name: "復元" }));
    await screen.findByRole("button", { name: "復元中…" });

    // 復元中に有効一覧へ戻り、また削除済み一覧を開く。
    await userEvent.click(screen.getByRole("button", { name: "有効なノート" }));
    await userEvent.click(screen.getByRole("button", { name: "削除済み" }));
    await screen.findByRole("button", { name: /Deleted del-1/ });

    release();
    await waitFor(() => expect(screen.queryByRole("button", { name: "復元中…" })).toBeNull());
    // 復元応答は一覧の再取得だけを行い、表示中の削除済み一覧を切り替えない。
    expect(screen.getByRole("button", { name: "有効なノート" })).toBeVisible();
    expect(screen.queryByText("Restored body")).toBeNull();
  } finally {
    release();
  }
});

it("does not show a deleted body that arrives after a restore 404", async () => {
  let releaseBody!: () => void;
  const pendingBody = new Promise<void>((resolve) => {
    releaseBody = resolve;
  });
  const calls = spyFetch();
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/deleted", () => envelope([deletedSummary("del-1")])),
    http.get("*/api/channels/:channelId/notes/deleted/:noteId", async () => {
      await pendingBody;
      return envelope(deletedBody("del-1", "Deleted body"));
    }),
    http.post(
      "*/api/channels/:channelId/notes/:noteId/restore",
      () => new HttpResponse(null, { status: 404 }),
    ),
  );

  renderNotes();
  try {
    await userEvent.click(await screen.findByRole("button", { name: "削除済み" }));
    await userEvent.click(await screen.findByRole("button", { name: /Deleted del-1/ }));
    await waitFor(() =>
      expect(calls.filter((call) => call.url.endsWith("/notes/deleted/del-1"))).toHaveLength(1),
    );
    const deletedBodyCall = calls.find((call) => call.url.endsWith("/notes/deleted/del-1"))!;
    await userEvent.click(screen.getByRole("button", { name: "復元" }));

    expect(
      await screen.findByText(
        "復元できませんでした。期限切れか、既に復元・削除された可能性があります。",
      ),
    ).toBeVisible();

    await waitFor(() => expect(deletedBodyCall.signal?.aborted).toBe(true));
    releaseBody();
    await settleFetch(deletedBodyCall);
    expect(screen.queryByText("Deleted body")).toBeNull();
  } finally {
    releaseBody();
  }
});

it.each(["success", "404"] as const)(
  "keeps a reorder 409 reload from reopening the screen after switching to deleted (%s)",
  async (outcome) => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls = spyFetch();
    const listCalls = () =>
      calls.filter((call) => call.method === "GET" && call.url.endsWith("/notes?limit=50"));
    let listRequests = 0;
    mockServer.use(
      http.get("*/api/channels/:channelId/notes", async () => {
        listRequests += 1;
        // 3 回目は保存 409 後の最新順の再取得。画面を閉じた後まで保留する。
        if (listRequests === 3) {
          await pending;
          return outcome === "404"
            ? new HttpResponse(null, { status: 404 })
            : envelope([summary(0), summary(1), summary(2)]);
        }
        return envelope([summary(0), summary(1), summary(2)]);
      }),
      http.get("*/api/channels/:channelId/notes/deleted", () =>
        envelope([deletedSummary("del-1")]),
      ),
      http.patch(
        "*/api/channels/:channelId/notes/order",
        () => new HttpResponse(null, { status: 409 }),
      ),
    );

    renderNotes();
    try {
      const reorderButton = await screen.findByRole("button", { name: "並べ替え" });
      await waitFor(() => expect(reorderButton).not.toBeDisabled());
      await userEvent.click(reorderButton);
      await screen.findByText("1. Note 0");
      await userEvent.click(screen.getByRole("button", { name: "下へ移動: Note 0" }));
      await userEvent.click(screen.getByRole("button", { name: "順序を保存" }));
      await waitFor(() => expect(listCalls()).toHaveLength(3));
      const staleReload = listCalls()[2]!;

      await userEvent.click(screen.getByRole("button", { name: "削除済み" }));
      expect(confirm).toHaveBeenCalled();
      expect(await screen.findByRole("button", { name: /Deleted del-1/ })).toBeVisible();
      expect(screen.queryByText("1. Note 0")).toBeNull();

      await waitFor(() => expect(staleReload.signal?.aborted).toBe(true));
      release();
      await settleFetch(staleReload);
      expect(screen.queryByText(/1\. Note/)).toBeNull();
      expect(
        screen.queryByText(
          "他の参加者が並び順を変更しました。最新の順序を表示しました。もう一度並べ替えて保存してください。",
        ),
      ).toBeNull();
      expect(screen.getByRole("button", { name: /Deleted del-1/ })).toBeVisible();
      // 古い操作の 404 で、現在の削除済み表示を失効させない。
      expect(
        screen.queryByText(
          "このチャンネルのノートを閲覧できません。権限が変わった可能性があります。",
        ),
      ).toBeNull();
    } finally {
      release();
    }
  },
);

it("releases onBusyChange when a reorder PATCH 409 enters the reload phase", async () => {
  const items = [summary(0), summary(1), summary(2)];
  let releaseReload!: () => void;
  const reloadPending = new Promise<void>((resolve) => {
    releaseReload = resolve;
  });
  let listCount = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", async () => {
      listCount += 1;
      if (listCount === 3) await reloadPending;
      return envelope(items);
    }),
    http.patch(
      "*/api/channels/:channelId/notes/order",
      () => new HttpResponse(null, { status: 409 }),
    ),
  );

  const onBusyChange = vi.fn();
  renderNotes({ onBusyChange });
  try {
    const reorderButton = await screen.findByRole("button", { name: "並べ替え" });
    await waitFor(() => expect(reorderButton).not.toBeDisabled());
    await userEvent.click(reorderButton);
    await screen.findByText("1. Note 0");
    await userEvent.click(screen.getByRole("button", { name: "下へ移動: Note 0" }));
    onBusyChange.mockClear();

    await userEvent.click(screen.getByRole("button", { name: "順序を保存" }));
    await waitFor(() => expect(listCount).toBe(3));
    // 409 で PATCH が確定したあとの再取得中は、タブ離脱を禁止しない。
    await waitFor(() => expect(onBusyChange).toHaveBeenLastCalledWith(false));
  } finally {
    releaseReload();
  }
});

it("invalidates cached notes when reorder PATCH returns 404 but keeps retry state on 503", async () => {
  const items = [summary(0), summary(1)];
  let patchAttempt = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope(items)),
    http.patch("*/api/channels/:channelId/notes/order", () => {
      patchAttempt += 1;
      return new HttpResponse(null, { status: patchAttempt === 1 ? 503 : 404 });
    }),
  );

  renderNotes();
  const reorderButton = await screen.findByRole("button", { name: "並べ替え" });
  await waitFor(() => expect(reorderButton).not.toBeDisabled());
  await userEvent.click(reorderButton);
  await screen.findByText("1. Note 0");
  await userEvent.click(screen.getByRole("button", { name: "下へ移動: Note 0" }));

  // 503 は一時障害として並べ替えを保持し、再試行できる。
  await userEvent.click(screen.getByRole("button", { name: "順序を保存" }));
  expect(
    await screen.findByText("並び順を保存できませんでした。もう一度お試しください。"),
  ).toBeVisible();
  expect(screen.getByText("2. Note 0")).toBeVisible();

  // 404 はチャンネル閲覧不可として取得済みノートをすべて失効させる。
  await userEvent.click(screen.getByRole("button", { name: "順序を保存" }));
  expect(
    await screen.findByText(
      "このチャンネルのノートを閲覧できません。権限が変わった可能性があります。",
    ),
  ).toBeVisible();
  expect(screen.queryByText(/Note 0/)).toBeNull();
  expect(screen.queryByText(/Note 1/)).toBeNull();
});

it("switches an edit draft to read-only copyable mode when PATCH returns 403 while list remains readable", async () => {
  let patchCount = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(noteBody("note-0", "Original body", { title: "Note 0" })),
    ),
    http.patch("*/api/channels/:channelId/notes/:noteId", () => {
      patchCount += 1;
      return new HttpResponse(null, { status: 403 });
    }),
  );

  renderNotes();
  await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
  await screen.findByText("Original body");
  await userEvent.click(screen.getByRole("button", { name: "編集" }));
  await userEvent.type(screen.getByLabelText("本文"), " edited");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));

  // 親の canWrite が true のままでも、PATCH 403 の直後は読み取り専用・コピー可能にする。
  expect(await screen.findByRole("button", { name: "下書きをコピー" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
  expect(screen.getByLabelText("本文")).toHaveAttribute("readonly");
  expect(patchCount).toBe(1);
});

it("does not reload the active list after delete 409 if the session is invalidated during detail reload", async () => {
  let releaseList!: () => void;
  const pendingList = new Promise<void>((resolve) => {
    releaseList = resolve;
  });
  let releaseDetail!: () => void;
  const pendingDetail = new Promise<void>((resolve) => {
    releaseDetail = resolve;
  });
  const calls = spyFetch();
  const listFetchCalls = () =>
    calls.filter((call) => call.method === "GET" && new URL(call.url).pathname.endsWith("/notes"));
  const detailFetchCalls = () =>
    calls.filter((call) => call.method === "GET" && call.url.endsWith("/notes/note-0"));
  let detailCalls = 0;
  let listCalls = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", async () => {
      listCalls += 1;
      if (listCalls === 2) {
        await pendingList;
        return new HttpResponse(null, { status: 403 });
      }
      return envelope([summary(0)]);
    }),
    http.get("*/api/channels/:channelId/notes/:noteId", async () => {
      detailCalls += 1;
      if (detailCalls === 3) await pendingDetail;
      return envelope(noteBody("note-0", "Body", { title: "Note 0" }));
    }),
    http.delete(
      "*/api/channels/:channelId/notes/:noteId",
      () => new HttpResponse(null, { status: 409 }),
    ),
  );

  const visibilityDesc = Object.getOwnPropertyDescriptor(document, "visibilityState");
  try {
    renderNotes();
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    await screen.findByText("Body");

    // 親の canRead は true のまま、一覧再取得（後で 403 になる）を先に保留状態にしておく。
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(listCalls).toBe(2));
    await waitFor(() => expect(detailCalls).toBe(2));
    await detailFetchCalls()[1]!.done;

    // 削除 409 後の本文再取得を保留したまま、一覧 GET の 403 でセッションを失効させる。
    await userEvent.click(screen.getByRole("button", { name: "削除" }));
    await userEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", { name: "削除" }),
    );
    await waitFor(() => expect(detailCalls).toBe(3));
    const staleDetail = detailFetchCalls()[2]!;

    releaseList();
    expect(
      await screen.findByText(
        "このチャンネルのノートを閲覧できません。権限が変わった可能性があります。",
      ),
    ).toBeVisible();
    await waitFor(() => expect(staleDetail.signal?.aborted).toBe(true));
    releaseDetail();
    await staleDetail.done;
    await flushUpdates();
    await flushUpdates();

    expect(listFetchCalls()).toHaveLength(2);
    expect(listCalls).toBe(2);
  } finally {
    releaseList();
    releaseDetail();
    if (visibilityDesc) {
      Object.defineProperty(document, "visibilityState", visibilityDesc);
    } else {
      delete (document as unknown as { visibilityState?: string }).visibilityState;
    }
  }
});

it.each([403, 404, 503] as const)(
  "invalidates cached active titles only for an active body 403 (%s)",
  async (status) => {
    const calls = spyFetch();
    let listRequests = 0;
    mockServer.use(
      http.get("*/api/channels/:channelId/notes", () => {
        listRequests += 1;
        return envelope([summary(0)]);
      }),
      http.get("*/api/channels/:channelId/notes/:noteId", () => new HttpResponse(null, { status })),
    );
    const view = renderNotes();
    try {
      await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
      await waitFor(() =>
        expect(calls.some((call) => call.url.endsWith("/notes/note-0"))).toBe(true),
      );
      await settleFetch(calls.find((call) => call.url.endsWith("/notes/note-0"))!);
      if (status === 403) {
        await waitFor(() => expect(screen.queryByRole("button", { name: "Note 0" })).toBeNull());
        expect(screen.getByRole("button", { name: "新規ノート" })).toBeDisabled();
      } else {
        expect(screen.getByRole("button", { name: "Note 0" })).toBeVisible();
        expect(screen.getByRole("button", { name: "新規ノート" })).toBeEnabled();
      }
      expect(listRequests).toBe(1);
    } finally {
      view.unmount();
    }
  },
);

it("blocks starting a new note after a read-denied list error until a reload succeeds, while allowing it on 503", async () => {
  let listAttempt = 0;
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => {
      listAttempt += 1;
      if (listAttempt === 1) return new HttpResponse(null, { status: 404 });
      if (listAttempt === 2) return new HttpResponse(null, { status: 503 });
      return envelope([summary(0)]);
    }),
  );

  const view = renderNotes();
  expect(
    await screen.findByText(
      "このチャンネルのノートを閲覧できません。権限が変わった可能性があります。",
    ),
  ).toBeVisible();
  const newButton = screen.getByRole("button", { name: "新規ノート" });
  expect(newButton).toBeDisabled();

  // 閲覧拒否の後の再試行が 503 でも、まだ再取得に成功していないので新規作成は止めたまま。
  await userEvent.click(screen.getByRole("button", { name: "再試行" }));
  await screen.findByText("ノートを読み込めませんでした。");
  expect(newButton).toBeDisabled();

  // 再取得に成功すると通常どおり新規作成できる。
  await userEvent.click(screen.getByRole("button", { name: "再試行" }));
  await screen.findByRole("button", { name: "Note 0" });
  expect(newButton).not.toBeDisabled();
  view.unmount();

  // 初回が 503 の一時障害だけなら、閲覧拒否とは区別して新規作成できる。
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => new HttpResponse(null, { status: 503 })),
  );
  renderNotes();
  await screen.findByText("ノートを読み込めませんでした。");
  expect(screen.getByRole("button", { name: "新規ノート" })).not.toBeDisabled();
});

it.each(["success", "unknown"])(
  "does not confirm a pending create after read denial and unmount (%s)",
  async (result) => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls = spyFetch();
    let listRequests = 0;
    mockServer.use(
      http.get("*/api/channels/:channelId/notes", () => {
        listRequests += 1;
        return listRequests === 2
          ? new HttpResponse(null, { status: 403 })
          : envelope([summary(0)]);
      }),
      http.post("*/api/channels/:channelId/notes", async () => {
        await pending;
        return result === "unknown"
          ? new HttpResponse(null, { status: 503 })
          : envelope(noteBody("created", "Draft body"));
      }),
    );
    const view = renderNotes();
    try {
      const newNote = await screen.findByRole("button", { name: "新規ノート" });
      await waitFor(() => expect(newNote).not.toBeDisabled());
      await userEvent.click(newNote);
      await userEvent.type(screen.getByRole("textbox", { name: "タイトル" }), "Runbook");
      await userEvent.type(screen.getByRole("textbox", { name: "本文" }), "Draft body");
      await userEvent.click(screen.getByRole("button", { name: "保存" }));
      await waitFor(() => expect(calls.filter((call) => call.method === "POST")).toHaveLength(1));
      const createCall = calls.find((call) => call.method === "POST")!;
      await userEvent.click(screen.getByRole("button", { name: "ノートを再読み込み" }));
      await screen.findByText(
        "このチャンネルのノートを閲覧できません。権限が変わった可能性があります。",
      );
      expect(listRequests).toBe(2);
      view.unmount();
      const before = calls.length;
      release();
      await settleFetch(createCall);
      expect(calls).toHaveLength(before);
      expect(listRequests).toBe(2);
    } finally {
      release();
    }
  },
);

it("does not refresh lists when a restore finishes after unmount", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls = spyFetch();
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/deleted", () => envelope([deletedSummary("del-1")])),
    http.post("*/api/channels/:channelId/notes/:noteId/restore", async () => {
      await pending;
      return envelope(noteBody("del-1", "Restored body"));
    }),
  );
  const view = renderNotes();
  try {
    await userEvent.click(await screen.findByRole("button", { name: "削除済み" }));
    await screen.findByRole("button", { name: /Deleted del-1/ });
    await userEvent.click(screen.getByRole("button", { name: "復元" }));
    await waitFor(() => expect(calls.some((call) => call.method === "POST")).toBe(true));
    const restoreCall = calls.find((call) => call.method === "POST")!;
    view.unmount();
    const before = calls.length;
    release();
    await settleFetch(restoreCall);
    expect(calls).toHaveLength(before);
  } finally {
    release();
  }
});

it("coalesces tab resumes during the initial list fetch without aborting it", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let requests = 0;
  const calls = spyFetch();
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", async () => {
      requests += 1;
      if (requests === 1) await pending;
      return envelope([summary(0)]);
    }),
  );
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  renderNotes();
  try {
    await waitFor(() => expect(requests).toBe(1));
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      document.dispatchEvent(new Event("visibilitychange"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await flushUpdates();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.signal?.aborted).toBe(false);
    release();
    await screen.findByRole("button", { name: /Note 0/ });
    await waitFor(() => expect(requests).toBe(2));
    await flushUpdates();
    expect(requests).toBe(2);
  } finally {
    release();
    visibility.mockRestore();
  }
});

it("keeps a draft copyable when deleted-note confirmation returns 403 with stale write props", async () => {
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0)])),
    http.get("*/api/channels/:channelId/notes/:noteId", () =>
      envelope(noteBody("note-0", "Original")),
    ),
    http.patch(
      "*/api/channels/:channelId/notes/:noteId",
      () => new HttpResponse(null, { status: 404 }),
    ),
    http.get(
      "*/api/channels/:channelId/notes/deleted/:noteId",
      () => new HttpResponse(null, { status: 403 }),
    ),
  );
  renderNotes();
  await userEvent.click(await screen.findByRole("button", { name: /Note 0/ }));
  await userEvent.click(await screen.findByRole("button", { name: "編集" }));
  await userEvent.type(screen.getByRole("textbox", { name: "本文" }), " draft");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));
  expect(await screen.findByRole("button", { name: "下書きをコピー" })).toBeVisible();
  const content = screen.getByRole("textbox", { name: "本文" }) as HTMLTextAreaElement;
  expect(content.readOnly).toBe(true);
  expect(content).toHaveValue("Original draft");
  expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
  expect(
    screen.getAllByText("書き込み権限がなくなりました。下書きはこの画面に残っています。"),
  ).toHaveLength(1);
  await userEvent.click(screen.getByRole("button", { name: "下書きをコピー" }));
  expect(clipboard.writeText).toHaveBeenCalled();
});

it.each(["channel", "unmount"])("discards a queued list resume after %s change", async (change) => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls = spyFetch();
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", async ({ params }) => {
      if (params.channelId === CHANNEL) await pending;
      return envelope([summary(0)]);
    }),
  );
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const view = renderNotes();
  try {
    await waitFor(() => expect(calls).toHaveLength(1));
    const oldCall = calls[0]!;
    await act(() => document.dispatchEvent(new Event("visibilitychange")));
    if (change === "unmount") view.unmount();
    else updateProps(view, { channelId: "22222222-2222-4222-8222-222222222222" });
    await waitFor(() => expect(oldCall.signal?.aborted).toBe(true));
    release();
    await settleFetch(oldCall);
    expect(calls.filter((call) => new URL(call.url).pathname.includes(CHANNEL))).toHaveLength(1);
  } finally {
    release();
    visibility.mockRestore();
  }
});

it("does not carry a queued detail resume into a different selection", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requests: string[] = [];
  const calls = spyFetch();
  mockServer.use(
    http.get("*/api/channels/:channelId/notes", () => envelope([summary(0), summary(1)])),
    http.get("*/api/channels/:channelId/notes/:noteId", async ({ params }) => {
      requests.push(String(params.noteId));
      if (params.noteId === "note-0") await pending;
      return envelope(noteBody(String(params.noteId), "Selected body"));
    }),
  );
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  renderNotes();
  try {
    await userEvent.click(await screen.findByRole("button", { name: "Note 0" }));
    await waitFor(() => expect(requests).toEqual(["note-0"]));
    await act(() => document.dispatchEvent(new Event("visibilitychange")));
    await userEvent.click(await screen.findByRole("button", { name: "Note 1" }));
    await screen.findByText("Selected body");
    release();
    await settleFetch(calls.find((call) => call.url.endsWith("/notes/note-0"))!);
    expect(requests).toEqual(["note-0", "note-1"]);
  } finally {
    release();
    visibility.mockRestore();
  }
});
