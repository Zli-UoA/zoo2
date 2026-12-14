// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vite-plus/test";

import { ApiError, createApiClient, type ApiClient } from "../api/client";
import { THREADS_CHANGED, THREAD_REPLY_REDIRECTED } from "./threads";
import type {
  ChannelNotificationSettingRow,
  ChannelRow,
  ChannelUserRow,
  MessageRow,
} from "./types";
import {
  createChannelNotificationSettingsWrites,
  createChannelUserWrites,
  createChannelWrites,
  createMessageWrites,
  createReactionActions,
  type WriteDependencies,
  createNotificationWrites,
} from "./writes";

const TXID = "4242";
const CURRENT_USER = "u1";

function makeClient() {
  const post = vi.fn(async (_path?: string, _body?: unknown, _options?: unknown) => ({
    data: {},
    txid: TXID,
  }));
  const patch = vi.fn(async (_path?: string, _body?: unknown) => ({ data: {}, txid: TXID }));
  const del = vi.fn(async (_path?: string, _options?: unknown) => ({ data: {}, txid: TXID }));
  return { client: { post, patch, delete: del } as unknown as ApiClient, post, patch, del };
}

function makeCollection() {
  const awaitTxId = vi.fn<(txid: number, timeout?: number) => Promise<boolean>>(async () => true);
  const awaitMatch = vi.fn<
    (matchFn: (message: unknown) => boolean, timeout?: number) => Promise<boolean>
  >(async () => true);
  return { collection: { utils: { awaitTxId, awaitMatch } } as never, awaitTxId, awaitMatch };
}

function params(collection: unknown, mutations: unknown[]) {
  return { transaction: { mutations }, collection } as never;
}

function insertMutation<T>(modified: T, metadata?: unknown) {
  return { modified, changes: modified, original: {}, metadata };
}

function updateMutation<T>(original: T, changes: Partial<T>) {
  return { modified: { ...original, ...changes }, changes, original };
}

function deleteMutation<T>(original: T) {
  return { modified: original, changes: original, original };
}

const message: MessageRow = {
  id: "m1",
  user_id: "u1",
  channel_id: "c1",
  content: "hello",
  created_at: "2026-01-01 00:00:00.000",
  updated_at: null,
  deleted_at: null,
  parent_id: null,
};

const channel: ChannelRow = {
  id: "c1",
  channel_name: "general",
  description: null,
  created_user_id: "u1",
  is_private: false,
  is_dm: false,
  created_at: "2026-01-01 00:00:00.000",
  updated_at: null,
  archive_at: null,
  imported_from_slack: false,
  slack_import_kind: null,
  slack_imported_at: null,
  deleted_at: null,
};

const membership: ChannelUserRow = {
  user_id: "u1",
  channel_id: "c1",
  joined_at: "2026-01-01 00:00:00.000",
};

const setting: ChannelNotificationSettingRow = {
  user_id: "u1",
  channel_id: "c1",
  notification_level: "mentions",
};

describe("message writes", () => {
  it("POSTs the message and awaits the numeric txid", async () => {
    const { client, post } = makeClient();
    const writes = createMessageWrites({
      client,
      txidMode: "awaitTxId",
      getCurrentUserId: () => CURRENT_USER,
    });
    const { collection, awaitTxId, awaitMatch } = makeCollection();

    await writes.onInsert(params(collection, [insertMutation(message)]));

    expect(post).toHaveBeenCalledWith("/api/messages", {
      id: "m1",
      channel_id: "c1",
      content: "hello",
    });
    expect(awaitTxId).toHaveBeenCalledWith(Number(TXID), undefined);
    expect(awaitMatch).not.toHaveBeenCalled();
  });

  it("sends parent_id for thread replies", async () => {
    const { client, post } = makeClient();
    const writes = createMessageWrites({
      client,
      txidMode: "awaitTxId",
      getCurrentUserId: () => CURRENT_USER,
    });
    const { collection } = makeCollection();
    const reply = { ...message, id: "m2", parent_id: "m1" };

    await writes.onInsert(params(collection, [insertMutation(reply)]));

    expect(post).toHaveBeenCalledWith("/api/messages", {
      id: "m2",
      channel_id: "c1",
      content: "hello",
      parent_id: "m1",
    });
  });

  it("reposts a busy reply with the same id and body, then completes", async () => {
    const { client, post } = makeClient();
    const busy = new ApiError(
      503,
      "busy",
      { error: "busy", code: "THREAD_BUSY", retry_after: 5 },
      { path: "/api/messages", method: "POST" },
      5,
    );
    post.mockRejectedValueOnce(busy).mockResolvedValueOnce({ data: {}, txid: TXID });
    const delays: number[] = [];
    const writes = createMessageWrites({
      client,
      txidMode: "awaitTxId",
      getCurrentUserId: () => CURRENT_USER,
      replyRetryDelay: async (ms) => {
        delays.push(ms);
      },
    });
    const { collection, awaitTxId } = makeCollection();
    const reply = { ...message, id: "m2", parent_id: "m1" };
    const body = { id: "m2", channel_id: "c1", content: "hello", parent_id: "m1" };

    await writes.onInsert(params(collection, [insertMutation(reply)]));

    expect(post).toHaveBeenCalledTimes(2);
    expect(post).toHaveBeenNthCalledWith(1, "/api/messages", body);
    expect(post).toHaveBeenNthCalledWith(2, "/api/messages", body);
    expect(delays).toHaveLength(1);
    expect(delays[0]).toBeGreaterThanOrEqual(5000);
    expect(delays[0]).toBeLessThan(5500);
    expect(awaitTxId).toHaveBeenCalledWith(Number(TXID), undefined);
  });

  it("gives up after the retry limit and propagates the 503 to the error display", async () => {
    const { client, post } = makeClient();
    const busy = new ApiError(
      503,
      "busy",
      { error: "busy", code: "THREAD_BUSY", retry_after: 5 },
      { path: "/api/messages", method: "POST" },
      5,
    );
    post.mockRejectedValue(busy);
    const writes = createMessageWrites({
      client,
      txidMode: "awaitTxId",
      getCurrentUserId: () => CURRENT_USER,
      replyRetryDelay: async () => undefined,
    });
    const { collection } = makeCollection();
    const reply = { ...message, id: "m2", parent_id: "m1" };

    await expect(writes.onInsert(params(collection, [insertMutation(reply)]))).rejects.toBe(busy);
    expect(post).toHaveBeenCalledTimes(3);
  });

  it("sends attachment_ids from insert metadata", async () => {
    const { client, post } = makeClient();
    const writes = createMessageWrites({
      client,
      txidMode: "awaitTxId",
      getCurrentUserId: () => CURRENT_USER,
    });
    const { collection } = makeCollection();

    await writes.onInsert(
      params(collection, [insertMutation(message, { attachment_ids: ["a1", "a2"] })]),
    );

    expect(post).toHaveBeenCalledWith("/api/messages", {
      id: "m1",
      channel_id: "c1",
      content: "hello",
      attachment_ids: ["a1", "a2"],
    });
  });

  it("does not refresh threads for root posts or failed replies", async () => {
    const { client, post } = makeClient();
    const writes = createMessageWrites({
      client,
      txidMode: "awaitTxId",
      getCurrentUserId: () => CURRENT_USER,
    });
    const { collection } = makeCollection();
    const changed = vi.fn();
    window.addEventListener(THREADS_CHANGED, changed);
    try {
      await writes.onInsert(params(collection, [insertMutation(message)]));
      expect(changed).not.toHaveBeenCalled();
      post.mockRejectedValueOnce(new Error("Forbidden"));
      await expect(
        writes.onInsert(params(collection, [insertMutation({ ...message, parent_id: "root" })])),
      ).rejects.toThrow("Forbidden");
      expect(changed).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(THREADS_CHANGED, changed);
    }
  });

  it("announces when the server normalized a reply to the thread root", async () => {
    const { client, post } = makeClient();
    const writes = createMessageWrites({
      client,
      txidMode: "awaitTxId",
      getCurrentUserId: () => CURRENT_USER,
    });
    const { collection } = makeCollection();
    const redirected = vi.fn();
    window.addEventListener(THREAD_REPLY_REDIRECTED, redirected);
    try {
      post.mockResolvedValueOnce({ data: { parent_id: "root" }, txid: TXID });
      await writes.onInsert(
        params(collection, [insertMutation({ ...message, parent_id: "child" })]),
      );
      expect(redirected).toHaveBeenCalledTimes(1);
      expect((redirected.mock.calls[0][0] as CustomEvent).detail).toEqual({
        from: "child",
        to: "root",
      });
      post.mockResolvedValueOnce({ data: { parent_id: "root" }, txid: TXID });
      await writes.onInsert(
        params(collection, [insertMutation({ ...message, parent_id: "root" })]),
      );
      expect(redirected).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener(THREAD_REPLY_REDIRECTED, redirected);
    }
  });

  it("refreshes the index after edits and both logical delete paths, but not failed writes", async () => {
    const { client, patch } = makeClient();
    const writes = createMessageWrites({
      client,
      txidMode: "awaitTxId",
      getCurrentUserId: () => CURRENT_USER,
    });
    const { collection } = makeCollection();
    const changed = vi.fn();
    window.addEventListener(THREADS_CHANGED, changed);
    try {
      await writes.onUpdate(params(collection, [updateMutation(message, { content: "Renamed" })]));
      await writes.onUpdate(
        params(collection, [updateMutation(message, { deleted_at: "2026-11-11" })]),
      );
      await writes.onDelete(params(collection, [deleteMutation(message)]));
      expect(changed).toHaveBeenCalledTimes(3);
      patch.mockRejectedValueOnce(new Error("Forbidden"));
      await expect(
        writes.onUpdate(params(collection, [updateMutation(message, { content: "Rejected" })])),
      ).rejects.toThrow("Forbidden");
      expect(changed).toHaveBeenCalledTimes(3);
    } finally {
      window.removeEventListener(THREADS_CHANGED, changed);
    }
  });

  it("keeps the sensitive label when sending attachment metadata", async () => {
    const { client, post } = makeClient();
    const writes = createMessageWrites({
      client,
      txidMode: "awaitTxId",
      getCurrentUserId: () => CURRENT_USER,
    });
    const { collection } = makeCollection();
    await writes.onInsert(
      params(collection, [
        { ...insertMutation(message), metadata: { attachment_ids: ["a1"], sensitive: true } },
      ]),
    );
    expect(post).toHaveBeenCalledWith("/api/messages", {
      id: "m1",
      channel_id: "c1",
      content: "hello",
      attachment_ids: ["a1"],
      sensitive: true,
    });
  });

  it("sends the selected sensitive attachment IDs without labelling all attachments", async () => {
    const { client, post } = makeClient();
    const writes = createMessageWrites({
      client,
      txidMode: "awaitTxId",
      getCurrentUserId: () => CURRENT_USER,
    });
    const { collection } = makeCollection();
    await writes.onInsert(
      params(collection, [
        insertMutation(message, { attachment_ids: ["a1", "a2"], sensitive_attachment_ids: ["a2"] }),
      ]),
    );
    expect(post).toHaveBeenCalledWith("/api/messages", {
      id: "m1",
      channel_id: "c1",
      content: "hello",
      attachment_ids: ["a1", "a2"],
      sensitive_attachment_ids: ["a2"],
    });
  });

  it("PATCHes content edits", async () => {
    const { client, patch } = makeClient();
    const writes = createMessageWrites({
      client,
      txidMode: "awaitTxId",
      getCurrentUserId: () => CURRENT_USER,
    });
    const { collection } = makeCollection();

    await writes.onUpdate(
      params(collection, [updateMutation(message, { content: "edited", updated_at: "now" })]),
    );

    expect(patch).toHaveBeenCalledWith("/api/messages/m1", { content: "edited" });
  });

  it("routes a deleted_at update to DELETE as a logical delete", async () => {
    const { client, del, patch } = makeClient();
    const writes = createMessageWrites({
      client,
      txidMode: "awaitTxId",
      getCurrentUserId: () => CURRENT_USER,
    });
    const { collection, awaitTxId } = makeCollection();

    await writes.onUpdate(
      params(collection, [updateMutation(message, { deleted_at: "2026-01-02 00:00:00.000" })]),
    );

    expect(del).toHaveBeenCalledWith("/api/messages/m1");
    expect(patch).not.toHaveBeenCalled();
    expect(awaitTxId).toHaveBeenCalledWith(Number(TXID), undefined);
  });

  it("treats onDelete as a logical delete via DELETE", async () => {
    const { client, del } = makeClient();
    const writes = createMessageWrites({
      client,
      txidMode: "awaitTxId",
      getCurrentUserId: () => CURRENT_USER,
    });
    const { collection, awaitTxId } = makeCollection();

    await writes.onDelete(params(collection, [deleteMutation(message)]));

    expect(del).toHaveBeenCalledWith("/api/messages/m1");
    expect(awaitTxId).toHaveBeenCalledWith(Number(TXID), undefined);
  });

  it("propagates REST failures so TanStack DB rolls back the optimistic state", async () => {
    const { client, post } = makeClient();
    post.mockRejectedValueOnce(new Error("403 forbidden"));
    const writes = createMessageWrites({
      client,
      txidMode: "awaitTxId",
      getCurrentUserId: () => CURRENT_USER,
    });
    const { collection, awaitTxId } = makeCollection();

    await expect(writes.onInsert(params(collection, [insertMutation(message)]))).rejects.toThrow(
      "403 forbidden",
    );
    expect(awaitTxId).not.toHaveBeenCalled();
  });

  it("skips the handshake in skip mode", async () => {
    const { client } = makeClient();
    const writes = createMessageWrites({
      client,
      txidMode: "skip",
      getCurrentUserId: () => CURRENT_USER,
    });
    const { collection, awaitTxId, awaitMatch } = makeCollection();

    await writes.onInsert(params(collection, [insertMutation(message)]));

    expect(awaitTxId).not.toHaveBeenCalled();
    expect(awaitMatch).not.toHaveBeenCalled();
  });

  it("waits via awaitMatch with an insert matcher in awaitMatch mode", async () => {
    const { client } = makeClient();
    const writes = createMessageWrites({
      client,
      txidMode: "awaitMatch",
      getCurrentUserId: () => CURRENT_USER,
    });
    const { collection, awaitTxId, awaitMatch } = makeCollection();

    await writes.onInsert(params(collection, [insertMutation(message)]));

    expect(awaitTxId).not.toHaveBeenCalled();
    expect(awaitMatch).toHaveBeenCalledTimes(1);
    const [match] = awaitMatch.mock.calls[0]!;
    const matcher = match as (message: unknown) => boolean;
    expect(matcher({ key: "m1", value: { id: "m1" }, headers: { operation: "insert" } })).toBe(
      true,
    );
    expect(matcher({ key: "m1", value: { id: "m1" }, headers: { operation: "update" } })).toBe(
      false,
    );
  });
});

describe("channel writes", () => {
  it("POSTs the channel and awaits the txid", async () => {
    const { client, post } = makeClient();
    const writes = createChannelWrites({
      client,
      txidMode: "awaitTxId",
      getCurrentUserId: () => CURRENT_USER,
    });
    const { collection, awaitTxId } = makeCollection();

    await writes.onInsert(params(collection, [insertMutation(channel)]));

    expect(post).toHaveBeenCalledWith("/api/channels", {
      id: "c1",
      channel_name: "general",
      description: null,
      is_private: false,
    });
    expect(awaitTxId).toHaveBeenCalledWith(Number(TXID), undefined);
  });

  it("PATCHes only the changed channel fields", async () => {
    const { client, patch } = makeClient();
    const writes = createChannelWrites({
      client,
      txidMode: "awaitTxId",
      getCurrentUserId: () => CURRENT_USER,
    });
    const { collection } = makeCollection();

    await writes.onUpdate(
      params(collection, [updateMutation(channel, { channel_name: "random" })]),
    );

    expect(patch).toHaveBeenCalledWith("/api/channels/c1", { channel_name: "random" });
  });

  it("PATCHes the description and can clear it with an empty string", async () => {
    const { client, patch } = makeClient();
    const writes = createChannelWrites({
      client,
      txidMode: "awaitTxId",
      getCurrentUserId: () => CURRENT_USER,
    });
    const { collection } = makeCollection();

    await writes.onUpdate(params(collection, [updateMutation(channel, { description: "" })]));

    expect(patch).toHaveBeenCalledWith("/api/channels/c1", { description: "" });
  });
});

describe("channel_user writes", () => {
  it.each(["join", "add", "leave"])(
    "refreshes threads after %s before Electric catches up",
    async (action) => {
      const { client } = makeClient();
      const writes = createChannelUserWrites({
        client,
        txidMode: "awaitTxId",
        getCurrentUserId: () => CURRENT_USER,
      });
      const { collection, awaitTxId } = makeCollection();
      const dispatch = vi.spyOn(window, "dispatchEvent");
      awaitTxId.mockImplementation(async () => {
        expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: THREADS_CHANGED }));
        return true;
      });
      try {
        if (action === "leave")
          await writes.onDelete(params(collection, [deleteMutation(membership)]));
        else await writes.onInsert(params(collection, [insertMutation(membership, { action })]));
      } finally {
        dispatch.mockRestore();
      }
    },
  );

  it("does not refresh threads when joining fails or another member is added", async () => {
    const { client, post } = makeClient();
    const writes = createChannelUserWrites({
      client,
      txidMode: "awaitTxId",
      getCurrentUserId: () => CURRENT_USER,
    });
    const { collection } = makeCollection();
    const dispatch = vi.spyOn(window, "dispatchEvent");
    try {
      post.mockRejectedValueOnce(new Error("unavailable"));
      await expect(
        writes.onInsert(params(collection, [insertMutation(membership)])),
      ).rejects.toThrow("unavailable");
      await writes.onInsert(
        params(collection, [insertMutation({ ...membership, user_id: "u2" }, { action: "add" })]),
      );
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      dispatch.mockRestore();
    }
  });

  it("POSTs /join by default", async () => {
    const { client, post } = makeClient();
    const writes = createChannelUserWrites({
      client,
      txidMode: "awaitTxId",
      getCurrentUserId: () => CURRENT_USER,
    });
    const { collection, awaitTxId } = makeCollection();

    await writes.onInsert(params(collection, [insertMutation(membership)]));

    expect(post).toHaveBeenCalledWith("/api/channels/c1/join");
    expect(awaitTxId).toHaveBeenCalledWith(Number(TXID), undefined);
  });

  it("POSTs /users when the insert metadata asks to add a member", async () => {
    const { client, post } = makeClient();
    const writes = createChannelUserWrites({
      client,
      txidMode: "awaitTxId",
      getCurrentUserId: () => CURRENT_USER,
    });
    const { collection } = makeCollection();

    await writes.onInsert(
      params(collection, [
        insertMutation(membership, { action: "add", user_id: membership.user_id }),
      ]),
    );

    expect(post).toHaveBeenCalledWith("/api/channels/c1/users", { user_id: "u1" });
  });

  it("POSTs /leave on delete of the current user's own row", async () => {
    const { client, post } = makeClient();
    const writes = createChannelUserWrites({
      client,
      txidMode: "awaitTxId",
      getCurrentUserId: () => CURRENT_USER,
    });
    const { collection, awaitTxId } = makeCollection();

    await writes.onDelete(params(collection, [deleteMutation(membership)]));

    expect(post).toHaveBeenCalledWith("/api/channels/c1/leave");
    expect(awaitTxId).toHaveBeenCalledWith(Number(TXID), undefined);
  });

  it("refuses to leave another member's row so the optimistic state rolls back", async () => {
    const { client, post } = makeClient();
    const writes = createChannelUserWrites({
      client,
      txidMode: "awaitTxId",
      getCurrentUserId: () => CURRENT_USER,
    });
    const { collection, awaitTxId } = makeCollection();

    await expect(
      writes.onDelete(params(collection, [deleteMutation({ ...membership, user_id: "u2" })])),
    ).rejects.toThrow(/current user/);
    expect(post).not.toHaveBeenCalled();
    expect(awaitTxId).not.toHaveBeenCalled();
  });

  it("reads the current user at delete time so OIDC can resolve it after collection setup", async () => {
    const { client, post } = makeClient();
    let currentUserId: string | null = null;
    const writes = createChannelUserWrites({
      client,
      txidMode: "awaitTxId",
      getCurrentUserId: () => currentUserId,
    });
    const { collection } = makeCollection();

    // 解決前（null）は本人確認できないため拒否する。
    await expect(writes.onDelete(params(collection, [deleteMutation(membership)]))).rejects.toThrow(
      /current user/,
    );
    expect(post).not.toHaveBeenCalled();

    // /api/users/me の解決後に押された退出は通る。
    currentUserId = CURRENT_USER;
    await writes.onDelete(params(collection, [deleteMutation(membership)]));
    expect(post).toHaveBeenCalledWith("/api/channels/c1/leave");
  });
});

describe("channel notification settings writes", () => {
  function notificationSettingsMutation(changes: Partial<ChannelNotificationSettingRow>) {
    return {
      ...updateMutation(setting, changes),
      metadata: { action: "notificationLevel" },
    };
  }

  it("PATCHes the notification level and waits for the settings shape update", async () => {
    const { client, patch } = makeClient();
    const { collection, awaitTxId, awaitMatch } = makeCollection();
    const writes = createChannelNotificationSettingsWrites({
      client,
      txidMode: "awaitTxId",
      getCurrentUserId: () => CURRENT_USER,
    });

    await writes.onUpdate(
      params(collection, [notificationSettingsMutation({ notification_level: "all" })]),
    );

    expect(patch).toHaveBeenCalledWith("/api/channels/c1/notification-settings", { level: "all" });
    expect(awaitTxId).toHaveBeenCalledWith(Number(TXID), undefined);
    expect(awaitMatch).not.toHaveBeenCalled();
  });

  it("matches only my row with the selected level in awaitMatch mode", async () => {
    const { client } = makeClient();
    const { collection, awaitMatch } = makeCollection();
    const writes = createChannelNotificationSettingsWrites({
      client,
      txidMode: "awaitMatch",
      getCurrentUserId: () => CURRENT_USER,
    });

    await writes.onUpdate(
      params(collection, [notificationSettingsMutation({ notification_level: "mute" })]),
    );

    const matcher = awaitMatch.mock.calls[0][0] as (message: unknown) => boolean;
    const message = (level: string, userId = CURRENT_USER) => ({
      key: `${userId}:c1`,
      headers: { operation: "update" },
      value: { ...setting, user_id: userId, notification_level: level },
    });
    expect(matcher(message("mute"))).toBe(true);
    expect(matcher(message("mentions"))).toBe(false);
    expect(matcher(message("mute", "u2"))).toBe(false);
    expect(matcher({ ...message("mute"), headers: { operation: "insert" } })).toBe(false);
  });

  it("refuses another member's row and unexpected updates so the optimistic state rolls back", async () => {
    const { client, patch } = makeClient();
    const { collection } = makeCollection();
    const writes = createChannelNotificationSettingsWrites({
      client,
      txidMode: "skip",
      getCurrentUserId: () => CURRENT_USER,
    });

    await expect(
      writes.onUpdate(
        params(collection, [
          {
            ...updateMutation({ ...setting, user_id: "u2" }, { notification_level: "mute" }),
            metadata: { action: "notificationLevel" },
          },
        ]),
      ),
    ).rejects.toThrow(/own notification settings/);

    await expect(
      writes.onUpdate(
        params(collection, [
          {
            ...updateMutation(setting, { user_id: "u2", notification_level: "mute" }),
            metadata: { action: "notificationLevel" },
          },
        ]),
      ),
    ).rejects.toThrow(/own notification settings/);

    await expect(
      writes.onUpdate(params(collection, [notificationSettingsMutation({})])),
    ).rejects.toThrow(/Only notification_level/);
    expect(patch).not.toHaveBeenCalled();
  });
});

describe("reaction actions", () => {
  const reaction = {
    id: "r1",
    message_id: "m1",
    user_id: CURRENT_USER,
    emoji: "kitchen:1f431_1f600",
    created_at: "now",
  };
  const deps = (client: WriteDependencies["client"], txidMode: "awaitTxId" | "awaitMatch") =>
    createReactionActions({ client, txidMode, getCurrentUserId: () => CURRENT_USER });
  const target = (collection: { utils: unknown }) => collection.utils as never;
  const messageUpdate = (reactions: unknown[]) => ({
    key: "m1",
    headers: { operation: "update" },
    value: { id: "m1", display_data: { reactions } },
  });

  it("sends a stable id and waits for the messages display_data in awaitMatch mode", async () => {
    const { client, post } = makeClient();
    post.mockResolvedValueOnce({ data: reaction, txid: TXID });
    const { collection, awaitMatch } = makeCollection();
    await deps(client, "awaitMatch").add(reaction, target(collection));
    expect(post).toHaveBeenCalledWith("/api/messages/m1/reactions", {
      id: "r1",
      emoji: reaction.emoji,
    });
    const matcher = awaitMatch.mock.calls[0][0];
    expect(matcher(messageUpdate([reaction]))).toBe(true);
    expect(matcher(messageUpdate([{ ...reaction, id: "someone-else", user_id: "peer" }]))).toBe(
      false,
    );
    // 別の投稿の更新で確定扱いにしない。
    expect(
      matcher({
        ...messageUpdate([reaction]),
        value: { id: "m2", display_data: { reactions: [reaction] } },
      }),
    ).toBe(false);
  });
  it("waits for the txid on the messages collection", async () => {
    const { client, post } = makeClient();
    post.mockResolvedValueOnce({ data: reaction, txid: TXID });
    const { collection, awaitTxId } = makeCollection();
    await deps(client, "awaitTxId").add(reaction, target(collection));
    expect(awaitTxId).toHaveBeenCalledWith(Number(TXID), undefined);
  });
  it("does not wait for a nonexistent change when another tab added the reaction", async () => {
    const { client, post } = makeClient();
    post.mockResolvedValueOnce({ data: { ...reaction, id: "existing-id" }, txid: TXID });
    const { collection, awaitTxId, awaitMatch } = makeCollection();
    await deps(client, "awaitTxId").add(reaction, target(collection));
    expect(awaitTxId).not.toHaveBeenCalled();
    expect(awaitMatch).not.toHaveBeenCalled();
  });
  it("accepts the backend's null txid through the real API client for a duplicate reaction", async () => {
    const client = createApiClient({
      getToken: () => null,
      fetch: async () =>
        new Response(JSON.stringify({ data: { ...reaction, id: "existing-id" }, txid: null }), {
          headers: { "Content-Type": "application/json" },
        }),
    });
    const { collection, awaitTxId, awaitMatch } = makeCollection();
    await deps(client, "awaitTxId").add(reaction, target(collection));
    expect(awaitTxId).not.toHaveBeenCalled();
    expect(awaitMatch).not.toHaveBeenCalled();
  });

  it("encodes the emoji when removing my reaction and waits for the txid", async () => {
    const { client, del } = makeClient();
    const { collection, awaitTxId } = makeCollection();
    await deps(client, "awaitTxId").remove(reaction, target(collection));
    expect(del).toHaveBeenCalledWith("/api/messages/m1/reactions?emoji=kitchen%3A1f431_1f600");
    expect(awaitTxId).toHaveBeenCalledWith(Number(TXID), undefined);
  });
  it("matches the removal once display_data no longer lists my reaction", async () => {
    const { client } = makeClient();
    const { collection, awaitMatch } = makeCollection();
    await deps(client, "awaitMatch").remove(reaction, target(collection));
    const matcher = awaitMatch.mock.calls[0][0];
    expect(matcher(messageUpdate([]))).toBe(true);
    expect(matcher(messageUpdate([reaction]))).toBe(false);
    // 別の投稿の更新 (自分の 👍 が無いだけ) で解除済みと判定しない。
    expect(
      matcher({ ...messageUpdate([]), value: { id: "m2", display_data: { reactions: [] } } }),
    ).toBe(false);
  });
  it("rejects another person's removal and propagates HTTP errors for rollback", async () => {
    const { client, del, post } = makeClient();
    const { collection } = makeCollection();
    const actions = deps(client, "awaitTxId");
    await expect(
      actions.remove({ ...reaction, user_id: "someone-else" }, target(collection)),
    ).rejects.toThrow("自分のリアクション");
    expect(del).not.toHaveBeenCalled();
    post.mockRejectedValueOnce(new Error("403 forbidden"));
    await expect(actions.add(reaction, target(collection))).rejects.toThrow("403 forbidden");
  });
});

describe("notification writes", () => {
  const notification = { id: "n1", user_id: CURRENT_USER, is_read: false };
  it("marks an individual notification read and waits for replication", async () => {
    const { client, patch, post } = makeClient();
    const { collection, awaitTxId } = makeCollection();
    const writes = createNotificationWrites({
      client,
      txidMode: "awaitTxId",
      getCurrentUserId: () => CURRENT_USER,
    });
    await writes.onUpdate(params(collection, [updateMutation(notification, { is_read: true })]));
    expect(patch).toHaveBeenCalledWith("/api/notifications/n1/read");
    expect(post).not.toHaveBeenCalled();
    expect(awaitTxId).toHaveBeenCalledWith(Number(TXID), undefined);
  });
  it("uses the bulk API and propagates failures for optimistic rollback", async () => {
    const { client, post, patch } = makeClient();
    const { collection } = makeCollection();
    const writes = createNotificationWrites({
      client,
      txidMode: "skip",
      getCurrentUserId: () => CURRENT_USER,
    });
    const mutations = [
      updateMutation(notification, { is_read: true }),
      updateMutation({ ...notification, id: "n2" }, { is_read: true }),
    ];
    await writes.onUpdate(params(collection, mutations));
    expect(post).toHaveBeenCalledWith("/api/notifications/read-all");
    expect(patch).not.toHaveBeenCalled();
    post.mockRejectedValueOnce(new Error("offline"));
    await expect(writes.onUpdate(params(collection, mutations))).rejects.toThrow("offline");
  });
  it("does not write another user's notification", async () => {
    const { client, patch, post } = makeClient();
    const { collection } = makeCollection();
    const writes = createNotificationWrites({
      client,
      txidMode: "skip",
      getCurrentUserId: () => "other",
    });
    await expect(
      writes.onUpdate(params(collection, [updateMutation(notification, { is_read: true })])),
    ).rejects.toThrow(/own notifications/);
    expect(patch).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });
  it("does not wait for replication on an already-read no-op", async () => {
    const { client, patch } = makeClient();
    patch.mockResolvedValueOnce({ data: {}, txid: null } as never);
    const { collection, awaitTxId, awaitMatch } = makeCollection();
    const writes = createNotificationWrites({
      client,
      txidMode: "awaitTxId",
      getCurrentUserId: () => CURRENT_USER,
    });
    await writes.onUpdate(params(collection, [updateMutation(notification, { is_read: true })]));
    expect(awaitTxId).not.toHaveBeenCalled();
    expect(awaitMatch).not.toHaveBeenCalled();
  });
});
