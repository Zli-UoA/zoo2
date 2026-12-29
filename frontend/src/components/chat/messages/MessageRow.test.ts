import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { LocaleProvider } from "../../i18n/LocaleProvider";
import { MentionUserNamesContext } from "../../../lib/e2ee/messageDecryption";
import { MessageRow, type MessageRowProps } from "./MessageRow";
import type { MessageItem } from "./messageGrouping";

function buildItem(overrides: Partial<MessageItem["message"]> = {}): MessageItem {
  return {
    message: {
      id: "message-1",
      user_id: "user-1",
      content: "hello",
      created_at: "2026-01-02 00:00:00.000",
      parent_id: null,
      user_name: "alice",
      display_name: "Alice",
      ...overrides,
    },
    isGroupStart: true,
    isGroupEnd: true,
    showDateSeparator: false,
  };
}

function noop() {}

function render(
  item: MessageItem,
  isOwn = false,
  props: Partial<MessageRowProps> = {},
  userNames: ReadonlyMap<string, string> = new Map(),
): string {
  return renderToStaticMarkup(
    createElement(MentionUserNamesContext.Provider, {
      value: userNames,
      children: createElement(LocaleProvider, {
        children: createElement(MessageRow, {
          item,
          isOwn,
          isEditing: false,
          editingText: "",
          onEditingTextChange: noop,
          onStartEdit: noop,
          onCancelEdit: noop,
          onSaveEdit: noop,
          onRequestDelete: noop,
          reactions: [],
          kitchenCatalog: null,
          canReact: false,
          onReaction: noop,
          onPickReaction: noop,
          ...props,
        }),
      }),
    }),
  );
}

describe("MessageRow", () => {
  it("offers deletion without editing for moderators", () => {
    const html = render(buildItem(), false, { canDelete: true });
    expect(html).toContain('aria-label="削除"');
    expect(html).not.toContain('aria-label="メッセージを編集"');
    expect(render(buildItem())).not.toContain('aria-label="削除"');
  });
});

it.each(["@", "@@"])("%s の宛先は末尾のピリオドを含む名前を優先する", (prefix) => {
  const names = new Map([
    ["base", "alice"],
    ["dot", "alice."],
  ]);
  const item = buildItem({ content: `${prefix}alice.` });
  const highlighted = (mentionUserId: string) =>
    render(item, false, { mentionUserId }, names).includes("bg-mention/[0.08]");
  expect(highlighted("base")).toBe(false);
  expect(highlighted("dot")).toBe(true);
  expect(render(item, false, { mentionUserId: "base" }, new Map([["base", "alice"]]))).toContain(
    "bg-mention/[0.08]",
  );
});

describe("暗号化メッセージのメンション", () => {
  it.each([
    { body: "@alice", userIds: ["u-alice"], channel: false, here: false, highlighted: true },
    { body: "@alice", userIds: [], channel: false, here: false, highlighted: false },
    { body: "@@alice.", userIds: ["u-alice"], channel: false, here: false, highlighted: false },
    {
      body: "確認 [資料](https://example.org/a(b))~~@@alice~~",
      userIds: ["u-alice"],
      channel: false,
      here: false,
      highlighted: true,
    },
    {
      body: "確認 https://example.org/a(b[c])~~@@alice~~",
      userIds: ["u-alice"],
      channel: false,
      here: false,
      highlighted: false,
    },
    { body: "@alice", userIds: ["u-bob"], channel: false, here: false, highlighted: false },
    { body: "@channel", userIds: [], channel: true, here: false, highlighted: true },
    { body: "@channel", userIds: [], channel: false, here: false, highlighted: false },
    { body: "@here", userIds: [], channel: false, here: true, highlighted: true },
    { body: "@here", userIds: [], channel: false, here: false, highlighted: false },
    { body: "@bob", userIds: ["u-alice"], channel: true, here: true, highlighted: false },
    { body: "@bob @channel", userIds: ["u-bob"], channel: false, here: false, highlighted: false },
  ])(
    "復号した本文と許可リストの両方にある自分宛ての行だけを強調する: $body / $userIds / $channel / $here",
    ({ body, userIds, channel, here, highlighted }) => {
      const html = render(
        buildItem({
          content: "",
          ciphertext: {
            algorithm: "m.megolm.v1.aes-sha2",
            sender_key: "sender-key",
            device_id: "device",
            session_id: "session",
            ciphertext: "AwgAEhA",
          },
        }),
        false,
        {
          mentionUserId: "u-alice",
          decryption: {
            status: "decrypted",
            body,
            kind: "message",
            mentions: { user_ids: userIds, channel, here },
            sender: "verified",
          },
        },
        new Map([
          ["u-alice", "alice"],
          ["u-bob", "bob"],
          ["u-dot", "alice."],
        ]),
      );
      expect(html).toContain(body.split(" ")[0]!);
      expect(html.includes("bg-mention/[0.08]")).toBe(highlighted);
    },
  );

  it("本文の @name ではなく、復号した mentions だけでメンションを表示する", () => {
    const html = renderToStaticMarkup(
      createElement(MentionUserNamesContext.Provider, {
        value: new Map([
          ["u-alice", "alice"],
          ["u-bob", "bob"],
          ["u-carol", "carol"],
        ]),
        children: createElement(LocaleProvider, {
          children: createElement(MessageRow, {
            item: buildItem({
              content: "",
              ciphertext: {
                algorithm: "m.megolm.v1.aes-sha2",
                sender_key: "sender-key",
                device_id: "device",
                session_id: "session",
                ciphertext: "AwgAEhA",
              },
            }),
            isOwn: false,
            isEditing: false,
            editingText: "",
            onEditingTextChange: noop,
            onStartEdit: noop,
            onCancelEdit: noop,
            onSaveEdit: noop,
            onRequestDelete: noop,
            reactions: [],
            kitchenCatalog: null,
            canReact: false,
            onReaction: noop,
            onPickReaction: noop,
            decryption: {
              status: "decrypted",
              body: "@alice @bob @channel",
              kind: "message",
              // carol は本文にないので、どこにも表示しない。bob と @channel は本文にあっても表示しない。
              mentions: { user_ids: ["u-alice", "u-carol"], channel: false, here: false },
              sender: "verified",
            },
          }),
        }),
      }),
    );
    expect(html.match(/bg-brand-muted/g)).toHaveLength(1);
    expect(html).toContain("@alice</span>");
    expect(html).toContain(" @bob @channel");
    expect(html).not.toContain("carol");
  });
});
