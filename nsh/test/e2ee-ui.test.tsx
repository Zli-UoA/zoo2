import { expect, open, test } from "nsh/test";
import { E2eeStore } from "zoo-native";
import { e2eeStorageKeys } from "../src/e2ee";
import { type StubRequest, baseRoutes, insert, shapeResponse } from "./harness";

test("decrypts and sends end-to-end encrypted messages through the UI", async () => {
  const userA = "11111111-1111-4111-8111-111111111111";
  const userB = "22222222-2222-4222-8222-222222222222";
  const channelId = "c3";
  const setupStore = (store: E2eeStore) => {
    JSON.parse(store.beginSetup());
    const plan = JSON.parse(
      store.planResume(JSON.stringify({}), JSON.stringify({ versions: [] })),
    ) as Record<string, unknown>;
    store.completeSetup(1);
    const registration = JSON.parse(store.registrationRequest()) as Record<string, unknown>;
    const device = JSON.parse(store.deviceKeys()) as Record<string, unknown>;
    return {
      device,
      cross: plan.crossSigning as Record<string, unknown>,
      signature: plan.deviceSignature as Record<string, unknown>,
      backupVersion: plan.backupVersion as Record<string, unknown>,
      registration,
      deviceId: store.deviceId(),
    };
  };
  const a = new E2eeStore(userA, null, null);
  const b = new E2eeStore(userB, null, null);
  const infoA = setupStore(a);
  const infoB = setupStore(b);
  a.markRegistered();

  const keySignature = (userId: string, signature: Record<string, unknown>) => ({
    signer_user_id: userId,
    signer_key_id: signature.signer_key_id,
    target_user_id: signature.target_user_id,
    target_key_id: signature.target_key_id,
    signature: signature.signature,
  });
  const baseKeys = {
    device_keys: {
      [userA]: { [infoA.deviceId]: infoA.device },
      [userB]: { [infoB.deviceId]: infoB.device },
    },
    master_keys: {
      [userA]: infoA.cross.master_key,
      [userB]: infoB.cross.master_key,
    },
    self_signing_keys: {
      [userA]: infoA.cross.self_signing_key,
      [userB]: infoB.cross.self_signing_key,
    },
    signatures: [keySignature(userA, infoA.signature), keySignature(userB, infoB.signature)],
    tofu_pins: {},
  };
  const recipientsFor = (caller: string) => ({
    channel_id: channelId,
    membership_epoch: 1,
    user_ids: [userA, userB],
    ...baseKeys,
    user_signing_keys:
      caller === userA
        ? { [userA]: infoA.cross.user_signing_key }
        : { [userB]: infoB.cross.user_signing_key },
  });

  let evaluated = JSON.parse(
    b.megolmEvaluate(channelId, JSON.stringify([recipientsFor(userB)])),
  ) as Record<string, unknown>;
  b.megolmSettlePins(JSON.stringify(evaluated.newPins), "[]");
  evaluated = JSON.parse(
    b.megolmEvaluate(channelId, JSON.stringify([recipientsFor(userB)])),
  ) as Record<string, unknown>;
  expect(evaluated.deviceCount).toBe(1);
  const start = JSON.parse(b.megolmStart(channelId, Date.now())) as Record<string, unknown>;
  expect(start.pending).toBe(1);
  const aOneTimeKeys = infoA.registration.one_time_keys as Record<string, unknown>;
  const aKeyId = Object.keys(aOneTimeKeys)[0];
  const claimedForA = {
    [userA]: { [infoA.deviceId]: { [aKeyId]: aOneTimeKeys[aKeyId] } },
  };
  const share = JSON.parse(
    b.megolmShare(channelId, JSON.stringify(claimedForA)),
  ) as Record<string, unknown>;
  const messagesToA = share.messages as Record<string, Record<string, unknown>>;
  const toADeviceContent = messagesToA[userA][infoA.deviceId];
  expect(toADeviceContent).toBeDefined();
  b.megolmMarkShared(
    channelId,
    JSON.stringify([{ user_id: userA, device_id: infoA.deviceId }]),
  );
  const encryptedFromB = JSON.parse(
    b.megolmEncrypt(
      channelId,
      JSON.stringify({
        message_id: "m-enc",
        parent_id: null,
        revision: 0,
        body: "Welcome to encrypted",
        kind: "message",
        mentions: { user_ids: [], channel: false, here: false },
      }),
    ),
  ) as { ciphertext: Record<string, unknown>; epoch: number };

  const evaluatedA = JSON.parse(
    a.megolmEvaluate(channelId, JSON.stringify([recipientsFor(userA)])),
  ) as Record<string, unknown>;
  a.megolmSettlePins(JSON.stringify(evaluatedA.newPins), "[]");
  a.megolmStart(channelId, Date.now());
  const encryptedOwn = JSON.parse(
    a.megolmEncrypt(
      channelId,
      JSON.stringify({
        message_id: "m-own",
        parent_id: null,
        revision: 0,
        body: "original secret",
        kind: "message",
        mentions: { user_ids: [], channel: false, here: false },
      }),
    ),
  ) as { ciphertext: Record<string, unknown>; epoch: number };
  const stateA = a.stateJson();
  const keyA = a.storageKey();

  const shapes = (request: StubRequest) => {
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
        insert(userB, {
          id: userB,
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
        insert(`${channelId}:${userA}`, { channel_id: channelId, user_id: userA }),
        insert(`${channelId}:${userB}`, { channel_id: channelId, user_id: userB }),
      ]);
    }
    if (url.pathname === "/api/shapes/messages") {
      if (url.searchParams.get("channel_id") === channelId) {
        return shapeResponse([
          insert("m-enc", {
            id: "m-enc",
            user_id: userB,
            channel_id: channelId,
            content: "",
            created_at: "2026-12-30 01:02:03.000",
            updated_at: null,
            deleted_at: null,
            parent_id: null,
            message_kind: "message",
            epoch: String(encryptedFromB.epoch),
            revision: 0,
            ciphertext: encryptedFromB.ciphertext,
            display_data: {
              author: {
                id: userB,
                user_name: "bob",
                display_name: "Bob",
                avatar_url: null,
              },
            },
          }),
          insert("m-own", {
            id: "m-own",
            user_id: userA,
            channel_id: channelId,
            content: "",
            created_at: "2026-12-30 01:03:00.000",
            updated_at: null,
            deleted_at: null,
            parent_id: null,
            message_kind: "message",
            epoch: String(encryptedOwn.epoch),
            revision: 0,
            ciphertext: encryptedOwn.ciphertext,
            display_data: {
              author: {
                id: userA,
                user_name: "alice",
                display_name: "Alice",
                avatar_url: null,
              },
            },
          }),
        ]);
      }
      return shapeResponse([]);
    }
    if (url.pathname === "/api/shapes/e2ee_to_device") {
      return shapeResponse([
        insert("101", {
          id: "101",
          sender_user_id: userB,
          sender_device_id: infoB.deviceId,
          type: "m.room.encrypted",
          content: toADeviceContent,
        }),
      ]);
    }
    if (
      url.pathname === "/api/shapes/notifications" ||
      url.pathname === "/api/shapes/user_pinned_channels" ||
      url.pathname === "/api/shapes/channel_notification_settings"
    ) {
      return shapeResponse([]);
    }
    return { status: 404, body: { error: "unknown shape" } };
  };

  const bOneTimeKeys = infoB.registration.one_time_keys as Record<string, unknown>;
  const bKeyId = Object.keys(bOneTimeKeys)[0];
  const bDeviceKeys = JSON.parse(b.deviceKeys()) as {
    keys: Record<string, string>;
  };
  const backupVersion = {
    version: "1",
    algorithm: "zoo.megolm_backup.v1.curve25519-aes-sha2",
    auth_data: infoA.backupVersion.auth_data,
    count: 0,
    upload_key: bDeviceKeys.keys[`curve25519:${infoB.deviceId}`],
  };
  const appKeysQuery = {
    ...baseKeys,
    user_signing_keys: { [userA]: infoA.cross.user_signing_key },
  };
  const storageKeys = e2eeStorageKeys("https://zoo.test", userA);
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: userA,
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: {
      "zoo.nsh.auth": auth,
      [storageKeys.stateKey]: stateA,
      [storageKeys.keyKey]: keyA,
    },
    network: {
      ...baseRoutes(),
      "GET https://zoo.test/api/users/me": {
        body: { id: userA, user_name: "alice", display_name: "Alice" },
      },
      "GET https://zoo.test/api/shapes/*": shapes,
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
        body: appKeysQuery,
      },
      "GET https://zoo.test/api/e2ee/channels/c3/recipients": {
        status: 200,
        body: { data: recipientsFor(userA), txid: null },
      },
      "POST https://zoo.test/api/e2ee/tofu_pins": {
        status: 200,
        body: { data: { pins: [] }, txid: null },
      },
      "POST https://zoo.test/api/e2ee/keys/claim": {
        status: 200,
        body: {
          data: {
            one_time_keys: {
              [userB]: {
                [infoB.deviceId]: { [bKeyId]: bOneTimeKeys[bKeyId] },
              },
            },
          },
          txid: null,
        },
      },
      "POST https://zoo.test/api/e2ee/to_device": {
        status: 200,
        body: { data: { undelivered: [] }, txid: "10" },
      },
      "POST https://zoo.test/api/e2ee/to_device/ack": {
        status: 200,
        body: { data: { deleted: 1 }, txid: "11" },
      },
      "GET https://zoo.test/api/e2ee/key_backup/versions/current": {
        status: 200,
        body: backupVersion,
      },
      "GET https://zoo.test/api/e2ee/key_backup/keys*": {
        status: 200,
        body: { sessions: [], next: null },
      },
      "POST https://zoo.test/api/e2ee/key_backup/keys*": {
        status: 200,
        body: { data: { count: 1 }, txid: "12" },
      },
    },
  });

  await app.waitFor("text:secret-room");
  expect(app.shows("text:Encrypted message")).toBe(true);
  await app.press("text:secret-room");
  await app.waitFor("text:Welcome to encrypted");
  await app.waitFor("text:original secret");
  expect(app.shows("text:Unverified sender")).toBe(false);

  await app.press("text:Settings");
  await app.waitFor("text:This device is unlocked");
  await app.press("text:Close");
  await app.waitFor("text:This device is unlocked", { state: "gone" });

  await app.type("id:composer", "hi @bob");
  await app.press("text:Send");
  await app.waitUntil(() => app.value("id:composer") === "");
  expect(app.shows("text:hi @bob")).toBe(true);

  const messagePost = app
    .requests()
    .find((request) => request.method === "POST" && request.url.endsWith("/api/messages"));
  expect(messagePost).toBeDefined();
  const sentBody = JSON.parse(messagePost!.body ?? "{}") as Record<string, unknown>;
  expect(sentBody.channel_id).toBe(channelId);
  expect(sentBody.content).toBe("");
  expect(sentBody.kind).toBe("message");
  expect(sentBody.epoch).toBe(1);
  expect(sentBody.revision).toBe(0);
  expect(typeof sentBody.ciphertext).toBe("object");
  expect(JSON.stringify(sentBody.ciphertext)).not.toContain("hi @bob");
  const mentions = sentBody.mentions as Record<string, unknown>;
  expect(mentions.user_ids).toEqual([userB]);

  const toDevicePost = app
    .requests()
    .find(
      (request) => request.method === "POST" && request.url.endsWith("/api/e2ee/to_device"),
    );
  expect(toDevicePost).toBeDefined();
  const toDeviceBody = JSON.parse(toDevicePost!.body ?? "{}") as {
    messages?: Record<string, Record<string, unknown>>;
  };
  const deliveredToB = toDeviceBody.messages?.[userB]?.[infoB.deviceId];
  expect(deliveredToB).toBeDefined();

  const processed = JSON.parse(
    b.processToDevice(
      JSON.stringify([
        {
          id: "td-from-a",
          sender_user_id: userA,
          type: "m.room.encrypted",
          content: deliveredToB,
        },
      ]),
      JSON.stringify({
        ...baseKeys,
        user_signing_keys: { [userB]: infoB.cross.user_signing_key },
      }),
    ),
  ) as Record<string, unknown>;
  expect(processed.processed).toEqual(["td-from-a"]);
  expect(processed.roomKeys).toBe(1);
  const decryptedByB = JSON.parse(
    b.decryptMessage(
      JSON.stringify({
        channel_id: channelId,
        message_id: sentBody.id,
        parent_id: null,
        user_id: userA,
        message_kind: "message",
        epoch: sentBody.epoch,
        revision: 0,
        ciphertext: sentBody.ciphertext,
      }),
    ),
  ) as Record<string, unknown>;
  expect(decryptedByB.status).toBe("decrypted");
  expect(decryptedByB.body).toBe("hi @bob");
  expect(app.requests().some((request) => request.url.endsWith("/api/e2ee/to_device/ack"))).toBe(
    true,
  );
  await app.waitUntil(() =>
    app
      .requests()
      .some(
        (request) =>
          request.method === "POST" && request.url.includes("/api/e2ee/key_backup/keys"),
      ),
  );
  const backupPost = app
    .requests()
    .find(
      (request) =>
        request.method === "POST" && request.url.includes("/api/e2ee/key_backup/keys"),
    );
  expect(backupPost).toBeDefined();
  const backupUrl = new URL(backupPost!.url);
  expect(backupUrl.searchParams.get("version")).toBe("1");
  expect(backupUrl.searchParams.get("secrets_revision")).toBe("1");
  expect(backupPost!.headers["x-zoo-backup-proof"]).toBeTruthy();
  const backupBody = JSON.parse(backupPost!.body ?? "{}") as { sessions?: unknown[] };
  expect((backupBody.sessions ?? []).length).toBeGreaterThanOrEqual(1);

  await app.press("id:message-m-own >> text:Edit");
  await app.waitFor("text:Editing message");
  expect(app.value("id:composer")).toBe("original secret");
  await app.clear("id:composer");
  await app.type("id:composer", "edited secret @bob");
  await app.press("text:Save");
  await app.waitFor("text:edited secret @bob");
  await app.waitFor("text:Editing message", { state: "gone" });
  const patchRequest = app
    .requests()
    .find(
      (request) =>
        request.method === "PATCH" && request.url.endsWith("/api/messages/m-own"),
    );
  expect(patchRequest).toBeDefined();
  const patchBody = JSON.parse(patchRequest!.body ?? "{}") as Record<string, unknown>;
  expect(patchBody.content).toBe("");
  expect(patchBody.epoch).toBe(1);
  expect(patchBody.revision).toBe(1);
  expect(typeof patchBody.ciphertext).toBe("object");
  expect(JSON.stringify(patchBody.ciphertext)).not.toContain("edited secret");
  expect(patchBody.mentions).toBeUndefined();
});

test("imports past messages from the key backup on a new device", async () => {
  const userA = "77777777-7777-4777-8777-777777777777";
  const userB = "88888888-8888-4888-8888-888888888888";
  const channelId = "99999999-9999-4999-8999-999999999999";
  const setup = (store: E2eeStore) => {
    const begin = JSON.parse(store.beginSetup()) as {
      recoveryKey: string;
      keyId: string;
      secretStorageRequest: Record<string, unknown>;
    };
    const plan = JSON.parse(
      store.planResume(JSON.stringify({}), JSON.stringify({ versions: [] })),
    ) as Record<string, unknown>;
    store.completeSetup(1);
    const registration = JSON.parse(store.registrationRequest()) as Record<string, unknown>;
    const device = JSON.parse(store.deviceKeys()) as Record<string, unknown>;
    return {
      begin,
      plan,
      registration,
      device,
      cross: plan.crossSigning as Record<string, unknown>,
      signature: plan.deviceSignature as Record<string, unknown>,
      deviceId: store.deviceId(),
    };
  };
  const a = new E2eeStore(userA, null, null);
  const b = new E2eeStore(userB, null, null);
  const infoA = setup(a);
  const infoB = setup(b);
  const keySignature = (userId: string, signature: Record<string, unknown>) => ({
    signer_user_id: userId,
    signer_key_id: signature.signer_key_id,
    target_user_id: signature.target_user_id,
    target_key_id: signature.target_key_id,
    signature: signature.signature,
  });
  const baseKeys = {
    device_keys: {
      [userA]: { [infoA.deviceId]: infoA.device },
      [userB]: { [infoB.deviceId]: infoB.device },
    },
    master_keys: {
      [userA]: infoA.cross.master_key,
      [userB]: infoB.cross.master_key,
    },
    self_signing_keys: {
      [userA]: infoA.cross.self_signing_key,
      [userB]: infoB.cross.self_signing_key,
    },
    signatures: [keySignature(userA, infoA.signature), keySignature(userB, infoB.signature)],
    tofu_pins: {},
  };
  const snapshotFor = (caller: string) => ({
    channel_id: channelId,
    membership_epoch: 1,
    user_ids: [userA, userB],
    ...baseKeys,
    user_signing_keys:
      caller === userA
        ? { [userA]: infoA.cross.user_signing_key }
        : { [userB]: infoB.cross.user_signing_key },
  });
  let evaluated = JSON.parse(
    b.megolmEvaluate(channelId, JSON.stringify([snapshotFor(userB)])),
  ) as Record<string, unknown>;
  b.megolmSettlePins(JSON.stringify(evaluated.newPins), "[]");
  b.megolmEvaluate(channelId, JSON.stringify([snapshotFor(userB)]));
  b.megolmStart(channelId, Date.now());
  const aOneTimeKeys = infoA.registration.one_time_keys as Record<string, unknown>;
  const aKeyId = Object.keys(aOneTimeKeys)[0];
  const share = JSON.parse(
    b.megolmShare(
      channelId,
      JSON.stringify({
        [userA]: { [infoA.deviceId]: { [aKeyId]: aOneTimeKeys[aKeyId] } },
      }),
    ),
  ) as Record<string, unknown>;
  const messages = share.messages as Record<string, Record<string, unknown>>;
  b.megolmMarkShared(
    channelId,
    JSON.stringify([{ user_id: userA, device_id: infoA.deviceId }]),
  );
  a.processToDevice(
    JSON.stringify([
      {
        id: "td-backup-a",
        sender_user_id: userB,
        type: "m.room.encrypted",
        content: messages[userA][infoA.deviceId],
      },
    ]),
    JSON.stringify({
      ...baseKeys,
      user_signing_keys: { [userA]: infoA.cross.user_signing_key },
    }),
  );
  const encrypted = JSON.parse(
    b.megolmEncrypt(
      channelId,
      JSON.stringify({
        message_id: "m-backup",
        parent_id: null,
        revision: 0,
        body: "Backup secret",
        kind: "message",
        mentions: { user_ids: [], channel: false, here: false },
      }),
    ),
  ) as { ciphertext: Record<string, unknown>; epoch: number };
  const planBackup = infoA.plan.backupVersion as Record<string, unknown>;
  const aDeviceKeys = JSON.parse(a.deviceKeys()) as { keys: Record<string, string> };
  const currentVersion = {
    version: "1",
    algorithm: "zoo.megolm_backup.v1.curve25519-aes-sha2",
    auth_data: planBackup.auth_data,
    count: 1,
    upload_key: aDeviceKeys.keys[`curve25519:${infoA.deviceId}`],
  };
  const prepared = JSON.parse(
    a.prepareBackupUpload(JSON.stringify(currentVersion), 1000),
  ) as Record<string, unknown>;
  const sessions = (prepared.body as Record<string, unknown>).sessions as unknown[];

  const c = new E2eeStore(userA, null, null);
  const deviceC = JSON.parse(c.deviceKeys()) as Record<string, unknown>;
  c.unlockWithRecoveryKey(
    JSON.stringify({
      default_key_id: infoA.begin.keyId,
      keys: { [infoA.begin.keyId]: infoA.begin.secretStorageRequest.key },
      secrets: infoA.begin.secretStorageRequest.secrets,
      secrets_revision: 1,
      slots: infoA.begin.secretStorageRequest.slots,
    }),
    infoA.begin.recoveryKey,
  );
  c.planResume(
    JSON.stringify({
      ...baseKeys,
      device_keys: {
        [userA]: { [infoA.deviceId]: infoA.device, [c.deviceId()]: deviceC },
        [userB]: { [infoB.deviceId]: infoB.device },
      },
      user_signing_keys: { [userA]: infoA.cross.user_signing_key },
    }),
    JSON.stringify({
      versions: [
        {
          version: "1",
          algorithm: currentVersion.algorithm,
          auth_data: currentVersion.auth_data,
          deleted: false,
        },
      ],
    }),
  );
  c.completeSetup(1);
  c.markRegistered();
  const stateC = c.stateJson();
  const keyC = c.storageKey();
  const storageKeys = e2eeStorageKeys("https://zoo.test", userA);

  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: userA,
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: {
      "zoo.nsh.auth": auth,
      [storageKeys.stateKey]: stateC,
      [storageKeys.keyKey]: keyC,
    },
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
            insert(userB, {
              id: userB,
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
            insert(`${channelId}:${userA}`, { channel_id: channelId, user_id: userA }),
            insert(`${channelId}:${userB}`, { channel_id: channelId, user_id: userB }),
          ]);
        }
        if (url.pathname === "/api/shapes/messages") {
          if (url.searchParams.get("channel_id") === channelId) {
            return shapeResponse([
              insert("m-backup", {
                id: "m-backup",
                user_id: userB,
                channel_id: channelId,
                content: "",
                created_at: "2026-12-30 02:03:04.000",
                updated_at: null,
                deleted_at: null,
                parent_id: null,
                message_kind: "message",
                epoch: String(encrypted.epoch),
                revision: 0,
                ciphertext: encrypted.ciphertext,
                display_data: {
                  author: {
                    id: userB,
                    user_name: "bob",
                    display_name: "Bob",
                    avatar_url: null,
                  },
                },
              }),
            ]);
          }
          return shapeResponse([]);
        }
        return shapeResponse([]);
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
      "GET https://zoo.test/api/e2ee/key_backup/versions/current": {
        status: 200,
        body: currentVersion,
      },
      "GET https://zoo.test/api/e2ee/key_backup/keys*": {
        status: 200,
        body: { sessions, next: null },
      },
      "POST https://zoo.test/api/e2ee/key_backup/keys*": {
        status: 200,
        body: { data: { count: 0 }, txid: null },
      },
    },
  });

  await app.waitFor("text:secret-room");
  await app.press("text:secret-room");
  await app.waitFor("text:Backup secret");
  expect(app.shows("text:Sender can't be confirmed")).toBe(true);
  expect(
    app
      .requests()
      .some((request) => request.method === "GET" && request.url.includes("/api/e2ee/key_backup/keys")),
  ).toBe(true);
});
