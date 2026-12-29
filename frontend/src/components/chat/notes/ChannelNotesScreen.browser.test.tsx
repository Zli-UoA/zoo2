import "../../../styles.css";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { I18nextProvider } from "react-i18next";

import {
  type ChannelNotesApi,
  type NoteDetail,
  type NoteSummary,
} from "../../../lib/api/channelNotes";
import { ApiError } from "../../../lib/api/client";
import { getAuthSessionGeneration, notifyAuthSessionEnded } from "../../../lib/auth";
import { createI18n } from "../../../lib/i18n";
import { resetAllNotesCreateGuards } from "./notesCreateGuard";
import { acquireNotesStore, resetAllNotesStores } from "./notesStore";
import { ChannelNotesScreen, type ChannelNotesScreenProps } from "./ChannelNotesScreen";

const desktopSession = vi.hoisted(() => vi.fn(() => false));
vi.mock("../../../lib/desktop", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/desktop")>()),
  isDesktopSession: desktopSession,
}));

const navGuardMock = vi.hoisted(() => ({
  showConfirmDialog: false,
  proceed: vi.fn(),
  reset: vi.fn(),
  runInternalNavigation: vi.fn(async <T,>(fn: () => T | Promise<T>) => await fn()),
}));

vi.mock("./useNotesNavigationGuard", () => ({
  useNotesNavigationGuard: () => navGuardMock,
}));

function makeSummary(
  id: string,
  position: number,
  overrides: Partial<NoteSummary> = {},
): NoteSummary {
  return {
    id,
    channel_id: "ch-1",
    title: `Note ${id}`,
    position,
    version: 1,
    created_user_id: "user-1",
    created_at: "2026-12-06T10:00:00",
    updated_at: "2026-12-06T10:00:00",
    order_token: "tok-1",
    ...overrides,
  };
}

function makeDetail(id: string, overrides: Partial<NoteDetail> = {}): NoteDetail {
  return {
    id,
    channel_id: "ch-1",
    title: `Note ${id}`,
    content: `Body for ${id}`,
    position: 0,
    version: 1,
    created_user_id: "user-1",
    created_at: "2026-12-06T10:00:00",
    updated_at: "2026-12-06T10:00:00",
    ...overrides,
  };
}

function makeMockApi(overrides: Partial<ChannelNotesApi> = {}): ChannelNotesApi {
  return {
    startZeeeOAuth: async () => ({ authorize_url: "https://auth.example.test/oauth2/authorize" }),
    disconnectZeee: async () => ({ revocation_confirmed: true }),
    listZeee: async () => ({
      pages: [
        {
          id: "12345678-abcd-4000-8000-000000000001",
          title: "開発/リリース手順",
          author: "山田",
          linked: false,
        },
      ],
      cursor: null,
    }),
    linkZeee: vi.fn(),
    unlinkZeee: vi.fn(),
    listNotes: vi.fn(async () => [
      makeSummary("n1", 0, { title: "Deploy Runbook" }),
      makeSummary("n2", 1, { title: "On-call Checklist" }),
    ]),
    getNote: vi.fn(async (_ch, id) =>
      makeDetail(id, {
        title: id === "n1" ? "Deploy Runbook" : `Note ${id}`,
        content: "Step 1: $[clickable.ev=danger Click]",
      }),
    ),
    createNote: vi.fn(async (_ch, input) =>
      makeDetail("n3", { title: input.title.trim(), content: input.content, position: 2 }),
    ),
    updateNote: vi.fn(async (_ch, id, input) =>
      makeDetail(id, {
        title: input.title.trim(),
        content: input.content,
        version: input.version + 1,
      }),
    ),
    deleteNote: vi.fn(async () => ({ deleted: true as const })),
    reorderNotes: vi.fn(async () => ({ updated: true as const })),
    ...overrides,
  };
}

function renderNotes(overrides: Partial<ChannelNotesScreenProps> = {}) {
  const api = overrides.api ?? makeMockApi();
  const onNavigateNote = overrides.onNavigateNote ?? vi.fn();
  const props: ChannelNotesScreenProps = {
    channelId: "ch-1",
    isPublicChannel: true,
    zeeeEnabled: true,
    userId: "user-1",
    apiBaseUrl: "https://zoo.example",
    api,
    selectedNoteId: undefined,
    canRead: true,
    isMember: true,
    isArchived: false,
    onNavigateNote,
    ...overrides,
  };
  const i18n = createI18n("en");
  return {
    api,
    onNavigateNote,
    i18n,
    ...render(
      <I18nextProvider i18n={i18n}>
        <ChannelNotesScreen {...props} />
      </I18nextProvider>,
    ),
  };
}

afterEach(() => {
  desktopSession.mockReset();
  resetAllNotesStores();
  resetAllNotesCreateGuards();
  navGuardMock.showConfirmDialog = false;
  navGuardMock.proceed.mockReset();
  navGuardMock.reset.mockReset();
  navGuardMock.runInternalNavigation.mockClear();
  vi.restoreAllMocks();
});

describe("ChannelNotesScreen", () => {
  it("loads active notes, renders non-interactive MFM detail, and hides write controls for non-members/archived channels", async () => {
    const view = renderNotes({ selectedNoteId: "n1", isMember: false });

    await waitFor(() => expect(screen.getByText("Deploy Runbook")).toBeTruthy());
    await waitFor(() => expect(screen.getByText(/Step 1:/)).toBeTruthy());

    // $[clickable] inside notes must be non-interactive (no button)
    expect(screen.queryByRole("button", { name: "Click" })).toBeNull();
    // Non-member cannot create, reorder, edit, or delete
    expect(screen.queryByRole("button", { name: /New note/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Reorder/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Edit/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Delete/i })).toBeNull();
    // Notes have no active/deleted tabs anymore
    expect(screen.queryByRole("tab")).toBeNull();

    view.unmount();
  });

  it("validates note input before creating and calls createNote on valid submit", async () => {
    const createNote = vi.fn<ChannelNotesApi["createNote"]>(async (_ch, input) =>
      makeDetail("n3", { title: input.title.trim(), content: input.content, position: 2 }),
    );
    const onNavigateNote = vi.fn();
    renderNotes({ api: makeMockApi({ createNote }), onNavigateNote, isPublicChannel: false });
    expect(screen.queryByRole("button", { name: "Import from Zeee" })).toBeNull();

    await waitFor(() => expect(screen.getByText("Deploy Runbook")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: /New note/i }));
    const titleInput = screen.getByLabelText(/Title/i);
    const contentInput = screen.getByLabelText(/Content/i);

    // Submitting blank title shows validation error without calling API
    fireEvent.click(screen.getByRole("button", { name: /Save/i }));
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(createNote).not.toHaveBeenCalled();

    // Valid submit creates note and navigates to it
    fireEvent.change(titleInput, { target: { value: "  Release Guide  " } });
    fireEvent.change(contentInput, { target: { value: "Deploy steps" } });
    fireEvent.click(screen.getByRole("button", { name: /Save/i }));

    await waitFor(() =>
      expect(createNote).toHaveBeenCalledWith(
        "ch-1",
        { title: "  Release Guide  ", content: "Deploy steps" },
        expect.anything(),
      ),
    );
    await waitFor(() => expect(onNavigateNote).toHaveBeenCalledWith("n3", { internal: true }));
  });

  it.each([true, false])(
    "keeps ordinary notes available when import is unavailable (desktop=%s)",
    async (desktop) => {
      desktopSession.mockReturnValue(desktop);
      renderNotes({ zeeeEnabled: desktop });
      await screen.findByRole("button", { name: "New note" });
      expect(screen.queryByRole("button", { name: "Import from Zeee" })).toBeNull();
    },
  );

  it("offers retry without assuming reconnection when profile verification fails", async () => {
    const disconnectZeee = vi
      .fn()
      .mockResolvedValue({ revocation_confirmed: true, statusUnknown: true });
    const listZeee = vi.fn().mockResolvedValue({ pages: [], cursor: null });
    renderNotes({ api: makeMockApi({ listZeee, disconnectZeee }) });
    fireEvent.click(await screen.findByRole("button", { name: "Import from Zeee" }));
    await screen.findByText("No pages found.");
    fireEvent.click(screen.getByRole("button", { name: "Disconnect account" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect account" }));
    await screen.findByText(/Zeee was disconnected/);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(screen.queryByRole("button", { name: "Connect with AuthZ" })).toBeNull();
    expect(listZeee).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("No pages found.");
    expect(listZeee).toHaveBeenCalledTimes(2);
  });

  it("reloads the catalogue when another grant is active after disconnect", async () => {
    const disconnectZeee = vi
      .fn()
      .mockResolvedValue({ revocation_confirmed: true, reconnected: true });
    const listZeee = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(502, "offline"))
      .mockResolvedValue({ pages: [], cursor: null });
    renderNotes({ api: makeMockApi({ listZeee, disconnectZeee }) });
    fireEvent.click(await screen.findByRole("button", { name: "Import from Zeee" }));
    await screen.findByText(/Could not connect to Zeee/);
    fireEvent.click(screen.getByRole("button", { name: "Disconnect account" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect account" }));
    await screen.findByText("No pages found.");
    expect(listZeee).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("button", { name: "Connect with AuthZ" })).toBeNull();
  });

  it("allows disconnecting even when the Zeee catalogue is unavailable", async () => {
    const disconnectZeee = vi.fn().mockResolvedValue({ revocation_confirmed: true });
    const listZeee = vi.fn().mockRejectedValue(new ApiError(502, "offline"));
    renderNotes({ api: makeMockApi({ listZeee, disconnectZeee }) });
    fireEvent.click(await screen.findByRole("button", { name: "Import from Zeee" }));
    await screen.findByText(/Could not connect to Zeee/);
    fireEvent.click(screen.getByRole("button", { name: "Disconnect account" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect account" }));
    await screen.findByRole("button", { name: "Connect with AuthZ" });
    expect(disconnectZeee).toHaveBeenCalledTimes(1);
  });

  it("shows progress while rechecking AuthZ and focuses the first new selectable page", async () => {
    const page = { id: "a", title: "First", author: "A", linked: false };
    type Pages = Awaited<ReturnType<ChannelNotesApi["listZeee"]>>;
    let finishRetry!: (pages: Pages) => void;
    let finishMore!: (pages: Pages) => void;
    const retry = new Promise<Pages>((resolve) => {
      finishRetry = resolve;
    });
    const more = new Promise<Pages>((resolve) => {
      finishMore = resolve;
    });
    const listZeee = vi
      .fn<ChannelNotesApi["listZeee"]>()
      .mockRejectedValueOnce(new ApiError(403, "unlinked", { code: "ZEEE_ACCOUNT_REQUIRED" }))
      .mockReturnValueOnce(retry)
      .mockReturnValueOnce(more);
    renderNotes({ api: makeMockApi({ listZeee }) });
    fireEvent.click(await screen.findByRole("button", { name: "Import from Zeee" }));
    await screen.findByRole("button", { name: "Connect with AuthZ" });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("Loading…");
    finishRetry({ pages: [page], cursor: "next" });
    const button = await screen.findByRole("button", { name: "Load more" });
    // Let the dialog finish its initial focus frame before simulating keyboard navigation.
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    button.focus();
    fireEvent.click(button);
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    expect(listZeee).toHaveBeenCalledTimes(3);
    finishMore({
      pages: [page, { ...page, id: "b", linked: true }, { ...page, id: "c", title: "Third" }],
      cursor: null,
    });
    const third = await screen.findByRole("button", { name: /Third/ });
    await waitFor(() => expect(document.activeElement).toBe(third));
  });

  it("preserves the page and retry focus after a transient error, then moves focus on reauthorization", async () => {
    const listZeee = vi
      .fn<ChannelNotesApi["listZeee"]>()
      .mockResolvedValueOnce({
        pages: [{ id: "first", title: "First", author: "A", linked: false }],
        cursor: "next",
      })
      .mockRejectedValueOnce(new ApiError(502, "offline"))
      .mockRejectedValueOnce(new ApiError(403, "expired", { code: "ZEEE_ACCOUNT_REQUIRED" }));
    renderNotes({ api: makeMockApi({ listZeee }) });
    fireEvent.click(await screen.findByRole("button", { name: "Import from Zeee" }));
    const page = await screen.findByRole("button", { name: /First/ });
    fireEvent.click(page);
    const more = screen.getByRole("button", { name: "Load more" });
    more.focus();
    fireEvent.click(more);
    await screen.findByText(/Could not connect to Zeee/);
    expect(document.activeElement).toBe(more);
    expect(page.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(more);
    const connect = await screen.findByRole("button", { name: "Connect with AuthZ" });
    await waitFor(() => expect(document.activeElement).toBe(connect));
    expect(screen.queryByRole("button", { name: /First/ })).toBeNull();
  });

  it("announces an empty Zeee search without moving focus", async () => {
    renderNotes({ api: makeMockApi({ listZeee: async () => ({ pages: [], cursor: null }) }) });
    fireEvent.click(await screen.findByRole("button", { name: "Import from Zeee" }));
    expect((await screen.findByText("No pages found.")).getAttribute("role")).toBe("status");
  });

  it("allows removing a saved grant even when Zeee rejects the account", async () => {
    const listZeee = vi
      .fn()
      .mockRejectedValue(
        new ApiError(403, "missing", { code: "ZEEE_ACCOUNT_REQUIRED", connected: true }),
      );
    const disconnectZeee = vi.fn().mockResolvedValue({ revocation_confirmed: true });
    renderNotes({ channelName: "a".repeat(100), api: makeMockApi({ listZeee, disconnectZeee }) });
    fireEvent.click(await screen.findByRole("button", { name: "Import from Zeee" }));
    await screen.findByRole("button", { name: "Connect with AuthZ" });
    const popup = screen.getByRole("dialog");
    expect(popup.scrollWidth).toBeLessThanOrEqual(popup.clientWidth);
    expect(screen.getByText(/Sign in to Zeee/).getAttribute("role")).toBe("status");
    fireEvent.click(screen.getByRole("button", { name: "Disconnect account" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect account" }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Disconnect account" })).toBeNull(),
    );
    expect(disconnectZeee).toHaveBeenCalledTimes(1);
  });

  it("marks a page linked when another member starts the sync first", async () => {
    const linkZeee = vi
      .fn()
      .mockRejectedValue(new ApiError(409, "duplicate", { code: "ZEEE_ALREADY_LINKED" }));
    renderNotes({ api: makeMockApi({ linkZeee }) });
    fireEvent.click(await screen.findByRole("button", { name: "Import from Zeee" }));
    const page = await screen.findByRole("button", { name: /リリース手順/ });
    fireEvent.click(page);
    fireEvent.click(screen.getByRole("button", { name: "Start sync" }));
    await screen.findByText("This page is already synced to this channel.");
    expect((page as HTMLButtonElement).disabled).toBe(true);
    expect(page.getAttribute("aria-pressed")).toBe("false");
    expect((screen.getByRole("button", { name: "Start sync" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("removes a Zeee page that disappeared before sync started", async () => {
    const linkZeee = vi.fn().mockRejectedValue(new ApiError(404, "missing"));
    renderNotes({ api: makeMockApi({ linkZeee }) });
    fireEvent.click(await screen.findByRole("button", { name: "Import from Zeee" }));
    fireEvent.click(await screen.findByRole("button", { name: /リリース手順/ }));
    fireEvent.click(screen.getByRole("button", { name: "Start sync" }));
    await screen.findByText("The selected Zeee page is no longer available.");
    expect(screen.queryByRole("button", { name: /リリース手順/ })).toBeNull();
    expect((screen.getByRole("button", { name: "Start sync" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("clears a hidden selection when the Zeee catalogue is replaced", async () => {
    const listZeee = vi
      .fn<ChannelNotesApi["listZeee"]>()
      .mockResolvedValueOnce({
        pages: [{ id: "a", title: "First", author: "Bob", linked: false }],
        cursor: null,
      })
      .mockResolvedValue({ pages: [], cursor: null });
    const { i18n } = renderNotes({ api: makeMockApi({ listZeee }) });
    fireEvent.click(await screen.findByRole("button", { name: "Import from Zeee" }));
    fireEvent.click(await screen.findByRole("button", { name: /First/ }));
    await act(async () => {
      await i18n.changeLanguage("ja");
    });
    await screen.findByText("ページが見つかりません。");
    expect((screen.getByRole("button", { name: "同期を開始" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("keeps the picker open when Zeee fails before note creation", async () => {
    const linkZeee = vi
      .fn()
      .mockRejectedValue(new ApiError(502, "upstream", { code: "ZEEE_READ_FAILED" }));
    renderNotes({ api: makeMockApi({ linkZeee }) });
    fireEvent.click(await screen.findByRole("button", { name: "Import from Zeee" }));
    fireEvent.click(await screen.findByRole("button", { name: /リリース手順/ }));
    fireEvent.click(screen.getByRole("button", { name: "Start sync" }));
    await screen.findByText(/Could not connect to Zeee/);
    expect((screen.getByRole("button", { name: "Start sync" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it.each([502, 503])("requires list confirmation after an ambiguous Zeee %i", async (status) => {
    const linkZeee = vi.fn().mockRejectedValue(new ApiError(status, "upstream"));
    renderNotes({ api: makeMockApi({ linkZeee }) });
    fireEvent.click(await screen.findByRole("button", { name: "Import from Zeee" }));
    fireEvent.click(await screen.findByRole("button", { name: /リリース手順/ }));
    fireEvent.click(screen.getByRole("button", { name: "Start sync" }));
    await screen.findByRole("button", { name: /Confirm list/i });
    expect(
      (screen.getByRole("button", { name: "Import from Zeee" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("does not restore an old catalogue after disconnecting during a locale change", async () => {
    const catalogue = {
      pages: [{ id: "a", title: "Old catalogue", author: "A", linked: false }],
      cursor: null,
    };
    let finishList!: (value: typeof catalogue) => void;
    let finishDisconnect!: (value: { revocation_confirmed: boolean }) => void;
    const pendingList = new Promise<typeof catalogue>((resolve) => {
      finishList = resolve;
    });
    const disconnectZeee = vi.fn(
      () =>
        new Promise<{ revocation_confirmed: boolean }>((resolve) => {
          finishDisconnect = resolve;
        }),
    );
    const listZeee = vi
      .fn<ChannelNotesApi["listZeee"]>()
      .mockResolvedValueOnce(catalogue)
      .mockReturnValue(pendingList);
    const { i18n } = renderNotes({ api: makeMockApi({ listZeee, disconnectZeee }) });
    fireEvent.click(await screen.findByRole("button", { name: "Import from Zeee" }));
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect account" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect account" }));
    await act(async () => {
      await i18n.changeLanguage("ja");
    });
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
    finishDisconnect({ revocation_confirmed: true });
    await screen.findByRole("button", { name: "AuthZ で連携" });
    await act(async () => {
      finishList(catalogue);
    });
    expect(screen.queryByText("Old catalogue")).toBeNull();
    expect(listZeee).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "AuthZ で連携" })).toBeTruthy();
  });

  it("confirms account disconnection and keeps the OAuth action available after failure", async () => {
    const disconnectZeee = vi.fn().mockResolvedValue({ revocation_confirmed: false });
    let fail!: (reason: Error) => void;
    const startZeeeOAuth = vi.fn(
      () =>
        new Promise<never>((_, reject) => {
          fail = reject;
        }),
    );
    const listZeee = vi
      .fn<ChannelNotesApi["listZeee"]>()
      .mockResolvedValueOnce({ pages: [], cursor: null })
      .mockRejectedValue(new ApiError(403, "unlinked", { code: "ZEEE_ACCOUNT_REQUIRED" }));
    renderNotes({ api: makeMockApi({ disconnectZeee, startZeeeOAuth, listZeee }) });
    fireEvent.click(await screen.findByRole("button", { name: "Import from Zeee" }));
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect account" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(disconnectZeee).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect account" }));
    await screen.findByText(/could not confirm revocation/i);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(listZeee).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/could not confirm revocation/i)).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Connect with AuthZ" }));
    expect(disconnectZeee).toHaveBeenCalledTimes(1);
    await screen.findByText("Loading…");
    fail(new Error("offline"));
    await screen.findByText(/Could not connect to Zeee/);
    expect(startZeeeOAuth).toHaveBeenCalledWith("ch-1", expect.anything());
    expect(screen.getByRole("button", { name: "Connect with AuthZ" })).toBeTruthy();

    listZeee.mockResolvedValueOnce({ pages: [], cursor: null });
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await screen.findByRole("button", { name: "Disconnect account" });
    expect(screen.queryByText(/could not confirm revocation/i)).toBeNull();
  });

  it("offers account linking once, then permits another author's page but not existing links", async () => {
    const page = "00000000-0000-4000-8000-000000000001";
    let finish!: (detail: NoteDetail) => void;
    const linkZeee = vi.fn<ChannelNotesApi["linkZeee"]>(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const listZeee = vi
      .fn<ChannelNotesApi["listZeee"]>()
      .mockRejectedValueOnce(new ApiError(403, "unlinked", { code: "ZEEE_ACCOUNT_REQUIRED" }))
      .mockResolvedValueOnce({
        pages: [
          { id: page, title: "Project", author: "Bob", linked: false },
          { id: "old", title: "Existing", author: "Carol", linked: true },
        ],
        cursor: null,
      });
    const { onNavigateNote } = renderNotes({ api: makeMockApi({ linkZeee, listZeee }) });
    fireEvent.click(await screen.findByRole("button", { name: "Import from Zeee" }));
    await screen.findByRole("button", { name: "Connect with AuthZ" });
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    expect(
      ((await screen.findByRole("button", { name: /Existing/ })) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.getByText("Pages shown: 2").getAttribute("role")).toBe("status");
    fireEvent.click(screen.getByRole("button", { name: /Project.*Bob/ }));
    expect(linkZeee).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Start sync" }));
    expect(screen.getAllByRole("status").some((node) => node.textContent === "Saving…")).toBe(true);
    finish(makeDetail("linked"));
    await waitFor(() => expect(onNavigateNote).toHaveBeenCalledWith("linked", { internal: true }));
    expect(linkZeee).toHaveBeenCalledWith("ch-1", page, expect.anything());
  });

  it("explains a paused sync in a private channel and keeps unlink available", async () => {
    renderNotes({
      isPublicChannel: false,
      selectedNoteId: "n1",
      api: makeMockApi({
        getNote: async () =>
          makeDetail("n1", {
            content: "Last copy",
            zeee: { page_id: "00000000-0000-4000-8000-000000000001", failed: true },
          }),
      }),
    });
    await screen.findByText("Last copy");
    expect(screen.getByText(/Sync is paused in private channels/)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Open Zeee" })).toBeNull();
    expect(screen.getByRole("button", { name: "Stop sync" })).toBeTruthy();
  });

  it("keeps the last copy on sync errors, then unlocks local editing on confirmed unlink", async () => {
    desktopSession.mockReturnValue(true);
    const linked = makeDetail("n1", {
      version: 4,
      content: "Last copy",
      zeee: {
        page_id: "00000000-0000-4000-8000-000000000001",
        failed: true,
      },
    });
    const unlinkZeee = vi
      .fn<ChannelNotesApi["unlinkZeee"]>()
      .mockResolvedValue(makeDetail("n1", { version: 5, content: "Last copy" }));
    renderNotes({
      selectedNoteId: "n1",
      api: makeMockApi({ getNote: async () => linked, unlinkZeee }),
    });
    expect((await screen.findByText(/Sync failed/)).getAttribute("role")).toBe("status");
    expect(screen.getByText("Last copy")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Stop sync" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(unlinkZeee).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Stop sync" }));
    await screen.findByRole("button", { name: "Edit" });
    expect(unlinkZeee).toHaveBeenCalledWith("ch-1", "n1", 4);
    expect(screen.queryByText(/Sync failed/)).toBeNull();
    expect(screen.getByText("Last copy")).toBeTruthy();
  });

  it("ignores a late unlink response after deletion has been confirmed", async () => {
    const linked = makeDetail("n1", {
      zeee: { page_id: "00000000-0000-4000-8000-000000000001", failed: false },
    });
    let resolve!: (note: NoteDetail) => void;
    const response = new Promise<NoteDetail>((done) => {
      resolve = done;
    });
    const unlinkZeee = vi.fn(() => response);
    const api = makeMockApi({ getNote: async () => linked, unlinkZeee });
    const view = renderNotes({ selectedNoteId: "n1", api });
    fireEvent.click(await screen.findByRole("button", { name: "Stop sync" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Stop sync" }));
    expect(unlinkZeee).toHaveBeenCalledOnce();
    view.unmount();
    const store = acquireNotesStore(
      {
        apiBaseUrl: "https://zoo.example",
        authSessionGeneration: getAuthSessionGeneration(),
        userId: "user-1",
        channelId: "ch-1",
      },
      api,
    );
    expect(store.activeDetails.has("n1")).toBe(true);
    store.applyDeletedNote("n1");
    await act(async () => {
      resolve(makeDetail("n1", { version: 2 }));
      await response;
    });
    expect(store.activeDetails.has("n1")).toBe(false);
    expect(store.activeSummaries.has("n1")).toBe(false);
  });

  it("refreshes a visible linked note, coalesces slow reads and stops polling after unlink", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      let resolve!: (note: NoteDetail) => void;
      const delayed = new Promise<NoteDetail>((done) => {
        resolve = done;
      });
      const getNote = vi
        .fn<ChannelNotesApi["getNote"]>()
        .mockResolvedValueOnce(
          makeDetail("n1", {
            zeee: {
              page_id: "00000000-0000-4000-8000-000000000001",
              failed: false,
            },
          }),
        )
        .mockReturnValueOnce(delayed);
      const view = renderNotes({ api: makeMockApi({ getNote }), selectedNoteId: "n1" });
      await screen.findByText(/Syncing from Zeee/);
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(getNote).toHaveBeenCalledTimes(1);
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(120_000);
      });
      expect(getNote).toHaveBeenCalledTimes(2);
      await act(async () => {
        resolve(makeDetail("n1", { version: 2, content: "Updated copy" }));
      });
      await screen.findByText("Updated copy");
      await screen.findByRole("button", { name: "Edit" });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(getNote).toHaveBeenCalledTimes(2);
      view.unmount();
    } finally {
      Reflect.deleteProperty(document, "visibilityState");
      vi.useRealTimers();
    }
  });

  it("handles 409 edit conflict by fetching latest version and allowing overwrite with latest version", async () => {
    const getNote = vi
      .fn<ChannelNotesApi["getNote"]>()
      .mockResolvedValueOnce(
        makeDetail("n1", { title: "Deploy Runbook", content: "v1", version: 1 }),
      )
      .mockResolvedValueOnce(
        makeDetail("n1", { title: "Server Title", content: "server v2", version: 2 }),
      );
    const updateNote = vi
      .fn<ChannelNotesApi["updateNote"]>()
      .mockRejectedValueOnce(new ApiError(409, "Note has changed"))
      .mockResolvedValueOnce(
        makeDetail("n1", { title: "Deploy Runbook", content: "my v2", version: 3 }),
      );

    renderNotes({ selectedNoteId: "n1", api: makeMockApi({ getNote, updateNote }) });

    await waitFor(() => expect(screen.getByText("v1")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Edit/i }));
    fireEvent.change(screen.getByLabelText(/Content/i), { target: { value: "my v2" } });
    fireEvent.click(screen.getByRole("button", { name: /Save/i }));

    // Conflict panel appears with latest server content
    await waitFor(() => expect(screen.getByText("server v2")).toBeTruthy());

    // Overwrite uses latest version (2)
    fireEvent.click(screen.getByRole("button", { name: /Overwrite/i }));
    await waitFor(() =>
      expect(updateNote).toHaveBeenNthCalledWith(
        2,
        "ch-1",
        "n1",
        { title: "Deploy Runbook", content: "my v2", version: 2 },
        expect.anything(),
      ),
    );
  });

  it("pins version in delete confirmation dialog and returns to the list after deleting", async () => {
    const deleteNote = vi.fn<ChannelNotesApi["deleteNote"]>(async () => ({
      deleted: true as const,
    }));
    const api = makeMockApi({
      getNote: vi.fn(async () => makeDetail("n1", { version: 4 })),
      deleteNote,
    });

    const onNavigateNote = vi.fn();
    const view = renderNotes({ selectedNoteId: "n1", api, onNavigateNote });
    await waitFor(() => expect(screen.getByRole("button", { name: /Delete/i })).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: /Delete/i }));
    // Confirm dialog opens; click confirm button inside alertdialog
    const confirmButtons = screen.getAllByRole("button", { name: /Delete/i });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]!);

    await waitFor(() =>
      expect(deleteNote).toHaveBeenCalledWith("ch-1", "n1", { version: 4 }, expect.anything()),
    );
    await waitFor(() => expect(onNavigateNote).toHaveBeenCalledWith(undefined, { internal: true }));
    view.unmount();
  });

  it("reorders notes with keyboard/buttons and handles 409 conflict without auto-reapplying", async () => {
    const reorderNotes = vi
      .fn<ChannelNotesApi["reorderNotes"]>()
      .mockRejectedValueOnce(new ApiError(409, "Note order changed"));
    renderNotes({ api: makeMockApi({ reorderNotes }) });

    await waitFor(() => expect(screen.getByText("Deploy Runbook")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Reorder/i }));

    await waitFor(() => expect(screen.getAllByRole("button", { name: /Move up/i }).length).toBe(2));
    const moveUpButtons = screen.getAllByRole("button", { name: /Move up/i });
    fireEvent.click(moveUpButtons[1]!);

    fireEvent.click(screen.getByRole("button", { name: /Save order/i }));
    await waitFor(() =>
      expect(reorderNotes).toHaveBeenCalledWith(
        "ch-1",
        { expected_note_ids: ["n1", "n2"], note_ids: ["n2", "n1"] },
        expect.anything(),
      ),
    );
    // 409 shows reload prompt instead of auto-reapplying
    await waitFor(() => expect(screen.getByRole("button", { name: /Reload/i })).toBeTruthy());
  });

  it("disables saving and shows read-only hint when write access is lost mid-edit while preserving draft text", async () => {
    const updateNote = vi.fn<ChannelNotesApi["updateNote"]>();
    const api = makeMockApi({ updateNote });
    const i18n = createI18n("en");
    const baseProps: ChannelNotesScreenProps = {
      channelId: "ch-1",
      userId: "user-1",
      apiBaseUrl: "https://zoo.example",
      api,
      selectedNoteId: "n1",
      canRead: true,
      isMember: true,
      isArchived: false,
      onNavigateNote: vi.fn(),
    };
    const view = render(
      <I18nextProvider i18n={i18n}>
        <ChannelNotesScreen {...baseProps} />
      </I18nextProvider>,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /Edit/i })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Edit/i }));
    fireEvent.change(screen.getByLabelText(/Content/i), { target: { value: "important draft" } });

    // Channel becomes archived while editing
    view.rerender(
      <I18nextProvider i18n={i18n}>
        <ChannelNotesScreen {...baseProps} isArchived={true} />
      </I18nextProvider>,
    );

    const saveButton = screen.getByRole("button", { name: /^Save$/i }) as HTMLButtonElement;
    expect(saveButton.disabled).toBe(true);
    // Draft text stays intact so user can copy it out
    expect((screen.getByLabelText(/Content/i) as HTMLTextAreaElement).value).toBe(
      "important draft",
    );
    expect(screen.getByText(/archived/i)).toBeTruthy();
    fireEvent.click(saveButton);
    expect(updateNote).not.toHaveBeenCalled();
    view.unmount();
  });

  it("handles delete 409 by disabling stale retry and reloading latest version, and delete 404 by removing locally", async () => {
    // 1) Delete 409 reloads latest detail so re-opening delete uses new version
    const getNote409 = vi
      .fn<ChannelNotesApi["getNote"]>()
      .mockResolvedValueOnce(makeDetail("n1", { title: "Runbook v1", version: 1 }))
      .mockResolvedValueOnce(makeDetail("n1", { title: "Runbook v2", version: 2 }));
    const deleteNote409 = vi
      .fn<ChannelNotesApi["deleteNote"]>()
      .mockRejectedValueOnce(new ApiError(409, "Note changed"))
      .mockResolvedValueOnce({ deleted: true as const });

    const view409 = renderNotes({
      selectedNoteId: "n1",
      api: makeMockApi({ getNote: getNote409, deleteNote: deleteNote409 }),
    });
    await waitFor(() => expect(screen.getByText("Runbook v1")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Delete/i }));
    const confirmBtns = screen.getAllByRole("button", { name: /Delete/i });
    fireEvent.click(confirmBtns[confirmBtns.length - 1]!);

    await waitFor(() => expect(getNote409).toHaveBeenCalledTimes(2));
    // Stale confirm button is disabled on conflict
    const dialogConfirm = screen
      .getAllByRole("button", { name: /Delete/i })
      .at(-1) as HTMLButtonElement;
    expect(dialogConfirm.disabled).toBe(true);

    // Close dialog, verify latest title loaded, and re-open delete to send version 2
    fireEvent.click(screen.getByRole("button", { name: /Cancel/i }));
    await waitFor(() => expect(screen.getByText("Runbook v2")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Delete/i }));
    const confirmBtns2 = screen.getAllByRole("button", { name: /Delete/i });
    fireEvent.click(confirmBtns2[confirmBtns2.length - 1]!);
    await waitFor(() =>
      expect(deleteNote409).toHaveBeenNthCalledWith(
        2,
        "ch-1",
        "n1",
        { version: 2 },
        expect.anything(),
      ),
    );
    view409.unmount();

    resetAllNotesStores();

    // 2) Delete 404 removes note locally and navigates back to list
    const onNavigateNote404 = vi.fn();
    const view404 = renderNotes({
      selectedNoteId: "n1",
      onNavigateNote: onNavigateNote404,
      api: makeMockApi({
        deleteNote: vi.fn(async () => {
          throw new ApiError(404, "Not found");
        }),
      }),
    });
    await waitFor(() => expect(screen.getByRole("button", { name: /Delete/i })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Delete/i }));
    const delBtns404 = screen.getAllByRole("button", { name: /Delete/i });
    fireEvent.click(delBtns404[delBtns404.length - 1]!);
    await waitFor(() =>
      expect(onNavigateNote404).toHaveBeenCalledWith(undefined, { internal: true }),
    );
    view404.unmount();
  });

  it("shows access revoked message with back-to-list button on detail 403 instead of infinite skeleton", async () => {
    const onNavigateNote = vi.fn();
    const viewActive = renderNotes({
      selectedNoteId: "n1",
      onNavigateNote,
      api: makeMockApi({
        getNote: vi.fn(async () => {
          throw new ApiError(403, "Forbidden");
        }),
      }),
    });

    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    expect(screen.getByText(/access to these notes was revoked/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Back to notes/i }));
    expect(onNavigateNote).toHaveBeenCalledWith(undefined, { internal: true });
    viewActive.unmount();
  });

  it("blocks re-opening delete with stale version while 409 reload is pending or failed, and allows retrying reload", async () => {
    let rejectReload!: (reason?: unknown) => void;
    const reloadPromise = new Promise<NoteDetail>((_res, rej) => {
      rejectReload = rej;
    });
    const getNote = vi
      .fn<ChannelNotesApi["getNote"]>()
      .mockResolvedValueOnce(makeDetail("n1", { title: "Runbook v1", version: 1 }))
      .mockReturnValueOnce(reloadPromise)
      .mockRejectedValueOnce(new ApiError(500, "Still failing"))
      .mockResolvedValueOnce(makeDetail("n1", { title: "Runbook v2", version: 2 }));
    const deleteNote = vi
      .fn<ChannelNotesApi["deleteNote"]>()
      .mockRejectedValueOnce(new ApiError(409, "Conflict"));

    renderNotes({ selectedNoteId: "n1", api: makeMockApi({ getNote, deleteNote }) });
    await waitFor(() => expect(screen.getByText("Runbook v1")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: /Delete/i }));
    fireEvent.click(screen.getAllByRole("button", { name: /Delete/i }).at(-1)!);
    await waitFor(() => expect(getNote).toHaveBeenCalledTimes(2));

    // If reload fails while dialog is open, Retry is available directly in the dialog
    rejectReload(new ApiError(500, "Server error"));
    await waitFor(() => expect(screen.getByRole("button", { name: /Retry/i })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Retry/i }));
    await waitFor(() => expect(getNote).toHaveBeenCalledTimes(3));

    // Close dialog while reload failed: detail Delete button stays disabled and Retry is shown
    fireEvent.click(screen.getByRole("button", { name: /Cancel/i }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Retry/i })).toBeTruthy());
    expect((screen.getByRole("button", { name: /Delete/i }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    // Retry from detail succeeds with v2 -> Delete becomes enabled again
    fireEvent.click(screen.getByRole("button", { name: /Retry/i }));
    await waitFor(() => expect(screen.getByText("Runbook v2")).toBeTruthy());
    expect((screen.getByRole("button", { name: /Delete/i }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it("disables delete confirm button when write access is lost while delete is submitting", async () => {
    let rejectDelete!: (reason?: unknown) => void;
    const deletePromise = new Promise<{ deleted: true }>((_res, rej) => {
      rejectDelete = rej;
    });
    const deleteNote = vi.fn<ChannelNotesApi["deleteNote"]>(() => deletePromise);
    const api = makeMockApi({ deleteNote });
    const i18n = createI18n("en");
    const baseProps: ChannelNotesScreenProps = {
      channelId: "ch-1",
      userId: "user-1",
      apiBaseUrl: "https://zoo.example",
      api,
      selectedNoteId: "n1",
      canRead: true,
      isMember: true,
      isArchived: false,
      onNavigateNote: vi.fn(),
    };
    const view = render(
      <I18nextProvider i18n={i18n}>
        <ChannelNotesScreen {...baseProps} />
      </I18nextProvider>,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /Delete/i })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Delete/i }));
    fireEvent.click(screen.getAllByRole("button", { name: /Delete/i }).at(-1)!);

    // Channel becomes archived while delete is in flight
    view.rerender(
      <I18nextProvider i18n={i18n}>
        <ChannelNotesScreen {...baseProps} isArchived={true} />
      </I18nextProvider>,
    );

    rejectDelete(new ApiError(403, "Forbidden"));
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());

    // Dialog remains open with read-only error and confirm button disabled
    // 読み取り専用の通知が先に出るため、削除の失敗が反映されて「Working…」が戻るまで待つ。
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: /Delete/i }).length).toBeGreaterThan(0),
    );
    const dialogConfirm = screen
      .getAllByRole("button", { name: /Delete/i })
      .at(-1) as HTMLButtonElement;
    expect(dialogConfirm.disabled).toBe(true);
    view.unmount();
  });

  it("preserves reorder panel with read-only notice and shows access-loss notice in conflict panel when write access drops", async () => {
    const i18n = createI18n("en");
    const api = makeMockApi();
    const baseProps: ChannelNotesScreenProps = {
      channelId: "ch-1",
      userId: "user-1",
      apiBaseUrl: "https://zoo.example",
      api,
      selectedNoteId: undefined,
      canRead: true,
      isMember: true,
      isArchived: false,
      onNavigateNote: vi.fn(),
    };
    const view = render(
      <I18nextProvider i18n={i18n}>
        <ChannelNotesScreen {...baseProps} />
      </I18nextProvider>,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /Reorder/i })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Reorder/i }));
    await waitFor(() => expect(screen.getAllByRole("button", { name: /Move up/i }).length).toBe(2));
    fireEvent.click(screen.getAllByRole("button", { name: /Move up/i })[1]!);

    // Channel becomes archived during reorder -> panel stays visible with read-only alert and disabled write controls
    view.rerender(
      <I18nextProvider i18n={i18n}>
        <ChannelNotesScreen {...baseProps} isArchived={true} />
      </I18nextProvider>,
    );

    expect(screen.getByText(/Reorder notes/i)).toBeTruthy();
    expect(screen.getByText(/archived/i)).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: /Save order/i }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect((screen.getByRole("button", { name: /Cancel/i }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    view.unmount();

    resetAllNotesStores();

    // Conflict panel write access loss -> shows read-only hint and permissions-changed message (NOT fetch error)
    const getNoteConflict = vi
      .fn<ChannelNotesApi["getNote"]>()
      .mockResolvedValueOnce(makeDetail("n1", { title: "Runbook", content: "v1", version: 1 }))
      .mockResolvedValueOnce(
        makeDetail("n1", { title: "Runbook", content: "server v2", version: 2 }),
      );
    const updateNoteConflict = vi
      .fn<ChannelNotesApi["updateNote"]>()
      .mockRejectedValueOnce(new ApiError(409, "Conflict"));
    const conflictProps: ChannelNotesScreenProps = {
      ...baseProps,
      selectedNoteId: "n1",
      api: makeMockApi({ getNote: getNoteConflict, updateNote: updateNoteConflict }),
    };
    const viewConflict = render(
      <I18nextProvider i18n={i18n}>
        <ChannelNotesScreen {...conflictProps} />
      </I18nextProvider>,
    );

    await waitFor(() => expect(screen.getByText("v1")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Edit/i }));
    fireEvent.change(screen.getByLabelText(/Content/i), { target: { value: "my edit" } });
    fireEvent.click(screen.getByRole("button", { name: /Save/i }));
    await waitFor(() => expect(screen.getByText("server v2")).toBeTruthy());

    viewConflict.rerender(
      <I18nextProvider i18n={i18n}>
        <ChannelNotesScreen {...conflictProps} isArchived={true} />
      </I18nextProvider>,
    );

    expect(screen.getByText(/archived/i)).toBeTruthy();
    expect(screen.queryByText(/Could not load the latest version/i)).toBeNull();
    expect(screen.getByText(/Permissions changed/i)).toBeTruthy();
    viewConflict.unmount();
  });

  it("keeps open delete confirmation dialog visible with disabled confirm button when write access is lost", async () => {
    const i18n = createI18n("en");
    const api = makeMockApi();
    const baseProps: ChannelNotesScreenProps = {
      channelId: "ch-1",
      userId: "user-1",
      apiBaseUrl: "https://zoo.example",
      api,
      selectedNoteId: "n1",
      canRead: true,
      isMember: true,
      isArchived: false,
      onNavigateNote: vi.fn(),
    };
    const view = render(
      <I18nextProvider i18n={i18n}>
        <ChannelNotesScreen {...baseProps} />
      </I18nextProvider>,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /Delete/i })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Delete/i }));
    await waitFor(() => expect(screen.getByText(/Delete note\?/i)).toBeTruthy());

    // Lose membership while confirmation dialog is open (not submitting)
    view.rerender(
      <I18nextProvider i18n={i18n}>
        <ChannelNotesScreen {...baseProps} isMember={false} />
      </I18nextProvider>,
    );

    expect(screen.getByText(/Delete note\?/i)).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toMatch(/Only channel members can edit notes/i);
    const confirmBtn = screen
      .getAllByRole("button", { name: /Delete/i })
      .at(-1) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);
    view.unmount();
  });

  it("renders forbidden message on reorder 403 and reorder-specific unsaved navigation prompt", async () => {
    const reorderNotes = vi
      .fn<ChannelNotesApi["reorderNotes"]>()
      .mockRejectedValueOnce(new ApiError(403, "Forbidden"));
    const api = makeMockApi({ reorderNotes });
    const i18n = createI18n("en");
    const baseProps: ChannelNotesScreenProps = {
      channelId: "ch-1",
      userId: "user-1",
      apiBaseUrl: "https://zoo.example",
      api,
      selectedNoteId: undefined,
      canRead: true,
      isMember: true,
      isArchived: false,
      onNavigateNote: vi.fn(),
    };
    const view = render(
      <I18nextProvider i18n={i18n}>
        <ChannelNotesScreen {...baseProps} />
      </I18nextProvider>,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /Reorder/i })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Reorder/i }));
    await waitFor(() => expect(screen.getAllByRole("button", { name: /Move up/i }).length).toBe(2));
    fireEvent.click(screen.getAllByRole("button", { name: /Move up/i })[1]!);
    fireEvent.click(screen.getByRole("button", { name: /Save order/i }));

    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toMatch(/do not have permission/i),
    );
    expect(screen.getByRole("alert").textContent).not.toMatch(/try again/i);

    navGuardMock.showConfirmDialog = true;
    view.rerender(
      <I18nextProvider i18n={i18n}>
        <ChannelNotesScreen {...baseProps} />
      </I18nextProvider>,
    );
    expect(screen.getByText(/Your changes to the note order have not been saved/i)).toBeTruthy();
    view.unmount();
  });

  it("reports matching or missing note after Confirm list scan on create unknown outcome", async () => {
    // Case A: matching title exists in the full list -> offers Open existing note
    const onNavigateNote = vi.fn();
    const listNotesMatch = vi
      .fn<ChannelNotesApi["listNotes"]>()
      .mockResolvedValueOnce([makeSummary("n1", 0, { title: "Deploy Runbook" })])
      .mockResolvedValueOnce([
        makeSummary("n1", 0, { title: "Deploy Runbook" }),
        makeSummary("n-created", 1, { title: "Incident Notes" }),
      ]);
    const createNoteFail = vi
      .fn<ChannelNotesApi["createNote"]>()
      .mockRejectedValueOnce(new ApiError(500, "Gateway timeout"));

    const viewMatch = renderNotes({
      onNavigateNote,
      api: makeMockApi({ listNotes: listNotesMatch, createNote: createNoteFail }),
    });
    await waitFor(() => expect(screen.getByRole("button", { name: /New note/i })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /New note/i }));
    fireEvent.change(screen.getByLabelText(/Title/i), { target: { value: "Incident Notes" } });
    fireEvent.click(screen.getByRole("button", { name: /Save/i }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Confirm list/i })).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: /Confirm list/i }));
    await waitFor(() =>
      expect(screen.getByText(/A note with the same title already exists/i)).toBeTruthy(),
    );
    fireEvent.click(screen.getByRole("button", { name: /Open existing note/i }));
    await waitFor(() =>
      expect(onNavigateNote).toHaveBeenCalledWith("n-created", { internal: true }),
    );
    viewMatch.unmount();

    resetAllNotesStores();
    resetAllNotesCreateGuards();

    // Case B: no matching title found -> shows no-match confirmation and allows saving again
    const listNotesNoMatch = vi
      .fn<ChannelNotesApi["listNotes"]>()
      .mockResolvedValueOnce([makeSummary("n1", 0, { title: "Deploy Runbook" })])
      .mockResolvedValueOnce([makeSummary("n1", 0, { title: "Deploy Runbook" })]);
    const createNoteNoMatch = vi
      .fn<ChannelNotesApi["createNote"]>()
      .mockRejectedValueOnce(new ApiError(500, "Gateway timeout"));

    const viewNoMatch = renderNotes({
      api: makeMockApi({ listNotes: listNotesNoMatch, createNote: createNoteNoMatch }),
    });
    await waitFor(() => expect(screen.getByRole("button", { name: /New note/i })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /New note/i }));
    fireEvent.change(screen.getByLabelText(/Title/i), { target: { value: "Brand New Title" } });
    fireEvent.click(screen.getByRole("button", { name: /Save/i }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Confirm list/i })).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: /Confirm list/i }));
    await waitFor(() =>
      expect(screen.getByText(/No note with this title was found/i)).toBeTruthy(),
    );
    expect((screen.getByRole("button", { name: /Save/i }) as HTMLButtonElement).disabled).toBe(
      false,
    );
    viewNoMatch.unmount();
  });

  it("keeps the active notes list mounted during a background visibility refresh", async () => {
    let resolveBg!: (value: NoteSummary[]) => void;
    const bgRefresh = new Promise<NoteSummary[]>((resolve) => {
      resolveBg = resolve;
    });
    const listNotes = vi
      .fn<ChannelNotesApi["listNotes"]>()
      .mockResolvedValueOnce([
        makeSummary("n1", 0, { title: "Deploy Runbook" }),
        makeSummary("n2", 1, { title: "On-call Checklist" }),
      ])
      .mockReturnValueOnce(bgRefresh);

    renderNotes({ api: makeMockApi({ listNotes }) });
    await waitFor(() => expect(screen.getByText("Deploy Runbook")).toBeTruthy());
    const listBefore = screen.getByRole("list");

    // Trigger visibility refresh while list is already loaded
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    await waitFor(() => expect(listNotes).toHaveBeenCalledTimes(2));

    // List DOM node must stay mounted (not replaced by skeleton) while background refresh is in flight
    expect(screen.getByRole("list")).toBe(listBefore);
    expect(screen.getByText("Deploy Runbook")).toBeTruthy();

    resolveBg([
      makeSummary("n1", 0, { title: "Deploy Runbook" }),
      makeSummary("n2", 1, { title: "On-call Checklist" }),
    ]);
    await waitFor(() => expect(screen.getByText("On-call Checklist")).toBeTruthy());
  });

  it("preserves unsaved edit draft during membership sync without false forbidden error and keeps draft copyable on access loss", async () => {
    const i18n = createI18n("en");
    const api = makeMockApi({
      getNote: vi
        .fn<ChannelNotesApi["getNote"]>()
        .mockResolvedValue(makeDetail("n1", { title: "Plan", content: "Original", version: 1 })),
    });
    const baseProps = {
      channelId: "ch-1",
      userId: "u-1",
      apiBaseUrl: "https://zoo.example",
      api,
      selectedNoteId: "n1",
      canRead: true,
      isMember: true,
      isMembershipSyncing: false,
      isArchived: false,
      onNavigateNote: vi.fn(),
    };
    const view = render(
      <I18nextProvider i18n={i18n}>
        <ChannelNotesScreen {...baseProps} />
      </I18nextProvider>,
    );
    await waitFor(() => expect(screen.getByRole("button", { name: /Edit/i })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Edit/i }));
    fireEvent.change(screen.getByLabelText(/Content/i), {
      target: { value: "Critical unsaved draft" },
    });

    // Transient membership sync blip (private channel): editor stays open, no false forbidden error
    view.rerender(
      <I18nextProvider i18n={i18n}>
        <ChannelNotesScreen
          {...baseProps}
          canRead={false}
          isMember={false}
          isMembershipSyncing={true}
        />
      </I18nextProvider>,
    );
    expect((screen.getByLabelText(/Content/i) as HTMLTextAreaElement).value).toBe(
      "Critical unsaved draft",
    );
    expect(screen.queryByText(/You do not have permission/i)).toBeNull();
    expect((screen.getByRole("button", { name: /Save/i }) as HTMLButtonElement).disabled).toBe(
      true,
    );

    // Settled access loss: editor still stays open so user can copy draft, showing noAccess alert
    view.rerender(
      <I18nextProvider i18n={i18n}>
        <ChannelNotesScreen
          {...baseProps}
          canRead={false}
          isMember={false}
          isMembershipSyncing={false}
        />
      </I18nextProvider>,
    );
    expect((screen.getByLabelText(/Content/i) as HTMLTextAreaElement).value).toBe(
      "Critical unsaved draft",
    );
    expect(screen.getByRole("alert").textContent).toMatch(/do not have access/i);
    expect((screen.getByRole("button", { name: /Save/i }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("serializes Confirm list clicks and does not unlock guard when the scan is aborted", async () => {
    let resolveScan!: (notes: NoteSummary[]) => void;
    const scanPromise = new Promise<NoteSummary[]>((resolve) => {
      resolveScan = resolve;
    });
    const listNotes = vi
      .fn<ChannelNotesApi["listNotes"]>()
      .mockResolvedValueOnce([makeSummary("n1", 0, { title: "Existing" })])
      .mockReturnValueOnce(scanPromise);
    const createNote = vi
      .fn<ChannelNotesApi["createNote"]>()
      .mockRejectedValueOnce(new ApiError(500, "Timeout"));

    renderNotes({ api: makeMockApi({ listNotes, createNote }) });
    await waitFor(() => expect(screen.getByRole("button", { name: /New note/i })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /New note/i }));
    fireEvent.change(screen.getByLabelText(/Title/i), { target: { value: "Maybe Created" } });
    fireEvent.click(screen.getByRole("button", { name: /Save/i }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Confirm list/i })).toBeTruthy());

    const confirmBtn = screen.getByRole("button", { name: /Confirm list/i }) as HTMLButtonElement;
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(confirmBtn.disabled).toBe(true));
    fireEvent.click(confirmBtn);
    // Only 1 scan request issued (initial refresh = 1, confirm scan = 2)
    expect(listNotes).toHaveBeenCalledTimes(2);

    // Abort the in-flight scan by rejecting with AbortError while activeStatus remains "ready"
    resolveScan(Promise.reject(new DOMException("aborted", "AbortError")) as never);
    await waitFor(() => expect(confirmBtn.disabled).toBe(false));
    // Guard remains blocked and must NOT falsely say "No note with this title was found."
    expect(screen.queryByText(/No note with this title was found/i)).toBeNull();
    expect(screen.getByRole("button", { name: /Confirm list/i })).toBeTruthy();
    expect((screen.getByRole("button", { name: /Save/i }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("moves focus to Back to notes on detail open and restores focus to the originating note on close", async () => {
    const i18n = createI18n("en");
    const listNotes = vi
      .fn<ChannelNotesApi["listNotes"]>()
      .mockResolvedValue([
        makeSummary("n1", 0, { title: "Deploy Runbook" }),
        makeSummary("n2", 1, { title: "On-call Checklist" }),
      ]);
    const getNote = vi.fn<ChannelNotesApi["getNote"]>().mockImplementation(async (_ch, noteId) =>
      makeDetail(noteId, {
        title: noteId === "n1" ? "Deploy Runbook" : "On-call Checklist",
        content: "Body",
      }),
    );
    const api = makeMockApi({ listNotes, getNote });
    const baseProps: ChannelNotesScreenProps = {
      channelId: "ch-1",
      userId: "user-1",
      apiBaseUrl: "https://zoo.example",
      api,
      selectedNoteId: undefined,
      canRead: true,
      isMember: true,
      isArchived: false,
      onNavigateNote: vi.fn(),
    };

    const view = render(
      <I18nextProvider i18n={i18n}>
        <ChannelNotesScreen {...baseProps} />
      </I18nextProvider>,
    );

    const secondNoteButton = await screen.findByRole("button", { name: /On-call Checklist/i });
    secondNoteButton.focus();
    expect(document.activeElement).toBe(secondNoteButton);

    // Open detail view -> focus moves into detail header's Back to notes button (not lost to body)
    view.rerender(
      <I18nextProvider i18n={i18n}>
        <ChannelNotesScreen {...baseProps} selectedNoteId="n2" />
      </I18nextProvider>,
    );
    await waitFor(() => {
      const backBtn = screen.getByRole("button", { name: /Back to notes/i });
      expect(document.activeElement).toBe(backBtn);
    });

    // Return to list -> focus returns to the originating note item button
    view.rerender(
      <I18nextProvider i18n={i18n}>
        <ChannelNotesScreen {...baseProps} selectedNoteId={undefined} />
      </I18nextProvider>,
    );
    await waitFor(() => {
      const restoredBtn = screen.getByRole("button", { name: /On-call Checklist/i });
      expect(document.activeElement).toBe(restoredBtn);
    });

    view.unmount();
  });

  it("aborts in-flight reorder full-page scan on cancel so a subsequent failure does not overwrite the active list", async () => {
    const i18n = createI18n("en");
    let prepareSignal: AbortSignal | undefined;
    let rejectPrepare!: (error: unknown) => void;
    let listCalls = 0;
    const listNotes = vi.fn(async (_ch: string, opts?: { signal?: AbortSignal }) => {
      listCalls += 1;
      if (listCalls === 1) {
        return [
          makeSummary("n1", 0, { title: "Deploy Runbook" }),
          makeSummary("n2", 1, { title: "On-call Checklist" }),
        ];
      }
      prepareSignal = opts?.signal;
      return await new Promise<NoteSummary[]>((_resolve, reject) => {
        rejectPrepare = reject;
      });
    });

    const view = render(
      <I18nextProvider i18n={i18n}>
        <ChannelNotesScreen
          channelId="ch-reorder-cancel-abort"
          userId="user-1"
          apiBaseUrl="https://zoo.example"
          api={makeMockApi({ listNotes })}
          selectedNoteId={undefined}
          canRead={true}
          isMember={true}
          isArchived={false}
          onNavigateNote={vi.fn()}
        />
      </I18nextProvider>,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /Reorder/i })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Reorder/i }));

    await waitFor(() => expect(listCalls).toBe(2));
    expect(prepareSignal).toBeDefined();
    expect(prepareSignal?.aborted).toBe(false);

    // Cancel during preparing -> signal must abort immediately
    fireEvent.click(screen.getByRole("button", { name: /^Cancel$/i }));
    expect(prepareSignal?.aborted).toBe(true);

    // Even if the in-flight request later rejects with a 500 error, active list stays intact
    await act(async () => {
      rejectPrepare(new ApiError(500, "Late scan failure"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: /Deploy Runbook/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /On-call Checklist/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Retry/i })).toBeNull();

    view.unmount();
  });

  it("matches unknown-outcome create confirmation against the submitted title even if the draft title changes", async () => {
    const i18n = createI18n("en");
    let confirmScanDeferred!: (notes: NoteSummary[]) => void;
    let listCalls = 0;
    const listNotes = vi.fn<ChannelNotesApi["listNotes"]>(async () => {
      listCalls += 1;
      if (listCalls === 1) return [makeSummary("n1", 0, { title: "Deploy Runbook" })];
      return await new Promise<NoteSummary[]>((resolve) => {
        confirmScanDeferred = resolve;
      });
    });
    const createNote = vi.fn<ChannelNotesApi["createNote"]>(async () => {
      throw new Error("network timeout");
    });

    const onNavigateNote = vi.fn();
    const view = render(
      <I18nextProvider i18n={i18n}>
        <ChannelNotesScreen
          channelId="ch-create-submitted-title"
          userId="user-1"
          apiBaseUrl="https://zoo.example"
          api={makeMockApi({ listNotes, createNote })}
          selectedNoteId={undefined}
          canRead={true}
          isMember={true}
          isArchived={false}
          onNavigateNote={onNavigateNote}
        />
      </I18nextProvider>,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /New note/i })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /New note/i }));
    fireEvent.change(screen.getByLabelText(/Title/i), { target: { value: "Incident Report" } });
    fireEvent.change(screen.getByLabelText(/Content/i), { target: { value: "Details" } });
    fireEvent.click(screen.getByRole("button", { name: /^Save$/i }));

    await waitFor(() => expect(screen.getByRole("button", { name: /Confirm list/i })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Confirm list/i }));
    await waitFor(() => expect(listCalls).toBe(2));

    // Edit draft title while confirmation scan is in flight
    fireEvent.change(screen.getByLabelText(/Title/i), { target: { value: "Handover Notes" } });

    await act(async () => {
      confirmScanDeferred([
        makeSummary("n1", 0, { title: "Deploy Runbook" }),
        makeSummary("note-incident", 1, { title: "Incident Report" }),
      ]);
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Open existing note/i })).toBeTruthy(),
    );
    fireEvent.click(screen.getByRole("button", { name: /Open existing note/i }));
    expect(onNavigateNote).toHaveBeenCalledWith("note-incident", { internal: true });
    view.unmount();
  });

  it("hides cached note titles in ReorderPanel when read access is lost", async () => {
    const i18n = createI18n("en");
    const api = makeMockApi();
    const view = render(
      <I18nextProvider i18n={i18n}>
        <ChannelNotesScreen
          channelId="ch-reorder-read-loss"
          userId="user-1"
          apiBaseUrl="https://zoo.example"
          api={api}
          selectedNoteId={undefined}
          canRead={true}
          isMember={true}
          isArchived={false}
          onNavigateNote={vi.fn()}
        />
      </I18nextProvider>,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /Reorder/i })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Reorder/i }));
    await waitFor(() => expect(screen.getByText(/Deploy Runbook/i)).toBeTruthy());

    view.rerender(
      <I18nextProvider i18n={i18n}>
        <ChannelNotesScreen
          channelId="ch-reorder-read-loss"
          userId="user-1"
          apiBaseUrl="https://zoo.example"
          api={api}
          selectedNoteId={undefined}
          canRead={false}
          isMember={false}
          isMembershipSyncing={false}
          isArchived={false}
          onNavigateNote={vi.fn()}
        />
      </I18nextProvider>,
    );

    await waitFor(() =>
      expect(screen.getByText(/do not have access to notes in this channel/i)).toBeTruthy(),
    );
    expect(screen.queryByText(/Deploy Runbook/i)).toBeNull();
    expect(screen.queryByText(/On-call Checklist/i)).toBeNull();
    view.unmount();
  });

  it("does not display late conflict latest note body after read access is lost", async () => {
    const i18n = createI18n("en");
    const detailA = makeDetail("n1", { title: "Deploy Runbook", content: "Initial body" });
    let resolveLatest!: (detail: NoteDetail) => void;
    let getCalls = 0;
    const getNote = vi.fn<ChannelNotesApi["getNote"]>(async () => {
      getCalls += 1;
      if (getCalls === 1) return detailA;
      return await new Promise<NoteDetail>((resolve) => {
        resolveLatest = resolve;
      });
    });
    const updateNote = vi.fn<ChannelNotesApi["updateNote"]>(async () => {
      throw new ApiError(409, "Conflict");
    });
    const api = makeMockApi({ getNote, updateNote });

    const view = render(
      <I18nextProvider i18n={i18n}>
        <ChannelNotesScreen
          channelId="ch-conflict-read-loss"
          userId="user-1"
          apiBaseUrl="https://zoo.example"
          api={api}
          selectedNoteId={detailA.id}
          canRead={true}
          isMember={true}
          isArchived={false}
          onNavigateNote={vi.fn()}
        />
      </I18nextProvider>,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /^Edit$/i })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /^Edit$/i }));
    fireEvent.change(screen.getByLabelText(/Content/i), { target: { value: "My edit" } });
    fireEvent.click(screen.getByRole("button", { name: /^Save$/i }));
    await waitFor(() => expect(getCalls).toBe(2));

    // Lose read access while latest note fetch is in flight
    view.rerender(
      <I18nextProvider i18n={i18n}>
        <ChannelNotesScreen
          channelId="ch-conflict-read-loss"
          userId="user-1"
          apiBaseUrl="https://zoo.example"
          api={api}
          selectedNoteId={detailA.id}
          canRead={false}
          isMember={false}
          isMembershipSyncing={false}
          isArchived={false}
          onNavigateNote={vi.fn()}
        />
      </I18nextProvider>,
    );

    // Late server response resolves after read access loss
    await act(async () => {
      resolveLatest({
        ...detailA,
        version: 4,
        content: "SECRET_LATEST_BODY",
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.queryByText(/SECRET_LATEST_BODY/)).toBeNull();
    view.unmount();
  });

  it("re-acquires an active createGuard after an expired auth session so duplicate create protection stays enforced", async () => {
    const i18n = createI18n("en");
    const createNote = vi.fn<ChannelNotesApi["createNote"]>(async () => {
      throw new Error("network timeout");
    });
    const api = makeMockApi({ createNote });

    const view = render(
      <I18nextProvider i18n={i18n}>
        <ChannelNotesScreen
          channelId="ch-expired-create-guard"
          userId="user-1"
          apiBaseUrl="https://zoo.example"
          api={api}
          selectedNoteId={undefined}
          canRead={true}
          isMember={true}
          isArchived={false}
          onNavigateNote={vi.fn()}
        />
      </I18nextProvider>,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /New note/i })).toBeTruthy());

    // Simulate auth session expiration that leaves the mounted screen in place
    act(() => {
      notifyAuthSessionEnded("expired");
    });

    await waitFor(() => expect(screen.getByRole("button", { name: /New note/i })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /New note/i }));
    fireEvent.change(screen.getByLabelText(/Title/i), { target: { value: "After Expiry Note" } });
    fireEvent.change(screen.getByLabelText(/Content/i), { target: { value: "Body" } });
    fireEvent.click(screen.getByRole("button", { name: /^Save$/i }));

    await waitFor(() => expect(screen.getByRole("button", { name: /Confirm list/i })).toBeTruthy());
    expect(createNote).toHaveBeenCalledTimes(1);

    // Save remains blocked until list confirmation succeeds
    fireEvent.click(screen.getByRole("button", { name: /^Save$/i }));
    expect(createNote).toHaveBeenCalledTimes(1);

    view.unmount();
  });

  it("checks list API on delete 404 and revokes cached channel notes when channel access was lost", async () => {
    const onNavigateNote = vi.fn();
    let listCalls = 0;
    const listNotes = vi.fn<ChannelNotesApi["listNotes"]>(async () => {
      listCalls += 1;
      if (listCalls === 1) {
        return [
          makeSummary("n1", 0, { title: "Target Note", version: 1 }),
          makeSummary("n2", 1, { title: "Other Secret Note", version: 1 }),
        ];
      }
      throw new ApiError(404, "Channel not accessible");
    });
    const getNote = vi.fn<ChannelNotesApi["getNote"]>(async () =>
      makeDetail("n1", { title: "Target Note", content: "Secret body", version: 1 }),
    );
    const deleteNote = vi.fn<ChannelNotesApi["deleteNote"]>(async () => {
      throw new ApiError(404, "Channel not accessible");
    });

    const i18n = createI18n("en");
    const api = makeMockApi({ listNotes, getNote, deleteNote });
    const view = render(
      <I18nextProvider i18n={i18n}>
        <ChannelNotesScreen
          channelId="ch-del-404-revoked"
          userId="user-1"
          apiBaseUrl="https://zoo.example"
          api={api}
          selectedNoteId="n1"
          canRead={true}
          isMember={true}
          isArchived={false}
          onNavigateNote={onNavigateNote}
        />
      </I18nextProvider>,
    );

    await waitFor(() => expect(screen.getByText("Secret body")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Delete/i }));
    const confirmBtns = screen.getAllByRole("button", { name: /Delete/i });
    fireEvent.click(confirmBtns[confirmBtns.length - 1]!);

    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    expect(onNavigateNote).not.toHaveBeenCalled();

    // Even when returning to the active list, cached sibling titles must be wiped
    view.rerender(
      <I18nextProvider i18n={i18n}>
        <ChannelNotesScreen
          channelId="ch-del-404-revoked"
          userId="user-1"
          apiBaseUrl="https://zoo.example"
          api={api}
          selectedNoteId={undefined}
          canRead={true}
          isMember={true}
          isArchived={false}
          onNavigateNote={onNavigateNote}
        />
      </I18nextProvider>,
    );

    expect(screen.queryByText("Other Secret Note")).toBeNull();
    expect(screen.getByRole("alert")).toBeTruthy();

    view.unmount();
  });

  it("reloads the viewed active note detail when a visibility refresh delivers a newer summary version", async () => {
    let listCall = 0;
    const listNotes = vi.fn<ChannelNotesApi["listNotes"]>(async () => {
      listCall += 1;
      return [
        makeSummary("n1", 0, {
          title: listCall === 1 ? "Title v1" : "Title v2",
          version: listCall === 1 ? 1 : 2,
        }),
      ];
    });
    const getNote = vi
      .fn<ChannelNotesApi["getNote"]>()
      .mockResolvedValueOnce(
        makeDetail("n1", { title: "Title v1", content: "Old detail body", version: 1 }),
      )
      .mockResolvedValueOnce(
        makeDetail("n1", { title: "Title v2", content: "Updated detail body", version: 2 }),
      );

    const view = renderNotes({
      channelId: "ch-vis-detail-reload",
      selectedNoteId: "n1",
      api: makeMockApi({ listNotes, getNote }),
    });

    await waitFor(() => expect(screen.getByText("Old detail body")).toBeTruthy());
    expect(getNote).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    try {
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await waitFor(() => expect(screen.getByText("Updated detail body")).toBeTruthy());
      expect(getNote).toHaveBeenCalledTimes(2);
    } finally {
      Reflect.deleteProperty(document, "visibilityState");
    }

    view.unmount();
  });

  it("preserves unsaved editor draft and pauses API calls while isEncryptionChecking is true, then allows saving once settled", async () => {
    const i18n = createI18n("en");
    const listNotes = vi.fn<ChannelNotesApi["listNotes"]>(async () => [
      makeSummary("n1", 0, { title: "Original Title", version: 1 }),
    ]);
    const getNote = vi.fn<ChannelNotesApi["getNote"]>(async () =>
      makeDetail("n1", { title: "Original Title", content: "Original body", version: 1 }),
    );
    const updateNote = vi.fn<ChannelNotesApi["updateNote"]>(async (_ch, _id, payload) =>
      makeDetail("n1", {
        title: payload.title,
        content: payload.content,
        version: payload.version + 1,
      }),
    );
    const api = makeMockApi({ listNotes, getNote, updateNote });

    const baseProps = {
      channelId: "ch-enc-check-draft",
      userId: "user-1",
      apiBaseUrl: "https://zoo.example",
      api,
      selectedNoteId: "n1",
      canRead: true,
      isMember: true,
      isArchived: false,
      onNavigateNote: vi.fn(),
    };

    const view = render(
      <I18nextProvider i18n={i18n}>
        <ChannelNotesScreen {...baseProps} isEncryptionChecking={false} />
      </I18nextProvider>,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /^Edit$/i })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /^Edit$/i }));
    fireEvent.change(screen.getByLabelText(/Title/i), { target: { value: "Unsaved Draft Title" } });
    fireEvent.change(screen.getByLabelText(/Content/i), {
      target: { value: "Unsaved Draft Body" },
    });

    const listCallsBefore = listNotes.mock.calls.length;
    const getCallsBefore = getNote.mock.calls.length;

    // Web Lock takeover flips isEncryptionChecking=true while user is editing
    view.rerender(
      <I18nextProvider i18n={i18n}>
        <ChannelNotesScreen {...baseProps} isEncryptionChecking={true} />
      </I18nextProvider>,
    );

    expect((screen.getByLabelText(/Title/i) as HTMLInputElement).value).toBe("Unsaved Draft Title");
    expect((screen.getByLabelText(/Content/i) as HTMLTextAreaElement).value).toBe(
      "Unsaved Draft Body",
    );
    const saveButtonDuringCheck = screen.getByRole("button", { name: /^Save$/i });
    expect((saveButtonDuringCheck as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole("alert")).toBeNull();

    // Visibility refresh must also stay paused during isEncryptionChecking
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    try {
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
    } finally {
      Reflect.deleteProperty(document, "visibilityState");
    }
    expect(listNotes).toHaveBeenCalledTimes(listCallsBefore);
    expect(getNote).toHaveBeenCalledTimes(getCallsBefore);
    expect(updateNote).not.toHaveBeenCalled();

    // Once encryption check confirms non-encrypted, Save re-enables and preserves the draft
    view.rerender(
      <I18nextProvider i18n={i18n}>
        <ChannelNotesScreen {...baseProps} isEncryptionChecking={false} />
      </I18nextProvider>,
    );

    const saveButtonAfterCheck = screen.getByRole("button", { name: /^Save$/i });
    expect((saveButtonAfterCheck as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(saveButtonAfterCheck);

    await waitFor(() =>
      expect(updateNote).toHaveBeenCalledWith(
        "ch-enc-check-draft",
        "n1",
        { title: "Unsaved Draft Title", content: "Unsaved Draft Body", version: 1 },
        {},
      ),
    );
    await waitFor(() => expect(screen.getByText("Unsaved Draft Body")).toBeTruthy());
    view.unmount();
  });

  it("reloads viewed active note on visibilitychange when the note is absent from first-page summaries (51st+ note updated or deleted)", async () => {
    const listNotes = vi.fn<ChannelNotesApi["listNotes"]>(async () => [
      makeSummary("n-1", 0, { title: "First Page Note", version: 1 }),
    ]);
    const getNote = vi
      .fn<ChannelNotesApi["getNote"]>()
      .mockResolvedValueOnce(
        makeDetail("n-51", { title: "Note 51", content: "Old 51st body", version: 1 }),
      )
      .mockResolvedValueOnce(
        makeDetail("n-51", { title: "Note 51", content: "Fresh 51st body", version: 2 }),
      )
      .mockRejectedValueOnce(new ApiError(404, "Not Found"));

    const view = renderNotes({
      channelId: "ch-vis-absent-summary",
      selectedNoteId: "n-51",
      api: makeMockApi({ listNotes, getNote }),
    });

    await waitFor(() => expect(screen.getByText("Old 51st body")).toBeTruthy());
    expect(getNote).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    try {
      // 1. Remote update on a 51st+ note absent from page 1 summaries
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await waitFor(() => expect(screen.getByText("Fresh 51st body")).toBeTruthy());
      expect(getNote).toHaveBeenCalledTimes(2);

      // 2. Remote deletion while tab was hidden -> 404 verification transitions to notFound
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await waitFor(() => expect(screen.getByText(/Note not found/i)).toBeTruthy());
      expect(getNote).toHaveBeenCalledTimes(3);
    } finally {
      Reflect.deleteProperty(document, "visibilityState");
    }

    view.unmount();
  });
});
