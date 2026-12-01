import { avatarUsers, userAvatarHandler, userAvatarUrl } from "../../../.storybook/avatar-fixtures";
import { playForImplementation } from "../../../.storybook/play-for-implementation";
import { useState } from "react";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { Button } from "../ui/button";
import { DEFAULT_CONFIG } from "../../lib/config";
import { resources } from "../../lib/i18n";
import { DEFAULT_CURRENT_USER_ID, storyCollections } from "../../../.storybook/fixtures";
import {
  HOME_POST_SETTINGS_PREFIX,
  HOME_TIMELINE_PREFIX,
  homePostSettingsKey,
  homeTimelineKey,
} from "../../lib/homePreferences";
import { blobcat, misskeyPost } from "../../../.storybook/activitypub-fixtures";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { delay, http, HttpResponse, ws } from "msw";
import { expect, fireEvent, screen, userEvent, waitFor, within } from "storybook/test";
import { HomeScreen } from "./HomeScreen";
import { HomeComposer } from "./HomeComposer";
import {
  homePosts as posts,
  homeImageBase64,
  homeImageId,
  homeImagePost,
  homeImageHandler,
  homeHandlers,
  visibilityPosts,
  homeImageOnlyPost,
} from "../../../.storybook/home-fixtures";

const postSettingsKey = homePostSettingsKey(DEFAULT_CONFIG.apiBaseUrl, DEFAULT_CURRENT_USER_ID);
const timelineSettingsKey = homeTimelineKey(DEFAULT_CONFIG.apiBaseUrl, DEFAULT_CURRENT_USER_ID);
function clearHomePreferences() {
  for (let index = localStorage.length - 1; index >= 0; index--) {
    const key = localStorage.key(index)!;
    if (key.startsWith(HOME_POST_SETTINGS_PREFIX) || key.startsWith(HOME_TIMELINE_PREFIX))
      localStorage.removeItem(key);
  }
}
function RemountableHome(props: Parameters<typeof HomeScreen>[0]) {
  const [version, setVersion] = useState(0);
  return (
    <>
      <Button onClick={() => setVersion((value) => value + 1)}>画面を再表示</Button>
      <HomeScreen {...props} key={version} />
    </>
  );
}

const meta = {
  title: "Pages/Home",
  component: HomeScreen,
  beforeEach: () => {
    clearHomePreferences();
    return clearHomePreferences;
  },
  parameters: {
    a11y: { test: "error" },
    msw: { handlers: homeHandlers },
  },
  decorators: [
    (Story) => (
      <div className="flex h-[720px] flex-col bg-background">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof HomeScreen>;
export default meta;
type Story = StoryObj<typeof meta>;
async function visibleDialog(name: string) {
  const dialog = await screen.findByRole("dialog", { name });
  await waitFor(() => expect(getComputedStyle(dialog).opacity).toBe("1"));
  return within(dialog);
}
async function openComposer(canvasElement: HTMLElement) {
  await userEvent.click(await within(canvasElement).findByRole("button", { name: "投稿を書く" }));
  const dialog = await screen.findByRole("dialog", { name: "近況を投稿" });
  const form = within(dialog);
  await waitFor(() => expect(getComputedStyle(dialog).opacity).toBe("1"));
  await waitFor(() => expect(form.getByRole("textbox", { name: "近況を投稿" })).toHaveFocus());
  return form;
}
async function expectComposerClosed() {
  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "近況を投稿" })).not.toBeInTheDocument(),
  );
}

export const Default: Story = {
  play: playForImplementation(async ({ canvasElement }) => {
    await expect(
      await within(canvasElement).findByText(/Homeから最初の公開投稿です/),
    ).toBeVisible();
    await expect(
      within(canvasElement).queryByRole("textbox", { name: "近況を投稿" }),
    ).not.toBeInTheDocument();
    await expect(within(canvasElement).getByRole("button", { name: "投稿を書く" })).toBeVisible();
    await expect(
      within(canvasElement).queryByText("ActivityPub・チャンネル連携"),
    ).not.toBeInTheDocument();
    await expect(
      within(canvasElement).queryByText(/zoo\.example\/api\/activitypub\/users/),
    ).not.toBeInTheDocument();
  }),
};
export const Mobile: Story = { ...Default, globals: { viewport: { value: "mobile" } } };
export const Empty: Story = {
  play: playForImplementation(async ({ canvasElement }) => {
    await expect(await within(canvasElement).findByText("まだ投稿がありません")).toBeVisible();
  }),
  parameters: { msw: { handlers: [http.get("*/api/home", () => HttpResponse.json([]))] } },
};
export const Loading: Story = {
  play: playForImplementation(async ({ canvasElement }) => {
    const status = await within(canvasElement).findByRole("status");
    await expect(status).toBeVisible();
    await expect(status).toHaveTextContent("読み込み中…");
  }),
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", async () => {
          await delay("infinite");
          return HttpResponse.json([]);
        }),
      ],
    },
  },
};
export const LoadError: Story = {
  play: playForImplementation(async ({ canvasElement }) => {
    await expect(await within(canvasElement).findByRole("alert")).toBeVisible();
    await expect(within(canvasElement).queryByText("まだ投稿がありません")).not.toBeInTheDocument();
  }),
  parameters: {
    msw: { handlers: [http.get("*/api/home", () => new HttpResponse(null, { status: 500 }))] },
  },
};
let submittedContent: string | null = null;
export const Submit: Story = {
  beforeEach: () => {
    submittedContent = null;
  },
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", () =>
          HttpResponse.json(
            submittedContent
              ? [{ ...posts[0], id: "new-post", content: submittedContent }, ...posts]
              : posts,
          ),
        ),
        http.post("*/api/home", async ({ request }) => {
          const body = (await request.json()) as {
            content: string;
            apub: boolean;
            visibility: string;
          };
          submittedContent = body.content;
          return body.content === "公開する近況" && body.apub && body.visibility === "unlisted"
            ? HttpResponse.json({ id: "new-post" }, { status: 201 })
            : new HttpResponse(null, { status: 400 });
        }),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const form = await openComposer(canvasElement);
    const field = form.getByRole("textbox", { name: "近況を投稿" });
    await userEvent.type(field, "公開する近況");
    await userEvent.click(form.getByRole("button", { name: /^投稿$/ }));
    await expectComposerClosed();
    await expect(await canvas.findByText("公開する近況")).toBeVisible();
  }),
};
export const SendError: Story = {
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", () => HttpResponse.json(posts)),
        http.post("*/api/home", () => new HttpResponse(null, { status: 500 })),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const form = await openComposer(canvasElement);
    const field = form.getByRole("textbox", { name: "近況を投稿" });
    await userEvent.type(field, "残しておく下書き");
    await userEvent.click(form.getByRole("button", { name: /^投稿$/ }));
    await expect(await form.findByRole("alert")).toBeVisible();
    await expect(field).toHaveValue("残しておく下書き");
    await expect(localStorage.getItem(postSettingsKey)).toBeNull();
  }),
};

export const OlderPosts: Story = {
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", ({ request }) => {
          if (new URL(request.url).searchParams.has("before")) {
            return HttpResponse.json([
              { ...posts[1], id: "older", content: "過去の投稿を読み込みました" },
            ]);
          }
          return HttpResponse.json(
            Array.from({ length: 50 }, (_, i) => ({ ...posts[0], id: `post-${i}` })),
          );
        }),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByRole("button", { name: "過去の投稿を読む" });
    const root = canvasElement.querySelector<HTMLElement>("[data-home-scroll]")!;
    root.scrollTop = root.scrollHeight - root.clientHeight - 500;
    await fireEvent.scroll(root);
    await canvas.findByText("過去の投稿を読み込みました");
    root.scrollTop = root.scrollHeight;
    await fireEvent.scroll(root);
    await expect(await canvas.findByText("過去の投稿を読み込みました")).toBeVisible();
    await expect(
      canvas.queryByRole("button", { name: "過去の投稿を読む" }),
    ).not.toBeInTheDocument();
  }),
};
let deleted = false;
export const DeletePost: Story = {
  beforeEach: () => {
    deleted = false;
  },
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", () => HttpResponse.json(deleted ? posts.slice(1) : posts)),
        http.delete("*/api/home/home-post", () => {
          deleted = true;
          return new HttpResponse(null, { status: 204 });
        }),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      within(
        (await canvas.findByText(/Homeから最初の公開投稿です。/)).closest("article")!,
      ).getByRole("button", { name: "投稿の操作" }),
    );
    await userEvent.click(await screen.findByRole("menuitem", { name: "投稿を削除" }));
    const dialog = await screen.findByRole("alertdialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "投稿を削除" }));
    await waitFor(() =>
      expect(canvas.queryByText(/Homeから最初の公開投稿です/)).not.toBeInTheDocument(),
    );
  }),
};

export const Federated: Story = {
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", () =>
          HttpResponse.json([
            {
              ...posts[0],
              apub: true,
              visibility: "public",
              channel_id: "00000000-0000-4000-8000-000000000001",
              channel_name: "general",
            },
            {
              ...posts[1],
              id: "https://social.example/notes/1",
              user_id: "https://social.example/users/bob",
              apub: true,
              visibility: "followers",
              remote: true,
              url: "https://social.example/notes/1",
              content: "外部のフォロー先から届いた投稿です。",
            },
          ]),
        ),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText("外部のフォロー先から届いた投稿です。");
    await expect(canvas.getAllByRole("img", { name: "ActivityPub" }).length).toBeGreaterThan(0);
    const channel = canvas.getByRole("link", { name: "#general" });
    await expect(channel.parentElement?.querySelector("time")?.tagName).toBe("TIME");
    await expect(canvas.getAllByRole("link", { name: "#general" })).toHaveLength(1);
    await expect(canvas.queryByText("元の投稿")).not.toBeInTheDocument();
    const article = canvas.getByText("外部のフォロー先から届いた投稿です。").closest("article")!;
    await userEvent.click(within(article).getByRole("button", { name: "投稿の操作" }));
    const original = await screen.findByRole("menuitem", { name: /元の投稿/ });
    await expect(original).toHaveAttribute("href", "https://social.example/notes/1");
    await expect(original).toHaveAttribute("target", "_blank");
  }),
};
let crossPosted = false;
export const CrossPost: Story = {
  beforeEach: () => {
    crossPosted = false;
  },
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", () =>
          HttpResponse.json(
            crossPosted
              ? [
                  {
                    ...posts[0],
                    content: "同じ投稿を連合とチャンネルに",
                    apub: true,
                    visibility: "public",
                    channel_id: "00000000-0000-4000-8000-000000000001",
                    channel_name: "general",
                  },
                ]
              : posts,
          ),
        ),
        http.post("*/api/home", async ({ request }) => {
          const body = (await request.json()) as {
            apub: boolean;
            visibility: string;
            channel_id: string;
          };
          crossPosted =
            body.apub &&
            body.visibility === "public" &&
            body.channel_id === "00000000-0000-4000-8000-000000000001";
          return crossPosted
            ? HttpResponse.json({ id: "cross-post" }, { status: 201 })
            : new HttpResponse(null, { status: 400 });
        }),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const form = await openComposer(canvasElement);
    await userEvent.click(form.getByRole("button", { name: /^公開範囲:/ }));
    const menu = await screen.findByRole("menu");
    await waitFor(() =>
      expect(within(menu).getByRole("menuitemradio", { name: "パブリック" })).toBeEnabled(),
    );
    await userEvent.click(within(menu).getByRole("menuitemradio", { name: "パブリック" }));
    await userEvent.selectOptions(
      form.getByRole("combobox", { name: "同期先チャンネル" }),
      "00000000-0000-4000-8000-000000000001",
    );
    await userEvent.type(
      form.getByRole("textbox", { name: "近況を投稿" }),
      "同じ投稿を連合とチャンネルに",
    );
    await userEvent.click(form.getByRole("button", { name: /^投稿$/ }));
    await expectComposerClosed();
    await expect(await canvas.findByText("同じ投稿を連合とチャンネルに")).toBeVisible();
    await expect(canvas.getAllByRole("img", { name: "ActivityPub" }).length).toBeGreaterThan(0);
    await expect(canvas.getByRole("link", { name: "#general" })).toBeVisible();
    const channel = canvas.getByRole("link", { name: "#general" });
    await expect(channel.parentElement?.querySelector("time")?.tagName).toBe("TIME");
  }),
};
export const FollowersOnly: Story = {
  play: playForImplementation(async ({ canvasElement }) => {
    const form = await openComposer(canvasElement);
    const channel = form.getByRole("combobox", { name: "同期先チャンネル" });
    await userEvent.selectOptions(channel, "00000000-0000-4000-8000-000000000001");
    await userEvent.click(form.getByRole("button", { name: /^公開範囲:/ }));
    const menu = await screen.findByRole("menu");
    await waitFor(() =>
      expect(within(menu).getByRole("menuitemradio", { name: "フォロワー限定" })).toBeEnabled(),
    );
    await userEvent.click(within(menu).getByRole("menuitemradio", { name: "フォロワー限定" }));
    await expect(channel).toBeDisabled();
    await expect(channel).toHaveValue("");
    await waitFor(() =>
      expect(document.querySelector('[data-slot="dropdown-menu-content"]')).not.toBeInTheDocument(),
    );
  }),
};
let followed = false;
export const FollowRemote: Story = {
  beforeEach: () => {
    followed = false;
  },
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", () => HttpResponse.json(posts)),
        http.get("*/api/activitypub/follows", () =>
          HttpResponse.json(
            followed
              ? [
                  {
                    actor_id: "https://social.example/users/bob",
                    display_name: "Bob @ social.example",
                    direction: "outgoing",
                    accepted: false,
                  },
                ]
              : [],
          ),
        ),
        http.get("*/api/activitypub/search", () =>
          HttpResponse.json([
            {
              id: "https://social.example/users/bob",
              user_name: "bob",
              display_name: "Bob @ social.example",
              remote: true,
              url: "https://social.example/users/bob",
            },
          ]),
        ),
        http.post("*/api/activitypub/follows", () => {
          followed = true;
          return HttpResponse.json({ actor_id: "https://social.example/users/bob" });
        }),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "ユーザーを検索" }));
    const dialog = await visibleDialog("ユーザーを検索");
    const account = dialog.getByRole("textbox", { name: "ユーザーを検索" });
    await userEvent.type(account, "@bob@social.example");
    await userEvent.click(dialog.getByRole("button", { name: "検索" }));
    const details = within(await dialog.findByRole("article", { name: "ユーザー詳細" }));
    await expect(details.getByText("Bob @ social.example")).toBeVisible();
    await userEvent.click(details.getByRole("button", { name: /^フォロー$/ }));
    await expect(await details.findByText("承認待ち")).toBeVisible();
  }),
};

let editedContent: string | null = null;
export const EditPost: Story = {
  beforeEach: () => {
    editedContent = null;
  },
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", () =>
          HttpResponse.json([
            { ...posts[0], content: editedContent ?? posts[0].content },
            posts[1],
          ]),
        ),
        http.patch("*/api/home/home-post", async ({ request }) => {
          const body = (await request.json()) as { content: string };
          editedContent = body.content;
          return new HttpResponse(null, { status: 204 });
        }),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      within(
        (await canvas.findByText(/Homeから最初の公開投稿です。/)).closest("article")!,
      ).getByRole("button", { name: "投稿の操作" }),
    );
    await userEvent.click(await screen.findByRole("menuitem", { name: "投稿を編集" }));
    const field = canvas.getByRole("textbox", { name: "投稿を編集" });
    await userEvent.clear(field);
    await userEvent.type(field, "編集した近況です");
    await userEvent.click(canvas.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(canvas.queryByRole("textbox", { name: "投稿を編集" })).not.toBeInTheDocument(),
    );
    await expect(await canvas.findByText("編集した近況です")).toBeVisible();
  }),
};
export const FederationError: Story = {
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", () => HttpResponse.json(posts)),
        http.get("*/api/activitypub/status", () => new HttpResponse(null, { status: 500 })),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "ユーザーを検索" }));
    const dialog = await visibleDialog("ユーザーを検索");
    await waitFor(() => expect(dialog.getByRole("alert")).toBeVisible());
  }),
};

export const VisibilityMenu: Story = {
  play: playForImplementation(async ({ canvasElement }) => {
    const form = await openComposer(canvasElement);
    const toolbar = form.getByRole("group", { name: "投稿設定" });
    const buttons = within(toolbar).getAllByRole("button");
    await expect(buttons).toHaveLength(3);
    await expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
      "公開範囲: ホーム",
      "連合あり",
      "投稿",
    ]);
    await expect(buttons.every((button) => !button.textContent?.trim())).toBe(true);
    await userEvent.click(form.getByRole("button", { name: /^公開範囲:/ }));
    const menu = await screen.findByRole("menu");
    const items = within(menu).getAllByRole("menuitemradio");
    await expect(items.map((item) => item.textContent)).toEqual([
      "パブリック",
      "ホーム",
      "フォロワー限定",
    ]);
    await expect(within(menu).getByRole("menuitemradio", { name: "ホーム" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await expect(items.every((item) => item.querySelector("svg"))).toBe(true);
  }),
};

export const Composer: Story = {
  play: playForImplementation(async ({ canvasElement }) => {
    const form = await openComposer(canvasElement);
    await expect(form.getByRole("group", { name: "投稿設定" })).toBeVisible();
    const box = screen.getByRole("dialog", { name: "近況を投稿" }).getBoundingClientRect();
    await expect(box.left).toBeGreaterThan(0);
    await expect(box.width).toBeLessThan(window.innerWidth);
  }),
};
export const MobileComposer: Story = {
  globals: { viewport: { value: "mobile" } },
  play: playForImplementation(async ({ canvasElement }) => {
    let focusedDuringClick = false;
    const captureFocus = () => {
      focusedDuringClick = document.activeElement?.getAttribute("aria-label") === "近況を投稿";
    };
    document.addEventListener("click", captureFocus);
    try {
      await openComposer(canvasElement);
    } finally {
      document.removeEventListener("click", captureFocus);
    }
    await expect(focusedDuringClick).toBe(true);
    await waitFor(async () => {
      const box = screen.getByRole("dialog", { name: "近況を投稿" }).getBoundingClientRect();
      await expect(Math.abs(box.left)).toBeLessThan(1);
      await expect(Math.abs(box.top)).toBeLessThan(1);
      await expect(Math.abs(box.width - window.innerWidth)).toBeLessThan(1);
      await expect(Math.abs(box.height - window.innerHeight)).toBeLessThan(1);
    });
    const viewport = window.visualViewport!;
    const original = Object.getOwnPropertyDescriptor(viewport, "height");
    const keyboardHeight = window.innerHeight - 300;
    try {
      Object.defineProperty(viewport, "height", { configurable: true, value: keyboardHeight });
      viewport.dispatchEvent(new Event("resize"));
      await waitFor(async () => {
        const box = screen.getByRole("dialog", { name: "近況を投稿" }).getBoundingClientRect();
        await expect(Math.abs(box.height - keyboardHeight)).toBeLessThan(1);
        await expect(Math.abs(box.top)).toBeLessThan(1);
      });
    } finally {
      if (original) Object.defineProperty(viewport, "height", original);
      else Reflect.deleteProperty(viewport, "height");
      viewport.dispatchEvent(new Event("resize"));
    }
  }),
};
export const DraftPreserved: Story = {
  play: playForImplementation(async ({ canvasElement }) => {
    const form = await openComposer(canvasElement);
    await userEvent.type(form.getByRole("textbox", { name: "近況を投稿" }), "途中まで書いた下書き");
    await userEvent.click(form.getByRole("button", { name: "閉じる" }));
    await expectComposerClosed();
    const reopened = await openComposer(canvasElement);
    await expect(reopened.getByRole("textbox", { name: "近況を投稿" })).toHaveValue(
      "途中まで書いた下書き",
    );
  }),
};
let localPost = false;
export const FederationToggle: Story = {
  beforeEach: () => {
    localPost = false;
  },
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", () =>
          HttpResponse.json(localPost ? [{ ...posts[0], content: "連合しないホーム投稿" }] : posts),
        ),
        http.post("*/api/home", async ({ request }) => {
          const body = (await request.json()) as {
            apub: boolean;
            visibility: string;
            content: string;
          };
          localPost =
            !body.apub && body.visibility === "unlisted" && body.content === "連合しないホーム投稿";
          return localPost
            ? HttpResponse.json({ id: "local" }, { status: 201 })
            : new HttpResponse(null, { status: 400 });
        }),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const form = await openComposer(canvasElement);
    const toggle = await form.findByRole("button", { name: "連合あり" });
    await userEvent.click(toggle);
    await expect(await screen.findByRole("menuitemradio", { name: "連合あり" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await userEvent.click(screen.getByRole("menuitemradio", { name: "連合なし" }));
    await expect(form.getByRole("button", { name: "連合なし" })).toBeVisible();
    await expect(form.getByRole("button", { name: "公開範囲: ホーム" })).toBeVisible();
    await userEvent.type(form.getByRole("textbox", { name: "近況を投稿" }), "連合しないホーム投稿");
    await userEvent.click(form.getByRole("button", { name: /^投稿$/ }));
    await expectComposerClosed();
    await expect(await within(canvasElement).findByText("連合しないホーム投稿")).toBeVisible();
  }),
};
export const FederationUnavailable: Story = {
  ...FederationToggle,
  parameters: {
    msw: {
      handlers: [
        ...FederationToggle.parameters!.msw.handlers,
        http.get("*/api/activitypub/status", () => HttpResponse.json({ enabled: false })),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const form = await openComposer(canvasElement);
    await userEvent.click(form.getByRole("button", { name: "連合なし" }));
    await expect(await screen.findByRole("menuitemradio", { name: "連合あり" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await userEvent.click(screen.getByRole("menuitemradio", { name: "連合なし" }));
    await userEvent.type(form.getByRole("textbox", { name: "近況を投稿" }), "連合しないホーム投稿");
    await userEvent.click(form.getByRole("button", { name: /^投稿$/ }));
    await expectComposerClosed();
    await expect(await within(canvasElement).findByText("連合しないホーム投稿")).toBeVisible();
  }),
};

export const Sending: Story = {
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", () => HttpResponse.json(posts)),
        http.post("*/api/home", async () => {
          await delay("infinite");
          return HttpResponse.json({ id: "pending" });
        }),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const form = await openComposer(canvasElement);
    await userEvent.type(form.getByRole("textbox", { name: "近況を投稿" }), "送信中の投稿");
    await userEvent.click(form.getByRole("button", { name: /^投稿$/ }));
    await expect(await form.findByRole("button", { name: "投稿中…" })).toBeDisabled();
    await expect(form.getByRole("button", { name: "閉じる" })).toBeDisabled();
    await userEvent.keyboard("{Escape}");
    await expect(screen.getByRole("dialog", { name: "近況を投稿" })).toBeVisible();
  }),
};

export const UserSearch: Story = {
  parameters: {
    msw: {
      handlers: [
        ...homeHandlers,
        http.get("*/api/activitypub/search", () =>
          HttpResponse.json([
            {
              id: "user-alice",
              user_name: "alice",
              display_name: "Alice",
              remote: false,
              created_at: "2026-01-01T00:00:00Z",
            },
          ]),
        ),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    await userEvent.click(
      await within(canvasElement).findByRole("button", { name: "ユーザーを検索" }),
    );
    const dialog = await visibleDialog("ユーザーを検索");
    await userEvent.type(dialog.getByRole("textbox"), "alice");
    await userEvent.click(dialog.getByRole("button", { name: "検索" }));
    const details = within(await dialog.findByRole("article", { name: "ユーザー詳細" }));
    await expect(details.getByText("Alice")).toBeVisible();
    await expect(details.getByText(/登録日:/)).toBeVisible();
  }),
};

const live = ws.link("*/api/home/live");
let livePosts = posts;
let liveAuthenticated = false;
export const Realtime: Story = {
  beforeEach: () => {
    livePosts = posts;
    liveAuthenticated = false;
  },
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", () => HttpResponse.json(livePosts)),
        live.addEventListener("connection", ({ client }) => {
          client.addEventListener("message", () => {
            liveAuthenticated = true;
            client.send("refresh");
          });
        }),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByText(/Homeから最初の公開投稿です。/)).toBeVisible();
    await waitFor(() => expect(liveAuthenticated).toBe(true));
    livePosts = [{ ...posts[0], id: "live-post", content: "別端末から届いた新しい投稿" }, ...posts];
    // Reconnect with the changed feed, then verify a subsequent live edit.
    for (const client of live.clients) client.close(1000);
    await expect(
      await canvas.findByText("別端末から届いた新しい投稿", {}, { timeout: 10000 }),
    ).toBeVisible();
    livePosts = [
      { ...posts[0], id: "live-post", content: "編集がリアルタイムで反映されます" },
      posts[1],
    ];
    live.broadcast("refresh");
    await expect(
      await canvas.findByText("編集がリアルタイムで反映されます", {}, { timeout: 10000 }),
    ).toBeVisible();
    await waitFor(() =>
      expect(canvas.queryByText(/Homeから最初の公開投稿です。/)).not.toBeInTheDocument(),
    );
  }),
};

let pullRefreshed = false;
export const PullToRefresh: Story = {
  globals: { viewport: { value: "mobile" } },
  beforeEach: () => {
    pullRefreshed = false;
  },
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", () =>
          HttpResponse.json(
            pullRefreshed
              ? [{ ...posts[0], content: "引っ張って最新の投稿を取得しました" }]
              : posts,
          ),
        ),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText(/Homeから最初の公開投稿です。/);
    const root = canvasElement.querySelector(".overflow-y-auto")!;
    await fireEvent.touchStart(root, {
      touches: [new Touch({ identifier: 1, target: root, clientY: 20 })],
    });
    await fireEvent.touchMove(root, {
      touches: [new Touch({ identifier: 1, target: root, clientY: 180 })],
    });
    const indicator = await canvas.findByText("離して更新");
    await expect(indicator).toBeVisible();
    const tabs = canvas.getByRole("button", { name: "ソーシャル" }).parentElement!;
    await expect(indicator.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      tabs.getBoundingClientRect().bottom,
    );
    pullRefreshed = true;
    await fireEvent.touchEnd(root, { touches: [] });
    await expect(await canvas.findByText("引っ張って最新の投稿を取得しました")).toBeVisible();
    await waitFor(() => expect(canvas.queryByRole("status")).not.toBeInTheDocument());
  }),
};

export const UserSearchEmpty: Story = {
  parameters: {
    msw: {
      handlers: [
        ...homeHandlers,
        http.get("*/api/activitypub/search", () => HttpResponse.json([])),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    await userEvent.click(
      await within(canvasElement).findByRole("button", { name: "ユーザーを検索" }),
    );
    const dialog = await visibleDialog("ユーザーを検索");
    await userEvent.type(dialog.getByRole("textbox"), "nobody");
    await userEvent.click(dialog.getByRole("button", { name: "検索" }));
    await expect(await dialog.findByText("ユーザーが見つかりません")).toBeVisible();
  }),
};

export const UserSearchError: Story = {
  parameters: {
    msw: {
      handlers: [...homeHandlers, http.get("*/api/activitypub/search", () => HttpResponse.error())],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    await userEvent.click(
      await within(canvasElement).findByRole("button", { name: "ユーザーを検索" }),
    );
    const dialog = await visibleDialog("ユーザーを検索");
    await userEvent.type(dialog.getByRole("textbox"), "@bob@social.example");
    await userEvent.click(dialog.getByRole("button", { name: "検索" }));
    await expect(await dialog.findByRole("alert")).toBeVisible();
  }),
};

export const TimelineSwitch: Story = {
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", ({ request }) => {
          const timeline = new URL(request.url).searchParams.get("timeline");
          return HttpResponse.json([
            {
              ...posts[0],
              content:
                timeline === "social"
                  ? "ソーシャルの投稿"
                  : timeline === "local"
                    ? "ローカルの投稿"
                    : "ホームの投稿",
            },
          ]);
        }),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    for (const name of ["ホーム", "ローカル", "ソーシャル", "ホーム"]) {
      await userEvent.click(await canvas.findByRole("button", { name }));
      await expect(await canvas.findByText(`${name}の投稿`)).toBeVisible();
      await expect(canvas.getByRole("button", { name })).toHaveAttribute("aria-pressed", "true");
    }
  }),
};

let liked = false;
let likedReaction = "❤️";
export const Like: Story = {
  beforeEach: () => {
    liked = false;
    likedReaction = "❤️";
  },
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", () =>
          HttpResponse.json([
            {
              ...posts[0],
              likes: liked ? 1 : 0,
              liked,
              reactions: liked
                ? [{ reaction: likedReaction, emoji: null, count: 1, selected: true }]
                : [],
            },
          ]),
        ),
        http.post("*/api/activitypub/reactions", async ({ request }) => {
          const body = (await request.json()) as { post_id: string; reaction: string };
          await expect(body.post_id).toBe(posts[0].id);
          likedReaction = body.reaction;
          liked = true;
          // 選択した絵文字が送信されていることは play 側で検証する。
          return HttpResponse.json({ ok: true });
        }),
        http.delete("*/api/activitypub/reactions", () => {
          liked = false;
          return HttpResponse.json({ ok: true });
        }),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "リアクション" }));
    const picker = await visibleDialog("リアクション");
    // ピッカーに固定のクイックリアクションは置かないので、特定の絵文字をグリッドから選ぶ。
    const cell = await picker.findByRole("gridcell", { name: "にっこり笑う" }, { timeout: 5000 });
    await userEvent.click(cell);
    // POST が反映されてから、選んだ値を使って検証する。
    await waitFor(() => expect(liked).toBe(true));
    await expect(likedReaction).toBe("😀");
    await expect(await canvas.findByRole("button", { name: `${likedReaction} 1` })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await userEvent.click(canvas.getByRole("button", { name: `${likedReaction} 1` }));
    await waitFor(() =>
      expect(canvas.queryByRole("button", { name: `${likedReaction} 1` })).not.toBeInTheDocument(),
    );
    await expect(canvas.getByRole("button", { name: "リアクション" })).toBeVisible();
  }),
};
export const LikeError: Story = {
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", () => HttpResponse.json([posts[0]])),
        http.post("*/api/activitypub/reactions", () => new HttpResponse(null, { status: 500 })),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "リアクション" }));
    const picker = await visibleDialog("リアクション");
    // ピッカーに固定のクイックリアクションは置かないので、特定の絵文字をグリッドから選ぶ。
    const cell = await picker.findByRole("gridcell", { name: "にっこり笑う" }, { timeout: 5000 });
    await userEvent.click(cell);
    await expect(await canvas.findByRole("alert")).toBeVisible();
  }),
};

export const ActionBar: Story = {
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const group = await canvas.findByRole("group", { name: "投稿のアクション" });
    await expect(
      within(group)
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual(["返信 0", "リノート", "リアクション", "投稿の操作"]);
    await expect(within(group).getByRole("button", { name: "リノート" })).toHaveTextContent(/^$/);
    await expect(within(group).getByRole("button", { name: "リアクション" })).toHaveTextContent(
      /^$/,
    );
    await expect(group.querySelector("time")).toBeNull();
    await userEvent.click(within(group).getByRole("button", { name: "投稿の操作" }));
    await waitFor(() => expect(screen.getByRole("menuitem", { name: "投稿を編集" })).toBeVisible());
  }),
};
let sentReply = false;
export const Reply: Story = {
  beforeEach: () => {
    sentReply = false;
  },
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", () =>
          HttpResponse.json(
            sentReply
              ? [
                  { ...posts[0], id: "reply", parent_id: posts[0].id, content: "返信のメッセージ" },
                  { ...posts[0], apub: true, visibility: "public", replies: 1 },
                ]
              : [{ ...posts[0], apub: true, visibility: "public" }],
          ),
        ),
        http.post("*/api/home", async ({ request }) => {
          const body = (await request.json()) as { in_reply_to: string; content: string };
          await expect(body.in_reply_to).toBe(posts[0].id);
          await expect(body.content).toBe("返信のメッセージ");
          sentReply = true;
          return HttpResponse.json({ id: "reply" }, { status: 201 });
        }),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    let focused = false;
    const observe = () => {
      focused = document.activeElement?.getAttribute("aria-label") === "近況を投稿";
    };
    document.addEventListener("click", observe);
    try {
      await userEvent.click(await canvas.findByRole("button", { name: "返信 0" }));
    } finally {
      document.removeEventListener("click", observe);
    }
    if (innerWidth < 768) await expect(focused).toBe(true);
    const form = await visibleDialog("近況を投稿");
    await waitFor(() => expect(form.getByText("Aliceさんに返信")).toBeVisible());
    await userEvent.type(form.getByRole("textbox", { name: "近況を投稿" }), "返信のメッセージ");
    await userEvent.click(form.getByRole("button", { name: "投稿" }));
    await expectComposerClosed();
    await expect(await canvas.findByText("返信のメッセージ")).toBeVisible();
  }),
};
export const MobileReply: Story = { ...Reply, globals: { viewport: { value: "mobile" } } };
export const PrivateReply: Story = {
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", () =>
          HttpResponse.json([{ ...posts[0], apub: true, visibility: "followers" }]),
        ),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole("button", { name: "リノート" })).toBeDisabled();
    await userEvent.click(canvas.getByRole("button", { name: "返信 0" }));
    const form = await visibleDialog("近況を投稿");
    await userEvent.click(form.getByRole("button", { name: "公開範囲: フォロワー限定" }));
    await expect(await screen.findByRole("menuitemradio", { name: "パブリック" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await expect(screen.getByRole("menuitemradio", { name: "ホーム" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  }),
};
let reposted = false;
export const Repost: Story = {
  beforeEach: () => {
    reposted = false;
  },
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", () => {
          const post = { ...posts[0], reposts: reposted ? 1 : 0, reposted };
          return HttpResponse.json(
            reposted ? [{ ...post, entry_id: "repost:mine", reposted_by: "Alice" }, post] : [post],
          );
        }),
        http.post("*/api/activitypub/reposts", () => {
          reposted = true;
          return HttpResponse.json({ ok: true });
        }),
        http.delete("*/api/activitypub/reposts", () => {
          reposted = false;
          return HttpResponse.json({ ok: true });
        }),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "リノート" }));
    await expect(await canvas.findByText("Aliceさんがリノート")).toBeVisible();
    const buttons = await canvas.findAllByRole("button", { name: "リノートを取り消す 1" });
    await userEvent.click(buttons[0]);
    await waitFor(() => expect(canvas.queryByText("Aliceさんがリノート")).not.toBeInTheDocument());
  }),
};

let customSelected = false;
const misskeyHandlers = [
  http.get("*/api/home", () =>
    HttpResponse.json([
      {
        ...misskeyPost,
        likes: customSelected ? 3 : 2,
        reactions: [
          {
            reaction: blobcat.name,
            emoji: blobcat,
            count: customSelected ? 3 : 2,
            selected: customSelected,
          },
        ],
      },
    ]),
  ),
  http.get("*/api/activitypub/reaction-options", () =>
    HttpResponse.json({ software: "misskey", emojis: [blobcat] }),
  ),
  http.post("*/api/activitypub/reactions", async ({ request }) => {
    const body = (await request.json()) as { reaction: string; emoji_id: string };
    await expect(body.reaction).toBe(blobcat.name);
    await expect(body.emoji_id).toBe(blobcat.image_id);
    customSelected = true;
    return HttpResponse.json({ ok: true });
  }),
  http.delete("*/api/activitypub/reactions", () => {
    customSelected = false;
    return HttpResponse.json({ ok: true });
  }),
];
export const MisskeyCustomEmoji: Story = {
  beforeEach: () => {
    customSelected = false;
  },
  parameters: { msw: { handlers: misskeyHandlers } },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const host = await canvas.findByText("@misskey.example");
    await expect(host).toHaveClass("text-muted-foreground");
    await expect(host.parentElement).toHaveTextContent("@alice@misskey.example");
    const images = await canvas.findAllByRole("img", { name: ":blobcat:" });
    await expect(images).toHaveLength(3);
    await waitFor(() =>
      expect(images.every((image) => (image as HTMLImageElement).naturalWidth > 0)).toBe(true),
    );
    await expect(
      images.every((image) =>
        image.getAttribute("src")?.includes("/api/activitypub/emoji-images/"),
      ),
    ).toBe(true);
  }),
};
export const MisskeyReact: Story = {
  ...MisskeyCustomEmoji,
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "リアクション 2" }));
    const picker = await visibleDialog("リアクション");
    await userEvent.click(await picker.findByRole("button", { name: ":blobcat:" }));
    const reaction = await canvas.findByRole("button", { name: ":blobcat: 3" });
    await expect(reaction).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(reaction);
    await expect(await canvas.findByRole("button", { name: ":blobcat: 2" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  }),
};
export const MobileMisskey: Story = {
  ...MisskeyCustomEmoji,
  globals: { viewport: { value: "mobile" } },
};
export const EmojiFallback: Story = {
  ...MisskeyCustomEmoji,
  parameters: {
    msw: {
      handlers: [
        http.get(
          "*/api/activitypub/emoji-images/:id",
          () => new HttpResponse(null, { status: 404 }),
        ),
        http.get("*/api/home", () => {
          const e = { ...blobcat, image_id: "f".repeat(64) };
          return HttpResponse.json([
            {
              ...misskeyPost,
              emojis: [e],
              actor_emojis: [e],
              channel_id: "00000000-0000-4000-8000-000000000001",
              reactions: [
                { reaction: e.name, emoji: e, count: 2, selected: false, can_react: false },
              ],
            },
          ]);
        }),
        ...misskeyHandlers,
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await waitFor(() => expect(canvas.getAllByText(":blobcat:").length).toBeGreaterThanOrEqual(2));
    await expect(canvas.queryByRole("img", { name: ":blobcat:" })).not.toBeInTheDocument();
    await expect(canvas.getByRole("button", { name: ":blobcat: 2" })).toBeDisabled();
  }),
};

let releaseOlderPage: (() => void) | undefined;
let olderPageStarted = false;
let olderLiveConnected = false;
let olderControlLoads = 0;
let retainedReloads = 0;
const olderLive = ws.link("*/api/home/live");
const firstPage = Array.from({ length: 50 }, (_, index) => ({
  ...posts[0],
  id: `older-live-${index}`,
  content: `投稿 ${index}`,
}));
const oldLivePost = {
  ...posts[1],
  id: "older-live-tail",
  content: "更新と競合しても残る過去の投稿",
};
export const LiveWhileLoadingOlder: Story = {
  beforeEach: () => {
    releaseOlderPage = undefined;
    olderPageStarted = false;
    olderLiveConnected = false;
    olderControlLoads = 0;
    retainedReloads = 0;
  },
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", async ({ request }) => {
          const url = new URL(request.url);
          if (url.searchParams.has("before")) {
            olderPageStarted = true;
            await new Promise<void>((resolve) => {
              releaseOlderPage = resolve;
            });
            return HttpResponse.json([oldLivePost]);
          }
          return HttpResponse.json(firstPage);
        }),
        http.post("*/api/home/entries", async ({ request }) => {
          retainedReloads++;
          const { entries } = (await request.json()) as { entries: string[] };
          return HttpResponse.json(
            [...firstPage, oldLivePost].filter((post) => entries.includes(post.id)),
          );
        }),
        http.get("*/api/activitypub/status", () => {
          olderControlLoads++;
          return HttpResponse.json({ enabled: true });
        }),
        olderLive.addEventListener("connection", ({ client }) => {
          client.addEventListener("message", () => {
            olderLiveConnected = true;
          });
        }),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await waitFor(() => expect(olderLiveConnected).toBe(true));
    await userEvent.click(await canvas.findByRole("button", { name: "過去の投稿を読む" }));
    await waitFor(() => expect(olderPageStarted).toBe(true));
    olderLive.broadcast("refresh");
    releaseOlderPage?.();
    const root = canvasElement.querySelector<HTMLElement>("[data-home-scroll]")!;
    await waitFor(() =>
      expect(canvas.queryByRole("button", { name: "読み込み中…" })).not.toBeInTheDocument(),
    );
    root.scrollTop = root.scrollHeight;
    await fireEvent.scroll(root);
    await expect(await canvas.findByText(oldLivePost.content)).toBeInTheDocument();
    await waitFor(() => expect(retainedReloads).toBeGreaterThan(0), { timeout: 10000 });
    await expect(canvas.getByText(oldLivePost.content)).toBeInTheDocument();
    await expect(olderControlLoads).toBe(1);
  }),
};

const avatarPost = {
  ...misskeyPost,
  display_name: "Remote Alice",
  avatar: { image_id: "c".repeat(64) },
};
export const RemoteAvatar: Story = {
  parameters: {
    msw: { handlers: [http.get("*/api/home", () => HttpResponse.json([avatarPost]))] },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const avatar = await canvas.findByRole("img", { name: "Remote Alice" });
    await waitFor(() => expect(avatar.querySelector("img")?.naturalWidth).toBeGreaterThan(0));
    const image = avatar.querySelector("img")!;
    await expect(image.getAttribute("src")).toContain("/api/activitypub/emoji-images/");
    const row = canvas.getByRole("article");
    const links = within(row).getAllByRole("link");
    await expect(links.some((link) => link.getAttribute("href")?.includes("/home/users/"))).toBe(
      true,
    );
    const time = row.querySelector("time")!;
    await expect(time.closest("a")?.getAttribute("href")).toContain("/home/posts/");
  }),
};
export const RemoteAvatarFallback: Story = {
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", () =>
          HttpResponse.json([{ ...avatarPost, avatar: { image_id: "d".repeat(64) } }]),
        ),
        http.get(
          "*/api/activitypub/emoji-images/:id",
          () => new HttpResponse(null, { status: 404 }),
        ),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByText("RA", { exact: true })).toBeVisible();
    await expect(canvas.getByRole("img", { name: "Remote Alice" }).querySelector("img")).toBeNull();
  }),
};
export const SinglePost: Story = {
  args: { postId: posts[0].id },
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home/:id/thread", () =>
          HttpResponse.json([
            { ...posts[1], id: "ancestor", content: "返信元の投稿", tree_depth: 0 },
            { ...posts[0], parent_id: "ancestor", tree_depth: 1 },
            {
              ...posts[1],
              id: "child",
              content: "投稿への返信",
              parent_id: posts[0].id,
              tree_depth: 2,
            },
            {
              ...posts[1],
              id: "grandchild",
              content: "返信への返信",
              parent_id: "child",
              tree_depth: 3,
            },
          ]),
        ),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByText(/Homeから最初の公開投稿です/)).toBeVisible();
    await expect(canvas.getAllByRole("article")).toHaveLength(4);
    await expect(canvas.getByText("返信元の投稿")).toBeVisible();
    await expect(canvas.getByText("投稿への返信")).toBeVisible();
    await expect(canvas.getByText("返信への返信")).toBeVisible();
    await expect(canvas.queryByRole("button", { name: "ローカル" })).not.toBeInTheDocument();
  }),
};
export const SinglePostMissing: Story = {
  args: { postId: "missing" },
  parameters: {
    msw: {
      handlers: [http.get("*/api/home/:id/thread", () => new HttpResponse(null, { status: 404 }))],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    await expect(await within(canvasElement).findByRole("alert")).toBeVisible();
    await expect(within(canvasElement).queryByRole("article")).not.toBeInTheDocument();
  }),
};
let profileFollowing: boolean | null = null;
export const UserProfile: Story = {
  args: { actorId: avatarPost.user_id },
  beforeEach: () => {
    profileFollowing = null;
  },
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", () => HttpResponse.json([avatarPost])),
        http.get("*/api/activitypub/accounts", () =>
          HttpResponse.json({
            id: avatarPost.user_id,
            user_name: "alice",
            display_name: avatarPost.display_name,
            avatar: avatarPost.avatar,
            summary: "リモートユーザーの自己紹介です",
            remote: true,
            url: avatarPost.user_id,
            following: profileFollowing,
          }),
        ),
        http.post("*/api/activitypub/follows", () => {
          profileFollowing = false;
          return HttpResponse.json({ ok: true });
        }),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByText("リモートユーザーの自己紹介です")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "フォロー" }));
    await expect(await canvas.findByText("承認待ち", { exact: true })).toBeVisible();
  }),
};
export const MobileUserProfile: Story = {
  ...UserProfile,
  globals: { viewport: { value: "mobile" } },
};
export const UserProfileError: Story = {
  args: { actorId: "missing" },
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", () => HttpResponse.json([])),
        http.get("*/api/activitypub/accounts", () => new HttpResponse(null, { status: 404 })),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    await expect(await within(canvasElement).findByRole("alert")).toBeVisible();
  }),
};

let rememberedPost: Record<string, unknown> | null = null;
export const RememberPostSettings: Story = {
  render: (args) => <RemountableHome {...args} />,
  beforeEach: () => {
    rememberedPost = null;
  },
  parameters: {
    msw: {
      handlers: [
        ...homeHandlers,
        http.post("*/api/home", async ({ request }) => {
          rememberedPost = (await request.json()) as Record<string, unknown>;
          return HttpResponse.json({ id: "remembered" }, { status: 201 });
        }),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const form = await openComposer(canvasElement);
    await userEvent.click(form.getByRole("button", { name: /^公開範囲:/ }));
    await userEvent.click(await screen.findByRole("menuitemradio", { name: "パブリック" }));
    await userEvent.click(form.getByRole("button", { name: "連合あり" }));
    await userEvent.click(await screen.findByRole("menuitemradio", { name: "連合なし" }));
    await userEvent.selectOptions(
      form.getByRole("combobox", { name: "同期先チャンネル" }),
      "00000000-0000-4000-8000-000000000001",
    );
    await userEvent.type(
      form.getByRole("textbox", { name: "近況を投稿" }),
      "端末に本文は保存しません",
    );
    await userEvent.click(form.getByRole("button", { name: "投稿" }));
    await expectComposerClosed();
    const expected = {
      visibility: "public",
      apub: false,
      channel_id: "00000000-0000-4000-8000-000000000001",
    };
    await expect(rememberedPost).toMatchObject(expected);
    await expect(JSON.parse(localStorage.getItem(postSettingsKey)!)).toEqual(expected);
    await userEvent.click(canvas.getByRole("button", { name: "画面を再表示" }));
    const reopened = await openComposer(canvasElement);
    await expect(reopened.getByRole("button", { name: "公開範囲: パブリック" })).toBeVisible();
    await expect(reopened.getByRole("button", { name: "連合なし" })).toBeVisible();
    await expect(reopened.getByRole("combobox", { name: "同期先チャンネル" })).toHaveValue(
      "00000000-0000-4000-8000-000000000001",
    );
    await expect(reopened.getByRole("textbox", { name: "近況を投稿" })).toHaveValue("");
  }),
};
export const RememberPostSettingsMobile: Story = {
  ...RememberPostSettings,
  globals: { viewport: { value: "mobile" } },
};
export const RememberTimeline: Story = {
  render: (args) => <RemountableHome {...args} />,
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    for (const name of ["ローカル", "ソーシャル", "ホーム"]) {
      await userEvent.click(await canvas.findByRole("button", { name }));
      await userEvent.click(canvas.getByRole("button", { name: "画面を再表示" }));
      await expect(canvas.getByRole("button", { name })).toHaveAttribute("aria-pressed", "true");
    }
    await expect(localStorage.getItem(timelineSettingsKey)).toBe("home");
  }),
};
export const RememberedReplyConstraints: Story = {
  beforeEach: () =>
    localStorage.setItem(
      postSettingsKey,
      JSON.stringify({
        visibility: "public",
        apub: true,
        channel_id: "00000000-0000-4000-8000-000000000001",
      }),
    ),
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", () =>
          HttpResponse.json([{ ...posts[0], apub: false, visibility: "followers" }]),
        ),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "返信 0" }));
    const form = await visibleDialog("近況を投稿");
    await expect(form.getByRole("button", { name: "公開範囲: フォロワー限定" })).toBeVisible();
    await expect(form.getByRole("button", { name: "連合なし" })).toBeVisible();
    await expect(form.getByRole("combobox", { name: "同期先チャンネル" })).toHaveValue("");
    await expect(form.getByRole("combobox", { name: "同期先チャンネル" })).toBeDisabled();
    await userEvent.click(form.getByRole("button", { name: /^公開範囲:/ }));
    await expect(await screen.findByRole("menuitemradio", { name: "パブリック" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  }),
};
export const RememberedChannelUnavailable: Story = {
  beforeEach: () => {
    rememberedPost = null;
    localStorage.setItem(
      postSettingsKey,
      JSON.stringify({ visibility: "public", apub: false, channel_id: "channel-secret" }),
    );
  },
  parameters: {
    msw: {
      handlers: [
        ...homeHandlers,
        http.post("*/api/home", async ({ request }) => {
          rememberedPost = (await request.json()) as Record<string, unknown>;
          return HttpResponse.json({ id: "no-channel" }, { status: 201 });
        }),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const form = await openComposer(canvasElement);
    await expect(form.getByRole("combobox", { name: "同期先チャンネル" })).toHaveValue("");
    await expect(form.queryByRole("option", { name: "#secret" })).not.toBeInTheDocument();
    await userEvent.type(form.getByRole("textbox", { name: "近況を投稿" }), "同期なしで投稿");
    await userEvent.click(form.getByRole("button", { name: "投稿" }));
    await expectComposerClosed();
    await expect(rememberedPost).toMatchObject({ channel_id: null });
  }),
};
export const RememberedAccountIsolation: Story = {
  beforeEach: () => {
    localStorage.setItem(
      postSettingsKey,
      JSON.stringify({
        visibility: "public",
        apub: false,
        channel_id: "00000000-0000-4000-8000-000000000001",
      }),
    );
    localStorage.setItem(timelineSettingsKey, "local");
  },
  parameters: {
    collections: { ...storyCollections, currentUserId: "user-bob" },
    msw: {
      handlers: [
        ...homeHandlers,
        http.get("*/api/users/me", () =>
          HttpResponse.json({ id: "user-bob", user_name: "bob", display_name: "Bob" }),
        ),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole("button", { name: "ホーム" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    const form = await openComposer(canvasElement);
    await expect(form.getByRole("button", { name: "公開範囲: ホーム" })).toBeVisible();
    await expect(form.getByRole("button", { name: "連合あり" })).toBeVisible();
    await expect(form.getByRole("combobox", { name: "同期先チャンネル" })).toHaveValue("");
  }),
};

let postedWithoutIdentity = false;
export const PostingWithoutSavedIdentity: Story = {
  beforeEach: () => {
    postedWithoutIdentity = false;
  },
  parameters: {
    msw: {
      handlers: [
        http.post("*/api/home", () => {
          postedWithoutIdentity = true;
          return HttpResponse.json({ id: "without-identity" }, { status: 201 });
        }),
      ],
    },
  },
  render: () => (
    <div className="relative h-full">
      <HomeComposer
        settingsKey={null}
        federationEnabled={false}
        onPost={async () => {
          postedWithoutIdentity = true;
        }}
      />
    </div>
  ),
  play: playForImplementation(async ({ canvasElement }) => {
    const form = await openComposer(canvasElement);
    await userEvent.type(
      form.getByRole("textbox", { name: "近況を投稿" }),
      "保存先がなくても投稿できます",
    );
    await userEvent.click(form.getByRole("button", { name: "投稿" }));
    await expectComposerClosed();
    await expect(postedWithoutIdentity).toBe(true);
    await expect(localStorage.getItem(postSettingsKey)).toBeNull();
  }),
};

const mfmPost = {
  ...misskeyPost,
  display_name: "MFMのユーザー",
  actor_emojis: [],
  reactions: [],
  content: [
    "**太字 :blobcat:** <i>斜体</i> ~~取り消し~~",
    "[資料](https://example.com/docs)",
    "$[ruby 漢字 かんじ] $[fg.color=006600 色文字]",
    "`literal :blobcat:`",
    "```ts",
    "const decorated = true;",
    "```",
    "\\(x^2 + y^2\\)",
    "<script>alert('unsafe')</script>",
  ].join("\n"),
};
const mfmPostHandlers = [http.get("*/api/home", () => HttpResponse.json([mfmPost]))];
async function checkMfmPost(canvasElement: HTMLElement) {
  const canvas = within(canvasElement);
  const strong = await canvas.findByText("太字");
  await expect(strong.tagName).toBe("STRONG");
  await expect(canvas.getByText("斜体").tagName).toBe("EM");
  await expect(canvas.getByText("取り消し").tagName).toBe("DEL");
  await expect(canvas.getByRole("link", { name: "資料" })).toHaveAttribute(
    "href",
    "https://example.com/docs",
  );
  await expect(canvas.getByText("かんじ").tagName).toBe("RT");
  await expect(canvasElement.querySelector(".mfm-function")).toBeInTheDocument();
  await expect(canvasElement.querySelector(".katex")).toBeInTheDocument();
  await expect(canvas.getByText("literal :blobcat:").tagName).toBe("CODE");
  await expect(canvasElement.querySelector("pre code")?.textContent).toContain(
    "const decorated = true;",
  );
  const emoji = canvas.getByRole("img", { name: ":blobcat:" });
  await expect(emoji.getAttribute("src")).toContain("/api/activitypub/emoji-images/");
  await expect(canvas.getAllByRole("img", { name: ":blobcat:" })).toHaveLength(1);
  await expect(canvasElement.querySelector("script")).toBeNull();
  const body = canvasElement.querySelector<HTMLElement>(".mfm-body")!;
  await expect(body.scrollWidth).toBeLessThanOrEqual(body.clientWidth);
}
export const MfmDecoratedPost: Story = {
  parameters: { msw: { handlers: mfmPostHandlers } },
  play: playForImplementation(async ({ canvasElement }) => checkMfmPost(canvasElement)),
};
export const MfmDecoratedPostMobile: Story = {
  ...MfmDecoratedPost,
  globals: { viewport: { value: "mobile" } },
};
export const MfmSinglePost: Story = {
  args: { postId: mfmPost.id },
  parameters: {
    msw: { handlers: [http.get("*/api/home/:id/thread", () => HttpResponse.json([mfmPost]))] },
  },
  play: playForImplementation(async ({ canvasElement }) => checkMfmPost(canvasElement)),
};

export const MfmUserProfile: Story = {
  args: { actorId: mfmPost.user_id },
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", () => HttpResponse.json([])),
        http.get("*/api/activitypub/accounts", () =>
          HttpResponse.json({
            id: mfmPost.user_id,
            user_name: "alice",
            display_name: "MFMプロフィール",
            remote: true,
            summary: mfmPost.content,
            emojis: [blobcat],
          }),
        ),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => checkMfmPost(canvasElement)),
};

export const TimelineReply: Story = {
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", () =>
          HttpResponse.json([
            {
              ...posts[0],
              content: "TLに表示される返信",
              parent_id: posts[1].id,
              parent: { ...posts[1], content: "TLに表示される返信先" },
            },
          ]),
        ),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByText("TLに表示される返信")).toBeVisible();
    await expect(canvas.getByText("TLに表示される返信先")).toBeVisible();
    await expect(canvas.getByRole("link", { name: /さんに返信/ })).toHaveAttribute(
      "href",
      `/home/posts/${posts[1].id}`,
    );
  }),
};

export const VisibilityBadges: Story = {
  parameters: {
    msw: { handlers: [http.get("*/api/home", () => HttpResponse.json(visibilityPosts))] },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    for (const [index, label] of [
      "パブリック",
      "ホーム",
      "フォロワー限定",
      "ローカルのみ",
    ].entries()) {
      const post = await canvas.findByText(visibilityPosts[index]!.content);
      const article = post.closest("article")!;
      const badge = within(article).getByRole("img", { name: label });
      await expect(badge).toBeVisible();
      const date = article.querySelector("time")!;
      await expect(
        Math.abs(badge.getBoundingClientRect().y - date.getBoundingClientRect().y),
      ).toBeLessThan(8);
    }
  }),
};
export const VisibilityBadgesMobile: Story = {
  ...VisibilityBadges,
  globals: { viewport: { value: "mobile" } },
};

async function checkHomeImage(canvasElement: HTMLElement) {
  const canvas = within(canvasElement);
  const preview = await canvas.findByRole("button", { name: "home-photo.pngをプレビュー" });
  await expect(preview).toBeVisible();
  await expect(canvas.queryByRole("link", { name: "home-photo.png" })).not.toBeInTheDocument();
  await expect(canvas.queryByText(/本文のない投稿です/)).not.toBeInTheDocument();
  await userEvent.click(preview);
  const dialog = await screen.findByRole("dialog", { name: "home-photo.png" });
  await waitFor(() => expect(dialog).toBeVisible());
  await userEvent.keyboard("{Escape}");
  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "home-photo.png" })).not.toBeInTheDocument(),
  );
}

export const ImageOnly: Story = {
  parameters: {
    msw: { handlers: [http.get("*/api/home", () => HttpResponse.json([homeImageOnlyPost]))] },
  },
  play: playForImplementation(async ({ canvasElement }) => checkHomeImage(canvasElement)),
};
export const ImageOnlyDetail: Story = {
  ...ImageOnly,
  args: { postId: homeImageOnlyPost.id },
  parameters: {
    msw: {
      handlers: [http.get("*/api/home/:id/thread", () => HttpResponse.json([homeImageOnlyPost]))],
    },
  },
};
export const ReplyToImageOnly: Story = {
  ...ImageOnly,
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", () =>
          HttpResponse.json([
            {
              ...posts[0],
              content: "画像への返信",
              parent_id: homeImageOnlyPost.id,
              parent: homeImageOnlyPost,
            },
          ]),
        ),
      ],
    },
  },
};
export const TextWithImage: Story = {
  ...ImageOnly,
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", () =>
          HttpResponse.json([
            {
              ...homeImageOnlyPost,
              content: "画像と本文の投稿",
            },
          ]),
        ),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    await checkHomeImage(canvasElement);
    await expect(within(canvasElement).getByText("画像と本文の投稿")).toBeVisible();
  }),
};

let channelReplySent = false;
export const ChannelReplyAudience: Story = {
  beforeEach: () => {
    channelReplySent = false;
    localStorage.setItem(
      postSettingsKey,
      JSON.stringify({
        visibility: "followers",
        apub: false,
        channel_id: "00000000-0000-4000-8000-000000000001",
      }),
    );
  },
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", () =>
          HttpResponse.json([
            {
              ...posts[0],
              channel_id: "00000000-0000-4000-8000-000000000001",
              visibility: "unlisted",
              apub: false,
            },
          ]),
        ),
        http.post("*/api/home", async ({ request }) => {
          await expect(await request.json()).toMatchObject({
            in_reply_to: posts[0].id,
            channel_id: null,
            visibility: "unlisted",
          });
          channelReplySent = true;
          return HttpResponse.json({ id: "channel-reply" }, { status: 201 });
        }),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "返信 0" }));
    const form = await visibleDialog("近況を投稿");
    await userEvent.click(form.getByRole("button", { name: "公開範囲: ホーム" }));
    await expect(
      await screen.findByRole("menuitemradio", { name: "フォロワー限定" }),
    ).toHaveAttribute("aria-disabled", "true");
    await userEvent.keyboard("{Escape}");
    await userEvent.type(form.getByRole("textbox", { name: "近況を投稿" }), "チャンネルへの返信");
    await userEvent.click(form.getByRole("button", { name: /^投稿$/ }));
    await expectComposerClosed();
    await waitFor(() => expect(channelReplySent).toBe(true));
  }),
};

export const WithImages: Story = {
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", () => HttpResponse.json([homeImagePost])),
        homeImageHandler,
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const image = await within(canvasElement).findByRole("img", { name: "景色.png" });
    await waitFor(() => expect((image as HTMLImageElement).naturalWidth).toBeGreaterThan(0));
  }),
};
export const MobileImages: Story = { ...WithImages, globals: { viewport: { value: "mobile" } } };
let homeImagePayload: unknown = null;
let homeImageAttempts = 0;
let homeImageDiscards = 0;
export const ImageOnlyPost: Story = {
  beforeEach: () => {
    homeImagePayload = null;
    homeImageAttempts = 0;
    homeImageDiscards = 0;
  },
  parameters: {
    msw: {
      handlers: [
        ...homeHandlers,
        http.delete("*/api/home/images/:id", () => {
          homeImageDiscards++;
          return new HttpResponse(null, { status: 204 });
        }),
        http.post("*/api/home/images", () => HttpResponse.json({ id: homeImageId })),
        http.post("*/api/home", async ({ request }) => {
          homeImagePayload = await request.json();
          if (++homeImageAttempts === 1) return new HttpResponse(null, { status: 500 });
          return HttpResponse.json({ id: "image-post" }, { status: 201 });
        }),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const form = await openComposer(canvasElement);
    const file = new File(
      [Uint8Array.from(atob(homeImageBase64), (char) => char.charCodeAt(0))],
      "景色.png",
      { type: "image/png" },
    );
    const transfer = new DataTransfer();
    transfer.items.add(file);
    form
      .getByRole("textbox")
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }),
      );
    const send = form.getByRole("button", { name: /^投稿$/ });
    await waitFor(() => expect(send).toBeEnabled());
    await expect(form.getByRole("img", { name: "景色.png" })).toBeVisible();
    await userEvent.click(form.getByRole("button", { name: "景色.pngを削除" }));
    await expect(send).toBeDisabled();
    await waitFor(() => expect(homeImageDiscards).toBe(1));
    form
      .getByRole("textbox")
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }),
      );
    await waitFor(() => expect(send).toBeEnabled());
    await userEvent.click(send);
    await expect(await form.findByRole("alert")).toBeVisible();
    await expect(form.getByRole("img", { name: "景色.png" })).toBeVisible();
    await userEvent.click(send);
    await expectComposerClosed();
    await expect(homeImagePayload).toMatchObject({ content: "", image_ids: [homeImageId] });
  }),
};

export const ReplyToMediaOnly: Story = {
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", () =>
          HttpResponse.json([
            {
              ...posts[0]!,
              id: "local-image-reply",
              content: "ローカル画像への返信",
              parent_id: homeImagePost.id,
              parent: homeImagePost,
            },
            {
              ...posts[0]!,
              id: "remote-image-reply",
              content: "リモート画像への返信",
              parent_id: "https://remote.example/note",
              parent: {
                ...homeImagePost,
                id: "https://remote.example/note",
                remote: true,
                media: [
                  {
                    url: "https://remote.example/photo.png",
                    image_id: "f".repeat(64),
                    name: "remote.png",
                    media_type: "image/png",
                  },
                ],
              },
            },
          ]),
        ),
        homeImageHandler,
        http.get("*/api/activitypub/media-images/:id", () =>
          HttpResponse.arrayBuffer(
            Uint8Array.from(atob(homeImageBase64), (c) => c.charCodeAt(0)).buffer,
            { headers: { "Content-Type": "image/png" } },
          ),
        ),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    for (const name of ["景色.png", "remote.png"]) {
      const image = await canvas.findByRole("img", { name });
      await waitFor(async () => {
        await expect((image as HTMLImageElement).naturalWidth).toBeGreaterThan(0);
        await expect(image).toBeVisible();
      });
    }
    await expect(canvas.getByText("ローカル画像への返信")).toBeVisible();
    await expect(canvas.getByText("リモート画像への返信")).toBeVisible();
  }),
};

export const ImageUploadError: Story = {
  parameters: {
    msw: {
      handlers: [
        ...homeHandlers,
        http.post("*/api/home/images", () => new HttpResponse(null, { status: 500 })),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const form = await openComposer(canvasElement);
    const transfer = new DataTransfer();
    transfer.items.add(
      new File([Uint8Array.from(atob(homeImageBase64), (c) => c.charCodeAt(0))], "景色.png", {
        type: "image/png",
      }),
    );
    form
      .getByRole("textbox")
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }),
      );
    await expect(await form.findByRole("alert")).toHaveTextContent("8MiB");
    await expect(form.getAllByRole("alert")).toHaveLength(1);
    await expect(form.getByRole("button", { name: /^投稿$/ })).toBeDisabled();
  }),
};

export const UserAvatar: Story = {
  parameters: {
    collections: { ...storyCollections, users: avatarUsers },
    msw: { handlers: [userAvatarHandler, ...homeHandlers] },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    await waitFor(async () => {
      const image = canvasElement.querySelector<HTMLImageElement>(`img[src="${userAvatarUrl}"]`);
      await expect(image?.naturalWidth).toBeGreaterThan(0);
    });
  }),
};

export const LocalProfileAvatar: Story = {
  args: { actorId: "user-alice" },
  parameters: {
    collections: { ...storyCollections, users: avatarUsers },
    msw: {
      handlers: [
        userAvatarHandler,
        ...homeHandlers,
        http.get("*/api/activitypub/accounts", () =>
          HttpResponse.json({ ...avatarUsers[0], remote: false }),
        ),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const profile = await within(canvasElement).findByRole("heading", { name: "Alice" });
    await waitFor(
      async () =>
        await expect(
          profile.closest("section")?.querySelector("img")?.naturalWidth,
        ).toBeGreaterThan(0),
    );
  }),
};

export const LocalSearchAvatar: Story = {
  parameters: {
    collections: { ...storyCollections, users: avatarUsers },
    msw: {
      handlers: [
        userAvatarHandler,
        ...homeHandlers,
        http.get("*/api/activitypub/search", () =>
          HttpResponse.json([{ ...avatarUsers[1], remote: false }]),
        ),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    await userEvent.click(
      await within(canvasElement).findByRole("button", { name: "ユーザーを検索" }),
    );
    const dialog = await visibleDialog("ユーザーを検索");
    await userEvent.type(dialog.getByRole("textbox", { name: "ユーザーを検索" }), "bob");
    await userEvent.click(dialog.getByRole("button", { name: "検索" }));
    const account = await dialog.findByRole("article", { name: "ユーザー詳細" });
    await waitFor(
      async () =>
        await expect(account.querySelector("img")).toHaveAttribute(
          "src",
          avatarUsers[1].avatar_url,
        ),
    );
    await waitFor(
      async () => await expect(account.querySelector("img")?.naturalWidth).toBeGreaterThan(0),
    );
  }),
};

export const LocalProfileAvatarWithoutUserShape: Story = {
  ...LocalProfileAvatar,
  parameters: {
    ...LocalProfileAvatar.parameters,
    collections: { ...storyCollections, users: [] },
  },
};
export const LocalSearchAvatarWithoutUserShape: Story = {
  ...LocalSearchAvatar,
  parameters: {
    ...LocalSearchAvatar.parameters,
    collections: { ...storyCollections, users: [] },
  },
};
export const LocalPostAvatarWithoutUserShape: Story = {
  ...UserAvatar,
  parameters: {
    collections: { ...storyCollections, users: [] },
    msw: {
      handlers: [
        userAvatarHandler,
        http.get("*/api/home", () =>
          HttpResponse.json([{ ...posts[0], avatar_url: userAvatarUrl }]),
        ),
      ],
    },
  },
};
export const LocalAvatarFallback: Story = {
  parameters: {
    collections: {
      ...storyCollections,
      users: avatarUsers.map((user) => ({
        ...user,
        avatar_url: `${user.avatar_url}?missing-home`,
      })),
    },
    msw: {
      handlers: [
        http.get(userAvatarUrl, () => new HttpResponse(null, { status: 404 })),
        ...homeHandlers,
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const avatar = await within(canvasElement).findByRole("img", { name: "Alice" });
    await waitFor(async () => await expect(avatar).toHaveTextContent("A"));
    await expect(avatar.querySelector("img")).toBeNull();
  }),
};

export const QuotedRenote: Story = {
  parameters: {
    msw: {
      handlers: [
        homeImageHandler,
        http.get("*/api/home", () =>
          HttpResponse.json([
            {
              ...misskeyPost,
              content: "**引用へのコメント**\n\n<https://misskey.example/notes/quoted-original>",
              quote: {
                uri: "https://misskey.example/notes/quoted-original",
                post: {
                  ...misskeyPost,
                  display_name: "Bob",
                  user_name: "bob@misskey.example",
                  content: "引用元の投稿です。**MFMの装飾**や :blobcat: も、そのまま表示します。",
                  media: homeImagePost.media,
                },
              },
            },
            {
              ...misskeyPost,
              id: "https://misskey.example/notes/quote-only",
              content: "<https://misskey.example/notes/quoted-without-comment>",
              quote: {
                uri: "https://misskey.example/notes/quoted-without-comment",
                post: {
                  ...misskeyPost,
                  display_name: "Carol",
                  user_name: "carol@misskey.example",
                  content: "コメントなしの引用でも、引用元を専用カードで表示します。",
                },
              },
            },
            {
              ...misskeyPost,
              id: "https://misskey.example/notes/quote-unavailable",
              content: "<https://misskey.example/notes/deleted>",
              quote: { uri: "https://misskey.example/notes/deleted", post: null },
            },
            {
              ...misskeyPost,
              id: "local-quote-unavailable",
              content: "<https://zoo.example/api/activitypub/notes/deleted>",
              quote: {
                uri: "https://zoo.example/api/activitypub/notes/deleted",
                local: true,
                post: null,
              },
            },
          ]),
        ),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByText("引用へのコメント")).toBeVisible();
    const cards = await canvas.findAllByRole("group", { name: "引用元の投稿" });
    await expect(cards).toHaveLength(4);
    await expect(within(cards[0]!).getByText("Bob")).toBeVisible();
    await expect(within(cards[0]!).getByText("MFMの装飾")).toBeVisible();
    await expect(within(cards[1]!).getByText("Carol")).toBeVisible();
    await expect(within(cards[2]!).getByText("引用元の投稿を表示できません")).toBeVisible();
    await expect(within(cards[2]!).getByRole("link", { name: "引用元を開く" })).toHaveAttribute(
      "href",
      "https://misskey.example/notes/deleted",
    );
    await expect(within(cards[3]!).queryByRole("link")).toBeNull();
    await expect(canvas.queryByText("misskey.example/notes/quoted-original")).toBeNull();
  }),
};

export const LinkPreviewStates: Story = {
  parameters: {
    collections: {
      ...storyCollections,
      config: { summalyUrl: "https://storybook.example/summaly" },
    },
    msw: {
      handlers: [
        http.get("*/summaly-endpoint", () =>
          HttpResponse.text("https://storybook.example/summaly"),
        ),
        http.get("*/media-proxy-endpoint", () => HttpResponse.text("")),
        http.get("https://storybook.example/summaly", async ({ request }) => {
          const url = new URL(request.url).searchParams.get("url")!;
          if (url.endsWith("unavailable")) return new HttpResponse(null, { status: 404 });
          if (url.endsWith("pending")) await delay("infinite");
          return HttpResponse.json({
            title: "通常URLのカード",
            description: "取得できたリンクだけカードを表示します。",
            sitename: "Example",
          });
        }),
        http.get("*/api/home", () =>
          HttpResponse.json([
            {
              ...misskeyPost,
              id: "preview-success",
              content: "https://example.com/home-story-success",
            },
            {
              ...misskeyPost,
              id: "preview-unavailable",
              content: "https://example.com/home-story-unavailable",
            },
            {
              ...misskeyPost,
              id: "preview-pending",
              content: "https://example.com/home-story-pending",
            },
          ]),
        ),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole("link", { name: /通常URLのカード/ })).toBeVisible();
    for (const path of ["unavailable", "pending"]) {
      const url = `https://example.com/home-story-${path}`;
      await expect(canvas.getByRole("link", { name: url.replace("https://", "") })).toHaveAttribute(
        "href",
        url,
      );
      await expect(canvas.queryByRole("link", { name: `${url} example.com` })).toBeNull();
    }
  }),
};

const infinitePosts = Array.from({ length: 180 }, (_, index) => ({
  ...posts[0],
  id: `infinite-${index}`,
  content: `連続する投稿 ${index}${index % 3 === 0 ? "\n高さの違う本文です。".repeat(4) : ""}`,
}));
let infinitePages: string[] = [];
export const InfiniteScrolling: Story = {
  beforeEach: () => {
    infinitePages = [];
  },
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", ({ request }) => {
          const before = new URL(request.url).searchParams.get("before");
          if (before) infinitePages.push(before);
          const offset = before ? infinitePosts.findIndex((post) => post.id === before) + 1 : 0;
          return HttpResponse.json(infinitePosts.slice(offset, offset + 50));
        }),
        http.post("*/api/home/entries", async ({ request }) => {
          const { entries } = (await request.json()) as { entries: string[] };
          return HttpResponse.json(infinitePosts.filter((post) => entries.includes(post.id)));
        }),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText(/^連続する投稿 0/);
    const root = canvasElement.querySelector<HTMLElement>("[data-home-scroll]")!;
    await expect(root.querySelectorAll("[data-home-post]").length).toBeLessThan(30);
    for (const count of [1, 2, 3]) {
      root.scrollTop = root.scrollHeight - root.clientHeight - 700;
      await fireEvent.scroll(root);
      await waitFor(() => expect(infinitePages).toHaveLength(count));
      await waitFor(() =>
        expect(canvas.queryByRole("button", { name: "読み込み中…" })).not.toBeInTheDocument(),
      );
    }
    root.scrollTop = root.scrollHeight;
    await fireEvent.scroll(root);
    await expect(await canvas.findByText(/^連続する投稿 179/)).toBeVisible();
    await expect(root.querySelectorAll("[data-home-post]").length).toBeLessThan(30);
    await expect(new Set(infinitePages).size).toBe(3);
    await expect(
      canvas.queryByRole("button", { name: "過去の投稿を読む" }),
    ).not.toBeInTheDocument();
  }),
};
export const InfiniteScrollingMobile: Story = {
  ...InfiniteScrolling,
  globals: { viewport: { value: "mobile" } },
};

function NavigableHome() {
  const [router] = useState(() => {
    const root = createRootRoute({ component: Outlet });
    const home = createRoute({ getParentRoute: () => root, path: "/home", component: HomeScreen });
    const post = createRoute({
      getParentRoute: () => root,
      path: "/home/posts/$postId",
      component: () => {
        const { postId } = post.useParams();
        return <HomeScreen postId={postId} key={postId} />;
      },
    });
    return createRouter({
      routeTree: root.addChildren([home, post]),
      history: createMemoryHistory({ initialEntries: ["/home"] }),
    });
  });
  return <RouterProvider router={router} />;
}
const detailRemainingPost = { ...posts[1], content: "削除後も残るタイムラインの投稿" };
let detailDeleted = false;
export const DeleteFromDetail: Story = {
  beforeEach: () => {
    detailDeleted = false;
  },
  render: () => <NavigableHome />,
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", () =>
          HttpResponse.json(
            detailDeleted ? [detailRemainingPost] : [posts[0], detailRemainingPost],
          ),
        ),
        http.get("*/api/home/home-post/thread", () => HttpResponse.json([posts[0]])),
        http.delete("*/api/home/home-post", () => {
          detailDeleted = true;
          return new HttpResponse(null, { status: 204 });
        }),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByText(/Homeから最初の公開投稿です/));
    await canvas.findByRole("button", { name: "戻る" });
    await userEvent.click(await canvas.findByRole("button", { name: "投稿の操作" }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "投稿を削除" }));
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "投稿を削除" }),
    );
    await waitFor(async () => {
      await expect(canvas.queryByRole("button", { name: "戻る" })).not.toBeInTheDocument();
      await expect(canvas.queryByText(/Homeから最初の公開投稿です/)).not.toBeInTheDocument();
      await expect(canvas.getByText(detailRemainingPost.content)).toBeVisible();
    });
  }),
};
export const DeleteFailure: Story = {
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", () => HttpResponse.json([posts[0]])),
        http.delete("*/api/home/home-post", () => new HttpResponse(null, { status: 500 })),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      within((await canvas.findByText(/Homeから最初の公開投稿です/)).closest("article")!).getByRole(
        "button",
        { name: "投稿の操作" },
      ),
    );
    await userEvent.click(await screen.findByRole("menuitem", { name: "投稿を削除" }));
    const dialog = await screen.findByRole("alertdialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "投稿を削除" }));
    const error = await within(dialog).findByText(resources.ja.translation.home.deleteError);
    await expect(error).toBeVisible();
    await expect(error).toHaveAttribute("role", "alert");
    await expect(canvas.getByText(/Homeから最初の公開投稿です/)).toBeVisible();
  }),
};

let readingPosts = infinitePosts;
const readingLive = ws.link("*/api/home/live");
export const NewPostsWhileReading: Story = {
  beforeEach: () => {
    readingPosts = infinitePosts;
  },
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", ({ request }) => {
          const before = new URL(request.url).searchParams.get("before");
          const offset = before ? readingPosts.findIndex((post) => post.id === before) + 1 : 0;
          return HttpResponse.json(readingPosts.slice(offset, offset + 50));
        }),
        http.post("*/api/home/entries", async ({ request }) => {
          const { entries } = (await request.json()) as { entries: string[] };
          return HttpResponse.json(readingPosts.filter((post) => entries.includes(post.id)));
        }),
        readingLive.addEventListener("connection", ({ client }) => {
          client.addEventListener("message", () => client.send("refresh"));
        }),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText(/^連続する投稿 0/);
    const root = canvasElement.querySelector<HTMLElement>("[data-home-scroll]")!;
    root.scrollTop = 2000;
    await fireEvent.scroll(root);
    await waitFor(() => expect(root.scrollTop).toBeGreaterThan(1000));
    readingPosts = [
      { ...infinitePosts[0], id: "reading-new", content: "閲覧中に届いた新着投稿" },
      ...infinitePosts,
    ];
    readingLive.broadcast("refresh");
    const latest = await canvas.findByRole(
      "button",
      { name: "新しい投稿を見る（1件）" },
      { timeout: 10000 },
    );
    await expect(root.scrollTop).toBeGreaterThan(1000);
    await userEvent.click(latest);
    await expect(await canvas.findByText("閲覧中に届いた新着投稿")).toBeVisible();
  }),
};

export const OlderPageError: Story = {
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home", ({ request }) =>
          new URL(request.url).searchParams.has("before")
            ? new HttpResponse(null, { status: 500 })
            : HttpResponse.json(firstPage),
        ),
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await canvas.findByText("投稿 0");
    const root = canvasElement.querySelector<HTMLElement>("[data-home-scroll]")!;
    root.scrollTop = root.scrollHeight;
    await fireEvent.scroll(root);
    await canvas.findByRole("alert");
    root.scrollTop = root.scrollHeight;
    await fireEvent.scroll(root);
    await expect(canvas.getByRole("alert")).toBeVisible();
    await expect(canvas.getByRole("button", { name: "過去の投稿を読む" })).toBeEnabled();
  }),
};

export const PostWhileThreadLoading: Story = {
  render: () => <NavigableHome />,
  parameters: {
    msw: {
      handlers: [
        http.get("*/api/home/home-post/thread", async () => {
          await delay("infinite");
          return HttpResponse.json([]);
        }),
        ...homeHandlers,
      ],
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByText(/Homeから最初の公開投稿です/));
    await canvas.findByRole("button", { name: "戻る" });
    await expect(canvas.getByText(/Homeから最初の公開投稿です/)).toBeVisible();
    await expect(canvas.queryByText("読み込み中…")).not.toBeInTheDocument();
  }),
};
