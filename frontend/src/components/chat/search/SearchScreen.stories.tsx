import type { Meta, StoryObj } from "@storybook/react-vite";
import { http, HttpResponse } from "msw";
import { expect, fn, screen, userEvent, waitFor, within } from "storybook/test";

import { userAvatarHandler } from "../../../../.storybook/avatar-fixtures";
import {
  storyChannels,
  storyCollections,
  storyDmChannels,
  storyDmMembers,
} from "../../../../.storybook/fixtures";
import { playForImplementation } from "../../../../.storybook/play-for-implementation";
import { StoryShell } from "../../../../.storybook/shell";
import { storySurfaces } from "../../../../.storybook/story-surfaces";
import { type SearchFileItem, type SearchMessageItem, type SearchPage } from "./globalSearch";
import { SearchScreen } from "./SearchScreen";

const general = storyChannels[0]!;
const author = (id: string, name: string, extra: { is_bot?: boolean; app_id?: string } = {}) => ({
  id,
  user_name: id.replace("user-", ""),
  display_name: name,
  avatar_url: `https://avater.zliusercontent.com/story-${id}.png`,
  is_bot: extra.is_bot ?? false,
  app_id: extra.app_id ?? null,
});

const messageItems: SearchMessageItem[] = [
  {
    id: "search-message-1",
    channel_id: general.id,
    channel_name: general.channel_name,
    is_dm: false,
    parent_id: null,
    user_id: "user-alice",
    author: author("user-alice", "Alice"),
    emojis: {},
    snippet: "明日の**会議**の資料を共有しました。確認をお願いします 🙏",
    created_at: "2026-11-20T09:15:00.000",
  },
  {
    id: "search-message-2",
    channel_id: "channel-design",
    channel_name: "design",
    is_dm: false,
    parent_id: "thread-root-1",
    user_id: "user-bob",
    author: author("user-bob", "Bob"),
    emojis: {},
    snippet: "…会議で出た配色の案を、このスレッドにまとめています。",
    created_at: "2026-11-18T14:02:00.000",
  },
  {
    id: "search-message-3",
    channel_id: storyDmChannels[0]!.id,
    channel_name: storyDmChannels[0]!.channel_name,
    is_dm: true,
    parent_id: null,
    user_id: "user-bob",
    author: author("user-bob", "Bob"),
    emojis: {},
    snippet: "会議の前に 5 分だけ話せますか？",
    created_at: "2026-11-02T08:00:00.000",
  },
  {
    id: "search-message-4",
    channel_id: general.id,
    channel_name: general.channel_name,
    is_dm: false,
    parent_id: null,
    user_id: "user-reminder-app",
    author: author("user-reminder-app", "Reminder", { is_bot: true, app_id: "app-reminder" }),
    emojis: {},
    snippet: "10:00 から定例会議です。",
    created_at: "2026-10-30T00:55:00.000",
  },
];
const olderMessage: SearchMessageItem = {
  ...messageItems[0]!,
  id: "search-message-older",
  snippet: "昨年の会議メモ",
  created_at: "2025-06-01T03:00:00.000",
};

const fileItems: SearchFileItem[] = [
  {
    id: "search-file-1",
    message_id: "message-with-file-1",
    channel_id: general.id,
    channel_name: general.channel_name,
    is_dm: false,
    parent_id: null,
    user_id: "user-alice",
    author: author("user-alice", "Alice"),
    file_name: "会議資料_2026年11月.pdf",
    content_type: "application/pdf",
    file_size: 2_457_600,
    width: null,
    height: null,
    is_sensitive: false,
    snippet: "会議資料_2026年11月.pdf",
    created_at: "2026-11-19T10:00:00.000",
  },
  {
    id: "search-file-2",
    message_id: "message-with-file-2",
    channel_id: "channel-design",
    channel_name: "design",
    is_dm: false,
    parent_id: "thread-root-1",
    user_id: "user-bob",
    author: author("user-bob", "Bob"),
    file_name: "会議ホワイトボード.png",
    content_type: "image/png",
    file_size: 384_000,
    width: 1600,
    height: 900,
    is_sensitive: false,
    snippet: "会議ホワイトボード.png",
    created_at: "2026-11-12T06:30:00.000",
  },
];

/** リクエストを記録して、Story ごとの応答を返す。 */
let requests: URL[] = [];
function searchHandler(respond: (url: URL) => Promise<Response> | Response) {
  return http.get("*/api/search", ({ request }) => {
    const url = new URL(request.url);
    requests.push(url);
    return respond(url);
  });
}
const json = (page: SearchPage) => HttpResponse.json(page);
const resetRequests = () => {
  requests = [];
};

const regionName = "検索";
/** 検索語の `<mark>` で文字が分かれていても、要素の文字全体で探す（いちばん内側の要素だけ）。 */
const fullText = (text: string) => (_: string, element: Element | null) =>
  element?.textContent === text &&
  ![...element.children].some((child) => child.textContent === text);
async function results() {
  const region = await screen.findByRole("region", { name: regionName });
  await waitFor(() => expect(within(region).queryByRole("status")).not.toBeInTheDocument());
  return within(region);
}

const meta = {
  title: "Pages/Search",
  component: SearchScreen,
  parameters: {
    a11y: { test: "error" },
    collections: {
      ...storyCollections,
      channels: [...storyChannels, ...storyDmChannels],
      channelUsers: [...storyCollections.channelUsers, ...storyDmMembers],
    },
    router: { initialEntries: ["/search?q=会議"] },
    msw: {
      handlers: [
        userAvatarHandler,
        searchHandler((url) =>
          json(
            url.searchParams.get("cursor")
              ? { items: [olderMessage], next_cursor: null, searched_until: "2024-12" }
              : {
                  // 既定（すべて）はメッセージとファイルが新しい順に混ざる。
                  items: [messageItems[0]!, fileItems[0]!, ...messageItems.slice(1)],
                  next_cursor: "cursor-1",
                  searched_until: "2025-12",
                },
          ),
        ),
      ],
    },
  },
  beforeEach: resetRequests,
  decorators: [
    (Story) => (
      <StoryShell selectedChannelId={null} initialPane="chat">
        <div className={storySurfaces["Pages/Search"]}>
          <Story />
        </div>
      </StoryShell>
    ),
  ],
} satisfies Meta<typeof SearchScreen>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Prompt: Story = {
  parameters: { router: { initialEntries: ["/search"] } },
};

export const SubmitQuery: Story = {
  parameters: { router: { initialEntries: ["/search"] } },
  play: playForImplementation(async () => {
    const region = within(await screen.findByRole("region", { name: regionName }));
    await userEvent.type(region.getByRole("searchbox"), "  会議  {Enter}");
    await expect(await region.findByText(/明日の/)).toBeVisible();
    await expect(requests.map((url) => url.searchParams.get("q"))).toEqual(["会議"]);
    // 同じ語の再送信は、取り直しの 1 回だけ。
    await userEvent.click(region.getByRole("button", { name: "検索" }));
    await waitFor(() => expect(requests).toHaveLength(2));
    await expect(requests[1]!.searchParams.get("cursor")).toBeNull();
  }),
};

export const All: Story = {
  play: playForImplementation(async ({ canvasElement }) => {
    await within(canvasElement).findByRole("list", { name: "すべて" });
  }),
};

/** 本文を押しても開く。`AppShell` と同じく、画面全体が `<main tabIndex={-1}>` の中にあっても。 */
export const OpenFromRow: Story = {
  decorators: [
    (Story) => (
      <main tabIndex={-1}>
        <Story />
      </main>
    ),
  ],
  play: playForImplementation(async () => {
    const region = await results();
    const row = region.getByRole("list", { name: "すべて" }).children[0] as HTMLElement;
    const destination = within(row).getByRole("link");
    const navigate = fn((event: Event) => event.preventDefault());
    destination.addEventListener("click", navigate);
    try {
      await userEvent.click(within(row).getByText(/明日の/));
      await expect(navigate).toHaveBeenCalledTimes(1);
    } finally {
      destination.removeEventListener("click", navigate);
    }
  }),
};

/** 続きは利用者の操作でだけ読み、前の応答のカーソルを送る。 */
export const LoadOlder: Story = {
  play: playForImplementation(async () => {
    const region = await results();
    await expect(requests).toHaveLength(1);
    await userEvent.click(region.getByRole("button", { name: "さらに古い結果を検索" }));
    await expect(await region.findByText(fullText("昨年の会議メモ"))).toBeVisible();
    await expect(requests).toHaveLength(2);
    await expect(requests[1]!.searchParams.get("cursor")).toBe("cursor-1");
    await expect(region.queryByRole("button", { name: "さらに古い結果を検索" })).toBeNull();
  }),
};

export const Files: Story = {
  parameters: {
    router: { initialEntries: ["/search?q=会議&type=files"] },
    msw: {
      handlers: [
        userAvatarHandler,
        searchHandler((url) =>
          url.searchParams.get("type") === "files"
            ? json({ items: fileItems, next_cursor: null, searched_until: "2025-12" })
            : json({ items: messageItems, next_cursor: null, searched_until: "2025-12" }),
        ),
      ],
    },
  },
};

/** 送信者・チャンネル・期間で絞り込むと、その条件で 1 回ずつ取り直す。リセットで元に戻す。 */
export const Filters: Story = {
  play: playForImplementation(async () => {
    const region = await results();
    // 送信者は検索欄で探し、複数を選べる（どれかに当たる）。
    await userEvent.click(region.getByRole("button", { name: "送信者" }));
    await userEvent.type(await screen.findByRole("searchbox", { name: "名前で探す" }), "bo");
    await expect(screen.queryByRole("checkbox", { name: /Alice/ })).toBeNull();
    await userEvent.click(screen.getByRole("checkbox", { name: /Bob/ }));
    await waitFor(() => expect(requests.at(-1)!.searchParams.get("user_id")).toBe("user-bob"));
    await userEvent.clear(screen.getByRole("searchbox", { name: "名前で探す" }));
    await userEvent.click(screen.getByRole("checkbox", { name: /Alice/ }));
    await waitFor(() =>
      expect(requests.at(-1)!.searchParams.get("user_id")).toBe("user-bob,user-alice"),
    );
    await userEvent.keyboard("{Escape}");
    await expect(region.getByRole("button", { name: "送信者: 2 件" })).toBeVisible();
    await userEvent.click(region.getByRole("button", { name: "チャンネル" }));
    await userEvent.click(
      await screen.findByRole("checkbox", { name: new RegExp(general.channel_name) }),
    );
    await waitFor(() => expect(requests.at(-1)!.searchParams.get("channel_id")).toBe(general.id));
    await userEvent.keyboard("{Escape}");
    // 自分が参加中の会話と、ボットを除くのは切り替え。
    await userEvent.click(region.getByRole("button", { name: "自分が参加中" }));
    await waitFor(() => expect(requests.at(-1)!.searchParams.get("involving_me")).toBe("true"));
    await userEvent.click(region.getByRole("button", { name: "ボットを除く" }));
    await waitFor(() => expect(requests.at(-1)!.searchParams.get("exclude_bots")).toBe("true"));
    await expect(region.getByRole("button", { name: "ボットを除く" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await userEvent.selectOptions(region.getByRole("combobox", { name: "期間" }), "last7");
    await waitFor(() => expect(requests.at(-1)!.searchParams.get("after")).toMatch(/^\d{4}-/));
    await userEvent.selectOptions(region.getByRole("combobox", { name: "期間" }), "custom");
    await expect(region.getByLabelText("開始日")).toBeVisible();
    // リセットすると条件のない検索に戻る（最初の結果は手元にあるので取り直さない）。
    const before = requests.length;
    await userEvent.click(region.getByRole("button", { name: "条件をリセット" }));
    await waitFor(() => expect(region.getByRole("button", { name: "送信者" })).toBeVisible());
    await expect(region.getByRole("button", { name: "自分が参加中" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    await expect(region.getByRole("combobox", { name: "期間" })).toHaveValue("anytime");
    await expect(region.queryByRole("button", { name: "条件をリセット" })).toBeNull();
    await expect(requests).toHaveLength(before);
  }),
};

/** 送信者の一覧。自分を先頭に、アイコン付きで出す（画面の確認用に開いたままにする）。 */
export const FromPicker: Story = {
  play: playForImplementation(async () => {
    const region = await results();
    await userEvent.click(region.getByRole("button", { name: "送信者" }));
    const list = await screen.findByRole("list", { name: "送信者" });
    await expect(within(list).getAllByRole("checkbox").length).toBeGreaterThan(1);
    await userEvent.type(screen.getByRole("searchbox", { name: "名前で探す" }), "該当なし");
    await expect(screen.getByText("見つかりません")).toBeVisible();
  }),
};

export const Empty: Story = {
  parameters: {
    msw: {
      handlers: [
        userAvatarHandler,
        searchHandler(() => json({ items: [], next_cursor: null, searched_until: "2024-03" })),
      ],
    },
  },
};

export const Mobile: Story = {
  globals: { viewport: { value: "mobile" } },
};
