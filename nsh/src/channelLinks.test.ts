import { expect, test } from "nsh/test";
import {
  channelLabelText,
  linkedMessageId,
  linkedMessageView,
  parseChannelLinkPlanJson,
  parseChannelLinkTargetJson,
  replacesContent,
} from "./channelLinks";
import type { Channel, Message } from "./types";

test("channel link JSON parsing keeps app targets and drops malformed entries", () => {
  expect(
    parseChannelLinkTargetJson(
      JSON.stringify({ channelId: "c2", messageId: "m3", threadId: null }),
    ),
  ).toEqual({ channelId: "c2", messageId: "m3", threadId: null });
  expect(parseChannelLinkTargetJson("not json")).toBeNull();
  const plan = parseChannelLinkPlanJson(
    JSON.stringify({
      embedded: [
        { url: "https://zoo.test/channels/c2?message=m3", channelId: "c2", messageId: "m3", threadId: null },
        { url: 1, channelId: "bad" },
      ],
      bare: [
        { url: "https://zoo.test/channels/c1", channelId: "c1", messageId: null, threadId: null },
      ],
      fetch: [{ channelId: "c2", messageId: "m3", threadId: null }],
    }),
  );
  expect(plan.embedded).toHaveLength(1);
  expect(plan.bare[0]?.target.channelId).toBe("c1");
  expect(plan.fetch).toEqual([{ channelId: "c2", messageId: "m3", threadId: null }]);
  expect(linkedMessageId({ channelId: "c1", messageId: null, threadId: "t1" })).toBe("t1");
  expect(parseChannelLinkPlanJson("{")).toEqual({
    embedded: [],
    bare: [],
    all: [],
    fetch: [],
  });
});

test("linked message previews match Web rules for app, encrypted, attachments and forwards", () => {
  const base = {
    id: "m1",
    user_id: "u1",
    channel_id: "c1",
    content: "**hello**",
    card: null,
    components: null,
    app_blocks: null,
    created_at: "2026-12-30 01:00:00.000",
    updated_at: null,
    deleted_at: null,
    parent_id: null,
    message_kind: null,
    ciphertext: null,
    epoch: null,
    revision: 0,
    forwarded_message_ids: [],
    display_data: { attachments: [{ id: "a1", file_name: "a.png" }] },
  } satisfies Message;
  const view = linkedMessageView(base, false, "Bob", null, false, () => "hello");
  expect(view).toMatchObject({ kind: "text", excerpt: "hello", attachmentCount: 1 });

  const encrypted = linkedMessageView(base, true, "Bob", null, false, () => "hello");
  expect(encrypted.kind).toBe("encrypted");
  expect(encrypted.excerpt).toBe("");

  expect(
    replacesContent({ ...base, components: '{"flags":32768,"components":[{"type":1}]}' }),
  ).toBe(true);
  expect(
    replacesContent({ ...base, components: '{"flags":0,"components":[{"type":1}]}' }),
  ).toBe(false);
  expect(replacesContent({ ...base, components: '{"flags":32768,"components":[]}' })).toBe(false);
  expect(
    replacesContent({ ...base, app_blocks: '[{"type":"card","card":{"title":"x"}}]' }),
  ).toBe(true);
  expect(replacesContent({ ...base, app_blocks: '[{"type":"card","card":{"title":""}}]' })).toBe(
    false,
  );
  expect(replacesContent({ ...base, card: '{"title":"Card"}' })).toBe(true);
  expect(replacesContent({ ...base, card: '{"title":""}' })).toBe(false);
  expect(replacesContent({ ...base, card: '{"cards":[{"title":"A"},{"title":""}]}' })).toBe(false);
  expect(
    linkedMessageView(
      { ...base, content: "", forwarded_message_ids: ["origin"] },
      false,
      "Bob",
      null,
      false,
      () => "",
    ),
  ).toMatchObject({ kind: "text", excerpt: "", forwarded: true });

  const channel = { channel_name: "general", is_dm: false } as Channel;
  expect(channelLabelText(channel, "Direct message")).toBe("#general");
  expect(channelLabelText({ channel_name: "dm:u1:u2", is_dm: true }, "Direct message")).toBe(
    "Direct message",
  );
});
