import { expect, test } from "nsh/test";
import type { Message } from "../types";
import {
  MAX_CACHED_REPLY_MESSAGES,
  selectCachedMessages,
} from "./contract";

function message(
  id: string,
  parentId: string | null,
  createdAt: string,
): Message {
  return {
    id,
    user_id: "u1",
    channel_id: "c1",
    content: id,
    card: null,
    components: null,
    app_blocks: null,
    created_at: createdAt,
    updated_at: null,
    deleted_at: null,
    parent_id: parentId,
    message_kind: null,
    ciphertext: null,
    epoch: null,
    revision: 1,
    forwarded_message_ids: [],
    display_data: {},
  };
}

test("offline cache reserves space for parent posts instead of letting replies push them out", () => {
  const parents = [1, 2, 3].map((index) =>
    message(
      `parent-${index}`,
      null,
      `2026-12-20 00:0${index}:00.000`,
    ),
  );
  const replies = [1, 2, 3].flatMap((thread) =>
    Array.from({ length: 50 }, (_, index) =>
      message(
        `reply-${thread}-${index}`,
        `parent-${thread}`,
        `2026-12-30 00:${String(index).padStart(2, "0")}:00.000`,
      ),
    ),
  );

  const selected = selectCachedMessages([...replies, ...parents]);
  expect(selected.length).toBe(MAX_CACHED_REPLY_MESSAGES + 3);
  expect(
    selected
      .filter((entry) => entry.parent_id === null)
      .map((entry) => entry.id)
      .sort(),
  ).toEqual(["parent-1", "parent-2", "parent-3"]);
  expect(selected.filter((entry) => entry.parent_id !== null).length).toBe(
    MAX_CACHED_REPLY_MESSAGES,
  );
});
