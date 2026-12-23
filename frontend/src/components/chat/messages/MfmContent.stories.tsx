import { storySurfaces } from "../../../../.storybook/story-surfaces";
import { playForImplementation } from "../../../../.storybook/play-for-implementation";
import { expect, userEvent, within } from "storybook/test";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { MfmChannelsProvider } from "./MfmChannels";
import { storyChannels } from "../../../../.storybook/fixtures";
import { MfmContent } from "./MfmContent";
import { MfmAccountsProvider } from "./MfmAccounts";
const meta = {
  title: "Features/Chat/MessageContent",
  component: MfmContent,
  parameters: { a11y: { test: "error" } },
  decorators: [
    (Story) => (
      <div className={storySurfaces["Features/Chat/MessageContent"]}>
        <MfmChannelsProvider channels={storyChannels}>
          <Story />
        </MfmChannelsProvider>
      </div>
    ),
  ],
  args: {
    emojiUrls: {},
    content:
      "こんにちは @alice **リリース情報**を共有します。\n[ドキュメント](https://example.com/docs)を確認してください。 #general",
  },
} satisfies Meta<typeof MfmContent>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Default: Story = {};
export const AuthZAccounts: Story = {
  args: {
    content:
      "アイコン :@alice: メンション @alice 画像未登録 :@bob: 未登録 :@unknown: @unknown `:@alice: @alice`",
  },
  decorators: [
    (Story) => (
      <MfmAccountsProvider
        accounts={[
          { username: "alice", display_name: "AuthZの表示名", avatar_url: "/icons/icon-192.png" },
          { username: "bob", display_name: "AuthZの画像未登録ユーザー", avatar_url: null },
        ]}
      >
        <Story />
      </MfmAccountsProvider>
    ),
  ],
};
export const InlineLinks: Story = {
  args: {
    content:
      "本文の途中にhttps://example.com/docsがあります。\n[表示名のあるリンク](https://example.com)と前後の余白を確認します。",
  },
};
/** このアプリのチャンネル・メッセージへのリンクは同じタブで移動し、ほかの URL は新しいタブで開く。 */
export const InAppLinks: Story = {
  render: (args) => {
    const { origin } = window.location;
    return (
      <MfmContent
        {...args}
        content={[
          `メッセージ ${origin}/channels/general?message=m1`,
          `スレッドの返信 ${origin}/channels/general?thread=root&message=m2`,
          `チャンネル ${origin}/channels/general`,
          "外部 https://example.com/channels/general?message=m1",
        ].join("\n")}
      />
    );
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const links = within(canvasElement).getAllByRole("link");
    await expect(links).toHaveLength(4);
    const [message, reply, channel, external] = links as [
      HTMLElement,
      HTMLElement,
      HTMLElement,
      HTMLElement,
    ];
    // アプリ内のリンクは、新しいタブを開く指定を持たない。
    for (const link of [message, reply, channel]) {
      await expect(link.getAttribute("target")).toBeNull();
    }
    await expect(message.getAttribute("href")).toBe("/channels/general?message=m1");
    await expect(reply.getAttribute("href")).toBe("/channels/general?thread=root&message=m2");
    await expect(channel.getAttribute("href")).toBe("/channels/general");
    await expect(external.getAttribute("target")).toBe("_blank");
    await expect(external.getAttribute("rel")).toBe("noopener noreferrer");
    // 押しても同じ画面のまま、ルーターが処理する。
    await userEvent.click(message);
    await expect(message).toBeVisible();
  }),
};
export const CodeAndMath: Story = {
  args: {
    content:
      "`const zoo = true`\n```ts\nconst channel = { name: 'general' };\n```\n数式: \\(x^2 + y^2\\)",
  },
};
/** 検索結果の強調。文字・太字・リンク・<plain> の中は強調し、コードの中は強調しない。 */
export const SearchHighlight: Story = {
  args: {
    content: "会議 **会議** [会議の資料](https://example.com) <plain>**会議**</plain> `会議`",
    highlight: ["会議"],
  },
};
export const EmojiAndFallback: Story = {
  args: { content: "😀 🎉 :smile: :unregistered_zoo_emoji:" },
};
export const Formatting: Story = {
  args: { content: "**強調** *斜体* ~~取り消し~~\n> 引用文\n$[ruby 漢字 かんじ]" },
};

export const Headings: Story = {
  args: {
    content:
      "# リリースのお知らせ\n通常の本文です。\n## **変更点**と[ドキュメント](https://example.com/docs)\n### チャンネル #general\n#### 小さな見出し\n##### 補足\n###### 詳細\n\n```md\n# コード内はそのまま\n```\n<plain>## 装飾しない</plain>",
  },
};

export const KitchenBody: Story = {
  args: { content: "本文 **:kitchen_1f431_1f600:** と `:kitchen_1f431_1f600:`" },
};
