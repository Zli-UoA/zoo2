import { expect, open, test } from "nsh/test";
import { E2eeStore, Zoo } from "zoo-native";
import { DEFAULTS } from "../src/auth";
import { e2eeStorageKeys } from "../src/e2ee";
import { encryptedAttachmentRoutes, encryptedAttachmentShapes, setupEncryptedAttachmentWorld } from "./encryptedAttachments";
import { type StubRequest, baseRoutes, channelShape, insert, shapeResponse } from "./harness";

test("offers encryption setup and keeps the recovery key on screen", async () => {
  const userA = "33333333-3333-4333-8333-333333333333";
  const channelId = "c3";
  let deviceRegistered = false;
  let setupPosts = 0;
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: userA,
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: {
      ...baseRoutes(),
      "GET https://zoo.test/api/users/me": {
        body: { id: userA, user_name: "alice", display_name: "Alice" },
      },
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.searchParams.get("live") === "true") {
          return { status: 204, delay: 60000 };
        }
        if (url.pathname === "/api/shapes/channels") {
          return shapeResponse([
            insert(channelId, {
              id: channelId,
              channel_name: "secret-room",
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
            insert(userA, {
              id: userA,
              user_name: "alice",
              display_name: "Alice",
              avatar_url: null,
              is_bot: "f",
              is_guest: "f",
            }),
          ]);
        }
        if (url.pathname === "/api/shapes/channel_users") {
          return shapeResponse([
            insert(`${channelId}:${userA}`, { channel_id: channelId, user_id: userA }),
          ]);
        }
        return shapeResponse([]);
      },
      "POST https://zoo.test/api/e2ee/devices": () => {
        deviceRegistered = true;
        return {
          status: 200,
          body: {
            data: {
              device_id: "device",
              one_time_key_counts: { signed_curve25519: 50 },
              unused_fallback_key_types: ["signed_curve25519"],
            },
            txid: "1",
          },
        };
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
      "GET https://zoo.test/api/e2ee/secret_storage": {
        status: 200,
        body: { default_key_id: null },
      },
      "POST https://zoo.test/api/e2ee/secret_storage/keys": () => {
        setupPosts += 1;
        return {
          status: 403,
          body: { error: "Re-authentication required", code: "E2EE_REAUTH_REQUIRED" },
        };
      },
      "GET https://zoo.test/api/e2ee/channels/c3/recipients": {
        status: 200,
        body: { data: { channel_id: channelId, membership_epoch: 1, user_ids: [userA] }, txid: null },
      },
    },
  });
  await app.waitFor("text:secret-room");
  await app.press("text:secret-room");
  await app.waitFor(
    "text:Encryption isn't set up yet. Set it up in Settings to send to encrypted channels.",
  );
  expect(app.count("id:composer")).toBe(0);
  expect(deviceRegistered).toBe(true);
  await app.press("id:open-encryption-settings");
  await app.waitFor("id:e2ee-setup");
  await app.press("id:e2ee-setup");
  await app.waitFor("id:e2ee-recovery-key");
  const keyTexts = app.texts("id:e2ee-recovery-key");
  expect(keyTexts.length).toBe(1);
  expect(keyTexts[0].split(" ").length).toBe(12);
  await app.press("id:e2ee-copy-recovery");
  await app.waitFor("text:Copied");
  await app.press("id:e2ee-confirm-recovery");
  await app.waitFor("text:Re-authenticate to save encryption keys.");
  expect(setupPosts).toBe(1);
  expect(app.shows("id:e2ee-recovery-key")).toBe(true);
});

test("deletes the encryption device and clears its local keys on sign out", async () => {
  const userId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const store = new E2eeStore(userId, null, null);
  JSON.parse(store.beginSetup());
  store.planResume(JSON.stringify({}), JSON.stringify({ versions: [] }));
  store.completeSetup(1);
  store.markRegistered();
  const state = store.stateJson();
  const storageKey = store.storageKey();
  const deviceId = store.deviceId();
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
      [keys.stateKey]: state,
      [keys.keyKey]: storageKey,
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
      "DELETE https://zoo.test/api/e2ee/devices/*": {
        status: 200,
        body: { data: {}, txid: "20" },
      },
    },
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("text:This device is unlocked");
  await app.press("text:Sign out");
  await app.waitFor("text:Sign in to Zoo");
  const deleteRequest = app
    .requests()
    .find(
      (request) =>
        request.method === "DELETE" && request.url.endsWith(`/api/e2ee/devices/${deviceId}`),
    );
  expect(deleteRequest).toBeDefined();
  const saved = app.storage();
  expect(saved[keys.stateKey]).toBeUndefined();
  expect(saved[keys.keyKey]).toBeUndefined();
  expect(saved["zoo.nsh.auth"]).toBeUndefined();
});

test("signs out when the token is refreshed during encrypted device deletion", async () => {
  const userId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const store = new E2eeStore(userId, null, null);
  JSON.parse(store.beginSetup());
  store.planResume(JSON.stringify({}), JSON.stringify({ versions: [] }));
  store.completeSetup(1);
  store.markRegistered();
  const state = store.stateJson();
  const storageKey = store.storageKey();
  const keys = e2eeStorageKeys("https://zoo.test", userId);
  const now = 1_800_000_000_000;
  const auth = JSON.stringify({
    mode: "oidc",
    apiBaseUrl: "https://zoo.test",
    issuer: DEFAULTS.issuer,
    clientId: DEFAULTS.clientId,
    resource: DEFAULTS.resource,
    scope: DEFAULTS.scope,
    userId,
    tokens: {
      access_token: "old-access",
      refresh_token: "refresh-1",
      expires_at: Math.floor(now / 1000) + 63,
      token_type: "Bearer",
    },
  });
  let refreshCalls = 0;
  let deleteAuthorization = "";
  const app = await open("../App.tsx", {
    locale: "en-US",
    clock: { time: now },
    storage: {
      "zoo.nsh.auth": auth,
      [keys.stateKey]: state,
      [keys.keyKey]: storageKey,
    },
    network: {
      ...baseRoutes(),
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/shapes/channel_users") {
          return shapeResponse([
            insert(`c1:${userId}`, { channel_id: "c1", user_id: userId }),
          ]);
        }
        return channelShape(request);
      },
      "GET https://account.zli.works/api/auth/.well-known/openid-configuration": {
        body: {
          issuer: DEFAULTS.issuer,
          token_endpoint: "https://account.zli.works/api/auth/token",
        },
      },
      "POST https://account.zli.works/api/auth/token": (request: StubRequest) => {
        refreshCalls += 1;
        const form = new URLSearchParams(request.body ?? "");
        expect(form.get("grant_type")).toBe("refresh_token");
        expect(form.get("refresh_token")).toBe("refresh-1");
        return {
          body: {
            access_token: "new-access",
            refresh_token: "refresh-2",
            expires_in: 3600,
            token_type: "Bearer",
          },
        };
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
      "DELETE https://zoo.test/api/e2ee/devices/*": (request: StubRequest) => {
        deleteAuthorization = request.headers["authorization"] ?? "";
        return { status: 200, body: { data: {}, txid: "20" } };
      },
    },
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("text:This device is unlocked");
  expect(refreshCalls).toBe(0);
  await app.clock!.fastForward(4000);
  await app.press("text:Sign out");
  await app.waitFor("text:Sign in to Zoo");
  expect(refreshCalls).toBe(1);
  expect(deleteAuthorization).toBe("Bearer new-access");
  const saved = app.storage();
  expect(saved["zoo.nsh.auth"]).toBeUndefined();
  expect(saved[keys.stateKey]).toBeUndefined();
  expect(saved[keys.keyKey]).toBeUndefined();
});

test("uses a single-pane layout on a phone and a split layout on desktop", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const app = await open("../App.tsx", {
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes(),
    width: 390,
    height: 844,
    locale: "ja",
  });
  await app.waitFor("text:general");
  expect(app.shows("text:Sign in to Zoo")).toBe(false);
  expect(app.shows("text:Choose a channel to read messages.")).toBe(false);
  await app.press("text:general");
  await app.waitFor("text:hello from shape");
  expect(app.shows("text:random")).toBe(false);
  await app.press("label:戻る");
  await app.waitFor("id:sidebar-browse");
  expect(app.shows("text:random")).toBe(false);

  await app.setViewport(1080, 760);
  await app.waitFor("text:general");
  expect(app.shows("text:チャンネルを選ぶとメッセージが表示されます。")).toBe(true);
});

test("decrypts and opens encrypted attachments without caching plaintext", async () => {
  const world = setupEncryptedAttachmentWorld();
  const utf8 = new TextEncoder();
  const encryptAscii = (plaintext: Uint8Array) => {
    for (let attempt = 0; attempt < 2000; attempt += 1) {
      const candidate = world.b.encryptAttachment(plaintext);
      let ascii = true;
      for (const byte of candidate.ciphertext) {
        if (byte >= 128) {
          ascii = false;
          break;
        }
      }
      if (ascii) return candidate;
    }
    return null;
  };
  const plaintext = utf8.encode("hello");
  const encryptedAttachment = encryptAscii(plaintext);
  expect(encryptedAttachment).not.toBeNull();
  const file = JSON.parse(encryptedAttachment!.file) as Record<string, unknown>;
  const imagePlaintext = new Uint8Array([120]);
  const imageEncrypted = encryptAscii(imagePlaintext);
  expect(imageEncrypted).not.toBeNull();
  const imageFile = JSON.parse(imageEncrypted!.file) as Record<string, unknown>;
  const goodId = "0b0d5c5e-6f2a-4c1e-9d7a-2f3b4c5d6e7f";
  const blockedId = "1c0d5c5e-6f2a-4c1e-9d7a-2f3b4c5d6e80";
  const badId = "2c0d5c5e-6f2a-4c1e-9d7a-2f3b4c5d6e81";
  const sizeBadId = "3c0d5c5e-6f2a-4c1e-9d7a-2f3b4c5d6e84";
  const imageId = "4c0d5c5e-6f2a-4c1e-9d7a-2f3b4c5d6e85";
  const info = (
    attachmentId: string,
    name: string,
    mimetype: string,
  ): Record<string, unknown> => ({
    attachment_id: attachmentId,
    name,
    mimetype,
    size: plaintext.byteLength,
    file,
  });
  const goodInfo = info(goodId, "note.txt", "text/plain");
  const blockedInfo = info(blockedId, "malware.exe", "application/octet-stream");
  const badInfo = info(badId, "bad.txt", "text/plain");
  const sizeBadInfo = {
    ...info(sizeBadId, "short.txt", "text/plain"),
    size: plaintext.byteLength + 1,
  };
  const imageInfo = {
    attachment_id: imageId,
    name: "photo.png",
    mimetype: "image/png",
    size: imagePlaintext.byteLength,
    width: 10,
    height: 10,
    file: imageFile,
  };
  const encryptFromB = (
    messageId: string,
    body: string,
    attachments: Record<string, unknown>[],
  ) => {
    return JSON.parse(
      world.b.megolmEncrypt(
        world.channelId,
        JSON.stringify({
          message_id: messageId,
          parent_id: null,
          revision: 0,
          body,
          kind: "message",
          mentions: { user_ids: [], channel: false, here: false },
          attachments,
        }),
      ),
    ) as { ciphertext: Record<string, unknown>; epoch: number };
  };
  const mText = encryptFromB("m-att-text", "here is a file", [goodInfo]);
  const mBlocked = encryptFromB("m-att-blocked", "danger", [blockedInfo]);
  const mBad = encryptFromB("m-att-bad", "tampered", [badInfo]);
  const mSizeBad = encryptFromB("m-att-size", "size mismatch", [sizeBadInfo]);
  const mImage = encryptFromB("m-att-image", "photo", [imageInfo]);
  const row = (
    id: string,
    encrypted: { ciphertext: Record<string, unknown>; epoch: number },
    createdAt: string,
    serverAttachments: Record<string, unknown>[],
  ) => ({
    id,
    user_id: world.userB,
    channel_id: world.channelId,
    content: "",
    created_at: createdAt,
    updated_at: null,
    deleted_at: null,
    parent_id: null,
    message_kind: "message",
    epoch: String(encrypted.epoch),
    revision: 0,
    ciphertext: encrypted.ciphertext,
    display_data: {
      author: {
        id: world.userB,
        user_name: "bob",
        display_name: "Bob",
        avatar_url: null,
      },
      attachments: serverAttachments,
    },
  });
  const serverAttachment = (id: string, sensitive: boolean) => ({
    id,
    file_name: "encrypted.bin",
    content_type: "application/octet-stream",
    is_sensitive: sensitive,
  });
  const rows = [
    row("m-att-text", mText, "2026-12-30 01:05:00.000", [
      serverAttachment(goodId, true),
    ]),
    row("m-att-blocked", mBlocked, "2026-12-30 01:04:00.000", [
      serverAttachment(blockedId, false),
    ]),
    row("m-att-bad", mBad, "2026-12-30 01:03:00.000", [
      serverAttachment(badId, false),
    ]),
    row("m-att-size", mSizeBad, "2026-12-30 01:02:00.000", [
      serverAttachment(sizeBadId, false),
    ]),
    row("m-att-image", mImage, "2026-12-30 01:06:00.000", [
      serverAttachment(imageId, true),
    ]),
  ];
  const ciphertextBody = String.fromCharCode(...encryptedAttachment!.ciphertext);
  const imageCiphertextBody = String.fromCharCode(...imageEncrypted!.ciphertext);
  const storageKeys = e2eeStorageKeys("https://zoo.test", world.userA);
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: world.userA,
  });
  const network = {
    ...encryptedAttachmentRoutes(world, encryptedAttachmentShapes(world, rows)),
    "GET https://zoo.test/api/attachments/*/url": (request: StubRequest) => {
      const path = new URL(request.url).pathname;
      if (path.endsWith(`/${goodId}/url`)) {
        return { status: 200, body: { data: { download_url: "https://files.test/good" } } };
      }
      if (path.endsWith(`/${blockedId}/url`)) {
        return { status: 200, body: { data: { download_url: "https://files.test/blocked" } } };
      }
      if (path.endsWith(`/${badId}/url`)) {
        return { status: 200, body: { data: { download_url: "https://files.test/bad" } } };
      }
      if (path.endsWith(`/${sizeBadId}/url`)) {
        return { status: 200, body: { data: { download_url: "https://files.test/size-bad" } } };
      }
      if (path.endsWith(`/${imageId}/url`)) {
        return { status: 200, body: { data: { download_url: "https://files.test/image" } } };
      }
      return { status: 404, body: { error: "unknown attachment" } };
    },
    "GET https://files.test/good": { status: 200, body: ciphertextBody },
    "GET https://files.test/bad": { status: 200, body: "no!" },
    "GET https://files.test/size-bad": { status: 200, body: ciphertextBody },
    "GET https://files.test/image": { status: 200, body: imageCiphertextBody },
  };
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: {
      "zoo.nsh.auth": auth,
      [storageKeys.stateKey]: world.a.stateJson(),
      [storageKeys.keyKey]: world.a.storageKey(),
    },
    network,
  });

  await app.waitFor("text:secret-room");
  await app.press("text:secret-room");
  await app.waitFor("text:here is a file");
  await app.waitFor("id:encrypted-sensitive-cover-" + imageId);
  expect(
    app.requests().some((request) => request.url === "https://files.test/image"),
  ).toBe(false);
  await app.press("id:encrypted-sensitive-cover-" + imageId);
  await app.waitUntil(() =>
    app.requests().some((request) => request.url === "https://files.test/image"),
  );
  await app.waitUntil(
    () =>
      app.shows("id:encrypted-attachment-image-" + imageId) ||
      app.shows("id:encrypted-attachment-file-" + imageId),
  );
  await app.waitFor("id:encrypted-sensitive-cover-" + goodId);
  expect(app.shows("text:Sensitive attachment")).toBe(true);
  expect(app.requests().some((request) => request.url.includes(goodId))).toBe(false);
  await app.press("id:encrypted-sensitive-cover-" + goodId);
  await app.waitFor("id:encrypted-attachment-file-" + goodId);
  await app.waitFor("text:note.txt");
  expect(app.requests().some((request) => request.url.includes(goodId))).toBe(false);
  await app.press("id:encrypted-attachment-file-" + goodId);
  await app.waitFor("text:hello");
  expect(
    app.requests().some(
      (request) => request.method === "GET" && request.url === "https://files.test/good",
    ),
  ).toBe(true);
  expect(
    app.requests().some((request) => request.url.includes(`${goodId}/url`)),
  ).toBe(true);
  await app.press("text:Close");
  await app.waitFor("text:hello", { state: "gone" });

  await app.waitFor("id:encrypted-attachment-file-" + blockedId);
  expect(app.shows("text:malware.exe")).toBe(true);
  expect(app.shows("text:For safety, this kind of file can't be opened.")).toBe(true);
  expect(app.requests().some((request) => request.url.includes(blockedId))).toBe(false);

  await app.press("id:encrypted-attachment-file-" + badId);
  await app.waitFor("text:Couldn't decrypt this attachment.");
  await app.waitFor("id:encrypted-attachment-viewer-retry");
  expect(
    app.requests().filter(
      (request) => request.method === "GET" && request.url === "https://files.test/bad",
    ).length,
  ).toBe(1);
  await app.press("text:Close");
  await app.waitFor("text:Couldn't decrypt this attachment.", { state: "gone" });
  await app.press("id:encrypted-attachment-file-" + badId);
  await app.waitFor("text:Couldn't decrypt this attachment.");
  expect(
    app.requests().filter(
      (request) => request.method === "GET" && request.url === "https://files.test/bad",
    ).length,
  ).toBe(1);
  await app.press("text:Close");

  await app.waitFor("id:encrypted-attachment-file-" + sizeBadId);
  await app.press("id:encrypted-attachment-file-" + sizeBadId);
  await app.waitFor("text:Couldn't decrypt this attachment.");
  expect(
    app.requests().some(
      (request) =>
        request.method === "GET" && request.url === "https://files.test/size-bad",
    ),
  ).toBe(true);
  expect(app.shows("text:hello")).toBe(false);
  const stored = JSON.stringify(app.storage());
  expect(stored).not.toContain("hello");
  expect(stored).not.toContain("note.txt");
});

test("sends an encrypted attachment and keeps it when editing the message", async () => {
  const world = setupEncryptedAttachmentWorld();
  const utf8 = new TextEncoder();
  const ownPlaintext = utf8.encode("own file");
  const ownEncryptedAttachment = world.a.encryptAttachment(ownPlaintext);
  const ownFile = JSON.parse(ownEncryptedAttachment.file) as Record<string, unknown>;
  const ownAttachmentId = "3c0d5c5e-6f2a-4c1e-9d7a-2f3b4c5d6e82";
  const ownInfo = {
    attachment_id: ownAttachmentId,
    name: "own.txt",
    mimetype: "text/plain",
    size: ownPlaintext.byteLength,
    file: ownFile,
  };
  const ownEncrypted = JSON.parse(
    world.a.megolmEncrypt(
      world.channelId,
      JSON.stringify({
        message_id: "m-own-att",
        parent_id: null,
        revision: 0,
        body: "original attachment message",
        kind: "message",
        mentions: { user_ids: [], channel: false, here: false },
        attachments: [ownInfo],
      }),
    ),
  ) as { ciphertext: Record<string, unknown>; epoch: number };
  const stateA = world.a.stateJson();
  const keyA = world.a.storageKey();
  const storageKeys = e2eeStorageKeys("https://zoo.test", world.userA);
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: world.userA,
  });
  const ownRow = {
    id: "m-own-att",
    user_id: world.userA,
    channel_id: world.channelId,
    content: "",
    created_at: "2026-12-30 01:03:00.000",
    updated_at: null,
    deleted_at: null,
    parent_id: null,
    message_kind: "message",
    epoch: String(ownEncrypted.epoch),
    revision: 0,
    ciphertext: ownEncrypted.ciphertext,
    display_data: {
      author: {
        id: world.userA,
        user_name: "alice",
        display_name: "Alice",
        avatar_url: null,
      },
      attachments: [
        {
          id: ownAttachmentId,
          file_name: "encrypted.bin",
          content_type: "application/octet-stream",
          is_sensitive: false,
        },
      ],
    },
  };
  const sentAttachmentId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const uploadUrl = "https://upload.test/encrypted";
  const network = {
    ...encryptedAttachmentRoutes(
      world,
      encryptedAttachmentShapes(world, [ownRow]),
    ),
    "POST https://zoo.test/api/attachments/presign": (request: StubRequest) => {
      const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
      return {
        status: 200,
        body: {
          data: {
            attachment_id: sentAttachmentId,
            upload_url: uploadUrl,
            storage_key: `attachments/${String(body.channel_id)}/encrypted.bin`,
          },
          txid: null,
        },
      };
    },
    [`PUT ${uploadUrl}`]: { status: 200, body: "" },
  };
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: {
      "zoo.nsh.auth": auth,
      [storageKeys.stateKey]: stateA,
      [storageKeys.keyKey]: keyA,
    },
    network,
  });

  await app.waitFor("text:secret-room");
  await app.press("text:secret-room");
  await app.waitFor("text:original attachment message");
  await app.waitFor("text:own.txt");
  expect(app.shows("text:encrypted.bin")).toBe(false);

  await app.press("id:message-m-own-att >> text:Edit");
  await app.waitFor("text:Editing message");
  await app.clear("id:composer");
  await app.type("id:composer", "edited attachment caption");
  await app.press("text:Save");
  await app.waitFor("text:edited attachment caption");
  const patchRequest = app
    .requests()
    .find(
      (request) =>
        request.method === "PATCH" &&
        request.url.endsWith("/api/messages/m-own-att"),
    );
  expect(patchRequest).toBeDefined();
  const patchBody = JSON.parse(patchRequest!.body ?? "{}") as Record<string, unknown>;
  expect(patchBody.content).toBe("");
  expect(patchBody.revision).toBe(1);
  expect(patchBody.attachment_ids).toBeUndefined();
  expect(JSON.stringify(patchBody.ciphertext)).not.toContain("edited attachment caption");
  const savedAfterEdit = app.storage();
  const verifier = new E2eeStore(
    world.userA,
    savedAfterEdit[storageKeys.stateKey],
    savedAfterEdit[storageKeys.keyKey],
  );
  const decryptedEdit = JSON.parse(
    verifier.decryptMessage(
      JSON.stringify({
        channel_id: world.channelId,
        message_id: "m-own-att",
        parent_id: null,
        user_id: world.userA,
        message_kind: "message",
        epoch: patchBody.epoch,
        revision: patchBody.revision,
        ciphertext: patchBody.ciphertext,
      }),
    ),
  ) as Record<string, unknown>;
  expect(decryptedEdit.status).toBe("decrypted");
  expect(decryptedEdit.body).toBe("edited attachment caption");
  expect(decryptedEdit.attachments).toEqual([ownInfo]);

  app.onPick(() => [
    { name: "evil.exe", type: "application/octet-stream", data: utf8.encode("MZ") },
  ]);
  await app.press("label:Attach files");
  await app.waitFor("text:This kind of file can't be attached.");
  expect(
    app.requests().some((request) => request.url.endsWith("/api/attachments/presign")),
  ).toBe(false);
  const payload = utf8.encode("secret payload");
  app.onPick(() => [{ name: "secret.txt", type: "text/plain", data: payload }]);
  await app.press("label:Attach files");
  await app.waitFor("text:secret.txt");
  const presign = app
    .requests()
    .find((request) => request.url.endsWith("/api/attachments/presign"));
  expect(presign).toBeDefined();
  const presignBody = JSON.parse(presign!.body ?? "{}") as Record<string, unknown>;
  expect(presignBody.channel_id).toBe(world.channelId);
  expect(presignBody.file_name).toBe("encrypted.bin");
  expect(presignBody.content_type).toBe("application/octet-stream");
  expect(presignBody.file_size).toBe(payload.byteLength);
  const upload = app
    .requests()
    .find((request) => request.method === "PUT" && request.url === uploadUrl);
  expect(upload).toBeDefined();
  expect(upload!.headers["content-type"]).toBe("application/octet-stream");
  expect(upload!.body ?? "").not.toContain("secret payload");
  expect(upload!.body ?? "").not.toContain("secret.txt");

  await app.type("id:composer", "see attached");
  await app.press("text:Send");
  await app.waitUntil(() =>
    app.requests().some(
      (request) =>
        request.method === "POST" && request.url.endsWith("/api/messages"),
    ),
  );
  const post = app
    .requests()
    .find(
      (request) =>
        request.method === "POST" && request.url.endsWith("/api/messages"),
    );
  const sentBody = JSON.parse(post!.body ?? "{}") as Record<string, unknown>;
  expect(sentBody.channel_id).toBe(world.channelId);
  expect(sentBody.content).toBe("");
  expect(sentBody.attachment_ids).toEqual([sentAttachmentId]);
  expect(sentBody.sensitive).toBeUndefined();
  expect(sentBody.sensitive_attachment_ids).toBeUndefined();
  expect(sentBody.epoch).toBe(1);
  expect(sentBody.revision).toBe(0);
  expect(JSON.stringify(sentBody.ciphertext)).not.toContain("secret payload");
  expect(JSON.stringify(sentBody.ciphertext)).not.toContain("secret.txt");

  await app.waitUntil(() =>
    app.requests().some(
      (request) =>
        request.method === "POST" && request.url.endsWith("/api/e2ee/to_device"),
    ),
  );
  const toDevicePost = app
    .requests()
    .find(
      (request) =>
        request.method === "POST" && request.url.endsWith("/api/e2ee/to_device"),
    );
  const toDeviceBody = JSON.parse(toDevicePost!.body ?? "{}") as {
    messages?: Record<string, Record<string, unknown>>;
  };
  const deliveredToB =
    toDeviceBody.messages?.[world.userB]?.[world.infoB.deviceId];
  expect(deliveredToB).toBeDefined();
  world.b.processToDevice(
    JSON.stringify([
      {
        id: "td-att-send",
        sender_user_id: world.userA,
        type: "m.room.encrypted",
        content: deliveredToB,
      },
    ]),
    JSON.stringify({
      ...world.baseKeys,
      user_signing_keys: { [world.userB]: world.infoB.cross.user_signing_key },
    }),
  );
  const decryptedByB = JSON.parse(
    world.b.decryptMessage(
      JSON.stringify({
        channel_id: world.channelId,
        message_id: sentBody.id,
        parent_id: null,
        user_id: world.userA,
        message_kind: "message",
        epoch: sentBody.epoch,
        revision: 0,
        ciphertext: sentBody.ciphertext,
      }),
    ),
  ) as Record<string, unknown>;
  expect(decryptedByB.status).toBe("decrypted");
  expect(decryptedByB.body).toBe("see attached");
  const attachments = decryptedByB.attachments as Record<string, unknown>[];
  expect(attachments.length).toBe(1);
  expect(attachments[0].attachment_id).toBe(sentAttachmentId);
  expect(attachments[0].name).toBe("secret.txt");
  expect(attachments[0].mimetype).toBe("text/plain");
  expect(attachments[0].size).toBe(payload.byteLength);
  expect(attachments[0].width).toBeUndefined();
  const sentFile = attachments[0].file as Record<string, unknown>;
  expect(sentFile.v).toBe("v2");
  const sentKey = sentFile.key as Record<string, unknown>;
  expect(sentKey.kty).toBe("oct");
  expect(sentKey.alg).toBe("A256CTR");
  expect(sentKey.ext).toBe(true);
  expect(sentKey.key_ops).toEqual(["encrypt", "decrypt"]);
  expect(typeof sentKey.k).toBe("string");
  const sentHashes = sentFile.hashes as Record<string, unknown>;
  expect(typeof sentHashes.sha256).toBe("string");

  const stored = JSON.stringify(app.storage());
  expect(stored).not.toContain("secret payload");
  expect(stored).not.toContain("secret.txt");
});

test("does not restore an encrypted message draft into the next account after switching", async () => {
  const world = setupEncryptedAttachmentWorld();
  world.b.markRegistered();
  const stateA = world.a.stateJson();
  const keyA = world.a.storageKey();
  const keysA = e2eeStorageKeys("https://zoo.test", world.userA);
  const stateB = world.b.stateJson();
  const keyB = world.b.storageKey();
  const keysB = e2eeStorageKeys("https://zoo.test", world.userB);
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: world.userA,
  });
  let postStarted = false;
  let releasePost: (() => void) | null = null;
  const postGate = new Promise<void>((resolve) => {
    releasePost = resolve;
  });
  const base = encryptedAttachmentRoutes(
    world,
    encryptedAttachmentShapes(world, []),
  );
  delete base["POST https://zoo.test/api/messages*"];
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: {
      "zoo.nsh.auth": auth,
      [keysA.stateKey]: stateA,
      [keysA.keyKey]: keyA,
      [keysB.stateKey]: stateB,
      [keysB.keyKey]: keyB,
    },
    network: {
      ...base,
      "GET https://zoo.test/api/users/me": (request: StubRequest) => {
        if (request.headers["x-dev-user"] === world.userB) {
          return { body: { id: world.userB, user_name: "bob", display_name: "Bob" } };
        }
        return { body: { id: world.userA, user_name: "alice", display_name: "Alice" } };
      },
      "DELETE https://zoo.test/api/e2ee/devices/*": {
        status: 200,
        body: { data: {}, txid: "20" },
      },
      "POST https://zoo.test/api/messages": () => {
        postStarted = true;
        return postGate.then(() => ({
          status: 200,
          body: { data: {}, txid: "42" },
        }));
      },
    },
  });
  await app.waitFor("text:secret-room");
  await app.press("text:secret-room");
  await app.waitFor("id:composer");
  await app.type("id:composer", "secret from alice");
  await app.press("text:Send");
  await app.waitUntil(() => postStarted);
  await app.press("text:Settings");
  await app.waitFor("text:Sign out");
  await app.press("text:Sign out");
  await app.waitFor("text:Sign in to Zoo");
  await app.press("text:Dev server");
  await app.clear("id:dev-server-url");
  await app.type("id:dev-server-url", "https://zoo.test");
  await app.clear("id:dev-user-id");
  await app.type("id:dev-user-id", world.userB);
  await app.press("text:Sign in");
  await app.waitFor("text:secret-room");
  await app.press("text:secret-room");
  await app.waitFor("id:composer");
  releasePost!();
  await app.wait(150);
  expect(app.value("id:composer")).toBe("");
  expect(JSON.stringify(app.storage())).not.toContain("secret from alice");
});
