import { expect, open, test } from "nsh/test";
import { E2eeStore } from "zoo-native";
import { e2eeStorageKeys } from "../src/e2ee";
import { type StubRequest, baseRoutes, insert, shapeResponse } from "./harness";

test("verifies another user with emoji SAS through to-device messages", () => {
  const userA = "11111111-1111-4111-8111-111111111111";
  const userB = "22222222-2222-4222-8222-222222222222";
  const a = new E2eeStore(userA, null, null);
  const b = new E2eeStore(userB, null, null);
  const setup = (store: E2eeStore) => {
    const begin = JSON.parse(store.beginSetup()) as Record<string, unknown>;
    const plan = JSON.parse(
      store.planResume(JSON.stringify({}), JSON.stringify({ versions: [] })),
    ) as Record<string, unknown>;
    store.completeSetup(1);
    const cross = plan.crossSigning as Record<string, unknown>;
    const signature = plan.deviceSignature as Record<string, unknown>;
    const device = JSON.parse(store.deviceKeys()) as Record<string, unknown>;
    const registration = JSON.parse(store.registrationRequest()) as Record<string, unknown>;
    const oneTimeKeys = registration.one_time_keys as Record<string, unknown>;
    return {
      recovery: begin.recoveryKey as string,
      cross,
      signature,
      device,
      oneTimeKeys,
      deviceId: store.deviceId(),
    };
  };
  const sa = setup(a);
  const sb = setup(b);
  const keySignature = (userId: string, signature: Record<string, unknown>) => ({
    signer_user_id: userId,
    signer_key_id: signature.signer_key_id,
    target_user_id: signature.target_user_id,
    target_key_id: signature.target_key_id,
    signature: signature.signature,
  });
  const query = {
    device_keys: {
      [userA]: { [sa.deviceId]: sa.device },
      [userB]: { [sb.deviceId]: sb.device },
    },
    master_keys: {
      [userA]: sa.cross.master_key,
      [userB]: sb.cross.master_key,
    },
    self_signing_keys: {
      [userA]: sa.cross.self_signing_key,
      [userB]: sb.cross.self_signing_key,
    },
    user_signing_keys: {
      [userA]: sa.cross.user_signing_key,
      [userB]: sb.cross.user_signing_key,
    },
    signatures: [keySignature(userA, sa.signature), keySignature(userB, sb.signature)],
    tofu_pins: {},
  };
  const claimedFor = (
    userId: string,
    info: ReturnType<typeof setup>,
  ): Record<string, unknown> => {
    const keyId = Object.keys(info.oneTimeKeys)[0];
    return {
      [userId]: {
        [info.deviceId]: { [keyId]: info.oneTimeKeys[keyId] },
      },
    };
  };
  const claimedA = claimedFor(userA, sa);
  const claimedB = claimedFor(userB, sb);
  let td = 0;
  const sendOutgoing = (from: "a" | "b", outgoing: Record<string, unknown>[], now: number) => {
    for (const item of outgoing) {
      const fromStore = from === "a" ? a : b;
      const toStore = from === "a" ? b : a;
      const claimed = from === "a" ? claimedB : claimedA;
      const senderId = from === "a" ? userA : userB;
      let encrypted = JSON.parse(
        fromStore.sasEncrypt(JSON.stringify(item), "null"),
      ) as Record<string, unknown>;
      if (!Array.isArray(encrypted.batches) || encrypted.batches.length === 0) {
        encrypted = JSON.parse(
          fromStore.sasEncrypt(JSON.stringify(item), JSON.stringify(claimed)),
        ) as Record<string, unknown>;
      }
      expect((encrypted.missing as unknown[] | undefined)?.length ?? 0).toBe(0);
      for (const batch of (encrypted.batches as Record<string, unknown>[]) ?? []) {
        const content = Object.values(
          Object.values(batch)[0] as Record<string, unknown>,
        )[0];
        const processed = JSON.parse(
          toStore.processToDevice(
            JSON.stringify([
              {
                id: `td-${td++}`,
                sender_user_id: senderId,
                type: "m.room.encrypted",
                content,
              },
            ]),
            JSON.stringify(query),
            now,
          ),
        ) as Record<string, unknown>;
        for (const rawUpdate of (processed.verificationUpdates as Record<string, unknown>[]) ?? []) {
          const replyOutgoing = (rawUpdate.outgoing as Record<string, unknown>[]) ?? [];
          if (replyOutgoing.length > 0) {
            sendOutgoing(from === "a" ? "b" : "a", replyOutgoing, now);
          }
        }
      }
    }
  };
  const now = 1_700_000_000_000;
  const request = JSON.parse(a.sasRequest(userB, JSON.stringify(query), now)) as Record<string, unknown>;
  const requestView = request.view as Record<string, unknown>;
  expect(requestView.phase).toBe("requested");
  expect(requestView.qr_code).toBe(true);
  const qr = requestView.qr as { size: number; rows: string[] };
  expect(qr.rows.length).toBe(qr.size);
  expect(qr.rows[0].length).toBe(qr.size);
  const txn = String(requestView.transaction_id);
  sendOutgoing("a", request.outgoing as Record<string, unknown>[], now);
  const bIncoming = (JSON.parse(b.sasViews()) as Record<string, unknown>[])[0];
  expect(bIncoming.phase).toBe("incoming");

  const accept = JSON.parse(b.sasAccept(txn)) as Record<string, unknown>;
  sendOutgoing("b", accept.outgoing as Record<string, unknown>[], now);
  const aChoose = (JSON.parse(a.sasViews()) as Record<string, unknown>[])[0];
  expect(aChoose.phase).toBe("choose_method");
  expect(aChoose.can_scan_qr_code).toBe(true);
  expect(aChoose.can_start_sas).toBe(true);

  const start = JSON.parse(a.sasStartSas(txn)) as Record<string, unknown>;
  sendOutgoing("a", start.outgoing as Record<string, unknown>[], now);
  const aCompare = (JSON.parse(a.sasViews()) as Record<string, unknown>[])[0];
  const bCompare = (JSON.parse(b.sasViews()) as Record<string, unknown>[])[0];
  expect(aCompare.phase).toBe("compare");
  expect(bCompare.phase).toBe("compare");
  expect(aCompare.emoji).toEqual(bCompare.emoji);
  expect((aCompare.emoji as number[]).length).toBe(7);

  const confirmA = JSON.parse(a.sasConfirm(txn)) as Record<string, unknown>;
  sendOutgoing("a", confirmA.outgoing as Record<string, unknown>[], now);
  const confirmB = JSON.parse(b.sasConfirm(txn)) as Record<string, unknown>;
  sendOutgoing("b", confirmB.outgoing as Record<string, unknown>[], now);
  const aDone = (JSON.parse(a.sasViews()) as Record<string, unknown>[])[0];
  const bDone = (JSON.parse(b.sasViews()) as Record<string, unknown>[])[0];
  expect(aDone.phase).toBe("done");
  expect(bDone.phase).toBe("done");
  const masterPublicKey = (key: Record<string, unknown>): string => {
    const keys = key.keys as Record<string, string>;
    return Object.values(keys)[0];
  };
  expect(aDone.verified_master_key).toBe(masterPublicKey(sb.cross.master_key as Record<string, unknown>));
  expect(bDone.verified_master_key).toBe(masterPublicKey(sa.cross.master_key as Record<string, unknown>));

  const accepted = JSON.parse(
    a.sasSignMasterKey(txn, JSON.stringify(sb.cross.master_key)),
  ) as Record<string, unknown>;
  expect(accepted.target_user_id).toBe(userB);
  expect((accepted.pin as Record<string, unknown>).target_user_id).toBe(userB);
  expect(accepted.signature).toBeDefined();
  a.sasConfirmAccepted(userB, String(accepted.master_key));
  a.sasForget(txn);
  expect(JSON.parse(a.sasViews())).toEqual([]);
});

test("starts user verification from encryption settings and shows the QR code", async () => {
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
    user_signing_keys: { [userA]: infoA.cross.user_signing_key },
    signatures: [keySignature(userA, infoA.signature), keySignature(userB, infoB.signature)],
    tofu_pins: {},
  };
  const bOneTimeKeys = infoB.registration.one_time_keys as Record<string, unknown>;
  const bKeyId = Object.keys(bOneTimeKeys)[0];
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
    if (url.pathname === "/api/shapes/e2ee_to_device") {
      return shapeResponse([]);
    }
    if (url.pathname === "/api/shapes/messages") {
      return shapeResponse([]);
    }
    return shapeResponse([]);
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
      [storageKeys.stateKey]: a.stateJson(),
      [storageKeys.keyKey]: a.storageKey(),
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
        body: baseKeys,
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
      "GET https://zoo.test/api/e2ee/devices": { status: 200, body: [] },
      "GET https://zoo.test/api/e2ee/secret_storage": {
        status: 200,
        body: {
          default_key_id: "33333333-3333-4333-8333-333333333333",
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
  await app.waitFor("text:secret-room");
  await app.press("text:Settings");
  await app.waitFor("text:This device is unlocked");
  await app.waitFor(`id:e2ee-verify-${userB}`);
  await app.press(`id:e2ee-verify-${userB}`);
  await app.waitFor("id:sas-qr");
  expect(app.shows("text:Verify Bob")).toBe(true);
  expect(app.shows("id:sas-use-emoji")).toBe(true);
  expect(app.shows("id:sas-pick-qr")).toBe(false);

  const toDevicePost = app
    .requests()
    .find(
      (request) =>
        request.method === "POST" && request.url.endsWith("/api/e2ee/to_device"),
    );
  expect(toDevicePost).toBeDefined();
  const toDeviceBody = JSON.parse(toDevicePost!.body ?? "{}") as {
    type?: string;
    messages?: Record<string, Record<string, unknown>>;
  };
  expect(toDeviceBody.type).toBe("m.room.encrypted");
  const deliveredToB = toDeviceBody.messages?.[userB]?.[infoB.deviceId];
  expect(deliveredToB).toBeDefined();
  expect(JSON.stringify(deliveredToB)).not.toContain("m.key.verification.request");

  await app.press("id:sas-cancel");
  await app.waitFor("text:Verification stopped");
  await app.press("id:sas-done-close");
  await app.waitFor("id:sas-qr", { state: "gone" });
});

test("scans a verification QR with the Web browser camera host", async () => {
  const userA = "11111111-1111-4111-8111-111111111111";
  const userB = "22222222-2222-4222-8222-222222222222";
  const channelId = "c3";
  const a = new E2eeStore(userA, null, null);
  const b = new E2eeStore(userB, null, null);
  const setup = (store: E2eeStore) => {
    JSON.parse(store.beginSetup());
    const plan = JSON.parse(
      store.planResume(JSON.stringify({}), JSON.stringify({ versions: [] })),
    ) as Record<string, unknown>;
    store.completeSetup(1);
    const registration = JSON.parse(store.registrationRequest()) as Record<string, unknown>;
    return {
      device: JSON.parse(store.deviceKeys()) as Record<string, unknown>,
      cross: plan.crossSigning as Record<string, unknown>,
      signature: plan.deviceSignature as Record<string, unknown>,
      oneTimeKeys: registration.one_time_keys as Record<string, unknown>,
      deviceId: store.deviceId(),
    };
  };
  const sa = setup(a);
  const sb = setup(b);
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
      [userA]: { [sa.deviceId]: sa.device },
      [userB]: { [sb.deviceId]: sb.device },
    },
    master_keys: {
      [userA]: sa.cross.master_key,
      [userB]: sb.cross.master_key,
    },
    self_signing_keys: {
      [userA]: sa.cross.self_signing_key,
      [userB]: sb.cross.self_signing_key,
    },
    user_signing_keys: {
      [userA]: sa.cross.user_signing_key,
      [userB]: sb.cross.user_signing_key,
    },
    signatures: [keySignature(userA, sa.signature), keySignature(userB, sb.signature)],
    tofu_pins: {},
  };
  const claimedA = (() => {
    const keyId = Object.keys(sa.oneTimeKeys)[0];
    return {
      [userA]: {
        [sa.deviceId]: { [keyId]: sa.oneTimeKeys[keyId] },
      },
    };
  })();
  const shapeWaiters: ((response: ReturnType<typeof shapeResponse>) => void)[] = [];
  const pendingShapeRows: ReturnType<typeof insert>[] = [];
  const queueShapeRow = (row: Record<string, unknown>) => {
    const message = insert(String(row.id), row);
    const waiter = shapeWaiters.shift();
    if (waiter) waiter(shapeResponse([message]));
    else pendingShapeRows.push(message);
  };
  let td = 0;
  let accepted = false;
  let acceptError: unknown = null;
  const acceptFromBob = (body: Record<string, unknown>) => {
    if (accepted) return;
    const messages = (body.messages ?? {}) as Record<string, Record<string, unknown>>;
    const content = messages[userB]?.[sb.deviceId];
    if (!content) return;
    const processed = JSON.parse(
      b.processToDevice(
        JSON.stringify([
          {
            id: "td-request",
            sender_user_id: userA,
            type: "m.room.encrypted",
            content,
          },
        ]),
        JSON.stringify(baseKeys),
        Date.now(),
      ),
    ) as Record<string, unknown>;
    const update = (processed.verificationUpdates as Record<string, unknown>[])[0];
    if (!update) throw new Error("Bob did not receive the verification request");
    const txn = String((update.view as Record<string, unknown>).transaction_id);
    const accept = JSON.parse(b.sasAccept(txn)) as Record<string, unknown>;
    for (const item of accept.outgoing as Record<string, unknown>[]) {
      let encrypted = JSON.parse(
        b.sasEncrypt(JSON.stringify(item), "null"),
      ) as Record<string, unknown>;
      if (!Array.isArray(encrypted.batches) || encrypted.batches.length === 0) {
        encrypted = JSON.parse(
          b.sasEncrypt(JSON.stringify(item), JSON.stringify(claimedA)),
        ) as Record<string, unknown>;
      }
      for (const batch of (encrypted.batches as Record<string, unknown>[]) ?? []) {
        const replyContent = Object.values(
          Object.values(batch)[0] as Record<string, unknown>,
        )[0];
        const id = `td-accept-${td++}`;
        queueShapeRow({
          id,
          sender_user_id: userB,
          type: "m.room.encrypted",
          content: replyContent,
        });
      }
    }
    accepted = true;
  };
  const shapes = (request: StubRequest) => {
    const url = new URL(request.url);
    if (url.pathname === "/api/shapes/e2ee_to_device") {
      if (pendingShapeRows.length > 0) {
        return shapeResponse(pendingShapeRows.splice(0));
      }
      if (url.searchParams.get("live") === "true") {
        return new Promise<ReturnType<typeof shapeResponse>>((resolve) => {
          shapeWaiters.push(resolve);
        });
      }
      return shapeResponse([]);
    }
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
    return shapeResponse([]);
  };
  const storageKeys = e2eeStorageKeys("https://zoo.test", userA);
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: userA,
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    platform: "web",
    storage: {
      "zoo.nsh.auth": auth,
      [storageKeys.stateKey]: a.stateJson(),
      [storageKeys.keyKey]: a.storageKey(),
    },
    host: {
      handlers: {
        "camera.startQr": () => undefined,
        "camera.stopQr": () => undefined,
      },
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
        body: baseKeys,
      },
      "POST https://zoo.test/api/e2ee/keys/claim": {
        status: 200,
        body: {
          data: {
            one_time_keys: {
              [userB]: {
                [sb.deviceId]: { [Object.keys(sb.oneTimeKeys)[0]]: sb.oneTimeKeys[Object.keys(sb.oneTimeKeys)[0]] },
              },
            },
          },
          txid: null,
        },
      },
      "POST https://zoo.test/api/e2ee/to_device": (request: StubRequest) => {
        try {
          acceptFromBob(JSON.parse(request.body ?? "{}") as Record<string, unknown>);
        } catch (error) {
          acceptError = error;
        }
        return { status: 200, body: { data: { undelivered: [] }, txid: "10" } };
      },
      "POST https://zoo.test/api/e2ee/to_device/ack": {
        status: 200,
        body: { data: { deleted: 1 }, txid: "11" },
      },
      "GET https://zoo.test/api/e2ee/devices": { status: 200, body: [] },
      "GET https://zoo.test/api/e2ee/secret_storage": {
        status: 200,
        body: {
          default_key_id: "33333333-3333-4333-8333-333333333333",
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
  await app.waitFor("text:secret-room");
  await app.press("text:Settings");
  await app.waitFor("text:This device is unlocked");
  await app.press(`id:e2ee-verify-${userB}`);
  await app.waitFor("id:sas-scan-qr");
  expect(acceptError).toBeNull();
  expect(app.shows("id:sas-pick-qr")).toBe(true);
  const posts = (name: string) =>
    app.host.posts().filter((post) => post.name === name);
  await app.press("id:sas-scan-qr");
  await app.waitFor("id:sas-scan-qr-stop");
  await app.waitUntil(() => posts("camera.startQr").length === 1);
  expect(app.shows("text:Starting the camera…")).toBe(true);
  expect(posts("camera.stopQr").length).toBe(0);

  await app.host.send("camera.qrFrame", { data: btoa("not a qr image") });
  await app.waitFor(
    "text:Point the camera at the QR code on the other person's screen.",
  );
  await app.host.send("camera.qrFrame", { data: "%%%" });
  expect(app.shows("id:sas-scan-qr-stop")).toBe(true);
  expect(posts("camera.stopQr").length).toBe(0);

  await app.host.send("camera.qrError", { code: "denied" });
  await app.waitFor("id:sas-qr-camera-error");
  expect(app.shows("id:sas-scan-qr-stop")).toBe(false);
  expect(app.shows("id:sas-scan-qr")).toBe(true);
  await app.waitUntil(() => posts("camera.stopQr").length === 1);
  expect(
    app.shows(
      "text:Camera access wasn't allowed. Allow it in your device settings, or verify with emoji.",
    ),
  ).toBe(true);

  await app.press("id:sas-scan-qr");
  await app.waitUntil(() => posts("camera.startQr").length === 2);
  await app.press("id:sas-scan-qr-stop");
  await app.waitUntil(() => posts("camera.stopQr").length === 2);
  expect(app.shows("id:sas-scan-qr-stop")).toBe(false);

  await app.press("id:sas-cancel");
  await app.waitFor("text:Verification stopped");
});
