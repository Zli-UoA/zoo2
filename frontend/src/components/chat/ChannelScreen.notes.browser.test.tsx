import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { E2eeContext, type E2eeContextValue } from "../../lib/e2ee/e2ee-context";
import {
  ENCRYPTED_CHANNEL_STORAGE_PREFIX,
  noteEncryptedChannel,
  resetSeenEncryptedChannels,
} from "../../lib/e2ee/encryptionGuard";
import { NOT_READY_STARTING } from "../../lib/e2ee/notReady";
import { ChannelScreen } from "./ChannelScreen";

const mocks = vi.hoisted(() => {
  const navigate = vi.fn();
  return {
    navigate,
    router: { navigate },
    notesScreenMount: vi.fn(),
    notesScreenUnmount: vi.fn(),
    messagePaneProps: vi.fn(),
    channel: {
      id: "ch-1",
      channel_name: "general",
      is_dm: false,
      is_private: false,
      encrypted: false,
      archive_at: null as string | null,
      posting_policy: "everyone",
      membership_epoch: null as number | null,
    },
    access: {
      members: [],
      canRead: true,
      isMember: true,
      isArchived: false,
      canManageChannel: false,
      isLoading: false,
      isSyncing: false,
      isMembershipPending: false,
    },
    paneCiphertextState: { hasCiphertext: false, checking: false, failed: false },
  };
});

vi.mock("@tanstack/react-router", () => ({
  useRouter: () => mocks.router,
}));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock("../i18n/LocaleProvider", () => ({ useLocale: () => ({ locale: "en" }) }));
vi.mock("../layout/shell-context", () => ({ useShell: () => ({ showSidebar: vi.fn() }) }));
vi.mock("../../hooks/useCurrentUser", () => ({
  useCurrentUser: () => ({ currentUserId: "user-1", isLoading: false }),
}));
vi.mock("../../hooks/useRealtime", () => ({
  useActiveChannels: () => ({
    data: [mocks.channel],
    isLoading: false,
    isInitialSyncLoading: false,
    isLoadingError: false,
    isCrashed: false,
  }),
  useUsers: () => ({ data: [] }),
  useAllUsers: () => ({ data: [] }),
  useChannelAccess: () => mocks.access,
}));
const apiClientSpy = vi.hoisted(() => ({
  calls: [] as Array<Record<string, unknown>>,
  telemetryEnabled: true,
}));

vi.mock("../../lib/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/api/client")>();
  return {
    ...actual,
    createApiClient: (options: Record<string, unknown> = {}) => {
      apiClientSpy.calls.push(options);
      return actual.createApiClient(options);
    },
    createConfiguredApiClient: (
      config: Parameters<typeof actual.createConfiguredApiClient>[0],
      options: Parameters<typeof actual.createConfiguredApiClient>[1] = {},
    ) => {
      apiClientSpy.calls.push({
        baseUrl: config.apiBaseUrl,
        devUserId: config.devUserId,
        telemetry: config.telemetryEnabled,
        ...options,
      });
      return actual.createConfiguredApiClient(config, options);
    },
  };
});

vi.mock("../../lib/electric/collections-context", () => ({
  useOptionalCollections: () => ({
    config: {
      apiBaseUrl: "https://zoo.example",
      devUserId: null,
      telemetryEnabled: apiClientSpy.telemetryEnabled,
    },
  }),
}));
vi.mock("./ChannelHeader", () => ({
  ChannelHeader: ({ channel }: { channel: { channel_name: string } }) => (
    <h1>{channel.channel_name}</h1>
  ),
}));
vi.mock("./messages/MessagePane", () => ({
  MessagePane: (props: {
    channelId: string;
    isActive?: boolean;
    ciphertextCheckNonce?: number;
    onCiphertextStateChange?: (state: {
      hasCiphertext: boolean;
      checking: boolean;
      failed: boolean;
    }) => void;
  }) => {
    mocks.messagePaneProps(props);
    const { hasCiphertext, checking, failed } = mocks.paneCiphertextState;
    useEffect(() => {
      props.onCiphertextStateChange?.({ hasCiphertext, checking, failed });
    }, [
      props.channelId,
      props.ciphertextCheckNonce,
      props.onCiphertextStateChange,
      hasCiphertext,
      checking,
      failed,
    ]);
    return <p>messages:{props.channelId}</p>;
  },
}));
vi.mock("./notes/ChannelNotesScreen", () => ({
  ChannelNotesScreen: (props: {
    channelId: string;
    tab: string;
    selectedNoteId?: string;
    canRead?: boolean;
    isMembershipSyncing?: boolean;
    isEncryptionChecking?: boolean;
  }) => {
    mocks.notesScreenMount(props);
    useEffect(() => () => mocks.notesScreenUnmount(), []);
    return (
      <div data-testid="channel-notes-screen">
        notes:{props.channelId}:{props.tab}:{props.selectedNoteId ?? ""}
      </div>
    );
  },
}));

function clearEncryptedChannelState() {
  resetSeenEncryptedChannels();
  for (let i = localStorage.length - 1; i >= 0; i -= 1) {
    const key = localStorage.key(i);
    if (key?.startsWith(ENCRYPTED_CHANNEL_STORAGE_PREFIX)) {
      localStorage.removeItem(key);
    }
  }
}

beforeEach(() => {
  clearEncryptedChannelState();
  mocks.navigate.mockReset();
  mocks.notesScreenMount.mockReset();
  mocks.notesScreenUnmount.mockReset();
  mocks.messagePaneProps.mockReset();
  apiClientSpy.calls.length = 0;
  apiClientSpy.telemetryEnabled = true;
  mocks.paneCiphertextState = { hasCiphertext: false, checking: false, failed: false };
  mocks.channel = {
    id: "ch-1",
    channel_name: "general",
    is_dm: false,
    is_private: false,
    encrypted: false,
    archive_at: null,
    posting_policy: "everyone",
    membership_epoch: null,
  };
  mocks.access = {
    members: [],
    canRead: true,
    isMember: true,
    isArchived: false,
    canManageChannel: false,
    isLoading: false,
    isSyncing: false,
    isMembershipPending: false,
  };
});

afterEach(() => {
  clearEncryptedChannelState();
});

describe("ChannelScreen — Notes integration & DM/encrypted exclusion", () => {
  it("shows Chat and Notes tabs on normal channels, mounts ChannelNotesScreen, and sets MessagePane isActive=false when notesTab is active", () => {
    const view = render(<ChannelScreen channelId="ch-1" notesTab="active" noteId="n-42" />);

    const chatTab = screen.getByRole("tab", { name: "notes.chatTab" });
    const notesTab = screen.getByRole("tab", { name: "notes.tab" });
    expect(chatTab.getAttribute("aria-selected")).toBe("false");
    expect(notesTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("channel-notes-screen").textContent).toBe("notes:ch-1:active:n-42");
    expect(mocks.notesScreenMount).toHaveBeenCalledTimes(1);
    const lastMessageProps = mocks.messagePaneProps.mock.calls.at(-1)?.[0] as
      | { isActive?: boolean }
      | undefined;
    expect(lastMessageProps?.isActive).toBe(false);

    chatTab.click();
    expect(mocks.navigate).toHaveBeenCalledTimes(1);
    const backArg = mocks.navigate.mock.calls[0]![0] as {
      search: (prev: Record<string, unknown>) => Record<string, unknown>;
    };
    expect(backArg.search({ message: "m1", notes: "active", note: "n-42" })).toEqual({
      message: "m1",
      thread: undefined,
      notes: undefined,
      note: undefined,
    });
    view.unmount();
  });

  it("does not mount ChannelNotesScreen on Chat tab and navigates to notes=active when clicking Notes tab", () => {
    const view = render(<ChannelScreen channelId="ch-1" />);

    const notesTab = screen.getByRole("tab", { name: "notes.tab" });
    expect(screen.queryByTestId("channel-notes-screen")).toBeNull();
    expect(mocks.notesScreenMount).not.toHaveBeenCalled();
    const lastMessageProps = mocks.messagePaneProps.mock.calls.at(-1)?.[0] as
      | { isActive?: boolean }
      | undefined;
    expect(lastMessageProps?.isActive).toBe(true);

    notesTab.click();
    expect(mocks.navigate).toHaveBeenCalledTimes(1);
    const navArg = mocks.navigate.mock.calls[0]![0] as {
      search: (prev: Record<string, unknown>) => Record<string, unknown>;
    };
    expect(navArg.search({ message: "m1", thread: "t1" })).toEqual({
      message: "m1",
      thread: "t1",
      notes: "active",
      note: undefined,
    });
    view.unmount();
  });

  it("hides Notes tab, never mounts ChannelNotesScreen, and strips notes search params on DM channels", async () => {
    mocks.channel = { ...mocks.channel, is_dm: true };
    const view = render(<ChannelScreen channelId="ch-1" notesTab="active" noteId="n-1" />);

    expect(screen.queryByRole("tab", { name: "notes.tab" })).toBeNull();
    expect(screen.queryByTestId("channel-notes-screen")).toBeNull();
    expect(screen.getByText("messages:ch-1")).toBeTruthy();
    expect(mocks.notesScreenMount).not.toHaveBeenCalled();

    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledTimes(1));
    const navArg = mocks.navigate.mock.calls[0]![0] as {
      replace?: boolean;
      search: (prev: Record<string, unknown>) => Record<string, unknown>;
    };
    expect(navArg.replace).toBe(true);
    expect(navArg.search({ message: "m1", notes: "active", note: "n-1" })).toEqual({
      message: "m1",
      thread: undefined,
      notes: undefined,
      note: undefined,
    });
    view.unmount();
  });

  it("hides Notes tab, never mounts ChannelNotesScreen, and strips notes search params on encrypted channels", async () => {
    mocks.channel = { ...mocks.channel, encrypted: true };
    const view = render(<ChannelScreen channelId="ch-1" notesTab="deleted" noteId="d-1" />);

    expect(screen.queryByRole("tab", { name: "notes.tab" })).toBeNull();
    expect(screen.queryByTestId("channel-notes-screen")).toBeNull();
    expect(screen.getByText("messages:ch-1")).toBeTruthy();
    expect(mocks.notesScreenMount).not.toHaveBeenCalled();

    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledTimes(1));
    const navArg = mocks.navigate.mock.calls[0]![0] as {
      replace?: boolean;
      search: (prev: Record<string, unknown>) => Record<string, unknown>;
    };
    expect(navArg.replace).toBe(true);
    expect(navArg.search({ thread: "t1", notes: "deleted", note: "d-1" })).toEqual({
      message: undefined,
      thread: "t1",
      notes: undefined,
      note: undefined,
    });
    view.unmount();
  });

  it("hides Notes tab and never mounts ChannelNotesScreen when canRead is false", () => {
    mocks.access = { ...mocks.access, canRead: false, isMember: false };
    const view = render(<ChannelScreen channelId="ch-1" notesTab="active" />);

    expect(screen.queryByRole("tab", { name: "notes.tab" })).toBeNull();
    expect(screen.queryByTestId("channel-notes-screen")).toBeNull();
    expect(mocks.notesScreenMount).not.toHaveBeenCalled();
    view.unmount();
  });

  it("forwards telemetryEnabled=false to the notes API client and clears zooThreadParent on pushed tab navigation while preserving it on replace", async () => {
    apiClientSpy.telemetryEnabled = false;
    const view = render(<ChannelScreen channelId="ch-1" notesTab="active" noteId="n-1" />);

    expect(apiClientSpy.calls.at(-1)?.telemetry).toBe(false);

    const mountedProps = mocks.notesScreenMount.mock.calls.at(-1)?.[0] as {
      onNavigateTab: (
        nextTab: "active" | "deleted",
        nextNoteId?: string,
        opts?: { internal?: boolean; replace?: boolean },
      ) => Promise<void>;
    };

    await mountedProps.onNavigateTab("deleted", undefined, { internal: true });
    const tabNav = mocks.navigate.mock.calls.at(-1)?.[0] as {
      replace?: boolean;
      state?: (prev: Record<string, unknown>) => Record<string, unknown>;
    };
    expect(tabNav.replace).toBeUndefined();
    expect(typeof tabNav.state).toBe("function");
    expect(tabNav.state?.({ zooThreadParent: "ch-1", other: "keep" })).toEqual({
      zooThreadParent: undefined,
      other: "keep",
    });

    await mountedProps.onNavigateTab("active", undefined, { internal: true, replace: true });
    const replaceNav = mocks.navigate.mock.calls.at(-1)?.[0] as {
      replace?: boolean;
      state?: (prev: Record<string, unknown>) => Record<string, unknown>;
    };
    expect(replaceNav.replace).toBe(true);
    expect(replaceNav.state?.({ zooThreadParent: "ch-1", other: "keep" })).toEqual({
      zooThreadParent: "ch-1",
      other: "keep",
    });

    screen.getByRole("tab", { name: "notes.chatTab" }).click();
    const chatNav = mocks.navigate.mock.calls.at(-1)?.[0] as {
      state?: (prev: Record<string, unknown>) => Record<string, unknown>;
    };
    expect(typeof chatNav.state).toBe("function");
    expect(chatNav.state?.({ zooThreadParent: "ch-1", other: "keep" })).toEqual({
      zooThreadParent: undefined,
      other: "keep",
    });

    view.rerender(<ChannelScreen channelId="ch-1" />);
    screen.getByRole("tab", { name: "notes.tab" }).click();
    const notesNav = mocks.navigate.mock.calls.at(-1)?.[0] as {
      state?: (prev: Record<string, unknown>) => Record<string, unknown>;
    };
    expect(typeof notesNav.state).toBe("function");
    expect(notesNav.state?.({ zooThreadParent: "ch-1", other: "keep" })).toEqual({
      zooThreadParent: undefined,
      other: "keep",
    });
    view.unmount();
  });

  it("forwards isMembershipSyncing to ChannelNotesScreen while public channel membership is still syncing", () => {
    mocks.access = {
      ...mocks.access,
      canRead: true,
      isMember: false,
      isMembershipPending: false,
      isSyncing: true,
    };
    const view = render(<ChannelScreen channelId="ch-1" notesTab="deleted" noteId="d-1" />);

    const mountedProps = mocks.notesScreenMount.mock.calls.at(-1)?.[0] as {
      isMembershipSyncing?: boolean;
      tab: string;
      selectedNoteId?: string;
    };
    expect(mountedProps.isMembershipSyncing).toBe(true);
    expect(mountedProps.tab).toBe("deleted");
    expect(mountedProps.selectedNoteId).toBe("d-1");
    view.unmount();
  });

  it("keeps an already-mounted ChannelNotesScreen mounted during private channel membership sync and access revocation", () => {
    mocks.channel = { ...mocks.channel, is_private: true };
    const view = render(<ChannelScreen channelId="ch-1" notesTab="active" />);
    expect(screen.getByTestId("channel-notes-screen")).toBeTruthy();
    expect(mocks.notesScreenUnmount).toHaveBeenCalledTimes(0);

    // Mid-session Electric sync blip flips isMembershipPending=true & canRead=false
    mocks.access = {
      ...mocks.access,
      canRead: false,
      isMember: false,
      isSyncing: true,
      isMembershipPending: true,
    };
    view.rerender(<ChannelScreen channelId="ch-1" notesTab="active" />);
    expect(screen.getByTestId("channel-notes-screen")).toBeTruthy();
    expect(mocks.notesScreenUnmount).toHaveBeenCalledTimes(0);
    expect(mocks.notesScreenMount.mock.calls.at(-1)?.[0]).toMatchObject({
      canRead: false,
      isMembershipSyncing: true,
    });

    // Mid-session removal from private channel settles to canRead=false & isMembershipPending=false
    mocks.access = {
      ...mocks.access,
      canRead: false,
      isMember: false,
      isSyncing: false,
      isMembershipPending: false,
    };
    view.rerender(<ChannelScreen channelId="ch-1" notesTab="active" />);
    expect(screen.getByTestId("channel-notes-screen")).toBeTruthy();
    expect(mocks.notesScreenUnmount).toHaveBeenCalledTimes(0);
    expect(mocks.notesScreenMount.mock.calls.at(-1)?.[0]).toMatchObject({
      canRead: false,
      isMembershipSyncing: false,
    });

    view.unmount();
  });

  it("wires WAI-ARIA tabpanel controls, roving tabIndex, and ArrowRight/ArrowLeft navigation between Chat and Notes tabs", () => {
    const view = render(<ChannelScreen channelId="ch-1" />);
    const chatTab = screen.getByRole("tab", { name: "notes.chatTab" });
    const notesTab = screen.getByRole("tab", { name: "notes.tab" });
    const chatPanel = screen.getByRole("tabpanel");

    expect(chatTab.getAttribute("tabindex")).toBe("0");
    expect(notesTab.getAttribute("tabindex")).toBe("-1");
    expect(chatTab.getAttribute("aria-controls")).toBe(chatPanel.id);
    expect(chatPanel.getAttribute("aria-labelledby")).toBe(chatTab.id);

    // Inactive Notes tab must still reference a present hidden tabpanel without mounting ChannelNotesScreen
    const hiddenNotesPanelId = notesTab.getAttribute("aria-controls");
    expect(hiddenNotesPanelId).toBeTruthy();
    const hiddenNotesPanel = hiddenNotesPanelId
      ? document.getElementById(hiddenNotesPanelId)
      : null;
    expect(hiddenNotesPanel).not.toBeNull();
    expect(hiddenNotesPanel?.getAttribute("role")).toBe("tabpanel");
    expect(hiddenNotesPanel?.getAttribute("aria-labelledby")).toBe(notesTab.id);
    expect(hiddenNotesPanel?.hidden).toBe(true);
    expect(screen.queryByTestId("channel-notes-screen")).toBeNull();

    chatTab.focus();
    fireEvent.keyDown(chatTab, { key: "ArrowRight" });
    expect(document.activeElement).toBe(notesTab);
    expect(mocks.navigate).toHaveBeenCalledTimes(1);

    view.rerender(<ChannelScreen channelId="ch-1" notesTab="active" />);
    const notesPanel = screen.getByRole("tabpanel");
    expect(notesTab.getAttribute("tabindex")).toBe("0");
    expect(chatTab.getAttribute("tabindex")).toBe("-1");
    expect(notesTab.getAttribute("aria-controls")).toBe(notesPanel.id);
    expect(notesPanel.getAttribute("aria-labelledby")).toBe(notesTab.id);

    // Even when access is lost mid-session while on Notes, Chat tab still controls an existing hidden tabpanel
    mocks.access = {
      ...mocks.access,
      canRead: false,
      isMember: false,
    };
    view.rerender(<ChannelScreen channelId="ch-1" notesTab="active" />);
    const hiddenChatPanelId = chatTab.getAttribute("aria-controls");
    expect(hiddenChatPanelId).toBeTruthy();
    const hiddenChatPanel = hiddenChatPanelId ? document.getElementById(hiddenChatPanelId) : null;
    expect(hiddenChatPanel).not.toBeNull();
    expect(hiddenChatPanel?.getAttribute("role")).toBe("tabpanel");
    expect(hiddenChatPanel?.hidden).toBe(true);

    notesTab.focus();
    fireEvent.keyDown(notesTab, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(chatTab);
    expect(mocks.navigate).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  it("keeps focus on Notes tab on ArrowLeft when ChannelNotesScreen reports dirty state, moving to Chat tab once active", async () => {
    const view = render(<ChannelScreen channelId="ch-1" notesTab="active" />);
    const chatTab = screen.getByRole("tab", { name: "notes.chatTab" });
    const notesTab = screen.getByRole("tab", { name: "notes.tab" });

    const mountedProps = mocks.notesScreenMount.mock.calls.at(-1)?.[0] as {
      onDirtyChange?: (dirty: boolean) => void;
    };
    expect(typeof mountedProps.onDirtyChange).toBe("function");
    mountedProps.onDirtyChange?.(true);

    notesTab.focus();
    fireEvent.keyDown(notesTab, { key: "ArrowLeft" });
    expect(mocks.navigate).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(notesTab);

    // Once user confirms discard and route returns to Chat, focus moves to Chat tab
    view.rerender(<ChannelScreen channelId="ch-1" />);
    await waitFor(() => expect(document.activeElement).toBe(chatTab));
    view.unmount();
  });

  it("clears retainedNotesChannelId when switching to another channel so returning after access loss does not mount ChannelNotesScreen", () => {
    mocks.channel = { ...mocks.channel, id: "ch-a", is_private: true };
    const view = render(<ChannelScreen channelId="ch-a" notesTab="active" />);
    expect(screen.getByTestId("channel-notes-screen")).toBeTruthy();

    // Navigate to another channel's chat tab
    mocks.channel = { ...mocks.channel, id: "ch-b", is_private: false };
    view.rerender(<ChannelScreen channelId="ch-b" />);
    expect(screen.queryByTestId("channel-notes-screen")).toBeNull();

    // User is removed from ch-a and navigates back to /channels/ch-a?notes=active
    mocks.channel = { ...mocks.channel, id: "ch-a", is_private: true };
    mocks.access = {
      ...mocks.access,
      canRead: false,
      isMember: false,
      isSyncing: false,
      isMembershipPending: false,
    };
    view.rerender(<ChannelScreen channelId="ch-a" notesTab="active" />);
    expect(screen.queryByTestId("channel-notes-screen")).toBeNull();
    expect(screen.queryByRole("tab", { name: "notes.tab" })).toBeNull();
    expect(screen.getByText("channels.privateMessages")).toBeTruthy();

    view.unmount();
  });

  it("blocks Notes and strips notes search params when a previously encrypted channel reports encrypted=false", async () => {
    noteEncryptedChannel("ch-1");
    mocks.channel = { ...mocks.channel, encrypted: false };
    const view = render(<ChannelScreen channelId="ch-1" notesTab="active" noteId="n-1" />);

    expect(screen.queryByRole("tab", { name: "notes.tab" })).toBeNull();
    expect(screen.queryByTestId("channel-notes-screen")).toBeNull();
    expect(mocks.notesScreenMount).not.toHaveBeenCalled();

    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledTimes(1));
    const navArg = mocks.navigate.mock.calls[0]![0] as {
      replace?: boolean;
      search: (prev: Record<string, unknown>) => Record<string, unknown>;
    };
    expect(navArg.replace).toBe(true);
    expect(navArg.search({ notes: "active", note: "n-1" })).toEqual({
      message: undefined,
      thread: undefined,
      notes: undefined,
      note: undefined,
    });
    view.unmount();
  });

  it("hides chat (isActive=false) and holds mounting/stripping while checkingEncryption is pending on direct note URL, then mounts once confirmed non-encrypted", async () => {
    const baseE2ee: E2eeContextValue = {
      status: "idle",
      deviceId: null,
      worker: null,
      notReadyReason: NOT_READY_STARTING,
      userId: "user-1",
      roomKeysVersion: 0,
      pendingBackupCount: async () => 0,
      revocationPending: async () => false,
      deviceLimit: null,
      cancelLogout: () => {},
      requestKeyBackup: () => {},
      requestKeyBackupImport: () => {},
      requestSenderReverify: () => {},
      clearForLogout: async () => {},
      sas: null,
    };

    const view = render(
      <E2eeContext.Provider value={baseE2ee}>
        <ChannelScreen channelId="ch-1" notesTab="active" noteId="n-1" />
      </E2eeContext.Provider>,
    );

    // 確認中もタブは出したまま、ノートを選んだ状態にする（本体はまだ載せない）。
    expect(screen.getByRole("tab", { name: "notes.tab" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(screen.queryByTestId("channel-notes-screen")).toBeNull();
    expect(mocks.notesScreenMount).not.toHaveBeenCalled();
    expect(screen.getByText("common.loading")).toBeTruthy();
    // 選択中のタブが指すパネルが表示され、読み込み中はその中に出る。
    const selectedNotesTab = screen.getByRole("tab", { name: "notes.tab" });
    const notesPanel = document.getElementById(
      selectedNotesTab.getAttribute("aria-controls") ?? "",
    );
    expect(notesPanel?.hidden).toBe(false);
    expect(notesPanel?.textContent).toContain("common.loading");
    const messagePaneDuringCheck = mocks.messagePaneProps.mock.calls.at(-1)?.[0] as
      | { isActive?: boolean }
      | undefined;
    expect(messagePaneDuringCheck?.isActive).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(mocks.navigate).not.toHaveBeenCalled();

    // Once the crypto worker is ready and reports the channel is not known encrypted, notes mount cleanly.
    const fakeWorker = {
      request: vi.fn().mockResolvedValue(false),
    } as unknown as NonNullable<E2eeContextValue["worker"]>;

    view.rerender(
      <E2eeContext.Provider
        value={{ ...baseE2ee, status: "ready", worker: fakeWorker, notReadyReason: null }}
      >
        <ChannelScreen channelId="ch-1" notesTab="active" noteId="n-1" />
      </E2eeContext.Provider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("channel-notes-screen").textContent).toBe("notes:ch-1:active:n-1");
    });
    expect(screen.queryByText("common.loading")).toBeNull();
    const messagePaneAfterReady = mocks.messagePaneProps.mock.calls.at(-1)?.[0] as
      | { isActive?: boolean }
      | undefined;
    expect(messagePaneAfterReady?.isActive).toBe(false);
    expect(mocks.navigate).not.toHaveBeenCalled();
    view.unmount();
  });

  it("keeps an already-mounted ChannelNotesScreen mounted with isEncryptionChecking=true across Web Lock takeover and only unmounts if encryption is confirmed", async () => {
    const baseE2ee: E2eeContextValue = {
      status: "idle",
      deviceId: null,
      worker: null,
      notReadyReason: { kind: "otherTab" },
      userId: "user-1",
      roomKeysVersion: 0,
      pendingBackupCount: async () => 0,
      revocationPending: async () => false,
      deviceLimit: null,
      cancelLogout: () => {},
      requestKeyBackup: () => {},
      requestKeyBackupImport: () => {},
      requestSenderReverify: () => {},
      clearForLogout: async () => {},
      sas: null,
    };

    const view = render(
      <E2eeContext.Provider value={baseE2ee}>
        <ChannelScreen channelId="ch-1" notesTab="active" noteId="n-1" />
      </E2eeContext.Provider>,
    );

    expect(screen.getByTestId("channel-notes-screen")).toBeTruthy();
    expect(mocks.notesScreenUnmount).toHaveBeenCalledTimes(0);
    expect(mocks.notesScreenMount.mock.calls.at(-1)?.[0]).toMatchObject({
      isEncryptionChecking: false,
    });

    // Another tab closes and this tab begins taking over the E2EE lock (checkingEncryption=true)
    view.rerender(
      <E2eeContext.Provider value={{ ...baseE2ee, notReadyReason: NOT_READY_STARTING }}>
        <ChannelScreen channelId="ch-1" notesTab="active" noteId="n-1" />
      </E2eeContext.Provider>,
    );

    expect(screen.getByTestId("channel-notes-screen")).toBeTruthy();
    expect(mocks.notesScreenUnmount).toHaveBeenCalledTimes(0);
    expect(mocks.notesScreenMount.mock.calls.at(-1)?.[0]).toMatchObject({
      isEncryptionChecking: true,
    });
    expect(mocks.navigate).not.toHaveBeenCalled();

    // If the crypto worker reports not encrypted, notes stay mounted and resume normally
    const unencryptedWorker = {
      request: vi.fn().mockResolvedValue(false),
    } as unknown as NonNullable<E2eeContextValue["worker"]>;
    view.rerender(
      <E2eeContext.Provider
        value={{ ...baseE2ee, status: "ready", worker: unencryptedWorker, notReadyReason: null }}
      >
        <ChannelScreen channelId="ch-1" notesTab="active" noteId="n-1" />
      </E2eeContext.Provider>,
    );

    await waitFor(() => {
      expect(mocks.notesScreenMount.mock.calls.at(-1)?.[0]).toMatchObject({
        isEncryptionChecking: false,
      });
    });
    expect(mocks.notesScreenUnmount).toHaveBeenCalledTimes(0);
    expect(mocks.navigate).not.toHaveBeenCalled();

    // If a subsequent takeover reveals the channel WAS encrypted, notes unmount and URL is stripped
    const encryptedWorker = {
      request: vi.fn().mockResolvedValue(true),
    } as unknown as NonNullable<E2eeContextValue["worker"]>;
    view.rerender(
      <E2eeContext.Provider
        value={{ ...baseE2ee, status: "ready", worker: encryptedWorker, notReadyReason: null }}
      >
        <ChannelScreen channelId="ch-1" notesTab="active" noteId="n-1" />
      </E2eeContext.Provider>,
    );

    await waitFor(() => {
      expect(screen.queryByTestId("channel-notes-screen")).toBeNull();
    });
    expect(mocks.notesScreenUnmount).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("tab", { name: "notes.tab" })).toBeNull();
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledTimes(1));
    view.unmount();
  });

  it("blocks Notes, unmounts ChannelNotesScreen, and strips notes search params when MessagePane reports ciphertext from cached feed", async () => {
    const view = render(<ChannelScreen channelId="ch-1" notesTab="active" noteId="n-1" />);

    expect(screen.getByTestId("channel-notes-screen")).toBeTruthy();
    const lastMessagePaneProps = mocks.messagePaneProps.mock.calls.at(-1)?.[0] as {
      onCiphertextStateChange?: (state: { hasCiphertext: boolean; checking: boolean }) => void;
    };
    expect(typeof lastMessagePaneProps?.onCiphertextStateChange).toBe("function");

    act(() => {
      lastMessagePaneProps.onCiphertextStateChange?.({ hasCiphertext: true, checking: false });
    });

    await waitFor(() => {
      expect(screen.queryByTestId("channel-notes-screen")).toBeNull();
    });
    expect(screen.queryByRole("tab", { name: "notes.tab" })).toBeNull();
    expect(mocks.notesScreenUnmount).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledTimes(1));
    const navArg = mocks.navigate.mock.calls[0]![0] as {
      replace?: boolean;
      search: (prev: Record<string, unknown>) => Record<string, unknown>;
    };
    expect(navArg.replace).toBe(true);
    expect(navArg.search({ notes: "active", note: "n-1" })).toEqual({
      message: undefined,
      thread: undefined,
      notes: undefined,
      note: undefined,
    });
    view.unmount();
  });

  it("holds ChannelNotesScreen unmounted while feed-cache ciphertext check is pending, and strips notes URL without ever mounting if ciphertext is found", async () => {
    mocks.paneCiphertextState = { hasCiphertext: false, checking: true, failed: false };
    const view = render(<ChannelScreen channelId="ch-1" notesTab="active" noteId="n-1" />);

    // Must NOT mount ChannelNotesScreen or strip URL while saved feed cache is still being checked.
    expect(screen.queryByTestId("channel-notes-screen")).toBeNull();
    expect(mocks.notesScreenMount).not.toHaveBeenCalled();
    expect(screen.getByText("common.loading")).toBeTruthy();
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(
      (mocks.messagePaneProps.mock.calls.at(-1)?.[0] as { isActive?: boolean } | undefined)
        ?.isActive,
    ).toBe(false);

    // Feed cache settles with ciphertext -> Notes URL is stripped without ever mounting Notes.
    mocks.paneCiphertextState = { hasCiphertext: true, checking: false, failed: false };
    view.rerender(<ChannelScreen channelId="ch-1" notesTab="active" noteId="n-1" />);

    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledTimes(1));
    expect(mocks.notesScreenMount).not.toHaveBeenCalled();
    expect(screen.queryByTestId("channel-notes-screen")).toBeNull();
    expect(screen.queryByRole("tab", { name: "notes.tab" })).toBeNull();
    view.unmount();
  });

  it("keeps the Chat / Notes tabs visible while the encryption check runs after switching channels", async () => {
    const view = render(<ChannelScreen channelId="ch-1" />);
    expect(screen.getByRole("tab", { name: "notes.tab" })).toBeTruthy();

    // 別のチャンネルへ移ると、保存済みメッセージの確認が始まる。
    mocks.paneCiphertextState = { hasCiphertext: false, checking: true, failed: false };
    mocks.channel = { ...mocks.channel, id: "ch-2" };
    view.rerender(<ChannelScreen channelId="ch-2" />);
    expect(screen.getByRole("tab", { name: "notes.tab" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "notes.chatTab" }).getAttribute("aria-selected")).toBe(
      "true",
    );

    mocks.paneCiphertextState = { hasCiphertext: false, checking: false, failed: false };
    view.rerender(<ChannelScreen channelId="ch-2" />);
    await waitFor(() => expect(screen.getByRole("tab", { name: "notes.tab" })).toBeTruthy());
    expect(mocks.navigate).not.toHaveBeenCalled();
    view.unmount();
  });

  it("mounts ChannelNotesScreen once feed-cache ciphertext check settles with no ciphertext", async () => {
    mocks.paneCiphertextState = { hasCiphertext: false, checking: true, failed: false };
    const view = render(<ChannelScreen channelId="ch-1" notesTab="active" noteId="n-1" />);

    expect(screen.queryByTestId("channel-notes-screen")).toBeNull();
    expect(mocks.notesScreenMount).not.toHaveBeenCalled();

    mocks.paneCiphertextState = { hasCiphertext: false, checking: false, failed: false };
    view.rerender(<ChannelScreen channelId="ch-1" notesTab="active" noteId="n-1" />);

    await waitFor(() => {
      expect(screen.getByTestId("channel-notes-screen")).toBeTruthy();
    });
    expect(mocks.notesScreenMount).toHaveBeenCalledTimes(1);
    expect(mocks.navigate).not.toHaveBeenCalled();
    view.unmount();
  });

  it("holds Notes unmounted with retry and chat controls when feed-cache ciphertext check fails, and retries with a new nonce", async () => {
    mocks.paneCiphertextState = { hasCiphertext: false, checking: true, failed: true };
    const view = render(<ChannelScreen channelId="ch-1" notesTab="active" noteId="n-1" />);

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("e2ee.errors.loadFailed");
    });
    expect(screen.queryByTestId("channel-notes-screen")).toBeNull();
    expect(mocks.notesScreenMount).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(
      (
        mocks.messagePaneProps.mock.calls.at(-1)?.[0] as
          | { ciphertextCheckNonce?: number }
          | undefined
      )?.ciphertextCheckNonce,
    ).toBe(0);

    // Chat fallback works even while Notes tabs are hidden
    fireEvent.click(screen.getByRole("button", { name: "notes.chatTab" }));
    expect(mocks.navigate).toHaveBeenCalledTimes(1);

    // Clicking Retry increments ciphertextCheckNonce and mounts Notes once the retry succeeds cleanly
    mocks.paneCiphertextState = { hasCiphertext: false, checking: false, failed: false };
    fireEvent.click(screen.getByRole("button", { name: "notes.retry" }));

    await waitFor(() => {
      expect(screen.getByTestId("channel-notes-screen")).toBeTruthy();
    });
    expect(
      (
        mocks.messagePaneProps.mock.calls.at(-1)?.[0] as
          | { ciphertextCheckNonce?: number }
          | undefined
      )?.ciphertextCheckNonce,
    ).toBe(1);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(mocks.notesScreenMount).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it("shows retry and chat recovery controls when megolmIsKnownEncrypted fails on a direct notes link", async () => {
    const request = vi
      .fn()
      .mockRejectedValueOnce(new Error("store read failed"))
      .mockResolvedValueOnce(false);
    const worker = { request } as unknown as NonNullable<E2eeContextValue["worker"]>;
    const e2eeValue: E2eeContextValue = {
      status: "ready",
      deviceId: "dev-1",
      worker,
      notReadyReason: null,
      userId: "user-1",
      roomKeysVersion: 0,
      pendingBackupCount: async () => 0,
      revocationPending: async () => false,
      deviceLimit: null,
      cancelLogout: () => {},
      requestKeyBackup: () => {},
      requestKeyBackupImport: () => {},
      requestSenderReverify: () => {},
      clearForLogout: async () => {},
      sas: null,
    };

    const view = render(
      <E2eeContext.Provider value={e2eeValue}>
        <ChannelScreen channelId="ch-1" notesTab="active" noteId="n-1" />
      </E2eeContext.Provider>,
    );

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("e2ee.errors.loadFailed");
    });
    expect(screen.queryByTestId("channel-notes-screen")).toBeNull();
    expect(mocks.notesScreenMount).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();

    // User can navigate back to Chat even without tabs rendered
    fireEvent.click(screen.getByRole("button", { name: "notes.chatTab" }));
    expect(mocks.navigate).toHaveBeenCalledTimes(1);
    const chatNavArg = mocks.navigate.mock.calls[0]![0] as {
      search: (prev: Record<string, unknown>) => Record<string, unknown>;
    };
    expect(chatNavArg.search({ notes: "active", note: "n-1" })).toEqual({
      message: undefined,
      thread: undefined,
      notes: undefined,
      note: undefined,
    });

    // Clicking Retry re-queries megolmIsKnownEncrypted and opens Notes once confirmed unencrypted
    fireEvent.click(screen.getByRole("button", { name: "notes.retry" }));
    await waitFor(() => {
      expect(screen.getByTestId("channel-notes-screen")).toBeTruthy();
    });
    expect(request).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
    view.unmount();
  });

  it("shows a retry banner while keeping an already-mounted ChannelNotesScreen paused if crypto check fails later", async () => {
    const baseE2ee: E2eeContextValue = {
      status: "idle",
      deviceId: null,
      worker: null,
      notReadyReason: { kind: "otherTab" },
      userId: "user-1",
      roomKeysVersion: 0,
      pendingBackupCount: async () => 0,
      revocationPending: async () => false,
      deviceLimit: null,
      cancelLogout: () => {},
      requestKeyBackup: () => {},
      requestKeyBackupImport: () => {},
      requestSenderReverify: () => {},
      clearForLogout: async () => {},
      sas: null,
    };

    const view = render(
      <E2eeContext.Provider value={baseE2ee}>
        <ChannelScreen channelId="ch-1" notesTab="active" noteId="n-1" />
      </E2eeContext.Provider>,
    );
    expect(screen.getByTestId("channel-notes-screen")).toBeTruthy();

    const request = vi
      .fn()
      .mockRejectedValueOnce(new Error("worker busy"))
      .mockResolvedValueOnce(false);
    const worker = { request } as unknown as NonNullable<E2eeContextValue["worker"]>;
    view.rerender(
      <E2eeContext.Provider value={{ ...baseE2ee, status: "ready", worker, notReadyReason: null }}>
        <ChannelScreen channelId="ch-1" notesTab="active" noteId="n-1" />
      </E2eeContext.Provider>,
    );

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("e2ee.errors.loadFailed");
    });
    expect(screen.getByTestId("channel-notes-screen")).toBeTruthy();
    expect(mocks.notesScreenUnmount).toHaveBeenCalledTimes(0);
    expect(mocks.notesScreenMount.mock.calls.at(-1)?.[0]).toMatchObject({
      isEncryptionChecking: true,
    });

    fireEvent.click(screen.getByRole("button", { name: "notes.retry" }));
    await waitFor(() => {
      expect(mocks.notesScreenMount.mock.calls.at(-1)?.[0]).toMatchObject({
        isEncryptionChecking: false,
      });
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(mocks.notesScreenUnmount).toHaveBeenCalledTimes(0);
    view.unmount();
  });

  it("shows a retry banner on the Chat screen when feed-cache ciphertext check fails and reveals the Notes tab after retry succeeds", async () => {
    mocks.paneCiphertextState = { hasCiphertext: false, checking: true, failed: true };
    const view = render(<ChannelScreen channelId="ch-1" />);

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("e2ee.errors.loadFailed");
    });
    expect(screen.getByText("messages:ch-1")).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "notes.tab" })).toBeNull();
    expect(mocks.notesScreenMount).not.toHaveBeenCalled();

    mocks.paneCiphertextState = { hasCiphertext: false, checking: false, failed: false };
    fireEvent.click(screen.getByRole("button", { name: "notes.retry" }));

    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "notes.tab" })).toBeTruthy();
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(mocks.notesScreenMount).not.toHaveBeenCalled();
    expect(
      (
        mocks.messagePaneProps.mock.calls.at(-1)?.[0] as
          | { ciphertextCheckNonce?: number }
          | undefined
      )?.ciphertextCheckNonce,
    ).toBe(1);
    view.unmount();
  });
});
