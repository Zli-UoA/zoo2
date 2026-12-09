import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { startMockServer } from "../../test/browser-setup";

import type { CallParticipant, SendQuality } from "../../lib/call/types";
import type { ChannelRow } from "../../lib/electric/types";
import { LocaleProvider } from "../i18n/LocaleProvider";
import { CallBar } from "./CallBar";

// TanStack Router の Link をテスト用にモック
vi.mock("@tanstack/react-router", () => ({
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
    selectedCameraId: "",
    setCamera: vi.fn(),
    sendQuality: null as SendQuality | null,
    setRemoteVideoVisible: vi.fn(),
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

  it("idle 状態では何も描画されないこと", () => {
    mockCallState.connectionState = "idle";
    const { container } = renderCallBar();
    expect(container.querySelector("aside")).toBeNull();
  });

  it("connecting 状態で接続中インジケータと文言が表示されること", () => {
    mockCallState.connectionState = "connecting";
    renderCallBar();

    const aside = screen.getByRole("complementary", { name: "通話中" });
    expect(aside).toBeDefined();
    expect(screen.getByText("接続中…")).toBeDefined();
    expect(screen.getByText("general")).toBeDefined();
  });

  it("connected 状態でチャンネル名と参加者数が表示されること", () => {
    renderCallBar();

    expect(screen.getByText("general")).toBeDefined();
    expect(screen.getByText("1人が参加中")).toBeDefined();
    // アリスの頭文字 'A' のアバターが表示されていること
    expect(screen.getByText("A")).toBeDefined();
  });

  it("参加者IDに対応するユーザー画像を表示する", async () => {
    await startMockServer();
    mockUsers[0].avatar_url = "https://www.gstatic.com/avatar.png";
    renderCallBar();
    const avatar = screen.getByTitle("Alice");
    await waitFor(() => expect(avatar.querySelector("img")?.naturalWidth).toBeGreaterThan(0));
    expect(avatar.querySelector("img")).toHaveAttribute("src", mockUsers[0].avatar_url);
  });

  it("DM 通話時に内部チャンネル名ではなく相手の表示名が解決されて表示されること", () => {
    mockCallState.currentChannelId = "ch-dm";
    renderCallBar();

    // 内部名の "dm:user-alice:user-bob" ではなく、解決された相手の名前 "Bob" が表示されること
    expect(screen.queryByText("dm:user-alice:user-bob")).toBeNull();
    expect(screen.getByText("Bob")).toBeDefined();
  });

  it("ミュート状態の表示とトグル操作が動作すること", async () => {
    const user = userEvent.setup();
    mockCallState.isMuted = false;
    renderCallBar();

    const muteBtn = screen.getByRole("button", { name: "ミュート" });
    expect(muteBtn).toBeDefined();
    await user.click(muteBtn);
    expect(mockCallState.toggleMute).toHaveBeenCalledTimes(1);
  });

  it("ミュート中状態ではミュート解除ボタンが表示されること", async () => {
    const user = userEvent.setup();
    mockCallState.isMuted = true;
    renderCallBar();

    const unmuteBtn = screen.getByRole("button", { name: "ミュート解除" });
    expect(unmuteBtn).toBeDefined();
    await user.click(unmuteBtn);
    expect(mockCallState.toggleMute).toHaveBeenCalledTimes(1);
  });

  it("発話中ユーザーのアバターにリングスタイルが付与されること", () => {
    mockCallState.speakingUserIds = new Set(["user-alice"]);
    renderCallBar();

    const avatar = screen.getByTitle("Alice (発話中)");
    expect(avatar.className).toContain("ring-2 ring-success");
  });

  it("複数参加者のアバターが表示されること", () => {
    mockCallState.participants = [
      {
        session_id: "00000000-0000-0000-0000-000000000001",
        user_id: "user-alice",
        user_name: "alice",
        display_name: "Alice",
        is_muted: false,
        joined_at: "2026-01-01T00:00:00Z",
      },
      {
        session_id: "00000000-0000-0000-0000-000000000002",
        user_id: "user-bob",
        user_name: "bob",
        display_name: "Bob",
        is_muted: true,
        joined_at: "2026-01-01T00:00:01Z",
      },
      {
        session_id: "00000000-0000-0000-0000-000000000003",
        user_id: "user-charlie",
        user_name: "charlie",
        display_name: "Charlie",
        is_muted: false,
        joined_at: "2026-01-01T00:00:02Z",
      },
    ];

    renderCallBar();

    expect(screen.getByText("3人が参加中")).toBeDefined();
    expect(screen.getByText("A")).toBeDefined();
    expect(screen.getByText("B")).toBeDefined();
    expect(screen.getByText("C")).toBeDefined();

    // Bob はミュート中
    expect(screen.getByTitle("Bob (ミュート中)")).toBeDefined();
  });

  it("退出ボタンをクリックすると leaveCall が呼ばれること", async () => {
    const user = userEvent.setup();
    renderCallBar();

    const leaveBtn = screen.getByRole("button", { name: "通話から退出" });
    expect(leaveBtn).toBeDefined();
    await user.click(leaveBtn);
    expect(mockCallState.leaveCall).toHaveBeenCalledTimes(1);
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

  it("チャンネルの通話には招待のボタンが出る", () => {
    renderCallBar();
    expect(screen.getByRole("button", { name: "メンバーを招待" })).toBeTruthy();
  });

  it("DM の通話には招待のボタンが出ない（相手は自動で呼ばれる）", () => {
    mockCallState.currentChannelId = "ch-dm";
    renderCallBar();
    expect(screen.queryByRole("button", { name: "メンバーを招待" })).toBeNull();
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

  it("別のチャンネルへの呼び出しは表示しない", () => {
    mockOutgoing = [
      {
        id: "00000000-0000-4000-8000-000000000002",
        channel_id: "ch-dm",
        inviter_id: "user-alice",
        invitee_id: "user-bob",
        status: "pending",
      },
    ];
    renderCallBar();
    expect(screen.queryByText("Bob さんを呼び出し中…")).toBeNull();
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

  it("映像に対応していないクライアントにはボタンを出さない", () => {
    mockCallState.videoSupported = false;
    renderCallBar();
    expect(screen.queryByRole("button", { name: "カメラをオンにする" })).toBeNull();
  });

  it("SFU の部屋ではボタンを無効にし、理由を示す", () => {
    mockCallState.roomMode = "sfu";
    mockCallState.participants = [{ ...bob, is_video_on: true }];
    renderCallBar();
    const buttons = screen.getAllByRole("button", { name: "大人数の通話では映像を使えません" });
    expect(buttons).toHaveLength(2);
    for (const b of buttons) expect(b).toBeDisabled();
    // SFU の部屋では映像を出さない
    expect(screen.queryByRole("region", { name: "映像" })).toBeNull();
  });

  it("画面を共有できない環境では、共有のボタンを無効にして理由を示す", () => {
    mockCallState.screenShareSupported = false;
    renderCallBar();
    expect(
      screen.getByRole("button", { name: "このアプリでは画面を共有できません" }),
    ).toBeDisabled();
  });

  it("自分のカメラと、相手の画面共有をパネルに出す", () => {
    const camera = canvasTrack();
    const remoteScreen = canvasTrack();
    mockCallState.localCamera = camera;
    mockCallState.participants = [
      { ...self, is_video_on: true },
      { ...bob, is_screen_sharing: true },
    ];
    mockCallState.remoteVideos = new Map([
      [bob.session_id, { camera: null, screen: remoteScreen }],
    ]);
    renderCallBar();
    expect(screen.getByRole("region", { name: "映像" })).toBeDefined();
    expect(screen.getByRole("figure", { name: "Alice" })).toBeDefined();
    expect(screen.getByRole("figure", { name: "Bob の画面" })).toBeDefined();
    expect(screen.getByRole("button", { name: "カメラをオフにする" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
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

  it("受信が追いつかず止めてもらっている相手のカメラには、理由を出す", () => {
    mockCallState.participants = [self, { ...bob, is_video_on: true }];
    mockCallState.remoteVideos = new Map([[bob.session_id, { camera: null, screen: null }]]);
    mockCallState.receivePausedVideo = new Set([bob.session_id]);
    renderCallBar();
    expect(
      screen.getByText("受信が追いつかないため、この人のカメラ映像を止めています"),
    ).toBeDefined();
  });

  it("映像の m-line がない相手の映像は出さない", () => {
    mockCallState.participants = [self, { ...bob, is_video_on: true }];
    renderCallBar();
    expect(screen.queryByRole("figure", { name: "Bob" })).toBeNull();
  });

  it("画面を共有している間は、そのことを示す", () => {
    mockCallState.localScreen = canvasTrack();
    mockCallState.participants = [{ ...self, is_screen_sharing: true }, bob];
    renderCallBar();
    expect(screen.getByText("画面を共有しています")).toBeDefined();
    expect(screen.getByRole("button", { name: "画面の共有を止める" })).toBeDefined();
  });

  it("送信の段階を下げたら、自分のタイルに理由を出す", () => {
    mockCallState.localCamera = canvasTrack();
    mockCallState.sendQuality = { camera: "paused", screen: null };
    mockCallState.participants = [{ ...self, is_video_on: true }, bob];
    renderCallBar();
    expect(screen.getByText("回線が不安定な相手へのカメラ映像を止めています")).toBeDefined();
  });

  it("カメラと画面の段階は、それぞれのタイルに出す", () => {
    mockCallState.localCamera = canvasTrack();
    mockCallState.localScreen = canvasTrack();
    mockCallState.sendQuality = { camera: "high", screen: "paused" };
    mockCallState.participants = [{ ...self, is_video_on: true, is_screen_sharing: true }, bob];
    renderCallBar();
    expect(
      screen.getByText("回線が不安定なため、画面共有のコマ数を大きく下げて続けています"),
    ).toBeDefined();
    expect(screen.queryByText("回線が不安定な相手へのカメラ映像を止めています")).toBeNull();
  });

  it("音声を守るために映像を止めたら、カメラと画面のタイルにそのことを出す", () => {
    mockCallState.localCamera = canvasTrack();
    mockCallState.localScreen = canvasTrack();
    mockCallState.sendQuality = { camera: "audio", screen: "audio" };
    mockCallState.participants = [{ ...self, is_video_on: true, is_screen_sharing: true }, bob];
    renderCallBar();
    // カメラと画面のタイルそれぞれに、アバターを出し、理由はホバー・フォーカスで出す
    expect(
      screen.getAllByRole("img", { name: "回線が不安定なため、音声を優先して映像を止めています" }),
    ).toHaveLength(2);
  });

  it("映像の段階の通知は、変わる前から置いたライブリージョンで行う", () => {
    mockCallState.localCamera = canvasTrack();
    mockCallState.sendQuality = { camera: "high", screen: null };
    mockCallState.participants = [{ ...self, is_video_on: true }, bob];
    const view = renderCallBar();
    const tile = () => within(screen.getByRole("figure", { name: "Alice" }));
    const status = tile().getByRole("status");
    expect(status.textContent).toBe("");
    mockCallState.sendQuality = { camera: "audio", screen: null };
    view.rerender(
      <LocaleProvider>
        <CallBar channels={channels} />
      </LocaleProvider>,
    );
    // 同じ要素の文言が変わる（新しく現れた要素の内容は読み上げない読み上げソフトがある）
    expect(tile().getByRole("status")).toBe(status);
    expect(status.textContent).toBe("回線が不安定なため、音声を優先して映像を止めています");
  });

  it("一部の相手だけ映像を止めたら、プレビューは出したまま、そのことを出す", () => {
    mockCallState.localCamera = canvasTrack();
    mockCallState.sendQuality = { camera: "audioSome", screen: null };
    mockCallState.participants = [{ ...self, is_video_on: true }, bob];
    renderCallBar();
    expect(
      screen.getByText("回線が不安定な相手には、音声を優先して映像を止めています"),
    ).toBeDefined();
    expect(
      screen.queryByRole("img", { name: "回線が不安定なため、音声を優先して映像を止めています" }),
    ).toBeNull();
  });
});
