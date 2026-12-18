import type { Meta, StoryObj } from "@storybook/react-vite";
import { storySurfaces } from "../../../../.storybook/story-surfaces";
import all from "../../../../../crates/zoo-components/fixtures/valid/message-all-display.json";
import interactive from "../../../../../crates/zoo-components/fixtures/valid/message-interactive.json";
import modal from "../../../../../crates/zoo-components/fixtures/valid/modal-inputs.json";
import { ComponentTree } from "./ComponentTree";
import { parseComponents } from "./parse";

const meta = {
  title: "Features/Chat/MessageComponents",
  component: ComponentTree,
  tags: ["autodocs"],
  parameters: { a11y: { test: "error" } },
  args: { document: parseComponents(all.document)! },
  decorators: [
    (Story) => (
      <div className={storySurfaces["Features/Chat/MessageComponents"]}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof ComponentTree>;

export default meta;
type Story = StoryObj<typeof meta>;

/** 表示だけの部品をすべて並べたもの（container・section・ギャラリー・表・グラフ・カードなど）。 */
export const AllDisplay: Story = {};

/** アプリのメッセージの操作部品。アプリがないので押せない状態（Webhook と同じ見た目）。 */
export const InteractiveWithoutApp: Story = {
  args: { document: parseComponents(interactive.document)! },
};

/** アプリのメッセージの操作部品（押せる）。 */
export const Interactive: Story = {
  args: {
    document: parseComponents(interactive.document)!,
    appId: "app",
    messageId: "m1",
    channelId: "c1",
  },
};

/** モーダルの入力欄（Label と text input・radio・checkbox・file upload など）。 */
export const ModalInputs: Story = {
  args: {
    document: parseComponents(modal.document)!,
    appId: "app",
    surfaceId: "s1",
    channelId: "c1",
    submit: true,
  },
};

/** アプリの添付（`attachment://`）は、同じ名前のファイルに結び付けた保存ボタンとして表示する。 */
export const AppAttachment: Story = {
  args: {
    document: parseComponents({
      flags: 32768,
      components: [{ type: 13, file: { url: "attachment://report.pdf" }, name: "report.pdf" }],
    })!,
    attachments: [{ id: "f1", name: "report.pdf", size: 2048 }],
  },
};
