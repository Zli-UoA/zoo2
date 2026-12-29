import { storySurfaces } from "../../../../.storybook/story-surfaces";
import { playForImplementation } from "../../../../.storybook/play-for-implementation";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, screen, userEvent, waitFor, within } from "storybook/test";

import type { UserRow } from "../../../lib/electric/types";
import { MfmChannelsProvider } from "./MfmChannels";
import { storyChannels } from "../../../../.storybook/fixtures";
import { storyCommands } from "../../../../.storybook/app-fixtures";
import { Composer } from "./Composer";
import {
  enableTranslationLab,
  translateHandler,
} from "../../../../.storybook/translation-fixtures";

const mentionUsers: UserRow[] = [
  {
    id: "user-alice",
    user_name: "alice",
    display_name: "Alice",
    created_at: "2026-01-01 00:00:00.000",
    updated_at: null,
  },
  {
    id: "user-bob",
    user_name: "bob",
    display_name: "Bob",
    created_at: "2026-01-01 00:00:00.000",
    updated_at: null,
  },
  {
    id: "user-zoobot",
    user_name: "zoobot",
    display_name: "Zoo Bot",
    is_bot: true,
    avatar_url: "/icons/icon-192.png",
    created_at: "2026-01-01 00:00:00.000",
    updated_at: null,
  },
];

const meta = {
  title: "Features/Chat/Composer",
  component: Composer,
  tags: ["autodocs"],
  parameters: { a11y: { test: "todo" } },
  argTypes: {
    disabled: { control: "boolean" },
    placeholder: { control: "text" },
    ariaLabel: { control: "text" },
  },
  args: {
    onTyping: fn(),
    onSend: fn(async () => true),
    commands: storyCommands,
    mentionUsers,
    mentionMemberIds: new Set(["user-alice", "user-bob", "user-zoobot"]),
  },
  // 書式ツールバーの開閉は localStorage に残るので、Story ごとに閉じた状態から始める。
  beforeEach: () => {
    localStorage.removeItem("zoo2.composer.formatting");
    return () => localStorage.removeItem("zoo2.composer.formatting");
  },
  decorators: [
    (Story) => (
      <div className={storySurfaces["Features/Chat/Composer"]}>
        <MfmChannelsProvider channels={storyChannels}>
          <Story />
        </MfmChannelsProvider>
      </div>
    ),
  ],
} satisfies Meta<typeof Composer>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const Disabled: Story = {
  args: {
    disabled: true,
  },
};

export const Multiline: Story = {
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const textarea = await canvas.findByRole("textbox");
    await userEvent.type(textarea, "1行目{enter}2行目{enter}3行目");
    await expect(textarea).toHaveValue("1行目\n2行目\n3行目");
    const frameBox = textarea.parentElement!.getBoundingClientRect();
    for (const name of ["絵文字", "送信"]) {
      const box = canvas.getByRole("button", { name }).getBoundingClientRect();
      // 複数行になっても先頭行に固定され、下端に寄らない。
      await expect(box.top - frameBox.top).toBeLessThanOrEqual(12);
      await expect(box.top - frameBox.top).toBeGreaterThanOrEqual(0);
    }
  }),
};

export const MentionSuggestions: Story = {
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.type(await canvas.findByRole("textbox"), "@al");
    await expect(canvas.getByRole("listbox", { name: "メンション候補" })).toBeVisible();
  }),
};

export const WarmMention: Story = {
  globals: { viewport: { value: "mobile" } },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const field = await canvas.findByRole("textbox");
    await userEvent.type(field, "@@al");
    await expect(canvas.getByRole("option", { name: /@@alice/ })).toBeVisible();
    await expect(canvas.getAllByRole("option")).toHaveLength(1);
    await userEvent.keyboard("{Enter}@bo{Enter}");
    await expect(field).toHaveValue("@@alice @bob ");
    await expect(field).toHaveFocus();
  }),
};

export const Mobile: Story = {
  globals: { viewport: { value: "mobile" } },
  args: {
    placeholder: "モバイルからメッセージを送信",
  },
};
export const CommandSuggestions: Story = {
  parameters: { a11y: { test: "error" } },
  play: playForImplementation(async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    const input = await canvas.findByRole("textbox");
    await userEvent.type(input, "/ec");
    await expect(canvas.getByRole("listbox", { name: "コマンド候補" })).toBeVisible();
    await userEvent.click(canvas.getByRole("option", { name: "/echo Meeting Notes" }));
    await expect(input).toHaveValue("/echo ");
    // Wait for Composer to restore the caret before typing the command argument.
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    await userEvent.type(input, "hello");
    await userEvent.click(canvas.getByRole("button", { name: "送信" }));
    await expect(args.onSend).toHaveBeenCalledWith("/echo hello", "notes");
  }),
};
function pasteFile(target: HTMLElement, file: File) {
  const clipboardData = new DataTransfer();
  clipboardData.items.add(file);
  target.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
  );
}

function pasteImage(target: HTMLElement) {
  pasteFile(
    target,
    new File([new Uint8Array([1, 2, 3, 4])], "screenshot.png", { type: "image/png" }),
  );
}

export const WithAttachments: Story = {
  parameters: { a11y: { test: "error" } },
  args: {
    onUploadAttachment: fn(async () => ({
      id: "attachment-1",
      file_name: "screenshot.png",
      file_size: 4,
      content_type: "image/png",
    })),
  },
  play: playForImplementation(async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    pasteImage(await canvas.findByRole("textbox"));
    await expect(await canvas.findByRole("img", { name: "screenshot.png" })).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "送信" }));
    await expect(args.onSend).toHaveBeenCalledWith("", undefined, ["attachment-1"]);
  }),
};

export const AttachmentUploadError: Story = {
  parameters: { a11y: { test: "error" } },
  args: {
    onUploadAttachment: fn(async () => {
      throw new Error("upload failed");
    }),
  },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    pasteImage(await canvas.findByRole("textbox"));
    await canvas.findByRole("alert");
  }),
};

export const SendError: Story = {
  args: { onSend: fn(async () => false) },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = await canvas.findByRole("textbox");
    await userEvent.type(input, "Catalog send failure");
    await userEvent.click(canvas.getByRole("button", { name: "送信" }));
    await expect(input).toHaveValue("Catalog send failure");
  }),
};

export const KitchenBody: Story = {
  parameters: { a11y: { test: "error" } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = canvas.getByRole("textbox");
    await userEvent.type(input, "本文 ");
    await userEvent.click(canvas.getByRole("button", { name: /^絵文字$/ }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("tab", { name: "Emoji Kitchen" }));
    const add = await within(dialog).findByRole("button", { name: "この組み合わせを追加" });
    await waitFor(() => expect(add).toBeEnabled());
    await userEvent.click(add);
    await expect(input).toHaveValue("本文 :kitchen_1f431_1f600:");
  },
};

/** 記号を打つと、その場で装飾される（基本の書式だけ。記号は薄く残る）。送る文字列は変わらない。 */
export const LiveFormatting: Story = {
  parameters: { a11y: { test: "error" } },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = canvas.getByRole("textbox", { name: "メッセージを送信" });
    await userEvent.type(input, "**太字**と<i>斜体</i>と~~消す~~と`code`");
    const mirror = canvasElement.querySelector(".composer-hl-mirror");
    await expect(mirror).toHaveAttribute("aria-hidden", "true");
    await expect(mirror?.textContent).toBe("**太字**と<i>斜体</i>と~~消す~~と`code`");
    await expect(mirror?.querySelectorAll(".composer-hl-bold").length).toBeGreaterThan(0);
    await expect(mirror?.querySelectorAll(".composer-hl-italic").length).toBeGreaterThan(0);
    await expect(mirror?.querySelectorAll(".composer-hl-strike").length).toBeGreaterThan(0);
    await expect(mirror?.querySelectorAll(".composer-hl-code").length).toBeGreaterThan(0);
    // 入力した文字列そのものは変わらない。
    await expect(input).toHaveValue("**太字**と<i>斜体</i>と~~消す~~と`code`");
  }),
};

/** 「書式設定を表示する」でツールバーを開き、選択範囲に MFM の記法を入れる。翻訳はツールバーの末尾。 */
export const FormattingToolbar: Story = {
  parameters: { a11y: { test: "error" } },
  beforeEach: enableTranslationLab,
  args: { translationChannelId: "channel-1" },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = canvas.getByRole("textbox", { name: "メッセージを送信" });
    await userEvent.type(input, "大事な話");
    await userEvent.click(canvas.getByRole("button", { name: "書式設定を表示する" }));
    const toolbar = canvas.getByRole("toolbar", { name: "書式設定" });
    const buttons = within(toolbar).getAllByRole("button");
    await expect(buttons.at(-1)).toHaveAccessibleName("下書きを翻訳");
    (input as HTMLTextAreaElement).setSelectionRange(0, 4);
    await userEvent.click(within(toolbar).getByRole("button", { name: "太字" }));
    await expect(input).toHaveValue("**大事な話**");
    await userEvent.click(canvas.getByRole("button", { name: "書式設定を閉じる" }));
    await expect(canvas.queryByRole("toolbar")).not.toBeInTheDocument();
  }),
};

/**
 * 下書きの翻訳（Labs の「メッセージ翻訳」）。訳先を選ぶと下書きを置き換え、手を入れるまでは元に戻せる。
 * 日本語は文体（です・ます／だ・である）を選べる。
 */
export const TranslateDraft: Story = {
  parameters: {
    a11y: { test: "error" },
    msw: {
      handlers: [
        translateHandler((body) =>
          body.target_lang === "en" ? "See you at the release meeting." : String(body.text),
        ),
      ],
    },
  },
  beforeEach: enableTranslationLab,
  args: { translationChannelId: "channel-1" },
  play: playForImplementation(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = canvas.getByRole("textbox", { name: "メッセージを送信" });
    await userEvent.click(canvas.getByRole("button", { name: "書式設定を表示する" }));
    await userEvent.type(input, "リリース会議でお会いしましょう。");
    await userEvent.click(canvas.getByRole("button", { name: "下書きを翻訳" }));
    // メニューは開くアニメーションの間は見えないので、見えるまで待つ。
    await waitFor(() =>
      expect(screen.getByRole("menuitem", { name: "日本語（です・ます）" })).toBeVisible(),
    );
    await expect(screen.getByRole("menuitem", { name: "日本語（だ・である）" })).toBeVisible();
    await userEvent.click(screen.getByRole("menuitem", { name: "英語" }));
    await waitFor(() => expect(input).toHaveValue("See you at the release meeting."));
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    // ツールバーを閉じて開き直しても、「元に戻す」は残る。
    await userEvent.click(canvas.getByRole("button", { name: "書式設定を閉じる" }));
    await userEvent.click(canvas.getByRole("button", { name: "書式設定を表示する" }));
    await userEvent.click(canvas.getByRole("button", { name: "翻訳を元に戻す" }));
    await expect(input).toHaveValue("リリース会議でお会いしましょう。");
  }),
};
