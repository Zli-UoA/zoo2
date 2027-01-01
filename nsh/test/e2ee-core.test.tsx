import { expect, test } from "nsh/test";
import { E2eeStore, Zoo } from "zoo-native";

test("encrypts with Megolm and decrypts on another device through Olm", () => {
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
  const snapshot = {
    channel_id: "c1",
    membership_epoch: 1,
    user_ids: [userA, userB],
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
    },
    signatures: [keySignature(userA, sa.signature), keySignature(userB, sb.signature)],
    tofu_pins: {},
  };

  let evaluated = JSON.parse(
    a.megolmEvaluate("c1", JSON.stringify([snapshot])),
  ) as Record<string, unknown>;
  let newPins = evaluated.newPins as Record<string, unknown>[];
  expect(newPins.length).toBe(1);
  a.megolmSettlePins(JSON.stringify(newPins), "[]");
  evaluated = JSON.parse(
    a.megolmEvaluate("c1", JSON.stringify([snapshot])),
  ) as Record<string, unknown>;
  expect((evaluated.newPins as unknown[]).length).toBe(0);
  expect(evaluated.deviceCount).toBe(1);

  const start = JSON.parse(a.megolmStart("c1", Date.now())) as Record<string, unknown>;
  expect(start.pending).toBe(1);
  expect(start.claim).toEqual({ [userB]: [sb.deviceId] });
  const oneTimeKeyId = Object.keys(sb.oneTimeKeys)[0];
  const claimed = {
    [userB]: {
      [sb.deviceId]: { [oneTimeKeyId]: sb.oneTimeKeys[oneTimeKeyId] },
    },
  };
  const share = JSON.parse(
    a.megolmShare("c1", JSON.stringify(claimed)),
  ) as Record<string, unknown>;
  expect((share.missing as unknown[]).length).toBe(0);
  const messages = share.messages as Record<string, Record<string, unknown>>;
  expect(messages[userB][sb.deviceId]).toBeDefined();
  a.megolmMarkShared("c1", JSON.stringify([{ user_id: userB, device_id: sb.deviceId }]));

  const mentions = JSON.parse(
    Zoo.encryptedMentions("@bob hello", JSON.stringify({ [userB]: "bob" })),
  );
  expect(mentions.user_ids).toEqual([userB]);
  const attachmentPlaintext = new TextEncoder().encode("attachment from A");
  const encryptedAttachment = a.encryptAttachment(attachmentPlaintext);
  const attachmentFile = JSON.parse(encryptedAttachment.file) as Record<string, unknown>;
  const attachmentInfo = {
    attachment_id: "4c0d5c5e-6f2a-4c1e-9d7a-2f3b4c5d6e83",
    name: "note.txt",
    mimetype: "text/plain",
    size: attachmentPlaintext.byteLength,
    file: attachmentFile,
  };
  expect(a.decryptAttachment(encryptedAttachment.file, encryptedAttachment.ciphertext)).toEqual(
    attachmentPlaintext,
  );
  const encrypted = JSON.parse(
    a.megolmEncrypt(
      "c1",
      JSON.stringify({
        message_id: "m1",
        parent_id: null,
        revision: 0,
        body: "hello from encrypted",
        kind: "message",
        mentions,
        attachments: [attachmentInfo],
      }),
    ),
  ) as { ciphertext: Record<string, unknown>; epoch: number };
  expect(encrypted.epoch).toBe(1);
  expect(JSON.stringify(encrypted.ciphertext)).not.toContain("hello from encrypted");
  expect(JSON.stringify(encrypted.ciphertext)).not.toContain("note.txt");

  const query = {
    device_keys: snapshot.device_keys,
    master_keys: snapshot.master_keys,
    self_signing_keys: snapshot.self_signing_keys,
    user_signing_keys: snapshot.user_signing_keys,
    signatures: snapshot.signatures,
    tofu_pins: {},
  };
  const processed = JSON.parse(
    b.processToDevice(
      JSON.stringify([
        {
          id: "td1",
          sender_user_id: userA,
          type: "m.room.encrypted",
          content: messages[userB][sb.deviceId],
        },
      ]),
      JSON.stringify(query),
    ),
  ) as Record<string, unknown>;
  expect(processed.processed).toEqual(["td1"]);
  expect(processed.roomKeys).toBe(1);
  expect(processed.dropped).toBe(0);

  const row = {
    channel_id: "c1",
    message_id: "m1",
    parent_id: null,
    user_id: userA,
    message_kind: "message",
    epoch: encrypted.epoch,
    revision: 0,
    ciphertext: encrypted.ciphertext,
  };
  const decrypted = JSON.parse(b.decryptMessage(JSON.stringify(row))) as Record<string, unknown>;
  expect(decrypted.status).toBe("decrypted");
  expect(decrypted.body).toBe("hello from encrypted");
  expect(decrypted.sender).toBe("unverified");
  expect(decrypted.attachments).toEqual([attachmentInfo]);

  const restoredKey = b.storageKey();
  const restoredState = b.stateJson();
  const restored = new E2eeStore(userB, restoredState, restoredKey);
  expect(restored.deviceId()).toBe(sb.deviceId);
  expect(restored.secretsRevision()).toBe(1);
  const decryptedAgain = JSON.parse(
    restored.decryptMessage(JSON.stringify(row)),
  ) as Record<string, unknown>;
  expect(decryptedAgain.status).toBe("decrypted");
  expect(decryptedAgain.body).toBe("hello from encrypted");
  expect(decryptedAgain.attachments).toEqual([attachmentInfo]);
});

test("encrypts attachments with a fresh key and rejects tampered ciphertext", () => {
  const userA = "11111111-1111-4111-8111-111111111111";
  const store = new E2eeStore(userA, null, null);
  const plaintext = new Uint8Array([0, 1, 2, 253, 254, 255, 65, 66, 67]);
  const encrypted = store.encryptAttachment(plaintext);
  expect(encrypted.ciphertext.length).toBe(plaintext.length);
  expect(encrypted.ciphertext).not.toEqual(plaintext);
  const file = JSON.parse(encrypted.file) as Record<string, unknown>;
  expect(file.v).toBe("v2");
  const key = file.key as Record<string, unknown>;
  expect(key.kty).toBe("oct");
  expect(key.alg).toBe("A256CTR");
  expect(key.ext).toBe(true);
  expect(key.key_ops).toEqual(["encrypt", "decrypt"]);
  const k = key.k as string;
  expect(k.includes("+")).toBe(false);
  expect(k.includes("/")).toBe(false);
  expect(k.includes("=")).toBe(false);
  expect(store.decryptAttachment(encrypted.file, encrypted.ciphertext)).toEqual(plaintext);
  const tampered = encrypted.ciphertext.slice();
  tampered[0] ^= 1;
  expect(() => store.decryptAttachment(encrypted.file, tampered)).toThrow();
  const second = store.encryptAttachment(plaintext);
  const file2 = JSON.parse(second.file) as Record<string, unknown>;
  const key2 = file2.key as Record<string, unknown>;
  expect(key2.k).not.toBe(key.k);
  expect(file2.iv).not.toBe(file.iv);
  expect(second.ciphertext).not.toEqual(encrypted.ciphertext);
});

test("uploads room keys to the key backup and imports them on a new device", () => {
  const userA = "44444444-4444-4444-8444-444444444444";
  const userB = "55555555-5555-4555-8555-555555555555";
  const channelId = "66666666-6666-4666-8666-666666666666";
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
  evaluated = JSON.parse(
    b.megolmEvaluate(channelId, JSON.stringify([snapshotFor(userB)])),
  ) as Record<string, unknown>;
  expect(evaluated.deviceCount).toBe(1);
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
  const processedA = JSON.parse(
    a.processToDevice(
      JSON.stringify([
        {
          id: "td-to-a",
          sender_user_id: userB,
          type: "m.room.encrypted",
          content: messages[userA][infoA.deviceId],
        },
      ]),
      JSON.stringify({
        ...baseKeys,
        user_signing_keys: { [userA]: infoA.cross.user_signing_key },
      }),
    ),
  ) as Record<string, unknown>;
  expect(processedA.roomKeys).toBe(1);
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
  const uploadKey = (
    JSON.parse(a.deviceKeys()).keys as Record<string, string>
  )["curve25519:" + infoA.deviceId];
  const currentVersion = {
    version: "1",
    algorithm: "zoo.megolm_backup.v1.curve25519-aes-sha2",
    auth_data: planBackup.auth_data,
    count: 0,
    upload_key: uploadKey,
  };
  const prepared = JSON.parse(
    a.prepareBackupUpload(JSON.stringify(currentVersion), 1000),
  ) as Record<string, unknown>;
  expect(prepared.status).toBe("upload");
  expect(prepared.version).toBe("1");
  expect(typeof prepared.proof).toBe("string");
  const sessions = (prepared.body as Record<string, unknown>).sessions as unknown[];
  expect(sessions.length).toBe(1);
  a.backupUploadSucceeded(Number(prepared.uploadId));
  expect(
    (JSON.parse(a.prepareBackupUpload(JSON.stringify(currentVersion), 1000)) as Record<string, unknown>)
      .status,
  ).toBe("none");

  const c = new E2eeStore(userA, null, null);
  const deviceC = JSON.parse(c.deviceKeys()) as Record<string, unknown>;
  const keysForC = {
    ...baseKeys,
    device_keys: {
      [userA]: { [infoA.deviceId]: infoA.device, [c.deviceId()]: deviceC },
      [userB]: { [infoB.deviceId]: infoB.device },
    },
    user_signing_keys: { [userA]: infoA.cross.user_signing_key },
  };
  const secretStorage = {
    default_key_id: infoA.begin.keyId,
    keys: {
      [infoA.begin.keyId]: infoA.begin.secretStorageRequest.key,
    },
    secrets: infoA.begin.secretStorageRequest.secrets,
    secrets_revision: 1,
    slots: infoA.begin.secretStorageRequest.slots,
  };
  c.unlockWithRecoveryKey(JSON.stringify(secretStorage), infoA.begin.recoveryKey);
  c.planResume(
    JSON.stringify(keysForC),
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
  const importStart = JSON.parse(
    c.prepareBackupImport(JSON.stringify(currentVersion)),
  ) as Record<string, unknown>;
  expect(importStart.status).toBe("import");
  expect(importStart.version).toBe("1");
  expect(c.importBackupPage("1", JSON.stringify(sessions), null)).toBe(1);
  const decrypted = JSON.parse(
    c.decryptMessage(
      JSON.stringify({
        channel_id: channelId,
        message_id: "m-backup",
        parent_id: null,
        user_id: userB,
        message_kind: "message",
        epoch: encrypted.epoch,
        revision: 0,
        ciphertext: encrypted.ciphertext,
      }),
    ),
  ) as Record<string, unknown>;
  expect(decrypted.status).toBe("decrypted");
  expect(decrypted.body).toBe("Backup secret");
  expect(decrypted.sender).toBe("unauthenticated");
  expect(
    (JSON.parse(c.prepareBackupImport(JSON.stringify(currentVersion))) as Record<string, unknown>)
      .status,
  ).toBe("done");
});
