import { storySurfaces } from "../../../../.storybook/story-surfaces";
import { playForImplementation } from "../../../../.storybook/play-for-implementation";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fireEvent, fn, screen, userEvent, waitFor, within } from "storybook/test";

import { StoryShell } from "../../../../.storybook/shell";
import { storyUsers } from "../../../../.storybook/fixtures";
import encryptedAttachmentImage from "../../../../.storybook/fixtures/encrypted-attachment.png?inline";
import { reactionUserLabel } from "../../../lib/emoji/reactions";
import { createI18n } from "../../../lib/i18n";
import { isLocale } from "../../../lib/i18n/locale";
import { RECENT_EMOJIS_STORAGE_KEY } from "../../../lib/emoji/recents";
import { EncryptionCheckProvider } from "../../../../.storybook/encryption-check";
import {
  EncryptedChannelContext,
  MentionUserNamesContext,
} from "../../../lib/e2ee/messageDecryption";
import {
  ForwardedMessagesProvider,
  type ForwardEntryState,
} from "../../../hooks/useForwardedMessages";
import { storyAttachments } from "../../../../.storybook/attachment-fixtures";
import { EncryptedAttachmentError } from "../../../lib/e2ee/attachments";
import { EncryptedAttachmentLoaderContext } from "./EncryptedMessageAttachments";
import { MessageRow } from "./MessageRow";
import {
  enableTranslationLab,
  translateHandler,
} from "../../../../.storybook/translation-fixtures";
import type { MessageItem } from "./messageGrouping";

const item: MessageItem = {
  message: {
    id: "message-1",
    channel_id: "channel-1",
    user_id: "user-1",
    content:
      "こんにちは。今日のリリースは 18:00 です。詳細は https://example.com/docs を参照してください。",
    created_at: "2026-01-02 09:00:00.000",
    parent_id: null,
    user_name: "alice",
    display_name: "Alice",
  },
  isGroupStart: true,
  isGroupEnd: true,
  showDateSeparator: false,
};

const longContent = Array.from(
  { length: 8 },
  (_, index) =>
    `${index + 1}. リリース手順の確認項目です。担当者と期限を確認してから次へ進んでください。`,
).join("\n");
const reactionUsers = Object.fromEntries(
  storyUsers.map((user) => [user.id, reactionUserLabel(user)]),
);
const reactionIds = storyUsers.slice(0, 3).map((user) => user.id);

const meta = {
  title: "Features/Chat/MessageRow",
  component: MessageRow,
  tags: ["autodocs"],
  parameters: { a11y: { test: "todo" } },
  argTypes: {
    isOwn: { control: "boolean" },
    isEditing: { control: "boolean" },
    replyCount: { control: { type: "number", min: 0 } },
    canReact: { control: "boolean" },
  },
  args: {
    item,
    isOwn: false,
    isEditing: false,
    editingText: "",
    onEditingTextChange: fn(),
    onStartEdit: fn(),
    onCancelEdit: fn(),
    onSaveEdit: fn(),
    onRequestDelete: fn(),
    reactions: [],
    kitchenCatalog: null,
    canReact: true,
    onReaction: fn(),
    onPickReaction: fn(),
    replyCount: 0,
  },
  decorators: [
    (Story) => (
      <div className={storySurfaces["Features/Chat/MessageRow"]}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof MessageRow>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

const appName = "Zooリリースアシスタント".repeat(4);

export const McpAttribution: Story = {
  render: (args) => (
    <div className="w-72 max-w-full">
      <MessageRow
        {...args}
        item={{ ...item, message: { ...item.message, mcp_app_name: appName } }}
      />
      <MessageRow
        {...args}
        item={{
          ...item,
          message: {
            ...item.message,
            id: "reply",
            parent_id: item.message.id,
            mcp_app_name: appName,
          },
        }}
      />
      <MessageRow {...args} item={{ ...item, message: { ...item.message, id: "ordinary" } }} />
    </div>
  ),
  play: playForImplementation(async ({ canvasElement, globals }) => {
    const canvas = within(canvasElement);
    const i18n = createI18n(isLocale(globals.locale) ? globals.locale : undefined);
    const label = i18n.t("messages.mcpPostedBy", { app: appName });
    const notes = await canvas.findAllByText(label);
    await expect(notes).toHaveLength(2);
    for (const note of notes) {
      await expect(note.scrollWidth).toBeLessThanOrEqual(note.clientWidth);
    }
  }),
};

export const McpAttributionDark: Story = {
  ...McpAttribution,
  globals: { theme: "dark", locale: "en" },
};

export const Grouped: Story = {
  args: { item: { ...item, isGroupStart: false } },
};

export const GroupedPastDay: Story = {
  args: {
    item: {
      ...item,
      isGroupStart: false,
      message: { ...item.message, created_at: "2025-01-02T00:04:00.000Z" },
    },
  },
  play: playForImplementation(async ({ canvasElement, globals }) => {
    const canvas = within(canvasElement);
    const i18n = createI18n(isLocale(globals.locale) ? globals.locale : undefined);
    const time = await canvas.findByText(/^\d{2}:\d{2}$/);
    // 日付は付けず、ホバー・フォーカスのときだけ出す。
    await expect(getComputedStyle(time).opacity).toBe("0");
    canvas.getByRole("button", { name: i18n.t("messages.more") }).focus();
    await waitFor(() => expect(getComputedStyle(time).opacity).toBe("1"));
  }),
};

export const GroupedToday: Story = {
  render: (args) => {
    const today = new Date();
    today.setHours(9, 4, 0, 0);
    return (
      <MessageRow
        {...args}
        item={{
          ...item,
          isGroupStart: false,
          message: { ...item.message, created_at: today.toISOString() },
        }}
      />
    );
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const time = await canvas.findByText("09:04");
    await expect(time).toHaveAttribute("datetime");
    await userEvent.hover(await canvas.findByText(/こんにちは/));
    // Storybook sends synthetic pointer events. Focus exercises the same reveal style in the canvas.
    const more = canvas.getByRole("button", { name: "その他の操作" });
    more.focus();
    await waitFor(() => expect(getComputedStyle(time).opacity).toBe("1"));
  }),
};

export const OwnMessage: Story = {
  args: {
    isOwn: true,
  },
};

export const HoverActions: Story = {
  args: {
    isOwn: true,
    onOpenThread: fn(),
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.hover(await canvas.findByText(/こんにちは/));
    await expect(canvas.getByRole("button", { name: "メッセージを編集" })).toBeInTheDocument();
  }),
};

export const WithReactions: Story = {
  args: {
    isOwn: true,
    replyCount: 4,
    onOpenThread: fn(),
    reactions: [
      {
        emoji: "👍",
        count: 3,
        ownId: "reaction-1",
        userIds: reactionIds,
        userNames: reactionUsers,
      },
      {
        emoji: "🎉",
        count: 1,
        ownId: null,
        userIds: reactionIds.slice(0, 1),
        userNames: reactionUsers,
      },
      {
        emoji: "kitchen:1f431_1f600",
        count: 2,
        ownId: null,
        userIds: reactionIds.slice(0, 2),
        userNames: reactionUsers,
      },
    ],
  },
};

export const ReactionUsers: Story = {
  globals: { viewport: { value: "mobile" } },
  parameters: { a11y: { test: "error" } },
  args: {
    reactions: [
      {
        emoji: "👍",
        count: 2,
        ownId: null,
        userIds: ["long", "user-bob"],
        userNames: { ...reactionUsers, long: `${"A".repeat(80)} (@longname)` },
      },
      { emoji: "🎉", count: 1, ownId: null, userIds: ["user-alice"], userNames: reactionUsers },
    ],
  },
  play: playForImplementation(async ({ canvasElement }) => {
    await userEvent.click(
      await within(canvasElement).findByRole("button", {
        name: "リアクションしたユーザーを表示",
      }),
    );
    const dialog = await screen.findByRole("dialog");
    const thumbs = within(dialog).getByRole("heading", { name: "👍" }).closest("section")!;
    const celebration = within(dialog).getByRole("heading", { name: "🎉" }).closest("section")!;
    await waitFor(() => expect(within(thumbs).getByText(/@longname/)).toBeVisible());
    await expect(within(thumbs).getByText(/@bob/)).toBeVisible();
    await expect(within(celebration).getByText(/@alice/)).toBeVisible();
  }),
};

export const ReactionUsersHover: Story = {
  parameters: { a11y: { test: "error" } },
  args: WithReactions.args,
  play: playForImplementation(async ({ canvasElement }) => {
    const chip = await within(canvasElement).findByRole("button", { name: /👍 3 件/ });
    await userEvent.hover(chip);
    const tooltip = await screen.findByRole("tooltip");
    await expect(tooltip).toHaveTextContent("@alice");
  }),
};

export const ReplyCount: Story = {
  args: {
    replyCount: 3,
    onOpenThread: fn(),
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole("button", { name: /3 件の返信/ })).toBeVisible();
  }),
};

export const Editing: Story = {
  args: {
    isOwn: true,
    isEditing: true,
    editingText: "こんにちは。今日のリリースは 18:00 です。",
  },
};

export const LongMessage: Story = {
  args: {
    item: {
      ...item,
      message: { ...item.message, content: longContent },
    },
  },
};

export const Card: Story = {
  args: {
    item: {
      ...item,
      message: {
        ...item.message,
        content: "デプロイが完了しました",
        card: JSON.stringify({
          title: "Deploy complete",
          description: "production へのデプロイが完了しました。",
          source: "Deployment service",
          badge: "success",
        }),
      },
    },
  },
};

export const WithAttachments: Story = {
  parameters: { a11y: { test: "error" } },
  args: {
    item: {
      ...item,
      message: { ...item.message, content: "スクリーンショットを共有します。" },
    },
    attachments: storyAttachments,
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      await canvas.findByRole("button", { name: "screenshot.pngをプレビュー" }),
    );
    const dialog = await screen.findByRole("dialog");
    await waitFor(async () => {
      const preview = within(dialog).getByRole("img", { name: "screenshot.png" });
      await expect(preview).toBeVisible();
      await expect((preview as HTMLImageElement).naturalWidth).toBeGreaterThan(0);
    });
    await userEvent.click(within(dialog).getByRole("button", { name: "閉じる" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  }),
};

export const Mobile: Story = {
  globals: { viewport: { value: "mobile" } },
  args: {
    isOwn: true,
    replyCount: 2,
    onOpenThread: fn(),
    reactions: [
      {
        emoji: "👍",
        count: 2,
        ownId: "reaction-1",
        userIds: reactionIds.slice(0, 2),
        userNames: reactionUsers,
      },
    ],
  },
};

export const AppMessage: Story = {
  decorators: [
    (Story) => (
      <StoryShell>
        <Story />
      </StoryShell>
    ),
  ],
  play: playForImplementation(async ({ canvasElement }) => {
    await expect(
      await within(canvasElement).findByRole("button", { name: "詳細を確認" }),
    ).toBeVisible();
  }),
  parameters: { a11y: { test: "error" } },
  args: {
    item: {
      ...item,
      message: {
        ...item.message,
        is_bot: true,
        app_id: "echo",
        display_name: "Echo Bot",
        content: "Appからの通知",
        app_blocks: JSON.stringify([
          { type: "text", text: "デプロイ完了" },
          { type: "button", action_id: "details", label: "詳細を確認" },
        ]),
      },
    },
  },
};

// zoobot（標準 App）のアイコンは同梱アセット（/icons/icon-192.png）。ライト・ダークとも同じ不透明な画像で見える。
export const ZooBotMessage: Story = {
  decorators: AppMessage.decorators,
  play: playForImplementation(async ({ canvasElement }) => {
    const avatar = canvasElement.querySelector<HTMLElement>("[data-zoo-avatar-src]");
    await expect(avatar?.dataset.zooAvatarSrc).toBe("/icons/icon-192.png");
  }),
  parameters: { a11y: { test: "error" } },
  args: {
    item: {
      ...item,
      message: {
        ...item.message,
        is_bot: true,
        app_id: "7a6f6f62-6f74-4a00-8000-000000000001",
        display_name: "Zoo Bot",
        user_name: "zoobot",
        avatar_url: "/icons/icon-192.png",
        content: "リマインダーを登録しました。",
      },
    },
  },
};

export const ZooBotMessageDark: Story = {
  ...ZooBotMessage,
  globals: { theme: "dark" },
};

export const CopyOriginalMenu: Story = {
  parameters: { a11y: { test: "error" } },
  args: {
    isOwn: false,
    canReact: false,
    item: {
      ...item,
      message: {
        ...item.message,
        content: "**整形前の本文**\n[リンク](https://example.com)\n:smile:",
      },
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    (await within(canvasElement).findByRole("button", { name: "その他の操作" })).focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() =>
      expect(screen.getByRole("menuitem", { name: "原文をコピー" })).toBeVisible(),
    );
    // メッセージリンクのコピーは、原文のコピーの隣に並ぶ。
    const labels = screen.getAllByRole("menuitem").map((menuItem) => menuItem.textContent);
    await expect(labels.indexOf("メッセージリンクをコピー")).toBe(
      labels.indexOf("原文をコピー") + 1,
    );
  }),
};

export const Edited: Story = {
  parameters: { a11y: { test: "error" } },
  args: {
    item: {
      ...item,
      message: {
        ...item.message,
        content: "編集後の本文 [リンク](https://example.com/guide)",
        updated_at: "2026-01-02 09:10:00.000",
      },
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const marker = await canvas.findByRole("img", { name: "編集済み" });
    await expect(marker).toBeVisible();
    await userEvent.hover(marker);
    await expect(await screen.findByRole("tooltip")).toHaveTextContent("2026");
    await expect(canvas.getByRole("link", { name: "リンク" })).toHaveAttribute(
      "href",
      "https://example.com/guide",
    );
  }),
};

export const ActivityPubPublic: Story = {
  parameters: { a11y: { test: "error" } },
  args: { item: { ...item, message: { ...item.message, apub: true, apub_visibility: "public" } } },
  play: playForImplementation(async ({ canvasElement }) => {
    await expect(
      await within(canvasElement).findByRole("img", { name: "ActivityPub" }),
    ).toBeVisible();
    await expect(within(canvasElement).getByRole("img", { name: "パブリック" })).toBeVisible();
    const icon = within(canvasElement).getByRole("img", { name: "パブリック" });
    const metadata = icon.closest("[title]")!.parentElement!;
    const time = metadata.querySelector("time")!;
    const center = (el: Element) => {
      const rect = el.getBoundingClientRect();
      return rect.y + rect.height / 2;
    };
    await expect(Math.abs(center(icon) - center(time))).toBeLessThanOrEqual(1);
    await expect(metadata.textContent).not.toContain("パブリック");
  }),
};
export const ActivityPubUnlisted: Story = {
  ...ActivityPubPublic,
  args: {
    item: { ...item, message: { ...item.message, apub: true, apub_visibility: "unlisted" } },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    await expect(await within(canvasElement).findByRole("img", { name: "ホーム" })).toBeVisible();
  }),
};
export const ActivityPubGrouped: Story = {
  ...ActivityPubPublic,
  args: {
    item: {
      ...item,
      isGroupStart: false,
      message: { ...item.message, apub: true, apub_visibility: "public" },
    },
  },
  // 連投の続きでは、連合の印だけを行の上に残し、時刻はアバターの列にホバーで出す。
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole("img", { name: "ActivityPub" })).toBeVisible();
    const time = canvasElement.querySelector("time")!;
    await expect(canvasElement.querySelectorAll("time")).toHaveLength(1);
    await expect(getComputedStyle(time).opacity).toBe("0");
  }),
};

export const SensitiveAttachments: Story = {
  parameters: { a11y: { test: "error" } },
  args: { attachments: [{ ...storyAttachments[0], is_sensitive: true }] },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.queryByRole("img", { name: "screenshot.png" })).not.toBeInTheDocument();
    await userEvent.click(canvas.getByRole("button", { name: "画像を表示" }));
    await waitFor(() => expect(canvas.getByRole("img", { name: "screenshot.png" })).toBeVisible());
    await userEvent.click(canvas.getByRole("button", { name: "画像を隠す" }));
    await expect(canvas.queryByRole("img", { name: "screenshot.png" })).not.toBeInTheDocument();
  }),
};

const encryptedItem: MessageItem = {
  ...item,
  message: {
    ...item.message,
    id: "message-encrypted",
    content: "",
    ciphertext: {
      algorithm: "m.megolm.v1.aes-sha2",
      sender_key: "story-sender-key",
      device_id: "story-device",
      session_id: "story-session",
      ciphertext: "AwgAEhA",
    },
    epoch: "3",
    revision: 0,
  },
};

export const EncryptedDecrypted: Story = {
  args: {
    item: encryptedItem,
    decryption: {
      status: "decrypted",
      body: "暗号化したメッセージです。詳細は https://example.com/docs を参照してください。",
      kind: "message",
      mentions: { user_ids: [], channel: false, here: false },
      sender: "verified",
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText(/暗号化したメッセージです/)).toBeVisible();
    await expect(
      canvas.getByRole("button", { name: "リンクのプレビューを読み込む" }),
    ).toBeVisible();
  }),
};

const storyUserNames = new Map(storyUsers.map((user) => [user.id, user.user_name]));

export const MentionedMessage: Story = {
  decorators: [
    (Story) => (
      <MentionUserNamesContext.Provider value={new Map([["user-viewer", "amesyu"]])}>
        <Story />
      </MentionUserNamesContext.Provider>
    ),
  ],
  args: {
    isOwn: true,
    item: {
      ...item,
      message: {
        ...item.message,
        user_id: "user-viewer",
        user_name: "amesyu",
        display_name: "amesyu",
        content: "@amesyu 確認をお願いします。",
      },
    },
    mentionUserId: "user-viewer",
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const row = [...canvasElement.querySelectorAll("div")].find((element) =>
      element.classList.contains("group/row"),
    );
    await expect(row).toBeDefined();
    await waitFor(async () => {
      await expect(getComputedStyle(row!).backgroundColor).toMatch(/(?:,|\/)\s*0\.08\)$/);
    });
    await expect(getComputedStyle(row!, "::before").width).toBe("3px");
    const swatch = document.createElement("span");
    swatch.style.color = "var(--mention)";
    row!.append(swatch);
    const mentionColor = getComputedStyle(swatch).color;
    swatch.remove();
    await expect(getComputedStyle(row!, "::before").backgroundColor).toBe(mentionColor);
  }),
};

/** メッセージリンクなどで開いた行。青の背景と左端のアクセントが、3 回点滅してから 1.5 秒点灯し、フェードアウトする。 */
export const LinkTargetHighlight: Story = {
  parameters: { a11y: { test: "error" } },
  args: { highlightRun: 1 },
  play: playForImplementation(async ({ canvasElement }) => {
    const overlay = canvasElement.querySelector<HTMLElement>("[data-message-target-highlight]");
    await expect(overlay).not.toBeNull();
    // 読み上げには出さず、操作も妨げない。
    await expect(overlay!.getAttribute("aria-hidden")).toBe("true");
    await expect(getComputedStyle(overlay!).pointerEvents).toBe("none");
    // メンションの強調と同じ形式で、左端に 3px のアクセントを持つ。
    await expect(getComputedStyle(overlay!, "::before").width).toBe("3px");
  }),
};

/** メンションの強調がある行でも、同じ強調を重ねる。フェードアウトのあとは、メンションの強調だけが残る。 */
export const LinkTargetHighlightMentioned: Story = {
  ...MentionedMessage,
  parameters: { a11y: { test: "error" } },
  args: { ...MentionedMessage.args, highlightRun: 1 },
  play: playForImplementation(async ({ canvasElement }) => {
    const row = [...canvasElement.querySelectorAll("div")].find((element) =>
      element.classList.contains("group/row"),
    );
    const overlay = canvasElement.querySelector<HTMLElement>("[data-message-target-highlight]");
    await expect(overlay).not.toBeNull();
    await expect(overlay!.parentElement).toBe(row);
    await waitFor(async () => {
      await expect(getComputedStyle(row!).backgroundColor).toMatch(/(?:,|\/)\s*0\.08\)$/);
    });
  }),
};

export const MentionedChannelMessage: Story = {
  ...MentionedMessage,
  args: {
    ...MentionedMessage.args,
    item: {
      ...item,
      message: {
        ...item.message,
        user_id: "user-viewer",
        content: "@channel 確認をお願いします。",
      },
    },
  },
};

/**
 * 暗号化メッセージのメンションは、復号した `mentions` だけで表示する。本文に `@bob` や `@channel` が
 * あっても、`mentions` になければメンションとして表示しない（docs/e2ee.md の「Megolm の平文」）。
 */
export const EncryptedMentions: Story = {
  decorators: [
    (Story) => (
      <MentionUserNamesContext.Provider value={storyUserNames}>
        <Story />
      </MentionUserNamesContext.Provider>
    ),
  ],
  args: {
    item: encryptedItem,
    decryption: {
      status: "decrypted",
      body: "@alice さん、確認をお願いします。@bob さんと @channel にも共有します。",
      kind: "message",
      mentions: { user_ids: ["user-alice"], channel: false, here: false },
      sender: "verified",
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const body = canvasElement.querySelector(".mfm-body");
    await expect(body?.querySelectorAll(".bg-brand-muted")).toHaveLength(1);
    await expect(body?.querySelector(".bg-brand-muted")).toHaveTextContent("@alice");
    await expect(body).toHaveTextContent("@bob さんと @channel にも共有します。");
  }),
};

export const EncryptedUnverifiedSender: Story = {
  args: {
    item: encryptedItem,
    decryption: {
      status: "decrypted",
      body: "未検証の端末から届いたメッセージです。",
      kind: "message",
      mentions: { user_ids: [], channel: false, here: false },
      sender: "unverified",
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText("未検証の送信者")).toBeVisible();
  }),
};

export const EncryptedStaleRevision: Story = {
  args: {
    item: encryptedItem,
    decryption: {
      status: "decrypted",
      body: "編集したあとの本文です。",
      kind: "message",
      mentions: { user_ids: [], channel: false, here: false },
      sender: "verified",
      revisionWarning: "stale",
    },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    await expect(
      within(canvasElement).getByText("サーバーが古い版を返しました。最新の版を表示しています"),
    ).toBeVisible();
  }),
};

export const EncryptedUnencryptedRow: Story = {
  args: {
    // 暗号化チャンネルで暗号文のない行。サーバーが書き換えた本文は出さない。
    item: {
      ...encryptedItem,
      message: { ...encryptedItem.message, ciphertext: null, content: "偽の本文" },
    },
    decryption: { status: "undecryptable", reason: "unencrypted" },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(
      canvas.getByText("このメッセージは暗号化されていないため表示しません。"),
    ).toBeVisible();
    await expect(canvas.queryByText("偽の本文")).not.toBeInTheDocument();
  }),
};

export const EncryptedBeforeEncryptionRow: Story = {
  decorators: [
    (Story) => (
      <EncryptedChannelContext.Provider value={true}>
        <Story />
      </EncryptedChannelContext.Provider>
    ),
  ],
  args: {
    // 暗号化に切り替える前の平文のメッセージ（#367）。本文を出し、印は付けず、編集させない。
    item: {
      ...item,
      message: { ...item.message, id: "message-before-encryption", ciphertext: null, epoch: null },
    },
    isOwn: true,
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText(/今日のリリースは 18:00 です/)).toBeVisible();
    await expect(canvas.queryByText("暗号化されていません")).not.toBeInTheDocument();
    await expect(
      canvas.queryByRole("button", { name: "メッセージを編集" }),
    ).not.toBeInTheDocument();
  }),
};

export const EncryptedUnencryptedAfterEncryptedRow: Story = {
  decorators: EncryptedBeforeEncryptionRow.decorators,
  args: {
    // 暗号化したメッセージより後ろの、暗号文のない行（#367）。正しいサーバーは作れないので警告する。
    ...EncryptedBeforeEncryptionRow.args,
    unencryptedAfterEncrypted: true,
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText("暗号化されていません")).toBeVisible();
    await expect(canvas.getByText(/今日のリリースは 18:00 です/)).toBeVisible();
    await expect(
      canvas.queryByRole("button", { name: "メッセージを編集" }),
    ).not.toBeInTheDocument();
  }),
};

export const EncryptedBackupSender: Story = {
  args: {
    item: encryptedItem,
    decryption: {
      status: "decrypted",
      body: "鍵バックアップから復号したメッセージです。",
      kind: "message",
      mentions: { user_ids: [], channel: false, here: false },
      sender: "unauthenticated",
    },
  },
};

export const EncryptedKeyMissing: Story = {
  args: {
    item: encryptedItem,
    decryption: { status: "undecryptable", reason: "keyMissing" },
  },
  play: playForImplementation(async ({ canvasElement }) => {
    await expect(
      within(canvasElement).getByText("このメッセージを復号する鍵がまだ届いていません。"),
    ).toBeVisible();
    // 本文がないので、空文字列をコピーしないよう「原文をコピー」を出さない。
    (await within(canvasElement).findByRole("button", { name: "その他の操作" })).focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(screen.getByRole("menu")).toBeVisible());
    await expect(screen.queryByRole("menuitem", { name: "原文をコピー" })).not.toBeInTheDocument();
    // メッセージリンクは ID だけで作れるので、読めないメッセージでも出す。
    await expect(screen.getByRole("menuitem", { name: "メッセージリンクをコピー" })).toBeVisible();
  }),
};

export const EncryptedLocked: Story = {
  args: { item: encryptedItem },
  play: playForImplementation(async ({ canvasElement, globals }) => {
    // 解錠すれば読めるので、暗号化の設定へのリンクを出す（表示言語の訳文で探す）。
    const i18n = createI18n(isLocale(globals.locale) ? globals.locale : undefined);
    await expect(
      within(canvasElement).getByRole("link", { name: i18n.t("e2ee.undecryptable.unlockLink") }),
    ).toHaveAttribute("href", "/settings?tab=encryption");
  }),
};

export const EncryptedInvalid: Story = {
  args: {
    item: encryptedItem,
    decryption: { status: "undecryptable", reason: "invalid" },
  },
};

// 暗号化した添付（#364）。Storybook では暗号の Worker の代わりに、決まった中身を返す。
const storyImage = new Blob(
  [Uint8Array.from(atob(encryptedAttachmentImage.split(",")[1]!), (char) => char.charCodeAt(0))],
  { type: "image/png" },
);

const storyEncryptedFile = {
  v: "v2" as const,
  key: {
    kty: "oct" as const,
    key_ops: ["encrypt", "decrypt"],
    alg: "A256CTR" as const,
    k: "story-key",
    ext: true as const,
  },
  iv: "story-iv",
  hashes: { sha256: "story-hash" },
};

const encryptedAttachments = [
  {
    attachment_id: "00000000-0000-4000-8000-0000000000e1",
    name: "architecture.png",
    mimetype: "image/png",
    size: 48_213,
    width: 320,
    height: 200,
    file: storyEncryptedFile,
  },
  {
    attachment_id: "00000000-0000-4000-8000-0000000000e2",
    name: "議事録.pdf",
    mimetype: "application/pdf",
    size: 1_204_224,
    file: storyEncryptedFile,
  },
];

export const EncryptedWithAttachments: Story = {
  args: {
    item: encryptedItem,
    decryption: {
      status: "decrypted",
      body: "設計図と議事録を共有します。",
      kind: "message",
      mentions: { user_ids: [], channel: false, here: false },
      sender: "verified",
      attachments: encryptedAttachments,
    },
  },
  decorators: [
    (Story) => (
      <EncryptedAttachmentLoaderContext.Provider
        value={async (info) =>
          info.mimetype.startsWith("image/")
            ? storyImage
            : new Blob(["%PDF-1.7"], { type: info.mimetype })
        }
      >
        <Story />
      </EncryptedAttachmentLoaderContext.Provider>
    ),
  ],
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const image = await canvas.findByRole<HTMLImageElement>("img", { name: "architecture.png" });
    await waitFor(async () => {
      await expect(image).toBeVisible();
      await expect(image.naturalWidth).toBe(320);
    });
    await expect(canvas.getByText("議事録.pdf")).toBeVisible();
    await expect(canvas.queryByText("encrypted.bin")).not.toBeInTheDocument();
  }),
};

export const TouchActionSheet: Story = {
  globals: { viewport: { value: "mobile" } },
  parameters: { a11y: { test: "error" } },
  args: {
    isOwn: true,
    canReact: true,
    onOpenThread: fn(),
    onPickReaction: fn(),
    onRequestDelete: fn(),
  },
  play: playForImplementation(async ({ canvasElement, args }) => {
    const previous = localStorage.getItem(RECENT_EMOJIS_STORAGE_KEY);
    localStorage.setItem(RECENT_EMOJIS_STORAGE_KEY, JSON.stringify(["🎉", "👍"]));
    try {
      const body = await within(canvasElement).findByText(/こんにちは/);
      await fireEvent.pointerDown(body, { pointerType: "touch", clientX: 10, clientY: 10 });
      await fireEvent.click(body, { clientX: 10, clientY: 10 });
      const sheet = await screen.findByRole("dialog", { name: "メッセージを操作" });
      await waitFor(async () => {
        await expect(within(sheet).getByRole("button", { name: "スレッドを開く" })).toBeVisible();
      });
      await expect(within(sheet).getByRole("button", { name: "リアクションを追加" })).toBeVisible();
      await expect(
        within(sheet).getByRole("button", { name: "メッセージリンクをコピー" }),
      ).toBeVisible();
      await expect(within(sheet).getByRole("button", { name: "削除" })).toBeVisible();
      // 「…」メニューと同じ順序で並ぶ（最近使った絵文字の行は一覧の外）。
      const order = [
        "リアクションを追加",
        "スレッドを開く",
        "メッセージを編集",
        "原文をコピー",
        "メッセージリンクをコピー",
        "Appでメッセージを操作",
        "削除",
      ];
      const labels = within(sheet)
        .getAllByRole("button")
        .map((button) => button.textContent?.trim() ?? "")
        .filter((label) => order.includes(label));
      await expect(labels).toEqual(order);

      const recent = within(sheet).getByRole("group", { name: "最近使った絵文字" });
      await expect(within(recent).getByRole("button", { name: "🎉" })).toBeVisible();
      await expect(within(recent).getByRole("button", { name: "👍" })).toBeVisible();
      await userEvent.click(within(recent).getByRole("button", { name: "🎉" }));
      await expect(args.onReaction).toHaveBeenCalledWith("🎉");
    } finally {
      if (previous === null) localStorage.removeItem(RECENT_EMOJIS_STORAGE_KEY);
      else localStorage.setItem(RECENT_EMOJIS_STORAGE_KEY, previous);
    }
  }),
};

export const EncryptedAttachmentDecryptFailed: Story = {
  args: {
    item: encryptedItem,
    decryption: {
      status: "decrypted",
      body: "中身を差し替えられた添付です。",
      kind: "message",
      mentions: { user_ids: [], channel: false, here: false },
      sender: "verified",
      attachments: encryptedAttachments.slice(0, 1),
    },
  },
  decorators: [
    (Story) => (
      <EncryptedAttachmentLoaderContext.Provider
        value={async () => {
          throw new EncryptedAttachmentError("decrypt");
        }}
      >
        <Story />
      </EncryptedAttachmentLoaderContext.Provider>
    ),
  ],
  play: playForImplementation(async ({ canvasElement }) => {
    await expect(
      await within(canvasElement).findByText(/添付を復号できませんでした/),
    ).toBeVisible();
  }),
};

const forwardEntries = new Map<string, ForwardEntryState>([
  [
    "fwd-ok",
    {
      status: "ok",
      id: "fwd-ok",
      channel_id: "ch-src",
      channel_name: "z_yuip",
      is_private: false,
      is_dm: false,
      dm_participants: [],
      parent_id: null,
      user_id: "user-1",
      created_at: "2026-01-02 20:20:00.000",
      updated_at: null,
      content: "あああてすと",
      card: null,
      components: null,
      message_kind: "message",
      author: {
        id: "user-1",
        user_name: "alice",
        display_name: "ゆいぴー",
        avatar_url: null,
        is_bot: false,
        app_id: null,
      },
      emojis: {},
      attachments: [],
      has_forwards: false,
    },
  ],
  [
    "fwd-nested",
    {
      status: "ok",
      id: "fwd-nested",
      channel_id: "ch-src",
      channel_name: "general",
      is_private: false,
      is_dm: false,
      dm_participants: [],
      parent_id: "thread-1",
      user_id: "user-2",
      created_at: "2026-01-02 19:10:00.000",
      updated_at: null,
      content: "さらに元のメッセージ",
      card: null,
      components: null,
      message_kind: "message",
      author: {
        id: "user-2",
        user_name: "bob",
        display_name: "Bob",
        avatar_url: null,
        is_bot: false,
        app_id: null,
      },
      emojis: {},
      attachments: [],
      has_forwards: true,
    },
  ],
  ["fwd-deleted", { status: "deleted" }],
  ["fwd-unavailable", { status: "unavailable" }],
]);

export const ForwardedMessage = {
  parameters: { a11y: { test: "error" } },
  args: {
    item: {
      ...item,
      message: {
        ...item.message,
        content: "てんそうしたよ",
        forwarded_message_ids: ["fwd-ok"],
      },
    },
  },
  decorators: [
    (Story) => (
      <StoryShell>
        <ForwardedMessagesProvider
          value={{ entries: forwardEntries, retry: fn(), currentUserId: "user-1" }}
        >
          <Story />
        </ForwardedMessagesProvider>
      </StoryShell>
    ),
  ],
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByText("てんそうしたよ")).toBeVisible();
    await expect(canvas.getByText("あああてすと")).toBeVisible();
    await expect(
      canvas.getByRole("link", { name: /ゆいぴー.*#z_yuip.*あああてすと/ }),
    ).toBeVisible();
  }),
} satisfies Story;

export const ForwardedEncryptionCheckFailed: Story = {
  parameters: { a11y: { test: "error" } },
  args: ForwardedMessage.args,
  decorators: [
    ...ForwardedMessage.decorators,
    (Story) => (
      <EncryptionCheckProvider>
        <Story />
      </EncryptionCheckProvider>
    ),
  ],
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByText("リンク先を読み込めませんでした")).toBeVisible();
    await expect(canvas.getByRole("button", { name: "再試行" })).toBeVisible();
    await expect(canvas.queryByText("あああてすと")).not.toBeInTheDocument();
  }),
};

export const ForwardedCommentless: Story = {
  parameters: { a11y: { test: "error" } },
  args: {
    item: {
      ...item,
      message: {
        ...item.message,
        content: "",
        forwarded_message_ids: ["fwd-ok"],
      },
    },
  },
  decorators: ForwardedMessage.decorators,
  play: playForImplementation(async ({ canvasElement }) => {
    await expect(await within(canvasElement).findByText("あああてすと")).toBeVisible();
  }),
};

export const ForwardedDeleted: Story = {
  parameters: { a11y: { test: "error" } },
  args: {
    item: {
      ...item,
      message: {
        ...item.message,
        content: "",
        forwarded_message_ids: ["fwd-deleted"],
      },
    },
  },
  decorators: ForwardedMessage.decorators,
  play: playForImplementation(async ({ canvasElement }) => {
    await expect(
      await within(canvasElement).findByText("メッセージが見つかりません"),
    ).toBeVisible();
  }),
};

export const ForwardedUnavailable: Story = {
  parameters: { a11y: { test: "error" } },
  args: {
    item: {
      ...item,
      message: {
        ...item.message,
        content: "",
        forwarded_message_ids: ["fwd-unavailable"],
      },
    },
  },
  decorators: ForwardedMessage.decorators,
  play: playForImplementation(async ({ canvasElement }) => {
    await expect(
      await within(canvasElement).findByText("メッセージが見つかりません"),
    ).toBeVisible();
  }),
};

export const ForwardedNested: Story = {
  parameters: { a11y: { test: "error" } },
  args: {
    item: {
      ...item,
      message: {
        ...item.message,
        content: "スレッドから転送",
        forwarded_message_ids: ["fwd-nested"],
      },
    },
  },
  decorators: ForwardedMessage.decorators,
  play: playForImplementation(async ({ canvasElement }) => {
    await expect(
      await within(canvasElement).findByRole("link", {
        name: /Bob.*#general 内のスレッド.*さらに元のメッセージ/,
      }),
    ).toBeVisible();
  }),
};

export const ForwardedWithMenu: Story = {
  parameters: { a11y: { test: "error" } },
  args: {
    isOwn: true,
    onOpenThread: fn(),
    onForward: fn(),
  },
  play: playForImplementation(async ({ canvasElement }) => {
    (await within(canvasElement).findByRole("button", { name: "その他の操作" })).focus();
    await userEvent.keyboard("{Enter}");
    const items = await screen.findAllByRole("menuitem");
    const labels = items.map((el) => el.textContent?.trim() ?? "");
    const threadIdx = labels.indexOf("スレッドを開く");
    const forwardIdx = labels.indexOf("メッセージを転送…");
    const editIdx = labels.indexOf("メッセージを編集");
    await expect(forwardIdx).toBeGreaterThan(threadIdx);
    await expect(editIdx).toBeGreaterThan(forwardIdx);
  }),
};

const translatedItem: MessageItem = {
  ...item,
  message: {
    ...item.message,
    content:
      "こんにちは。**今日のリリース**は 18:00 です。詳細は https://example.com/docs を参照してください。",
  },
};
const translationHandlers = [
  translateHandler(
    () => "Hello. **Today's release** is at 18:00. See https://example.com/docs for details.",
  ),
];

async function openMoreMenu(canvasElement: HTMLElement) {
  (await within(canvasElement).findByRole("button", { name: "その他の操作" })).focus();
  await userEvent.keyboard("{Enter}");
  await waitFor(() => expect(screen.getByRole("menu")).toBeVisible());
}

/** Labs の「メッセージ翻訳」をオンにすると、「その他」メニューの転送の次に「翻訳」が出る。 */
export const TranslateMenu: Story = {
  parameters: { a11y: { test: "error" }, msw: { handlers: translationHandlers } },
  beforeEach: enableTranslationLab,
  args: { item: translatedItem, canReact: false, onForward: fn() },
  play: playForImplementation(async ({ canvasElement }) => {
    await openMoreMenu(canvasElement);
    const labels = screen.getAllByRole("menuitem").map((menuItem) => menuItem.textContent);
    await expect(labels.indexOf("翻訳")).toBe(labels.indexOf("メッセージを転送…") + 1);
  }),
};

const foreignItem: MessageItem = {
  ...item,
  message: {
    ...item.message,
    content: "Hi all! **Today's release** is at 18:00. See https://example.com/docs for details.",
  },
};
const suggestedHandlers = [
  translateHandler(
    () =>
      "皆さん、こんにちは。**今日のリリース**は 18:00 です。詳細は https://example.com/docs を参照してください。",
  ),
];

/**
 * 本文の文字の種類が表示言語と違う系統なら、本文の下に「翻訳する」を出す。表示しただけでは訳さず、
 * 押したときにメニューの「翻訳」と同じく訳文を出す。
 */
export const TranslationSuggested: Story = {
  parameters: { a11y: { test: "error" }, msw: { handlers: suggestedHandlers } },
  beforeEach: enableTranslationLab,
  args: { item: foreignItem, canReact: false },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByRole("button", { name: "翻訳する" })).toBeVisible();
    await expect(canvas.queryByText("PLaMo 3 Translate による翻訳")).not.toBeInTheDocument();
  }),
};

/** 「翻訳する」を押すと、メニューの「翻訳」と同じく訳文を出し、「翻訳する」は消す。 */
export const TranslationSuggestedOpened: Story = {
  ...TranslationSuggested,
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole("button", { name: "翻訳する" }));
    await expect(await canvas.findByText("PLaMo 3 Translate による翻訳")).toBeVisible();
    await expect(canvas.getByText("今日のリリース").tagName).toBe("STRONG");
    await expect(canvas.queryByRole("button", { name: "翻訳する" })).not.toBeInTheDocument();
  }),
};

/** タッチ端末の幅でも、本文の下に「翻訳する」を出す。 */
export const TranslationSuggestedMobile: Story = {
  globals: { viewport: { value: "mobile" } },
  parameters: { a11y: { test: "error" }, msw: { handlers: suggestedHandlers } },
  beforeEach: enableTranslationLab,
  args: { item: foreignItem, canReact: false },
  play: playForImplementation(async ({ canvasElement }) => {
    await expect(
      await within(canvasElement).findByRole("button", { name: "翻訳する" }),
    ).toBeVisible();
  }),
};

/** 訳文は本文の下に MFM で出し、出典と「原文を表示」を付ける。原文はそのまま残す。 */
export const Translated: Story = {
  parameters: { a11y: { test: "error" }, msw: { handlers: translationHandlers } },
  beforeEach: enableTranslationLab,
  args: { item: translatedItem, canReact: false },
  play: playForImplementation(async ({ canvasElement }) => {
    await openMoreMenu(canvasElement);
    await userEvent.click(screen.getByRole("menuitem", { name: "翻訳" }));
    // メニューが閉じきる（フォーカスガードが消える）まで待ってから、a11y の検査に渡す。
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    const canvas = within(canvasElement);
    await expect(await canvas.findByText("PLaMo 3 Translate による翻訳")).toBeVisible();
    await expect(canvas.getByText("Today's release").tagName).toBe("STRONG");
    await expect(canvas.getByText("今日のリリース")).toBeVisible();
    await expect(canvas.getByRole("button", { name: "原文を表示" })).toBeVisible();
  }),
};

/** 「原文を表示」で訳文を畳み、「翻訳を表示」で取り直さずに戻す。 */
export const TranslationCollapsed: Story = {
  ...Translated,
  play: playForImplementation(async (context) => {
    await Translated.play?.(context);
    const canvas = within(context.canvasElement);
    await userEvent.click(canvas.getByRole("button", { name: "原文を表示" }));
    await expect(canvas.queryByText("PLaMo 3 Translate による翻訳")).not.toBeInTheDocument();
    await expect(canvas.getByRole("button", { name: "翻訳を表示" })).toBeVisible();
  }),
};

/** タッチ端末では、タップで開く操作のシートから訳す。 */
export const TranslatedMobile: Story = {
  globals: { viewport: { value: "mobile" } },
  parameters: { a11y: { test: "error" }, msw: { handlers: translationHandlers } },
  beforeEach: enableTranslationLab,
  args: { item: translatedItem, canReact: false },
  play: playForImplementation(async ({ canvasElement }) => {
    const body = await within(canvasElement).findByText(/こんにちは/);
    await fireEvent.pointerDown(body, { pointerType: "touch", clientX: 10, clientY: 10 });
    await fireEvent.click(body, { clientX: 10, clientY: 10 });
    const sheet = await screen.findByRole("dialog", { name: "メッセージを操作" });
    await userEvent.click(within(sheet).getByRole("button", { name: "翻訳" }));
    await expect(
      await within(canvasElement).findByText("PLaMo 3 Translate による翻訳"),
    ).toBeVisible();
  }),
};

/** 暗号化チャンネルでは、Labs でオンにしていても「翻訳」を出さない（本文をサーバーに送らない）。 */
export const TranslationHiddenInEncryptedChannel: Story = {
  parameters: { a11y: { test: "error" } },
  beforeEach: enableTranslationLab,
  args: { item: translatedItem, canReact: false },
  render: (args) => (
    <EncryptedChannelContext.Provider value={true}>
      <MessageRow {...args} />
    </EncryptedChannelContext.Provider>
  ),
  play: playForImplementation(async ({ canvasElement }) => {
    await openMoreMenu(canvasElement);
    await expect(screen.queryByRole("menuitem", { name: "翻訳" })).not.toBeInTheDocument();
  }),
};
