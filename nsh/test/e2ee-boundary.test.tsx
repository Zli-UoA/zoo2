import { expect, open, test } from "nsh/test";
import { E2eeStore } from "zoo-native";
import { e2eeStorageKeys } from "../src/e2ee";
import { type StubRequest, baseRoutes, channelShape, insert, shapeResponse } from "./harness";

test("shows the encryption boundary and warns about plaintext messages after it", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const messageRow = (
    id: string,
    channelId: string,
    userId: string,
    userName: string,
    createdAt: string,
    options: {
      content?: string;
      ciphertext?: unknown;
      epoch?: string | null;
      parentId?: string | null;
      replyCount?: number;
    } = {},
  ) => ({
    id,
    user_id: userId,
    channel_id: channelId,
    content: options.content ?? "",
    created_at: createdAt,
    updated_at: null,
    deleted_at: null,
    parent_id: options.parentId ?? null,
    message_kind: "message",
    epoch: options.epoch ?? null,
    revision: 0,
    ciphertext: options.ciphertext ?? null,
    display_data: {
      author: {
        id: userId,
        user_name: userName,
        display_name: userName === "alice" ? "Alice" : "Bob",
        avatar_url: null,
      },
      reply_count: options.replyCount ?? 0,
    },
  });
  const encryptedPayload = {
    algorithm: "m.megolm.v1.aes-sha2",
    sender_key: "sender-key",
    device_id: "device",
    session_id: "session",
    ciphertext: "ciphertext",
  };
  const rowsC3 = [
    messageRow("m-old-1", "c3", "u1", "alice", "2026-12-30 01:00:00.000", {
      content: "before one",
    }),
    messageRow("m-old-2", "c3", "u1", "alice", "2026-12-30 01:01:00.000", {
      content: "before two",
    }),
    messageRow("m-cipher", "c3", "u2", "bob", "2026-12-30 01:02:00.000", {
      epoch: "1",
      ciphertext: encryptedPayload,
    }),
    messageRow("m-after", "c3", "u2", "bob", "2026-12-30 01:03:00.000", {
      content: "after encryption",
    }),
  ];
  const rowsC4 = [
    messageRow("r-root", "c4", "u1", "alice", "2026-12-30 00:50:00.000", {
      content: "thread root plain",
      replyCount: 3,
    }),
    messageRow("r-r1", "c4", "u2", "bob", "2026-12-30 00:51:00.000", {
      content: "reply before",
      parentId: "r-root",
    }),
    messageRow("r-r2", "c4", "u2", "bob", "2026-12-30 00:52:00.000", {
      parentId: "r-root",
      epoch: "1",
      ciphertext: encryptedPayload,
    }),
    messageRow("r-r3", "c4", "u2", "bob", "2026-12-30 00:53:00.000", {
      content: "reply after",
      parentId: "r-root",
    }),
  ];
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: {
      ...baseRoutes(),
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.searchParams.get("live") === "true") {
          return { status: 204, delay: 60000 };
        }
        if (url.pathname === "/api/shapes/channels") {
          return shapeResponse([
            insert("c3", {
              id: "c3",
              channel_name: "secret-room",
              description: null,
              is_private: "t",
              is_dm: "f",
              encrypted: "t",
              membership_epoch: "1",
              deleted_at: null,
              archive_at: null,
            }),
            insert("c4", {
              id: "c4",
              channel_name: "thread-room",
              description: null,
              is_private: "t",
              is_dm: "f",
              encrypted: "t",
              membership_epoch: "1",
              deleted_at: null,
              archive_at: null,
            }),
          ]);
        }
        if (url.pathname === "/api/shapes/users") {
          return shapeResponse([
            insert("u1", {
              id: "u1",
              user_name: "alice",
              display_name: "Alice",
              avatar_url: null,
              is_bot: "f",
              is_guest: "f",
            }),
            insert("u2", {
              id: "u2",
              user_name: "bob",
              display_name: "Bob",
              avatar_url: null,
              is_bot: "f",
              is_guest: "f",
            }),
          ]);
        }
        if (url.pathname === "/api/shapes/channel_users") {
          return shapeResponse([
            insert("c3:u1", { channel_id: "c3", user_id: "u1" }),
            insert("c4:u1", { channel_id: "c4", user_id: "u1" }),
          ]);
        }
        if (url.pathname === "/api/shapes/messages") {
          const channelId = url.searchParams.get("channel_id");
          if (channelId === "c3") {
            return shapeResponse(rowsC3.map((row) => insert(row.id, row)));
          }
          if (channelId === "c4") {
            return shapeResponse(rowsC4.map((row) => insert(row.id, row)));
          }
          return shapeResponse([]);
        }
        return shapeResponse([]);
      },
    },
  });
  await app.waitFor("text:secret-room");
  await app.press("text:secret-room");
  await app.waitFor("text:before one");
  await app.waitFor("text:after encryption");
  expect(app.count("text:Messages below are encrypted")).toBe(1);
  expect(app.count("text:Not encrypted")).toBe(1);
  expect(app.shows("id:encryption-divider-m-cipher")).toBe(true);
  expect(app.shows("id:encryption-divider-m-old-1")).toBe(false);
  expect(app.shows("id:encryption-divider-m-old-2")).toBe(false);
  expect(app.shows("id:encryption-divider-m-after")).toBe(false);
  expect(app.shows("id:unencrypted-badge-m-after")).toBe(true);
  expect(app.shows("id:unencrypted-badge-m-old-1")).toBe(false);
  expect(app.shows("id:unencrypted-badge-m-old-2")).toBe(false);
  expect(app.shows("id:message-m-old-1 >> text:Edit")).toBe(false);

  await app.press("label:Back");
  await app.waitFor("text:thread-room");
  await app.press("text:thread-room");
  await app.waitFor("text:thread root plain");
  expect(app.count("text:Messages below are encrypted")).toBe(0);
  expect(app.count("text:Not encrypted")).toBe(0);
  await app.press("text:Replies · 3");
  await app.waitFor("text:reply before");
  expect(app.count("text:Messages below are encrypted")).toBe(1);
  expect(app.count("text:Not encrypted")).toBe(1);
  expect(app.shows("id:encryption-divider-r-r2-thread")).toBe(true);
  expect(app.shows("id:encryption-divider-r-root-thread")).toBe(false);
  expect(app.shows("id:encryption-divider-r-r1-thread")).toBe(false);
  expect(app.shows("id:encryption-divider-r-r3-thread")).toBe(false);
  expect(app.shows("id:unencrypted-badge-r-r3-thread")).toBe(true);
  expect(app.shows("id:unencrypted-badge-r-root-thread")).toBe(false);
  expect(app.shows("id:unencrypted-badge-r-r1-thread")).toBe(false);
});

test("lists ways to unlock, removes a passkey slot, and replaces the recovery key", async () => {
  const userId = "d5555555-5555-4555-8555-555555555555";
  const store = new E2eeStore(userId, null, null);
  const begin = JSON.parse(store.beginSetup()) as {
    recoveryKey: string;
    keyId: string;
    secretStorageRequest: Record<string, unknown>;
  };
  JSON.parse(store.planResume(JSON.stringify({}), JSON.stringify({ versions: [] })));
  store.completeSetup(1);
  store.markRegistered();
  const makeSsss = (
    keyId: string,
    request: Record<string, unknown>,
  ): Record<string, unknown> => {
    const secrets: Record<string, unknown> = {};
    for (const [name, secret] of Object.entries(
      (request.secrets as Record<string, unknown>) ?? {},
    )) {
      secrets[name] = { ...(secret as Record<string, unknown>), key_id: keyId };
    }
    return {
      default_key_id: keyId,
      keys: { [keyId]: request.key },
      secrets,
      slots: ((request.slots as Record<string, unknown>[]) ?? []).map((slot) => ({
        ...slot,
        created_at: "2026-12-27 01:00:00.000",
        last_used_at: "2026-12-29 01:00:00.000",
      })),
    };
  };
  const serverSsss = makeSsss(begin.keyId, begin.secretStorageRequest);
  const serverSlots = serverSsss.slots as Record<string, unknown>[];
  const initialRecoverySlot = serverSlots.find((slot) => slot.kind === "recovery")!;
  const initialRecoverySlotId = String(initialRecoverySlot.id);
  const passkeySlot = {
    id: "77777777-7777-4777-8777-777777777777",
    key_id: begin.keyId,
    kind: "passkey",
    credential_id: "credential-id",
    prf_salt: "salt",
    nonce: "nonce",
    ciphertext: "ciphertext",
    label: "Laptop passkey",
    created_at: "2026-12-28 01:00:00.000",
    last_used_at: null,
  };
  serverSlots.push(passkeySlot);
  let addSlotBody: Record<string, unknown> | null = null;
  const deletedSlotIds: string[] = [];
  const keys = e2eeStorageKeys("https://zoo.test", userId);
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: userId,
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: {
      "zoo.nsh.auth": auth,
      [keys.stateKey]: store.stateJson(),
      [keys.keyKey]: store.storageKey(),
    },
    network: {
      ...baseRoutes(),
      "GET https://zoo.test/api/users/me": {
        body: { id: userId, user_name: "alice", display_name: "Alice" },
      },
      "POST https://zoo.test/api/e2ee/keys/upload": {
        status: 200,
        body: {
          data: {
            one_time_key_counts: { signed_curve25519: 50 },
            unused_fallback_key_types: ["signed_curve25519"],
          },
          txid: null,
        },
      },
      "POST https://zoo.test/api/e2ee/keys/query": {
        status: 200,
        body: {
          device_keys: {},
          master_keys: {},
          self_signing_keys: {},
          user_signing_keys: {},
          signatures: [],
          tofu_pins: {},
        },
      },
      "GET https://zoo.test/api/e2ee/devices": { status: 200, body: [] },
      "GET https://zoo.test/api/e2ee/key_backup/versions/current": {
        status: 404,
        body: { error: "not found" },
      },
      "GET https://zoo.test/api/e2ee/secret_storage": () => ({
        status: 200,
        body: {
          ...serverSsss,
          slots: serverSlots.map((slot) => ({ ...slot })),
          secrets_revision: 1,
        },
      }),
      "POST https://zoo.test/api/e2ee/secret_storage/slots": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        addSlotBody = body;
        const nextSlot = {
          ...body,
          created_at: "2026-12-30 03:00:00.000",
          last_used_at: null,
        };
        const index = serverSlots.findIndex((slot) => slot.kind === "recovery");
        if (index >= 0) serverSlots.splice(index, 1, nextSlot);
        else serverSlots.push(nextSlot);
        return { status: 200, body: { data: nextSlot, txid: null } };
      },
      "DELETE https://zoo.test/api/e2ee/secret_storage/slots/*": (request: StubRequest) => {
        const slotId = decodeURIComponent(new URL(request.url).pathname.split("/").pop() ?? "");
        deletedSlotIds.push(slotId);
        const index = serverSlots.findIndex((slot) => slot.id === slotId);
        if (index < 0) return { status: 404, body: { error: "Slot not found" } };
        if (serverSlots.length <= 1) {
          return { status: 400, body: { error: "last slot", code: "E2EE_SLOTS_REQUIRED" } };
        }
        serverSlots.splice(index, 1);
        return { status: 200, body: { data: { id: slotId }, txid: null } };
      },
    },
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("text:This device is unlocked");
  await app.waitFor(`id:e2ee-slot-${initialRecoverySlotId}`);
  await app.waitFor(`id:e2ee-slot-${passkeySlot.id}`);
  expect(app.shows("text:Laptop passkey")).toBe(true);
  expect(app.shows("text:Recovery key")).toBe(true);
  expect(app.enabled(`id:e2ee-slot-delete-${passkeySlot.id}`)).toBe(true);
  expect(app.enabled(`id:e2ee-slot-delete-${initialRecoverySlotId}`)).toBe(true);

  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Remove this passkey?");
    return "Remove";
  });
  await app.press(`id:e2ee-slot-delete-${passkeySlot.id}`);
  await app.waitUntil(() => deletedSlotIds.includes(passkeySlot.id));
  await app.waitFor(`id:e2ee-slot-${passkeySlot.id}`, { state: "gone" });

  await app.press("id:e2ee-regenerate-recovery");
  await app.type("id:e2ee-regenerate-recovery-input", "not-a-key");
  await app.press("id:e2ee-regenerate-recovery-start");
  await app.waitFor("id:e2ee-slots-error");
  expect(app.shows("text:That recovery key isn't valid. Check for typos.")).toBe(true);
  await app.clear("id:e2ee-regenerate-recovery-input");
  await app.type("id:e2ee-regenerate-recovery-input", begin.recoveryKey);
  await app.press("id:e2ee-regenerate-recovery-start");
  await app.waitFor("id:e2ee-new-recovery-key");
  const newKey = app.texts("id:e2ee-new-recovery-key")[0];
  expect(newKey.split(" ").length).toBe(12);
  expect(newKey).not.toBe(begin.recoveryKey);
  await app.press("id:e2ee-save-new-recovery");
  await app.waitUntil(() => addSlotBody !== null);
  expect(addSlotBody!.kind).toBe("recovery");
  expect(addSlotBody!.key_id).toBe(begin.keyId);
  expect(addSlotBody!.id).not.toBe(initialRecoverySlotId);
  await app.waitFor("id:e2ee-new-recovery-key", { state: "gone" });
  await app.waitFor(`id:e2ee-slot-${initialRecoverySlotId}`, { state: "gone" });
  const newSlotId = String(addSlotBody!.id);
  await app.waitFor(`id:e2ee-slot-${newSlotId}`);
  expect(serverSlots.length).toBe(1);
  expect(app.enabled(`id:e2ee-slot-delete-${newSlotId}`)).toBe(false);

  const probeOld = new E2eeStore(userId, store.stateJson(), store.storageKey());
  expect(() =>
    probeOld.unlockWithRecoveryKey(
      JSON.stringify({ ...serverSsss, secrets_revision: 1 }),
      begin.recoveryKey,
    ),
  ).toThrow();
  const probeNew = new E2eeStore(userId, store.stateJson(), store.storageKey());
  const unlocked = JSON.parse(
    probeNew.unlockWithRecoveryKey(
      JSON.stringify({ ...serverSsss, secrets_revision: 1 }),
      newKey,
    ),
  ) as Record<string, unknown>;
  expect(unlocked.keyId).toBe(begin.keyId);
});

test("turns on encryption for an existing private channel and DM", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  let dmBlocked = true;
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: {
      ...baseRoutes(),
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.searchParams.get("live") === "true") {
          return { status: 204, delay: 60000 };
        }
        if (url.pathname === "/api/shapes/channels") {
          return shapeResponse([
            insert("c-private", {
              id: "c-private",
              channel_name: "private-room",
              description: null,
              is_private: "t",
              is_dm: "f",
              encrypted: "f",
              membership_epoch: "1",
              deleted_at: null,
              archive_at: null,
            }),
            insert("dm-plain", {
              id: "dm-plain",
              channel_name: "dm:u1:u2",
              description: null,
              is_private: "t",
              is_dm: "t",
              encrypted: "f",
              membership_epoch: "2",
              deleted_at: null,
              archive_at: null,
            }),
          ]);
        }
        if (url.pathname === "/api/shapes/users") {
          return shapeResponse([
            insert("u1", {
              id: "u1",
              user_name: "alice",
              display_name: "Alice",
              avatar_url: null,
              is_bot: "f",
              is_guest: "f",
            }),
            insert("u2", {
              id: "u2",
              user_name: "bob",
              display_name: "Bob",
              avatar_url: null,
              is_bot: "f",
              is_guest: "f",
            }),
          ]);
        }
        if (url.pathname === "/api/shapes/channel_users") {
          return shapeResponse([
            insert("c-private:u1", { channel_id: "c-private", user_id: "u1" }),
            insert("dm-plain:u1", { channel_id: "dm-plain", user_id: "u1" }),
            insert("dm-plain:u2", { channel_id: "dm-plain", user_id: "u2" }),
          ]);
        }
        if (url.pathname === "/api/shapes/messages") {
          return shapeResponse([]);
        }
        return shapeResponse([]);
      },
      "POST https://zoo.test/api/channels/c-private/encrypt": {
        status: 200,
        body: {
          data: {
            id: "c-private",
            channel_name: "private-room",
            description: null,
            is_private: true,
            is_dm: false,
            encrypted: true,
            membership_epoch: "2",
          },
          txid: "60",
        },
      },
      "POST https://zoo.test/api/channels/dm-plain/encrypt": () => {
        if (dmBlocked) {
          return {
            status: 409,
            body: {
              error: "blocked",
              code: "E2EE_CONVERSION_BLOCKED",
              blockers: ["apps", "webhooks"],
            },
          };
        }
        return {
          status: 200,
          body: {
            data: {
              id: "dm-plain",
              channel_name: "edm:u1:u2",
              description: null,
              is_private: true,
              is_dm: true,
              encrypted: true,
              membership_epoch: "3",
            },
            txid: "61",
          },
        };
      },
    },
  });
  await app.waitFor("text:private-room");
  await app.press("text:private-room");
  await app.waitFor("id:channel-notes");
  await app.press("id:channel-notify");
  await app.waitFor("id:channel-encrypt");
  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Encrypt this channel?");
    return "Encrypt";
  });
  await app.press("id:channel-encrypt");
  await app.waitUntil(() =>
    app
      .requests()
      .some(
        (request) =>
          request.method === "POST" &&
          new URL(request.url).pathname === "/api/channels/c-private/encrypt",
      ),
  );
  await app.waitFor("text:Encryption turned on");
  await app.waitFor("id:channel-encrypt", { state: "gone" });
  await app.waitFor("id:channel-notes", { state: "gone" });
  await app.waitFor("text:Sending to encrypted channels is not supported yet.");

  await app.press("label:Back");
  await app.waitFor("text:Bob");
  await app.press("text:Bob");
  await app.waitFor("id:channel-notes");
  await app.press("id:channel-notify");
  await app.waitFor("id:channel-encrypt");
  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Encrypt this DM?");
    return "Encrypt";
  });
  await app.press("id:channel-encrypt");
  await app.waitFor("id:channel-encrypt-error");
  expect(
    app.shows(
      "An app (bot) is a member. Remove it from the channel first. The channel has incoming webhooks. Delete them first.",
    ),
  ).toBe(true);
  expect(app.shows("id:channel-notes")).toBe(true);

  dmBlocked = false;
  await app.press("id:channel-encrypt");
  await app.waitUntil(() =>
    app
      .requests()
      .filter(
        (request) =>
          request.method === "POST" &&
          new URL(request.url).pathname === "/api/channels/dm-plain/encrypt",
      ).length === 2,
  );
  await app.waitFor("id:channel-encrypt", { state: "gone" });
  await app.waitFor("id:channel-notes", { state: "gone" });
  await app.waitFor("text:Sending to encrypted channels is not supported yet.");
});

test("shows AuthZ steps and requires acknowledgement before starting revocation", async () => {
  const userId = "d6666666-6666-4666-8666-666666666666";
  const store = new E2eeStore(userId, null, null);
  const begin = JSON.parse(store.beginSetup()) as {
    recoveryKey: string;
    keyId: string;
  };
  JSON.parse(store.planResume(JSON.stringify({}), JSON.stringify({ versions: [] })));
  store.completeSetup(1);
  store.markRegistered();
  const keys = e2eeStorageKeys("https://zoo.test", userId);
  const auth = JSON.stringify({
    mode: "oidc",
    apiBaseUrl: "https://zoo.test",
    issuer: "https://account.zoo.test/api/auth",
    clientId: "zoo-client",
    resource: "https://zoo.test/api",
    scope: "openid profile offline_access",
    tokens: {
      access_token: "access-old",
      refresh_token: "refresh-old",
      expires_at: 4102444800,
      token_type: "Bearer",
    },
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: {
      "zoo.nsh.auth": auth,
      [keys.stateKey]: store.stateJson(),
      [keys.keyKey]: store.storageKey(),
    },
    network: {
      ...baseRoutes(),
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        if (new URL(request.url).pathname === "/api/shapes/channel_users") {
          return shapeResponse([
            insert("c1:u1", { channel_id: "c1", user_id: "u1" }),
            insert(`c1:${userId}`, { channel_id: "c1", user_id: userId }),
            insert("c3:u1", { channel_id: "c3", user_id: "u1" }),
          ]);
        }
        return channelShape(request);
      },
      "GET https://zoo.test/api/users/me": {
        body: { id: userId, user_name: "alice", display_name: "Alice" },
      },
      "POST https://zoo.test/api/e2ee/keys/upload": {
        status: 200,
        body: {
          data: {
            one_time_key_counts: { signed_curve25519: 50 },
            unused_fallback_key_types: ["signed_curve25519"],
          },
          txid: null,
        },
      },
      "POST https://zoo.test/api/e2ee/keys/query": {
        status: 200,
        body: {
          device_keys: {},
          master_keys: {},
          self_signing_keys: {},
          user_signing_keys: {},
          signatures: [],
          tofu_pins: {},
        },
      },
      "GET https://zoo.test/api/e2ee/devices": { status: 200, body: [] },
      "GET https://zoo.test/api/e2ee/secret_storage": {
        status: 200,
        body: {
          default_key_id: begin.keyId,
          keys: {},
          secrets: {},
          secrets_revision: 1,
          slots: [],
        },
      },
      "GET https://zoo.test/api/e2ee/key_backup/versions/current": {
        status: 404,
        body: { error: "not found" },
      },
    },
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("text:This device is unlocked");
  await app.waitFor("id:e2ee-authz-before");
  expect(app.shows("id:e2ee-authz-after")).toBe(false);
  expect(app.shows("text:Before you start, in AuthZ")).toBe(true);
  await app.type("id:e2ee-revocation-recovery-key", begin.recoveryKey);
  expect(app.enabled("id:e2ee-revocation-start")).toBe(false);
  await app.press("id:e2ee-revocation-authz-confirm");
  expect(app.enabled("id:e2ee-revocation-start")).toBe(true);
});
