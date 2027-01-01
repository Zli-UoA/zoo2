import { expect, open, test } from "nsh/test";
import { E2eeStore } from "zoo-native";
import { e2eeStorageKeys } from "../src/e2ee";
import { type StubRequest, baseRoutes, channelShape, insert, shapeResponse, unsignedJwt } from "./harness";

test("reauthenticates before saving initial encryption setup", async () => {
  const userId = "d1111111-1111-4111-8111-111111111111";
  let tokenPosts = 0;
  let savePosts = 0;
  let reauthHeaderSeen = false;
  let crossSigningReauth = false;
  let expectedNonce = "";
  let reauthIdToken = "";
  const auth = JSON.stringify({
    mode: "oidc",
    apiBaseUrl: "https://zoo.test",
    issuer: "https://account.zoo.test",
    clientId: "zoo-reauth-client",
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
    storage: { "zoo.nsh.auth": auth },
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
      "GET https://account.zoo.test/.well-known/openid-configuration": {
        body: {
          issuer: "https://account.zoo.test",
          authorization_endpoint: "https://account.zoo.test/authorize",
          token_endpoint: "https://account.zoo.test/token",
          device_authorization_endpoint: "https://account.zoo.test/device",
          revocation_endpoint: "https://account.zoo.test/revoke",
        },
      },
      "POST https://account.zoo.test/token": (request: StubRequest) => {
        tokenPosts += 1;
        const form = new URLSearchParams(request.body ?? "");
        expect(form.get("grant_type")).toBe("authorization_code");
        expect(form.get("code")).toBe("reauth-code-1");
        expect(form.get("redirect_uri")).toBe("works.zli.zoo.nsh://oauth/reauth");
        expect(form.get("client_id")).toBe("zoo-reauth-client");
        expect((form.get("code_verifier") ?? "").length).toBeGreaterThan(30);
        reauthIdToken = unsignedJwt({
          iss: "https://account.zoo.test",
          aud: "zoo-reauth-client",
          exp: 4102444800,
          nonce: expectedNonce,
        });
        return {
          status: 200,
          body: {
            access_token: "reauth-access",
            id_token: reauthIdToken,
            expires_in: 300,
            token_type: "Bearer",
          },
        };
      },
      "GET https://zoo.test/api/e2ee/devices": {
        status: 200,
        body: [],
      },
      "POST https://zoo.test/api/e2ee/devices": {
        status: 200,
        body: {
          data: {
            device_id: "device",
            one_time_key_counts: { signed_curve25519: 50 },
            unused_fallback_key_types: ["signed_curve25519"],
          },
          txid: "1",
        },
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
      "POST https://zoo.test/api/e2ee/secret_storage/keys": (request: StubRequest) => {
        savePosts += 1;
        if (request.headers["x-zoo-reauth"] !== reauthIdToken) {
          return {
            status: 403,
            body: { error: "Re-authentication required", code: "E2EE_REAUTH_REQUIRED" },
          };
        }
        reauthHeaderSeen = true;
        return { status: 200, body: { data: { secrets_revision: 1 }, txid: null } };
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
      "GET https://zoo.test/api/e2ee/key_backup/versions": {
        status: 200,
        body: { versions: [] },
      },
      "POST https://zoo.test/api/e2ee/cross_signing/keys": (request: StubRequest) => {
        expect(request.headers["x-zoo-reauth"]).toBe(reauthIdToken);
        crossSigningReauth = true;
        return { status: 200, body: { data: {}, txid: null } };
      },
      "POST https://zoo.test/api/e2ee/cross_signing/signatures": {
        status: 200,
        body: { data: {}, txid: null },
      },
      "POST https://zoo.test/api/e2ee/key_backup/versions": {
        status: 200,
        body: { data: { version: "1" }, txid: null },
      },
    },
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:e2ee-setup");
  await app.press("id:e2ee-setup");
  await app.waitFor("id:e2ee-recovery-key");
  await app.press("id:e2ee-confirm-recovery");
  await app.waitUntil(() => app.openedUrls().length > 0);
  const authorize = new URL(app.openedUrls()[0]);
  expect(authorize.origin + authorize.pathname).toBe("https://account.zoo.test/authorize");
  expect(authorize.searchParams.get("response_type")).toBe("code");
  expect(authorize.searchParams.get("max_age")).toBe("0");
  expect(authorize.searchParams.get("prompt")).toBeNull();
  expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
  expect(authorize.searchParams.get("code_challenge")).toBeTruthy();
  expect(authorize.searchParams.get("redirect_uri")).toBe("works.zli.zoo.nsh://oauth/reauth");
  expect(authorize.searchParams.get("client_id")).toBe("zoo-reauth-client");
  expect(authorize.searchParams.get("scope")).toBe("openid profile offline_access");
  const state = authorize.searchParams.get("state") ?? "";
  expectedNonce = authorize.searchParams.get("nonce") ?? "";
  expect(state).not.toBe("");
  expect(expectedNonce).not.toBe("");
  await app.openWithUrl(
    `works.zli.zoo.nsh://oauth/reauth?code=reauth-code-1&state=${encodeURIComponent(state)}`,
  );
  await app.waitFor("text:This device is unlocked");
  expect(tokenPosts).toBe(1);
  expect(savePosts).toBe(1);
  expect(reauthHeaderSeen).toBe(true);
  expect(crossSigningReauth).toBe(true);
  expect(reauthIdToken).not.toBe("");
  const stored = JSON.parse(app.storage()["zoo.nsh.auth"] ?? "null") as Record<string, unknown>;
  const tokens = stored.tokens as Record<string, unknown>;
  expect(tokens.access_token).toBe("access-old");
});

test("resets encryption when Secret Storage can't be unlocked", async () => {
  const userId = "d2222222-2222-4222-8222-222222222222";
  const oldKeyId = "11111111-1111-4111-8111-111111111111";
  let storageCreate: Record<string, unknown> | null = null;
  let crossSigningBody: Record<string, unknown> | null = null;
  let backupVersionBody: Record<string, unknown> | null = null;
  const otherDeviceId = "66666666-6666-4666-8666-666666666666";
  let devices = [
    {
      device_id: otherDeviceId,
      display_name: "Unknown device",
      device_keys: {},
      created_at: "2026-12-28 01:00:00.000",
      last_seen_at: null,
    },
  ];
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: userId,
  });
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: {
      ...baseRoutes(),
      "GET https://zoo.test/api/users/me": {
        body: { id: userId, user_name: "alice", display_name: "Alice" },
      },
      "POST https://zoo.test/api/e2ee/devices": {
        status: 200,
        body: {
          data: {
            device_id: "device",
            one_time_key_counts: { signed_curve25519: 50 },
            unused_fallback_key_types: ["signed_curve25519"],
          },
          txid: "1",
        },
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
        body: {
          default_key_id: oldKeyId,
          keys: {},
          secrets: {},
          secrets_revision: 5,
          slots: [],
        },
      },
      "POST https://zoo.test/api/e2ee/secret_storage/keys": (request: StubRequest) => {
        storageCreate = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        return { status: 200, body: { data: { secrets_revision: 6 }, txid: null } };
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
      "GET https://zoo.test/api/e2ee/key_backup/versions": {
        status: 200,
        body: { versions: [] },
      },
      "POST https://zoo.test/api/e2ee/cross_signing/keys": (request: StubRequest) => {
        crossSigningBody = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        return { status: 200, body: { data: {}, txid: null } };
      },
      "POST https://zoo.test/api/e2ee/cross_signing/signatures": {
        status: 200,
        body: { data: {}, txid: null },
      },
      "POST https://zoo.test/api/e2ee/key_backup/versions": (request: StubRequest) => {
        backupVersionBody = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        return { status: 200, body: { data: { version: "1" }, txid: null } };
      },
      "GET https://zoo.test/api/e2ee/devices": () => ({ status: 200, body: devices }),
      "DELETE https://zoo.test/api/e2ee/devices/*": (request: StubRequest) => {
        const deviceId = decodeURIComponent(new URL(request.url).pathname.split("/").pop() ?? "");
        devices = devices.filter((device) => device.device_id !== deviceId);
        return { status: 200, body: { data: {}, txid: null } };
      },
    },
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("text:This device isn't unlocked yet");
  await app.waitFor(`id:e2ee-reset-device-${otherDeviceId}`);
  await app.press(`id:e2ee-reset-device-${otherDeviceId}`);
  await app.press("id:e2ee-reset-devices-confirm");
  await app.waitFor("id:e2ee-reset");
  app.onDialog(() => "Reset encryption");
  await app.press("id:e2ee-reset");
  await app.waitFor("id:e2ee-recovery-key");
  const keyTexts = app.texts("id:e2ee-recovery-key");
  expect(keyTexts[0].split(" ").length).toBe(12);
  await app.press("id:e2ee-confirm-recovery");
  await app.waitFor("text:This device is unlocked");
  expect(
    app
      .requests()
      .some(
        (request) =>
          request.method === "DELETE" &&
          request.url.endsWith(`/api/e2ee/devices/${otherDeviceId}`),
      ),
  ).toBe(true);
  expect(storageCreate).not.toBeNull();
  expect(storageCreate!.expected_default_key_id).toBe(oldKeyId);
  expect(storageCreate!.expected_secrets_revision).toBe(5);
  const newKeyId = String(storageCreate!.key_id);
  expect(newKeyId).not.toBe(oldKeyId);
  const secrets = storageCreate!.secrets as Record<string, unknown>;
  for (const name of [
    "m.cross_signing.master",
    "m.cross_signing.self_signing",
    "m.cross_signing.user_signing",
    "m.megolm_backup.v1",
  ]) {
    expect(secrets[name]).toBeDefined();
  }
  const slots = storageCreate!.slots as Record<string, unknown>[];
  expect(slots.length).toBeGreaterThanOrEqual(1);
  expect(slots.some((slot) => slot.kind === "recovery")).toBe(true);
  expect(crossSigningBody).not.toBeNull();
  expect(crossSigningBody!.expected_default_key_id).toBe(newKeyId);
  expect(crossSigningBody!.expected_keys).toEqual({
    master: null,
    self_signing: null,
    user_signing: null,
  });
  expect(crossSigningBody!.master_key).toBeDefined();
  expect(backupVersionBody).not.toBeNull();
  expect(backupVersionBody!.expected_default_key_id).toBe(newKeyId);
  expect(backupVersionBody!.expected_current_version).toBeNull();
  const keys = e2eeStorageKeys("https://zoo.test", userId);
  const saved = app.storage();
  expect(saved[keys.stateKey]).toBeDefined();
  expect(saved[keys.keyKey]).toBeDefined();
  const savedState = JSON.parse(saved[keys.stateKey] ?? "{}") as Record<string, unknown>;
  expect(typeof savedState.own_keys).toBe("string");
});

test("lists, renames and deletes own encryption devices", async () => {
  const userId = "d3333333-3333-4333-8333-333333333333";
  const otherDeviceId = "44444444-4444-4444-8444-444444444444";
  const store = new E2eeStore(userId, null, null);
  JSON.parse(store.beginSetup());
  const plan = JSON.parse(
    store.planResume(JSON.stringify({}), JSON.stringify({ versions: [] })),
  ) as Record<string, unknown>;
  store.completeSetup(1);
  store.markRegistered();
  const currentDeviceId = store.deviceId();
  const cross = plan.crossSigning as Record<string, unknown>;
  const selfSigning = cross.self_signing_key as {
    keys: Record<string, string>;
  };
  const selfSigningPublicKey = Object.values(selfSigning.keys)[0];
  let devices = [
    {
      device_id: currentDeviceId,
      display_name: "Phone",
      device_keys: {},
      created_at: "2026-12-29 01:00:00.000",
      last_seen_at: "2026-12-30 01:00:00.000",
    },
    {
      device_id: otherDeviceId,
      display_name: "Old laptop",
      device_keys: {},
      created_at: "2026-12-28 01:00:00.000",
      last_seen_at: null,
    },
  ];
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
      "GET https://zoo.test/api/e2ee/devices": () => ({ status: 200, body: devices }),
      "PATCH https://zoo.test/api/e2ee/devices/*": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        const deviceId = decodeURIComponent(new URL(request.url).pathname.split("/").pop() ?? "");
        devices = devices.map((device) =>
          device.device_id === deviceId
            ? { ...device, display_name: String(body.display_name ?? "") }
            : device,
        );
        return { status: 200, body: { data: {}, txid: "30" } };
      },
      "DELETE https://zoo.test/api/e2ee/devices/*": (request: StubRequest) => {
        const deviceId = decodeURIComponent(new URL(request.url).pathname.split("/").pop() ?? "");
        devices = devices.filter((device) => device.device_id !== deviceId);
        return { status: 200, body: { data: {}, txid: "31" } };
      },
      "POST https://zoo.test/api/e2ee/keys/query": {
        status: 200,
        body: {
          device_keys: {},
          master_keys: { [userId]: cross.master_key },
          self_signing_keys: { [userId]: cross.self_signing_key },
          user_signing_keys: { [userId]: cross.user_signing_key },
          signatures: [
            {
              signer_user_id: userId,
              signer_key_id: `ed25519:${selfSigningPublicKey}`,
              target_user_id: userId,
              target_key_id: currentDeviceId,
              signature: "sig",
            },
          ],
          tofu_pins: {},
        },
      },
    },
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("text:This device is unlocked");
  await app.waitFor(`id:e2ee-device-${otherDeviceId}`);
  await app.waitFor("text:Old laptop");
  expect(app.shows("text:This device")).toBe(true);
  expect(app.shows("text:Not signed yet")).toBe(true);
  expect(app.shows(`id:e2ee-device-delete-${currentDeviceId}`)).toBe(false);
  await app.press(`id:e2ee-device-rename-${otherDeviceId}`);
  await app.clear(`id:e2ee-device-name-${otherDeviceId}`);
  await app.type(`id:e2ee-device-name-${otherDeviceId}`, "Laptop");
  await app.press(`id:e2ee-device-save-${otherDeviceId}`);
  await app.waitFor("text:Laptop");
  const patch = app
    .requests()
    .find((request) => request.method === "PATCH" && request.url.endsWith(`/api/e2ee/devices/${otherDeviceId}`));
  expect(patch).toBeDefined();
  expect(JSON.parse(patch!.body ?? "{}")).toEqual({ display_name: "Laptop" });
  app.onDialog(() => "Delete");
  await app.press(`id:e2ee-device-delete-${otherDeviceId}`);
  await app.waitUntil(() =>
    app.requests().some((request) => request.method === "DELETE" && request.url.endsWith(`/api/e2ee/devices/${otherDeviceId}`)),
  );
  await app.waitFor(`id:e2ee-device-${otherDeviceId}`, { state: "gone" });
});

test("revokes encryption keys with a new recovery key and verified readback", async () => {
  const userId = "d4444444-4444-4444-8444-444444444444";
  const otherDeviceId = "55555555-5555-4555-8555-555555555555";
  const store = new E2eeStore(userId, null, null);
  const begin = JSON.parse(store.beginSetup()) as {
    recoveryKey: string;
    keyId: string;
    secretStorageRequest: Record<string, unknown>;
  };
  const plan = JSON.parse(
    store.planResume(JSON.stringify({}), JSON.stringify({ versions: [] })),
  ) as Record<string, unknown>;
  store.completeSetup(1);
  store.markRegistered();
  const currentDeviceId = store.deviceId();
  const beforeOwnKeys = (JSON.parse(store.stateJson()) as Record<string, unknown>).own_keys;
  const secretRequest = begin.secretStorageRequest;
  const initialKeyId = begin.keyId;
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
        key_id: keyId,
      })),
    };
  };
  let serverSsss = makeSsss(initialKeyId, secretRequest);
  let secretsRevision = 1;
  let crossSigning: Record<string, Record<string, unknown> | null> = {
    master: null,
    self_signing: null,
    user_signing: null,
  };
  let signatures: Record<string, unknown>[] = [];
  let versions: Record<string, unknown>[] = [];
  let devices = [
    {
      device_id: currentDeviceId,
      display_name: "Phone",
      device_keys: {},
      created_at: "2026-12-29 01:00:00.000",
      last_seen_at: "2026-12-30 01:00:00.000",
    },
    {
      device_id: otherDeviceId,
      display_name: "Lost laptop",
      device_keys: {},
      created_at: "2026-12-28 01:00:00.000",
      last_seen_at: null,
    },
  ];
  let createStorageBody: Record<string, unknown> | null = null;
  let crossSigningBody: Record<string, unknown> | null = null;
  let backupVersionBody: Record<string, unknown> | null = null;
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
      "GET https://zoo.test/api/e2ee/devices": () => ({ status: 200, body: devices }),
      "DELETE https://zoo.test/api/e2ee/devices/*": (request: StubRequest) => {
        const deviceId = decodeURIComponent(new URL(request.url).pathname.split("/").pop() ?? "");
        devices = devices.filter((device) => device.device_id !== deviceId);
        return { status: 200, body: { data: {}, txid: "40" } };
      },
      "GET https://zoo.test/api/e2ee/secret_storage": () => ({
        status: 200,
        body: { ...serverSsss, secrets_revision: secretsRevision },
      }),
      "POST https://zoo.test/api/e2ee/secret_storage/keys": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        createStorageBody = body;
        const newKeyId = String(body.key_id);
        serverSsss = makeSsss(newKeyId, body);
        secretsRevision += 1;
        return {
          status: 200,
          body: { data: { secrets_revision: secretsRevision }, txid: null },
        };
      },
      "POST https://zoo.test/api/e2ee/keys/query": () => ({
        status: 200,
        body: {
          device_keys: {},
          master_keys: crossSigning.master ? { [userId]: crossSigning.master } : {},
          self_signing_keys: crossSigning.self_signing
            ? { [userId]: crossSigning.self_signing }
            : {},
          user_signing_keys: crossSigning.user_signing
            ? { [userId]: crossSigning.user_signing }
            : {},
          signatures,
          tofu_pins: {},
        },
      }),
      "GET https://zoo.test/api/e2ee/tofu_pins*": {
        status: 200,
        body: { pins: [], next: null },
      },
      "POST https://zoo.test/api/e2ee/cross_signing/keys": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        crossSigningBody = body;
        if (body.master_key) crossSigning.master = body.master_key as Record<string, unknown>;
        if (body.self_signing_key) {
          crossSigning.self_signing = body.self_signing_key as Record<string, unknown>;
        }
        if (body.user_signing_key) {
          crossSigning.user_signing = body.user_signing_key as Record<string, unknown>;
        }
        return { status: 200, body: { data: {}, txid: null } };
      },
      "POST https://zoo.test/api/e2ee/cross_signing/signatures": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        for (const signature of (body.signatures as Record<string, unknown>[]) ?? []) {
          signatures = [...signatures, { signer_user_id: userId, ...signature }];
        }
        return { status: 200, body: { data: {}, txid: null } };
      },
      "POST https://zoo.test/api/e2ee/tofu_pins": {
        status: 200,
        body: { data: { pins: [] }, txid: null },
      },
      "GET https://zoo.test/api/e2ee/key_backup/versions": {
        status: 200,
        body: {
          versions: versions.map(({ upload_key: _uploadKey, ...version }) => version),
        },
      },
      "GET https://zoo.test/api/e2ee/key_backup/versions/current": () => {
        const current = versions.length > 0 ? versions[versions.length - 1] : null;
        if (!current) return { status: 404, body: { error: "not found" } };
        return { status: 200, body: { ...current, count: 0 } };
      },
      "GET https://zoo.test/api/e2ee/key_backup/versions/*": (request: StubRequest) => {
        const version = new URL(request.url).pathname.split("/").pop();
        const found = versions.find((entry) => entry.version === version && !entry.deleted);
        if (!found) return { status: 404, body: { error: "not found" } };
        return { status: 200, body: found };
      },
      "POST https://zoo.test/api/e2ee/key_backup/versions": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        backupVersionBody = body;
        const version = String(versions.length + 1);
        versions = [
          ...versions,
          {
            version,
            algorithm: body.algorithm,
            auth_data: body.auth_data,
            deleted: false,
            upload_key: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
          },
        ];
        return { status: 200, body: { data: { version }, txid: null } };
      },
      "GET https://zoo.test/api/e2ee/key_backup/keys*": {
        status: 200,
        body: { sessions: [], next: null },
      },
    },
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("text:This device is unlocked");
  await app.waitFor(`id:e2ee-revocation-device-${otherDeviceId}`);
  await app.press(`id:e2ee-revocation-device-${otherDeviceId}`);
  await app.type("id:e2ee-revocation-recovery-key", begin.recoveryKey);
  await app.press("id:e2ee-revocation-start");
  await app.waitFor("id:e2ee-revocation-new-key");
  const newKeyTexts = app.texts("id:e2ee-revocation-new-key");
  expect(newKeyTexts[0].split(" ").length).toBe(12);
  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Unfinished revocation");
    return "Cancel";
  });
  await app.press("text:Sign out");
  await app.waitFor("text:Unfinished revocation", { state: "gone" });
  await app.press("id:e2ee-revocation-confirm");
  await app.waitFor("id:e2ee-revocation-success");
  expect(app.shows("text:Revocation completed. Other devices need to unlock again.")).toBe(true);
  const deleteRequest = app
    .requests()
    .find(
      (request) =>
        request.method === "DELETE" &&
        request.url.endsWith(`/api/e2ee/devices/${otherDeviceId}`),
    );
  expect(deleteRequest).toBeDefined();
  expect(createStorageBody).not.toBeNull();
  expect(createStorageBody!.expected_default_key_id).toBe(initialKeyId);
  expect(createStorageBody!.expected_secrets_revision).toBe(1);
  const newKeyId = String(createStorageBody!.key_id);
  expect(newKeyId).not.toBe(initialKeyId);
  expect(
    ((createStorageBody!.slots as Record<string, unknown>[]) ?? []).some(
      (slot) => slot.kind === "recovery",
    ),
  ).toBe(true);
  expect(crossSigningBody).not.toBeNull();
  expect(crossSigningBody!.expected_default_key_id).toBe(newKeyId);
  expect(crossSigningBody!.expected_keys).toEqual({
    master: null,
    self_signing: null,
    user_signing: null,
  });
  expect(crossSigningBody!.master_key).toBeDefined();
  expect(backupVersionBody).not.toBeNull();
  expect(backupVersionBody!.expected_default_key_id).toBe(newKeyId);
  expect(backupVersionBody!.expected_current_version).toBeNull();
  expect(signatures.length).toBeGreaterThanOrEqual(1);
  const saved = app.storage();
  const savedState = JSON.parse(saved[keys.stateKey] ?? "{}") as Record<string, unknown>;
  expect(savedState.own_keys).not.toBe(beforeOwnKeys);
  expect(savedState.revocation ?? null).toBeNull();
  const postRequests = app.requests().map((request) => `${request.method} ${new URL(request.url).pathname}`);
  expect(postRequests.indexOf(`DELETE /api/e2ee/devices/${otherDeviceId}`)).toBeLessThan(
    postRequests.indexOf("POST /api/e2ee/secret_storage/keys"),
  );
});
