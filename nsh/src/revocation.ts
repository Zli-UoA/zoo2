import type { E2eeError, E2eeManager, RevocationScope, RevocationSummary } from "./e2ee";
import { asString, parseJsonObject, type Row } from "./types";

export class RevocationPendingError extends Error {
  constructor() {
    super("There is an unfinished revocation");
    this.name = "RevocationPendingError";
  }
}

export class RevocationConflictError extends Error {
  constructor(readonly code: string) {
    super(`Revocation conflicted with another device (${code})`);
    this.name = "RevocationConflictError";
  }
}

export class RevocationRestartError extends Error {
  constructor() {
    super("The revocation must be started again");
    this.name = "RevocationRestartError";
  }
}

export class RevocationChangedError extends Error {
  constructor() {
    super("The revocation was replaced by another one");
    this.name = "RevocationChangedError";
  }
}

export interface RevocationIntent {
  scope: RevocationScope;
  deleted_devices: string[];
}

const STAGES = [
  "prepared",
  "secret_storage_saved",
  "cross_signing_saved",
  "signatures_saved",
  "backup_created",
  "migrated",
  "verified",
] as const;

function stageAtLeast(summary: RevocationSummary, stage: (typeof STAGES)[number]): boolean {
  return STAGES.indexOf(summary.stage) >= STAGES.indexOf(stage);
}

function statusOf(error: unknown): number | undefined {
  return (error as E2eeError | null)?.status;
}

function codeOf(error: unknown): string | undefined {
  return (error as E2eeError | null)?.code;
}

function isNotFound(error: unknown): boolean {
  return statusOf(error) === 404;
}

function isConflict(error: unknown): boolean {
  return statusOf(error) === 409;
}

export function revocationErrorMessage(error: unknown, t: (key: any) => string): string {
  const code = codeOf(error);
  if (error instanceof RevocationPendingError) return t("e2ee.revocation.pending");
  if (error instanceof RevocationRestartError) return t("e2ee.revocation.restart");
  if (error instanceof RevocationConflictError) return t("e2ee.revocation.conflict");
  if (error instanceof RevocationChangedError) return t("e2ee.revocation.changed");
  if (code === "RevocationRestart") return t("e2ee.revocation.restart");
  if (code === "RevocationChanged") return t("e2ee.revocation.changed");
  if (code === "RevocationPending") return t("e2ee.revocation.pending");
  if (code === "E2EE_REAUTH_REQUIRED") return t("e2ee.errors.reauthRequired");
  if (code === "ServerKeyMismatch") return t("e2ee.revocation.mismatch");
  if (error instanceof Error && error.name === "BrowserAuthError") return error.message;
  return error instanceof Error ? error.message : String(error);
}

async function listAllPins(manager: E2eeManager): Promise<Row[]> {
  const pins: Row[] = [];
  let after: string | null = null;
  for (let page = 0; page < 1000; page += 1) {
    const query = after ? `?after=${encodeURIComponent(after)}&limit=1000` : "?limit=1000";
    const raw = parseJsonObject(await manager.requestRaw(`/api/e2ee/tofu_pins${query}`)) ?? {};
    if (Array.isArray(raw.pins)) {
      for (const entry of raw.pins) {
        const pin = parseJsonObject(entry);
        if (pin) pins.push(pin);
      }
    }
    const next = asString(raw.next);
    if (!next || next === after) return pins;
    after = next;
  }
  return pins;
}

async function listBackupSessions(manager: E2eeManager, version: string): Promise<Row[] | null> {
  const rows: Row[] = [];
  let after: string | null = null;
  for (let page = 0; page < 1000; page += 1) {
    const params = new URLSearchParams({ version });
    if (after) params.set("after", after);
    let raw: unknown;
    try {
      raw = await manager.requestRaw(`/api/e2ee/key_backup/keys?${params.toString()}`);
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
    const object = parseJsonObject(raw) ?? {};
    if (Array.isArray(object.sessions)) {
      for (const entry of object.sessions) {
        const row = parseJsonObject(entry);
        if (row) rows.push(row);
      }
    }
    const next = asString(object.next);
    if (!next || next === after) return rows;
    after = next;
  }
  return rows;
}

async function getBackupVersion(manager: E2eeManager, version: string): Promise<Row | null> {
  try {
    return parseJsonObject(
      await manager.requestRaw(`/api/e2ee/key_backup/versions/${encodeURIComponent(version)}`),
    );
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

export async function revocationIntent(manager: E2eeManager): Promise<RevocationIntent | null> {
  const intent = await manager.revocationIntent();
  if (!intent) return null;
  const scope = intent.scope === "full" ? "full" : intent.scope === "device_only" ? "device_only" : null;
  if (!scope) return null;
  const deleted = Array.isArray(intent.deleted_devices)
    ? intent.deleted_devices.filter((item): item is string => typeof item === "string")
    : [];
  return { scope, deleted_devices: deleted };
}

/** 失効の手順 1：選んだ端末を削除する。存在しない端末（やり直し）は成功として扱う。 */
export async function deleteDevicesForRevocation(
  manager: E2eeManager,
  deviceIds: string[],
): Promise<void> {
  for (const deviceId of deviceIds) {
    try {
      await manager.requestData(`/api/e2ee/devices/${encodeURIComponent(deviceId)}`, {
        method: "DELETE",
      });
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }
}

/** 失効を始める前に、リカバリーキーが今の SSSS を開けるか確かめる。 */
export async function validateRevocationRecoveryKey(
  manager: E2eeManager,
  recoveryKey: string,
): Promise<Row> {
  const storage = parseJsonObject(await manager.requestRaw("/api/e2ee/secret_storage")) ?? {};
  if (!asString(storage.default_key_id)) {
    throw Object.assign(new Error("Encryption is not set up"), { code: "not_set_up" });
  }
  await manager.checkRevocationRecoveryKey(recoveryKey.trim(), storage);
  return storage;
}

export async function beginRevocation(
  manager: E2eeManager,
  userId: string,
  input: {
    scope: RevocationScope;
    recoveryKey: string;
    secretStorage: Row;
    deletedDevices: string[];
    replacing?: string | null;
  },
): Promise<RevocationSummary> {
  const keysQuery = await manager.queryKeys([userId]);
  const versions = parseJsonObject(await manager.requestRaw("/api/e2ee/key_backup/versions")) ?? {
    versions: [],
  };
  const pins = await listAllPins(manager);
  const targets = new Set<string>();
  for (const pin of pins) {
    const target = asString(pin.target_user_id);
    if (target && target !== userId) targets.add(target);
  }
  for (const user of manager.trustRecordedUsers()) {
    if (user !== userId) targets.add(user);
  }
  const targetsQuery = targets.size > 0 ? await manager.queryKeys([...targets]) : {};
  try {
    return await manager.revocationBegin({
      scope: input.scope,
      recoveryKey: input.recoveryKey.trim(),
      secretStorage: input.secretStorage,
      keysQuery,
      versions,
      pins,
      targetsQuery,
      deletedDevices: input.deletedDevices,
      replacing: input.replacing ?? null,
    });
  } catch (error) {
    const code = codeOf(error);
    if (code === "RevocationPending") throw new RevocationPendingError();
    if (code === "ServerKeyMismatch") throw error;
    throw error;
  }
}

export async function resumeRevocation(
  manager: E2eeManager,
  recoveryKey: string,
): Promise<RevocationSummary> {
  const status = await manager.revocationStatus();
  if (!status) throw new Error("There is no revocation to resume");
  const storage = parseJsonObject(await manager.requestRaw("/api/e2ee/secret_storage")) ?? {};
  try {
    return await manager.revocationResume(recoveryKey.trim(), storage, status.revocation_id);
  } catch (error) {
    const code = codeOf(error);
    if (code === "RevocationRestart") throw new RevocationRestartError();
    if (code === "RevocationChanged") throw new RevocationChangedError();
    throw error;
  }
}

export function newRevocationRecoveryKey(manager: E2eeManager): string {
  return manager.revocationNewRecoveryKey();
}

export async function abandonRevocation(
  manager: E2eeManager,
  expectedId?: string | null,
): Promise<void> {
  try {
    await manager.revocationAbandon(expectedId ?? null);
  } catch (error) {
    if (codeOf(error) === "RevocationChanged") throw new RevocationChangedError();
    throw error;
  }
}

/** 記録した段の続きから、失効を最後まで保存する。 */
export async function continueRevocation(
  manager: E2eeManager,
  userId: string,
  onProgress?: (summary: RevocationSummary) => void,
): Promise<RevocationSummary> {
  const initial = await manager.revocationStatus();
  if (!initial) throw new Error("There is no revocation to continue");
  let summary: RevocationSummary = initial;
  const refresh = async () => {
    const next = await manager.revocationStatus();
    if (next) summary = next;
    onProgress?.(summary);
  };
  let secretsRevision: number | null = null;
  const withConflict = async <T>(task: () => Promise<T>): Promise<T> => {
    try {
      return await task();
    } catch (error) {
      if (isConflict(error)) {
        throw new RevocationConflictError(codeOf(error) ?? "CONFLICT");
      }
      throw error;
    }
  };

  if (!stageAtLeast(summary, "secret_storage_saved")) {
    const body = await manager.revocationSecretStorageRequest();
    try {
      const data = parseJsonObject(
        await withConflict(() =>
          summary.scope === "full"
            ? manager.requestDataWithReauth("/api/e2ee/secret_storage/keys", {
                method: "POST",
                body: JSON.stringify(body),
              })
            : manager.requestDataWithReauth("/api/e2ee/secret_storage/secrets", {
                method: "POST",
                body: JSON.stringify(body),
              }),
        ),
      ) ?? {};
      secretsRevision =
        typeof data.secrets_revision === "number" ? data.secrets_revision : null;
    } catch (error) {
      if (!(error instanceof RevocationConflictError) || error.code !== "E2EE_SSSS_CONFLICT") {
        throw error;
      }
      const current = parseJsonObject(await manager.requestRaw("/api/e2ee/secret_storage")) ?? {};
      if (summary.scope === "full" && asString(current.default_key_id) !== summary.key_id) {
        throw error;
      }
      secretsRevision =
        typeof current.secrets_revision === "number" ? current.secrets_revision : null;
    }
    summary = await manager.revocationSecretStorageSaved(secretsRevision);
    onProgress?.(summary);
  }
  if (secretsRevision === null) {
    const current = parseJsonObject(await manager.requestRaw("/api/e2ee/secret_storage")) ?? {};
    secretsRevision =
      typeof current.secrets_revision === "number" ? current.secrets_revision : null;
  }

  if (!stageAtLeast(summary, "cross_signing_saved")) {
    const body = await manager.revocationCrossSigningRequest();
    await withConflict(() =>
      manager.requestDataWithReauth("/api/e2ee/cross_signing/keys", {
        method: "POST",
        body: JSON.stringify(body),
      }),
    );
    summary = await manager.revocationCrossSigningSaved(secretsRevision);
    onProgress?.(summary);
  }

  if (!stageAtLeast(summary, "signatures_saved")) {
    const own = await manager.revocationSignatures();
    await withConflict(() =>
      manager.requestDataWithReauth("/api/e2ee/cross_signing/signatures", {
        method: "POST",
        body: JSON.stringify({ signatures: [own.device] }),
      }),
    );
    let signatures = own;
    for (let attempt = 0; ; attempt += 1) {
      if (summary.resigned_master_keys.length > 0) {
        const currentKeys = await manager.queryKeys([...summary.resigned_master_keys]);
        const masterKeys = parseJsonObject(currentKeys.master_keys) ?? {};
        await manager.revocationDropStaleMasterKeys(masterKeys);
        await refresh();
        signatures = await manager.revocationSignatures();
      }
      try {
        if (signatures.master_keys.length > 0) {
          await withConflict(() =>
            manager.requestDataWithReauth("/api/e2ee/cross_signing/signatures", {
              method: "POST",
              body: JSON.stringify({ signatures: signatures.master_keys }),
            }),
          );
        }
        break;
      } catch (error) {
        if (!isNotFound(error) || attempt >= 2) throw error;
      }
    }
    if (signatures.pins.length > 0) {
      const pins = signatures.pins.map((pin) => ({
        target_user_id: pin.target_user_id,
        master_key: pin.master_key,
        signatures: pin.signatures,
      }));
      await withConflict(() =>
        manager.requestDataWithReauth("/api/e2ee/tofu_pins", {
          method: "POST",
          body: JSON.stringify({ pins, replace: true }),
        }),
      );
    }
    summary = await manager.revocationAdvance("signatures_saved");
    onProgress?.(summary);
  }

  if (!stageAtLeast(summary, "backup_created")) {
    const body = await manager.revocationBackupVersionRequest();
    const data = parseJsonObject(
      await withConflict(() =>
        manager.requestDataWithReauth("/api/e2ee/key_backup/versions", {
          method: "POST",
          body: JSON.stringify(body),
        }),
      ),
    ) ?? {};
    const version = asString(data.version);
    if (!version) throw new Error("Backup version number was not returned");
    summary = await manager.revocationBackupCreated(version);
    onProgress?.(summary);
  }

  if (!stageAtLeast(summary, "migrated")) {
    const newVersion = summary.new_backup_version;
    if (!newVersion) throw new Error("New backup version is missing");
    const versions = parseJsonObject(await manager.requestRaw("/api/e2ee/key_backup/versions")) ?? {
      versions: [],
    };
    const migrate = await manager.revocationVersionsToMigrate(versions);
    let proof: string | null | undefined;
    for (const version of migrate) {
      const rows = await listBackupSessions(manager, version);
      if (rows === null) continue;
      const result = await manager.revocationReencrypt(version, rows);
      if (proof === undefined) {
        const target = await getBackupVersion(manager, newVersion);
        if (target && "upload_key" in target && typeof target.upload_key !== "string") {
          throw new Error(`Backup version ${newVersion} has an invalid upload_key`);
        }
        const uploadKey = target ? asString(target.upload_key) : null;
        proof = uploadKey ? manager.revocationUploadProof(uploadKey, newVersion) : null;
      }
      const uploadProof = proof;
      const params = new URLSearchParams({
        version: newVersion,
        secrets_revision: String(secretsRevision ?? 0),
      });
      await withConflict(() =>
        manager.requestData(`/api/e2ee/key_backup/keys?${params.toString()}`, {
          method: "POST",
          headers: uploadProof ? { "X-Zoo-Backup-Proof": uploadProof } : undefined,
          body: JSON.stringify({ sessions: result.rows }),
        }),
      );
      try {
        await manager.requestData(
          `/api/e2ee/key_backup/versions/${encodeURIComponent(version)}`,
          { method: "DELETE" },
        );
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
    }
    summary = await manager.revocationAdvance("migrated");
    onProgress?.(summary);
  }

  const [secretStorage, keysQuery, currentVersion] = await Promise.all([
    manager.requestRaw("/api/e2ee/secret_storage"),
    manager.queryKeys([userId]),
    manager.requestRaw("/api/e2ee/key_backup/versions/current").catch((error) => {
      if (isNotFound(error)) return {};
      throw error;
    }),
  ]);
  await manager.revocationVerify(
    parseJsonObject(secretStorage) ?? {},
    keysQuery,
    parseJsonObject(currentVersion) ?? {},
  );
  return { ...summary, stage: "verified" };
}
