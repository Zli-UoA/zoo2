import { test } from "nsh/test";
import { E2eeStore } from "zoo-native";
import { type StubRequest, baseRoutes, insert, shapeResponse } from "./harness";

export interface EncryptedAttachmentTestInfo {
  device: Record<string, unknown>;
  cross: Record<string, unknown>;
  signature: Record<string, unknown>;
  backupVersion: Record<string, unknown>;
  registration: Record<string, unknown>;
  deviceId: string;
}

export function setupEncryptedAttachmentWorld() {
  const userA = "11111111-1111-4111-8111-111111111111";
  const userB = "22222222-2222-4222-8222-222222222222";
  const channelId = "c3";
  const setupStore = (store: E2eeStore): EncryptedAttachmentTestInfo => {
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
  b.megolmEvaluate(channelId, JSON.stringify([recipientsFor(userB)]));
  b.megolmStart(channelId, Date.now());
  const aOneTimeKeys = infoA.registration.one_time_keys as Record<string, unknown>;
  const aKeyId = Object.keys(aOneTimeKeys)[0];
  const shareToA = JSON.parse(
    b.megolmShare(
      channelId,
      JSON.stringify({
        [userA]: { [infoA.deviceId]: { [aKeyId]: aOneTimeKeys[aKeyId] } },
      }),
    ),
  ) as Record<string, unknown>;
  const messagesToA = shareToA.messages as Record<string, Record<string, unknown>>;
  const toADeviceContent = messagesToA[userA][infoA.deviceId];
  b.megolmMarkShared(
    channelId,
    JSON.stringify([{ user_id: userA, device_id: infoA.deviceId }]),
  );

  const evaluatedA = JSON.parse(
    a.megolmEvaluate(channelId, JSON.stringify([recipientsFor(userA)])),
  ) as Record<string, unknown>;
  a.megolmSettlePins(JSON.stringify(evaluatedA.newPins), "[]");
  a.megolmStart(channelId, Date.now());

  const bOneTimeKeys = infoB.registration.one_time_keys as Record<string, unknown>;
  const bKeyId = Object.keys(bOneTimeKeys)[0];
  const bDeviceKeys = JSON.parse(b.deviceKeys()) as { keys: Record<string, string> };
  const backupVersion = {
    version: "1",
    algorithm: "zoo.megolm_backup.v1.curve25519-aes-sha2",
    auth_data: infoA.backupVersion.auth_data,
    count: 0,
    upload_key: bDeviceKeys.keys[`curve25519:${infoB.deviceId}`],
  };
  return {
    userA,
    userB,
    channelId,
    a,
    b,
    infoA,
    infoB,
    baseKeys,
    recipientsFor,
    toADeviceContent,
    bOneTimeKeys,
    bKeyId,
    backupVersion,
    appKeysQuery: {
      ...baseKeys,
      user_signing_keys: { [userA]: infoA.cross.user_signing_key },
    },
  };
}

export function encryptedAttachmentRoutes(
  world: ReturnType<typeof setupEncryptedAttachmentWorld>,
  shapes: (request: StubRequest) => unknown,
): Record<string, unknown> {
  return {
    ...baseRoutes(),
    "GET https://zoo.test/api/users/me": {
      body: { id: world.userA, user_name: "alice", display_name: "Alice" },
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
      body: world.appKeysQuery,
    },
    [`GET https://zoo.test/api/e2ee/channels/${world.channelId}/recipients`]: {
      status: 200,
      body: { data: world.recipientsFor(world.userA), txid: null },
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
            [world.userB]: {
              [world.infoB.deviceId]: {
                [world.bKeyId]: world.bOneTimeKeys[world.bKeyId],
              },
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
      body: world.backupVersion,
    },
    "GET https://zoo.test/api/e2ee/key_backup/keys*": {
      status: 200,
      body: { sessions: [], next: null },
    },
    "POST https://zoo.test/api/e2ee/key_backup/keys*": {
      status: 200,
      body: { data: { count: 1 }, txid: "12" },
    },
  };
}

export function encryptedAttachmentShapes(
  world: ReturnType<typeof setupEncryptedAttachmentWorld>,
  rows: Record<string, unknown>[],
) {
  return (request: StubRequest) => {
    const url = new URL(request.url);
    if (url.searchParams.get("live") === "true") {
      return { status: 204, delay: 60000 };
    }
    if (url.pathname === "/api/shapes/channels") {
      return shapeResponse([
        insert(world.channelId, {
          id: world.channelId,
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
        insert(world.userA, {
          id: world.userA,
          user_name: "alice",
          display_name: "Alice",
          avatar_url: null,
          is_bot: "f",
          is_guest: "f",
        }),
        insert(world.userB, {
          id: world.userB,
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
        insert(`${world.channelId}:${world.userA}`, {
          channel_id: world.channelId,
          user_id: world.userA,
        }),
        insert(`${world.channelId}:${world.userB}`, {
          channel_id: world.channelId,
          user_id: world.userB,
        }),
      ]);
    }
    if (url.pathname === "/api/shapes/messages") {
      if (url.searchParams.get("channel_id") === world.channelId) {
        return shapeResponse(rows.map((row) => insert(String(row.id), row)));
      }
      return shapeResponse([]);
    }
    if (url.pathname === "/api/shapes/e2ee_to_device") {
      return shapeResponse([
        insert("101", {
          id: "101",
          sender_user_id: world.userB,
          sender_device_id: world.infoB.deviceId,
          type: "m.room.encrypted",
          content: world.toADeviceContent,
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
}
