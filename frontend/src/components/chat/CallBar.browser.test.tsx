import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { CallParticipant, SendQuality } from "../../lib/call/types";
import type { ChannelRow } from "../../lib/electric/types";
import { LocaleProvider } from "../i18n/LocaleProvider";
import { CallScreenProvider, useCallScreenSlot } from "../call/call-screen-context";
import { CallChannelLayout } from "../call/CallPane";
import { Toaster, toast } from "sonner";
import { CallBar } from "./CallBar";

// TanStack Router の Link をテスト用にモック
const mockNavigate = vi.fn();
vi.mock("@tanstack/react-router", () => ({
  useRouter: () => ({ navigate: mockNavigate }),
  Link: ({ children, className, ...props }: any) => (
    <a className={className} {...props}>
      {children}
    </a>
  ),
}));

const mockUsers = [
  {
    id: "user-alice",
    user_name: "alice",
    display_name: "Alice",
    avatar_url: undefined as string | undefined,
  },
  { id: "user-bob", user_name: "bob", display_name: "Bob" },
  { id: "user-charlie", user_name: "charlie", display_name: "Charlie" },
];

const mockMemberships = [
  { channel_id: "ch-dm", user_id: "user-alice" },
  { channel_id: "ch-dm", user_id: "user-bob" },
];

function videoDefaults() {
  return {
    currentSessionId: "00000000-0000-0000-0000-000000000001" as string | null,
    roomMode: "mesh" as "mesh" | "sfu",
    videoSupported: true,
    screenShareSupported: true,
    localCamera: null as MediaStreamTrack | null,
    localScreen: null as MediaStreamTrack | null,
    remoteVideos: new Map<
      string,
      { camera: MediaStreamTrack | null; screen: MediaStreamTrack | null }
    >(),
    toggleCamera: vi.fn(),
    toggleScreenShare: vi.fn(),
    stopScreenShare: vi.fn(),
    selectedCameraId: "",
    setCamera: vi.fn(),
    sendQuality: null as SendQuality | null,
    setRemoteVideoVisible: vi.fn(),
    setVideoDocument: vi.fn(),
    receivePausedVideo: new Set<string>() as ReadonlySet<string>,
  };
}

/** A live video track drawn on a canvas (no camera permission needed). */
function canvasTrack(): MediaStreamTrack {
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 36;
  canvas.getContext("2d")?.fillRect(0, 0, 64, 36);
  return canvas.captureStream(5).getVideoTracks()[0];
}

let mockCallState = {
  ...videoDefaults(),
  currentChannelId: "ch-1" as string | null,
  connectionState: "connected" as "idle" | "connecting" | "connected",
  isMuted: false,
  participants: [] as CallParticipant[],
  speakingUserIds: new Set<string>(),
  toggleMute: vi.fn(),
  leaveCall: vi.fn(),
};

const mockInviteRequest = vi.fn().mockResolvedValue({ ok: true });
let mockOutgoing: Array<Record<string, string>> = [];

vi.mock("../../hooks/useCallInvites", () => ({
  useCallInvites: () => ({ incoming: [], outgoing: mockOutgoing }),
  useCallInviteApi: () => ({ request: mockInviteRequest }),
}));

vi.mock("../../lib/call/call-context", () => ({
  useCall: () => mockCallState,
}));

vi.mock("../../hooks/useCurrentUser", () => ({
  useCurrentUser: () => ({
    currentUserId: "user-alice",
    isLoading: false,
    isAdmin: false,
    error: null,
  }),
}));

vi.mock("../../hooks/useRealtime", () => ({
  useAllUsers: () => ({ data: mockUsers }),
}));

vi.mock("../../lib/electric/collections-context", () => ({
  useCollections: () => ({
    users: {},
    channelUsers: {},
  }),
  useOptionalCollections: () => ({
    users: {},
    channelUsers: {},
  }),
}));

vi.mock("@tanstack/react-db", () => ({
  useLiveQuery: (fn: any) => {
    const q = {
      from: (target: any) => {
        if (target.users) return { data: mockUsers };
        if (target.channelUsers) return { data: mockMemberships };
        return { data: [] };
      },
    };
    const res = fn(q);
    return res ?? { data: [] };
  },
}));

const channels: ChannelRow[] = [
  {
    id: "ch-1",
    channel_name: "general",
    description: null,
    created_user_id: "user-alice",
    is_private: false,
    is_dm: false,
    created_at: "2026-01-01 00:00:00.000",
    updated_at: null,
    archive_at: null,
    imported_from_slack: false,
    slack_import_kind: null,
    slack_imported_at: null,
    deleted_at: null,
  },
  {
    id: "ch-dm",
    channel_name: "dm:user-alice:user-bob",
    description: null,
    created_user_id: "user-alice",
    is_private: true,
    is_dm: true,
    created_at: "2026-01-01 00:00:00.000",
    updated_at: null,
    archive_at: null,
    imported_from_slack: false,
    slack_import_kind: null,
    slack_imported_at: null,
    deleted_at: null,
  },
];

function renderCallBar(customChannels: ChannelRow[] = channels) {
  return render(
    <LocaleProvider>
      <CallBar channels={customChannels} />
    </LocaleProvider>,
  );
}

describe("CallBar browser tests", () => {
  beforeEach(() => {
    mockUsers[0].avatar_url = undefined;
    localStorage.clear();
    localStorage.setItem("zoo-locale", "ja");
    mockCallState = {
      ...videoDefaults(),
      currentChannelId: "ch-1",
      connectionState: "connected",
      isMuted: false,
      participants: [
        {
          session_id: "00000000-0000-0000-0000-000000000001",
          user_id: "user-alice",
          user_name: "alice",
          display_name: "Alice",
          is_muted: false,
          joined_at: "2026-01-01T00:00:00Z",
        },
      ],
      speakingUserIds: new Set<string>(),
      toggleMute: vi.fn(),
      leaveCall: vi.fn(),
    };
  });

  it("通話中の参加者と招待操作を表示し、退出できる", async () => {
    renderCallBar();

    expect(screen.getByText("general")).toBeDefined();
    expect(screen.getByText("1人が参加中")).toBeDefined();
    expect(screen.getByText("A")).toBeVisible();
    expect(screen.getByRole("button", { name: "メンバーを招待" })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "通話から退出" }));
    expect(mockCallState.leaveCall).toHaveBeenCalledTimes(1);
  });

  it("ミュートボタンで音声を切り替える", async () => {
    const user = userEvent.setup();
    renderCallBar();
    const muteBtn = screen.getByRole("button", { name: "ミュート" });
    await user.click(muteBtn);
    expect(mockCallState.toggleMute).toHaveBeenCalledTimes(1);
  });
});

describe("CallBar の招待", () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem("zoo-locale", "ja");
    mockInviteRequest.mockClear();
    mockOutgoing = [];
    mockCallState = {
      ...videoDefaults(),
      currentChannelId: "ch-1",
      connectionState: "connected",
      isMuted: false,
      participants: [],
      speakingUserIds: new Set<string>(),
      toggleMute: vi.fn(),
      leaveCall: vi.fn(),
    };
  });

  it("呼び出し中の相手を表示し、取り消せる", async () => {
    mockCallState.currentChannelId = "ch-dm";
    mockOutgoing = [
      {
        id: "00000000-0000-4000-8000-000000000001",
        channel_id: "ch-dm",
        inviter_id: "user-alice",
        invitee_id: "user-bob",
        status: "pending",
      },
    ];
    renderCallBar();
    expect(screen.getByText("Bob さんを呼び出し中…")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Bob さんの呼び出しを取り消す" }));
    expect(mockInviteRequest).toHaveBeenCalledWith(
      "/api/call-invites/00000000-0000-4000-8000-000000000001/cancel",
      { method: "POST" },
    );
  });
});

describe("CallBar の映像", () => {
  const self = {
    session_id: "00000000-0000-0000-0000-000000000001",
    user_id: "user-alice",
    user_name: "alice",
    display_name: "Alice",
    is_muted: false,
    joined_at: "2026-01-01T00:00:00Z",
  };
  const bob = {
    session_id: "00000000-0000-0000-0000-000000000002",
    user_id: "user-bob",
    user_name: "bob",
    display_name: "Bob",
    is_muted: false,
    joined_at: "2026-01-01T00:00:01Z",
  };

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem("zoo-locale", "ja");
    mockOutgoing = [];
    mockCallState = {
      ...videoDefaults(),
      currentChannelId: "ch-1",
      connectionState: "connected",
      isMuted: false,
      participants: [self, bob],
      speakingUserIds: new Set<string>(),
      toggleMute: vi.fn(),
      leaveCall: vi.fn(),
    };
  });

  it("カメラと画面共有のボタンで切り替える", async () => {
    renderCallBar();
    await userEvent.click(screen.getByRole("button", { name: "カメラをオンにする" }));
    expect(mockCallState.toggleCamera).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole("button", { name: "画面を共有する" }));
    expect(mockCallState.toggleScreenShare).toHaveBeenCalledTimes(1);
    // 映像がなければパネルは出ない
    expect(screen.queryByRole("region", { name: "映像" })).toBeNull();
  });

  it("相手のタイルが画面に出ているかを知らせ、パネルを畳んだら出ていないと知らせる", async () => {
    const remoteScreen = canvasTrack();
    mockCallState.participants = [self, { ...bob, is_screen_sharing: true }];
    mockCallState.remoteVideos = new Map([
      [bob.session_id, { camera: null, screen: remoteScreen }],
    ]);
    renderCallBar();
    const visible = mockCallState.setRemoteVideoVisible;
    await vi.waitFor(() =>
      expect(visible).toHaveBeenLastCalledWith(bob.session_id, "screen", true),
    );
    await userEvent.click(screen.getByRole("button", { name: "映像を隠す" }));
    await vi.waitFor(() =>
      expect(visible).toHaveBeenLastCalledWith(bob.session_id, "screen", false),
    );
  });
});

/** 通話の画面を差し込むチャンネルの画面の代わり。 */
function ChannelStub({ channelId, chatTarget }: { channelId: string; chatTarget?: string }) {
  const slot = useCallScreenSlot(channelId, chatTarget);
  return (
    <CallChannelLayout
      chatOpen={slot.chatOpen}
      chat={<p>チャンネル {channelId} の本文</p>}
      call={slot.shown ? <div ref={slot.ref} className="flex min-h-0 flex-1" /> : null}
    />
  );
}

describe("通話の画面", () => {
  const self = {
    session_id: "00000000-0000-0000-0000-000000000001",
    user_id: "user-alice",
    user_name: "alice",
    display_name: "Alice",
    is_muted: false,
    joined_at: "2026-01-01T00:00:00Z",
  };
  const bob = {
    session_id: "00000000-0000-0000-0000-000000000002",
    user_id: "user-bob",
    user_name: "bob",
    display_name: "Bob",
    is_muted: false,
    joined_at: "2026-01-01T00:00:01Z",
  };

  function renderShell(channelId: string | null, chatTarget?: string) {
    const ui = (id: string | null, target?: string) => (
      <LocaleProvider>
        <CallScreenProvider>
          {id ? <ChannelStub channelId={id} chatTarget={target} /> : null}
          <CallBar channels={channels} />
          <Toaster />
        </CallScreenProvider>
      </LocaleProvider>
    );
    const result = render(ui(channelId, chatTarget));
    return {
      ...result,
      show: (id: string | null, target?: string) => result.rerender(ui(id, target)),
    };
  }

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem("zoo-locale", "ja");
    mockOutgoing = [];
    mockNavigate.mockReset();
    // 前のテストの案内を持ち越さない
    toast.dismiss();
    mockCallState = {
      ...videoDefaults(),
      currentChannelId: "ch-1",
      connectionState: "connected",
      isMuted: false,
      participants: [self, bob],
      speakingUserIds: new Set<string>(),
      toggleMute: vi.fn(),
      leaveCall: vi.fn(),
    };
  });

  it("小さくすると右下に戻し、通話バーの拡大のボタンでもう一度開く", async () => {
    renderShell("ch-1");
    const pane = await screen.findByRole("region", { name: "通話" });
    // 見出しのボタン（低い画面で下端に出すものは、CSS の container query で出し分ける）
    await userEvent.click(
      within(pane).getAllByRole("button", { name: "通話の画面を閉じて小さく表示" })[0],
    );
    await waitFor(() => expect(screen.queryByRole("region", { name: "通話" })).toBeNull());
    expect(screen.getByText("チャンネル ch-1 の本文")).toBeVisible();
    await userEvent.click(screen.getByLabelText("通話の画面を開く"));
    expect(await screen.findByRole("region", { name: "通話" })).toBeDefined();
  });

  it("ほかの人が画面共有を始めたら、通話の画面を出していないときだけ案内する", async () => {
    const { rerender } = render(
      <LocaleProvider>
        <CallScreenProvider>
          <CallBar channels={channels} />
          <Toaster />
        </CallScreenProvider>
      </LocaleProvider>,
    );
    // 通話に入った時点の状態では案内しない
    expect(screen.queryByText("Bobさんが画面共有を始めました")).toBeNull();
    mockCallState = { ...mockCallState, participants: [self, { ...bob, is_screen_sharing: true }] };
    await act(async () => {
      rerender(
        <LocaleProvider>
          <CallScreenProvider>
            <CallBar channels={channels} />
            <Toaster />
          </CallScreenProvider>
        </LocaleProvider>,
      );
    });
    expect(await screen.findByText("Bobさんが画面共有を始めました")).toBeDefined();
    await userEvent.click(screen.getByRole("button", { name: "通話の画面を開く" }));
    expect(mockNavigate).toHaveBeenCalledWith({
      to: "/channels/$channelId",
      params: { channelId: "ch-1" },
    });
  });

  it("相手がカメラを切ってアバターに替わったら、映像が出ていないと知らせる", async () => {
    mockCallState = {
      ...mockCallState,
      participants: [self, { ...bob, is_video_on: true }],
      remoteVideos: new Map([[bob.session_id, { camera: canvasTrack(), screen: null }]]),
    };
    const { show } = renderShell("ch-1");
    await screen.findByRole("region", { name: "通話" });
    const setVisible = mockCallState.setRemoteVideoVisible;
    await waitFor(() => expect(setVisible).toHaveBeenCalledWith(bob.session_id, "camera", true));
    mockCallState = {
      ...mockCallState,
      participants: [self, bob],
      remoteVideos: new Map([[bob.session_id, { camera: null, screen: null }]]),
    };
    show("ch-1");
    await waitFor(() =>
      expect(setVisible).toHaveBeenLastCalledWith(bob.session_id, "camera", false),
    );
  });

  it("タイルを全画面で出している間は、画面共有が始まっても並べ方を変えない", async () => {
    mockCallState = {
      ...mockCallState,
      participants: [self, { ...bob, is_video_on: true }],
      remoteVideos: new Map([[bob.session_id, { camera: canvasTrack(), screen: null }]]),
    };
    const { show } = renderShell("ch-1");
    await screen.findByRole("region", { name: "通話" });
    const bobTile = screen.getByRole("figure", { name: "Bob" });
    // 全画面に入った（要素の全画面は利用者の操作がないと開けないので、状態だけを作る）
    const fullscreen = vi
      .spyOn(document, "fullscreenElement", "get")
      .mockReturnValue(bobTile as Element);
    try {
      await act(async () => document.dispatchEvent(new Event("fullscreenchange")));
      mockCallState = {
        ...mockCallState,
        participants: [self, { ...bob, is_video_on: true, is_screen_sharing: true }],
        remoteVideos: new Map([[bob.session_id, { camera: canvasTrack(), screen: canvasTrack() }]]),
      };
      show("ch-1");
      expect(await screen.findByRole("figure", { name: "Bob の画面" })).toBeDefined();
      // 作り直していない（作り直すと全画面が解ける）
      expect(screen.getByRole("figure", { name: "Bob" })).toBe(bobTile);
      // 全画面の間は、タイルを押しても注目を変えない（抜けたときに並べ方が替わらないように）
      expect(screen.queryByRole("button", { name: "Bob の画面を大きく表示" })).toBeNull();
      expect(screen.queryByRole("button", { name: "一覧の表示に戻す" })).toBeNull();
    } finally {
      fullscreen.mockRestore();
    }
    // 全画面を抜けたら、画面共有を大きく出す
    await act(async () => document.dispatchEvent(new Event("fullscreenchange")));
    expect(screen.getByRole("button", { name: "一覧の表示に戻す" })).toBeDefined();
  });

  it("下の列のタイルを全画面で出している間に画面共有が終わっても、タイルを作り直さない", async () => {
    mockCallState = {
      ...mockCallState,
      participants: [self, { ...bob, is_video_on: true, is_screen_sharing: true }],
      remoteVideos: new Map([[bob.session_id, { camera: canvasTrack(), screen: canvasTrack() }]]),
    };
    const { show } = renderShell("ch-1");
    await screen.findByRole("figure", { name: "Bob の画面" });
    const bobTile = screen.getByRole("figure", { name: "Bob" });
    const fullscreen = vi
      .spyOn(document, "fullscreenElement", "get")
      .mockReturnValue(bobTile as Element);
    try {
      await act(async () => document.dispatchEvent(new Event("fullscreenchange")));
      mockCallState = {
        ...mockCallState,
        participants: [self, { ...bob, is_video_on: true }],
        remoteVideos: new Map([[bob.session_id, { camera: canvasTrack(), screen: null }]]),
      };
      show("ch-1");
      await waitFor(() => expect(screen.queryByRole("figure", { name: "Bob の画面" })).toBeNull());
      expect(screen.getByRole("figure", { name: "Bob" })).toBe(bobTile);
    } finally {
      fullscreen.mockRestore();
    }
    // 全画面を抜けたら、一覧に戻す
    await act(async () => document.dispatchEvent(new Event("fullscreenchange")));
    expect(screen.getByRole("button", { name: "Bobを大きく表示" })).toBeDefined();
  });

  it("別のウィンドウに通話の画面を出し、メインのウィンドウに戻す", async () => {
    // 別のウィンドウの代わりに、同じオリジンの iframe の文書へ描かせる
    const frame = document.createElement("iframe");
    document.body.append(frame);
    const win = frame.contentWindow as Window;
    const open = vi.spyOn(window, "open").mockReturnValue(win);
    const pip = Object.getOwnPropertyDescriptor(window, "documentPictureInPicture");
    Object.defineProperty(window, "documentPictureInPicture", {
      value: undefined,
      configurable: true,
    });
    try {
      renderShell("ch-1");
      const pane = await screen.findByRole("region", { name: "通話" });
      await userEvent.click(within(pane).getAllByRole("button", { name: "別ウィンドウで開く" })[0]);
      expect(open).toHaveBeenCalledWith("about:blank", "zoo-call-window", expect.any(String));
      const popped = within(win.document.body);
      const windowPane = await popped.findByRole("region", { name: "通話" });
      expect(win.document.title).toBe("通話 - general");
      // 映像を止めてもらうかは、別のウィンドウが見えているかで決める
      expect(mockCallState.setVideoDocument).toHaveBeenLastCalledWith(win.document);
      // メインのウィンドウには、通話の画面を出さず、通話バーを残す
      expect(screen.queryByRole("region", { name: "通話" })).toBeNull();
      expect(screen.getByLabelText("通話の画面を開く")).toBeDefined();
      expect(screen.getByText("チャンネル ch-1 の本文")).toBeVisible();
      // 別のウィンドウにはチャットのボタンを出さない。ポップオーバーはそのウィンドウに開く
      expect(within(windowPane).queryByRole("button", { name: "チャットを表示" })).toBeNull();
      await userEvent.click(within(windowPane).getByRole("button", { name: "その他の操作" }));
      const item = await popped.findByRole("button", { name: "オーディオデバイス" });
      expect(item.ownerDocument).toBe(win.document);
      // 画面共有は、押したウィンドウで画面を選ぶ（メインのウィンドウには操作の許可がない）
      const activation = vi.spyOn(navigator.userActivation, "isActive", "get");
      activation.mockReturnValue(false);
      await userEvent.click(within(windowPane).getByRole("button", { name: "画面を共有する" }));
      expect(mockCallState.toggleScreenShare).toHaveBeenLastCalledWith(win.navigator.mediaDevices);
      activation.mockRestore();
      // 戻すと、チャンネルの画面に通話の画面が戻る
      await userEvent.click(
        within(windowPane).getAllByRole("button", { name: "メインのウィンドウに戻す" })[0],
      );
      expect(await screen.findByRole("region", { name: "通話" })).toBeDefined();
      expect(popped.queryByRole("region", { name: "通話" })).toBeNull();
      expect(mockCallState.setVideoDocument).toHaveBeenLastCalledWith(null);
    } finally {
      open.mockRestore();
      if (pip) Object.defineProperty(window, "documentPictureInPicture", pip);
      else delete (window as { documentPictureInPicture?: unknown }).documentPictureInPicture;
      frame.remove();
    }
  });

  it("別のウィンドウで画面の選択を取り消し、メインで共有を始めたら、閉じても止めない", async () => {
    const frame = document.createElement("iframe");
    document.body.append(frame);
    const win = frame.contentWindow as Window;
    const open = vi.spyOn(window, "open").mockReturnValue(win);
    const pip = Object.getOwnPropertyDescriptor(window, "documentPictureInPicture");
    Object.defineProperty(window, "documentPictureInPicture", {
      value: undefined,
      configurable: true,
    });
    try {
      const { show } = renderShell("ch-1");
      const pane = await screen.findByRole("region", { name: "通話" });
      await userEvent.click(within(pane).getAllByRole("button", { name: "別ウィンドウで開く" })[0]);
      const windowPane = await within(win.document.body).findByRole("region", { name: "通話" });
      // 別のウィンドウで押したが、画面の選択を取り消した（共有は始まらない）
      const activation = vi.spyOn(navigator.userActivation, "isActive", "get");
      activation.mockReturnValue(false);
      await userEvent.click(within(windowPane).getByRole("button", { name: "画面を共有する" }));
      // メインのウィンドウの通話バーから始めた（メインのウィンドウに操作の許可がある）
      activation.mockReturnValue(true);
      await userEvent.click(screen.getByRole("button", { name: "画面を共有する" }));
      activation.mockRestore();
      expect(mockCallState.toggleScreenShare).toHaveBeenLastCalledWith(undefined);
      mockCallState = { ...mockCallState, localScreen: canvasTrack() };
      show("ch-1");
      await act(async () => win.dispatchEvent(new Event("pagehide")));
      expect(await screen.findByRole("region", { name: "通話" })).toBeDefined();
      expect(mockCallState.stopScreenShare).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
      if (pip) Object.defineProperty(window, "documentPictureInPicture", pip);
      else delete (window as { documentPictureInPicture?: unknown }).documentPictureInPicture;
      frame.remove();
    }
  });

  it("通話の画面の部品が外れたら、別のウィンドウを閉じる", async () => {
    const frame = document.createElement("iframe");
    document.body.append(frame);
    const win = frame.contentWindow as Window;
    const close = vi.spyOn(win, "close");
    const open = vi.spyOn(window, "open").mockReturnValue(win);
    const pip = Object.getOwnPropertyDescriptor(window, "documentPictureInPicture");
    Object.defineProperty(window, "documentPictureInPicture", {
      value: undefined,
      configurable: true,
    });
    try {
      const { unmount } = renderShell("ch-1");
      const pane = await screen.findByRole("region", { name: "通話" });
      await userEvent.click(within(pane).getAllByRole("button", { name: "別ウィンドウで開く" })[0]);
      await within(win.document.body).findByRole("region", { name: "通話" });
      expect(close).not.toHaveBeenCalled();
      unmount();
      expect(close).toHaveBeenCalled();
    } finally {
      open.mockRestore();
      close.mockRestore();
      if (pip) Object.defineProperty(window, "documentPictureInPicture", pip);
      else delete (window as { documentPictureInPicture?: unknown }).documentPictureInPicture;
      frame.remove();
    }
  });

  it("別のウィンドウのタイルは、そのウィンドウで見えているかを確かめる", async () => {
    mockCallState = {
      ...mockCallState,
      participants: [self, { ...bob, is_video_on: true }],
      remoteVideos: new Map([[bob.session_id, { camera: canvasTrack(), screen: null }]]),
    };
    const frame = document.createElement("iframe");
    // 別のウィンドウと同じ大きさにする（既定の 300×150 では、タイルが表示域の外に出る）
    frame.style.cssText = "position: fixed; inset: 0; width: 480px; height: 400px";
    document.body.append(frame);
    const win = frame.contentWindow as Window & typeof globalThis;
    // メインのウィンドウの観測器では、独立したウィンドウのタイルは交差しない
    const observed: Document[] = [];
    const Real = win.IntersectionObserver;
    win.IntersectionObserver = class extends Real {
      observe(target: Element) {
        observed.push(target.ownerDocument);
        super.observe(target);
      }
    };
    const open = vi.spyOn(window, "open").mockReturnValue(win);
    const pip = Object.getOwnPropertyDescriptor(window, "documentPictureInPicture");
    Object.defineProperty(window, "documentPictureInPicture", {
      value: undefined,
      configurable: true,
    });
    try {
      renderShell("ch-1");
      const pane = await screen.findByRole("region", { name: "通話" });
      await userEvent.click(within(pane).getAllByRole("button", { name: "別ウィンドウで開く" })[0]);
      await within(win.document.body).findByRole("figure", { name: "Bob" });
      await waitFor(() => expect(observed).toContain(win.document));
      await waitFor(() =>
        expect(mockCallState.setRemoteVideoVisible).toHaveBeenLastCalledWith(
          bob.session_id,
          "camera",
          true,
        ),
      );
    } finally {
      open.mockRestore();
      if (pip) Object.defineProperty(window, "documentPictureInPicture", pip);
      else delete (window as { documentPictureInPicture?: unknown }).documentPictureInPicture;
      frame.remove();
    }
  });

  it("別のウィンドウを閉じたら、メインのウィンドウに戻す", async () => {
    const frame = document.createElement("iframe");
    document.body.append(frame);
    const win = frame.contentWindow as Window;
    const open = vi.spyOn(window, "open").mockReturnValue(win);
    const pip = Object.getOwnPropertyDescriptor(window, "documentPictureInPicture");
    Object.defineProperty(window, "documentPictureInPicture", {
      value: undefined,
      configurable: true,
    });
    try {
      const { show } = renderShell("ch-1");
      const pane = await screen.findByRole("region", { name: "通話" });
      await userEvent.click(within(pane).getAllByRole("button", { name: "別ウィンドウで開く" })[0]);
      const windowPane = await within(win.document.body).findByRole("region", { name: "通話" });
      // 別のウィンドウで画面共有を始めた
      const activation = vi.spyOn(navigator.userActivation, "isActive", "get");
      activation.mockReturnValue(false);
      await userEvent.click(within(windowPane).getByRole("button", { name: "画面を共有する" }));
      activation.mockRestore();
      mockCallState = { ...mockCallState, localScreen: canvasTrack() };
      show("ch-1");
      expect(mockCallState.stopScreenShare).not.toHaveBeenCalled();
      await act(async () => win.dispatchEvent(new Event("pagehide")));
      expect(await screen.findByRole("region", { name: "通話" })).toBeDefined();
      // そのウィンドウで取った共有は、閉じたら止める
      expect(mockCallState.stopScreenShare).toHaveBeenCalledTimes(1);
    } finally {
      open.mockRestore();
      if (pip) Object.defineProperty(window, "documentPictureInPicture", pip);
      else delete (window as { documentPictureInPicture?: unknown }).documentPictureInPicture;
      frame.remove();
    }
  });
});
