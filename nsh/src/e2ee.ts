import { E2eeStore, Zoo } from "zoo-native";
import { secretStore } from "./secureStore";
import {
  asString,
  parseJsonObject,
  type EncryptedAttachmentInfo,
  type EncryptedFile,
  type Row,
} from "./types";

export type E2eeStatus =
  | "unavailable"
  | "loading"
  | "needs_setup"
  | "locked"
  | "unlocked"
  | "error";

export interface E2eeError extends Error {
  status?: number;
  code?: string;
  body?: Record<string, unknown>;
}

export interface E2eeCallbacks {
  api(path: string, init?: RequestInit): Promise<Response>;
  baseUrl(): string;
  userId(): string;
  displayName: string;
  /** 直前の再認証で得た ID トークン。開発用サーバーなど再認証が要らない環境では `null`。 */
  reauth?: () => Promise<string | null>;
  onBackupImported?(): void;
  /** 他のユーザーの検証（SAS / QR）の状態が変わった。 */
  onSasChanged?(): void;
}

export type RevocationScope = "device_only" | "full";

export type RevocationStage =
  | "prepared"
  | "secret_storage_saved"
  | "cross_signing_saved"
  | "signatures_saved"
  | "backup_created"
  | "migrated"
  | "verified";

export interface RevocationSummary {
  scope: RevocationScope;
  stage: RevocationStage;
  deleted_devices: string[];
  resigned_users: string[];
  resigned_master_keys: string[];
  notes: Record<string, string[]>;
  versions_without_key: string[];
  key_id: string;
  new_backup_version: string | null;
  dropped_sessions: number;
  revocation_id: string;
}

export interface RevocationSignatures {
  device: Row;
  master_keys: Row[];
  pins: Row[];
}

export interface E2eeKeySlot {
  id: string;
  kind: "passkey" | "recovery";
  label: string | null;
  created_at: string | null;
  last_used_at: string | null;
}

export type SasPhase =
  | "requested"
  | "incoming"
  | "choose_method"
  | "qr_scanned"
  | "qr_confirm"
  | "exchanging"
  | "compare"
  | "confirmed"
  | "done"
  | "cancelled";

export interface SasView {
  transaction_id: string;
  their_user_id: string;
  their_device_id: string | null;
  we_requested: boolean;
  started_at: number;
  phase: SasPhase;
  emoji: number[] | null;
  cancel: { code: string; by_us: boolean } | null;
  verified_master_key: string | null;
  method: "sas" | "qr" | null;
  qr_code: boolean;
  qr: { size: number; rows: string[] } | null;
  can_scan_qr_code: boolean;
  can_start_sas: boolean;
}

export interface SasOutgoing {
  type: string;
  content: Row;
  devices: Row[];
}

export interface SasUpdate {
  view: SasView;
  outgoing: SasOutgoing[];
}

export type SasScanResult = "accepted" | "retry" | "noQr";

function decodeStoreError(error: unknown): Error {
  const text = error instanceof Error ? error.message : String(error);
  const separator = text.indexOf("|");
  if (separator > 0) {
    const code = text.slice(0, separator);
    if (/^[A-Za-z][A-Za-z0-9_]*$/.test(code)) {
      return makeError(text.slice(separator + 1), undefined, code);
    }
  }
  return error instanceof Error ? error : new Error(text);
}

interface E2eeStorage {
  stateKey: string;
  keyKey: string;
}

function hashUrl(value: string): string {
  let hash = 5381;
  for (let index = 0; index < value.length; index += 1) {
    hash = ((hash << 5) + hash + value.charCodeAt(index)) >>> 0;
  }
  return hash.toString(36);
}

export function e2eeStorageKeys(baseUrl: string, userId: string): E2eeStorage {
  const prefix = `zoo.nsh.e2ee.${hashUrl(baseUrl)}.${userId}`;
  return { stateKey: `${prefix}.state`, keyKey: `${prefix}.key` };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function isE2eeUserId(userId: string): boolean {
  return UUID.test(userId) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(userId);
}

function makeError(message: string, status?: number, code?: string, body?: Record<string, unknown>): E2eeError {
  return Object.assign(new Error(message), { status, code, body });
}

function unwrapData(raw: unknown): unknown {
  const object = parseJsonObject(raw);
  if (object && "data" in object && ("txid" in object || Object.keys(object).length <= 2)) {
    return object.data;
  }
  return raw;
}

function parseCounts(data: unknown): { oneTime: number; hasFallback: boolean } {
  const object = parseJsonObject(data) ?? {};
  const counts = parseJsonObject(object.one_time_key_counts) ?? {};
  const oneTime = Number(asString(counts.signed_curve25519) ?? "0") || 0;
  const types = Array.isArray(object.unused_fallback_key_types)
    ? object.unused_fallback_key_types
    : [];
  return { oneTime, hasFallback: types.includes("signed_curve25519") };
}

function parseToDeviceRow(row: Row) {
  const text = (key: string): string => asString(row[key]) ?? "";
  const rawContent = row.content;
  let content: unknown = null;
  if (typeof rawContent === "string") {
    try {
      content = JSON.parse(rawContent);
    } catch {
      content = null;
    }
  } else if (rawContent && typeof rawContent === "object") {
    content = rawContent;
  }
  return {
    id: text("id"),
    sender_user_id: text("sender_user_id"),
    type: text("type"),
    content,
  };
}

function parseSasUpdate(value: unknown): SasUpdate | null {
  const object = parseJsonObject(value);
  const view = parseJsonObject(object?.view);
  if (!object || !view || typeof view.transaction_id !== "string") return null;
  const rawOutgoing = Array.isArray(object.outgoing) ? object.outgoing : [];
  const outgoing: SasOutgoing[] = [];
  for (const entry of rawOutgoing) {
    const item = parseJsonObject(entry);
    if (item && typeof item.type === "string" && Array.isArray(item.devices)) {
      outgoing.push(item as unknown as SasOutgoing);
    }
  }
  return { view: view as unknown as SasView, outgoing };
}

export class E2eeManager {
  readonly store: E2eeStore;
  readonly userId: string;
  private readonly storage: E2eeStorage;
  private readonly callbacks: E2eeCallbacks;
  private pendingSetup: { request: unknown; keyId: string; mode: "setup" | "reset" } | null = null;
  private reauthToken: { token: string; at: number } | null = null;
  private channelLocks = new Map<string, Promise<unknown>>();
  private backupSync: Promise<void> | null = null;
  private pendingVerificationOutgoing: SasOutgoing[] = [];
  private verificationSending: Promise<void> | null = null;
  private verificationRetryTimer: ReturnType<typeof setTimeout> | null = null;

  private constructor(store: E2eeStore, callbacks: E2eeCallbacks, storage: E2eeStorage) {
    this.store = store;
    this.callbacks = callbacks;
    this.userId = callbacks.userId();
    this.storage = storage;
  }

  static async open(callbacks: E2eeCallbacks, baseUrl: string): Promise<E2eeManager> {
    const userId = callbacks.userId();
    const storage = e2eeStorageKeys(baseUrl, userId);
    let stateJson: string | null = null;
    let storageKey: string | null = null;
    try {
      stateJson = await secretStore().read(storage.stateKey);
      storageKey = await secretStore().read(storage.keyKey);
    } catch {
      // Storage failure behaves like a new device; the session will surface the error.
    }
    let store: E2eeStore;
    try {
      store = new E2eeStore(userId, stateJson, storageKey);
    } catch (error) {
      if (!stateJson) throw error;
      // A corrupted or mismatched local store must not silently reuse another account's keys.
      store = new E2eeStore(userId, null, null);
    }
    const manager = new E2eeManager(store, callbacks, storage);
    await manager.save();
    return manager;
  }

  get deviceId(): string {
    return this.store.deviceId();
  }

  async save(): Promise<void> {
    const state = this.store.stateJson();
    const key = this.store.storageKey();
    try {
      await secretStore().write(this.storage.keyKey, key);
      await secretStore().write(this.storage.stateKey, state);
    } catch {
      // The state is still live in memory; the next operation retries persisting it.
    }
  }

  async clearStorage(): Promise<void> {
    this.reauthToken = null;
    this.pendingSetup = null;
    this.pendingVerificationOutgoing = [];
    if (this.verificationRetryTimer !== null) {
      clearTimeout(this.verificationRetryTimer);
      this.verificationRetryTimer = null;
    }
    try {
      await secretStore().remove(this.storage.stateKey);
      await secretStore().remove(this.storage.keyKey);
    } catch {
      // Ignore storage failures during sign-out.
    }
  }

  async requestRaw(path: string, init: RequestInit = {}): Promise<unknown> {
    const response = await this.callbacks.api(path, init);
    const text = await response.text();
    let parsed: unknown = null;
    if (text.trim() !== "") {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    if (!response.ok) {
      const object = parseJsonObject(parsed) ?? {};
      const message =
        asString(object.error) ?? asString(object.message) ?? `HTTP ${response.status}`;
      throw makeError(message, response.status, asString(object.code) ?? undefined, object);
    }
    return parsed;
  }

  async requestData(path: string, init: RequestInit = {}): Promise<unknown> {
    return unwrapData(await this.requestRaw(path, init));
  }

  private async reauthTokenFor(force = false): Promise<string | null> {
    if (!this.callbacks.reauth) return null;
    if (
      !force &&
      this.reauthToken &&
      Date.now() - this.reauthToken.at < 4 * 60 * 1000
    ) {
      return this.reauthToken.token;
    }
    const token = await this.callbacks.reauth();
    this.reauthToken = token ? { token, at: Date.now() } : null;
    return token;
  }

  private reauthInit(init: RequestInit, token: string | null): RequestInit {
    if (!token) return init;
    const headers: Record<string, string> = {
      ...(init.headers as Record<string, string> | undefined),
    };
    headers["X-Zoo-Reauth"] = token;
    return { ...init, headers };
  }

  /** 直前の再認証が要る要求。403 `E2EE_REAUTH_REQUIRED` なら新しいトークンで 1 回だけやり直す。 */
  async requestWithReauth(path: string, init: RequestInit = {}): Promise<unknown> {
    let token = await this.reauthTokenFor();
    try {
      return await this.requestRaw(path, this.reauthInit(init, token));
    } catch (error) {
      if ((error as E2eeError).code === "E2EE_REAUTH_REQUIRED") {
        this.reauthToken = null;
        const fresh = await this.reauthTokenFor(true);
        if (fresh !== null) {
          return await this.requestRaw(path, this.reauthInit(init, fresh));
        }
      }
      throw error;
    }
  }

  async requestDataWithReauth(path: string, init: RequestInit = {}): Promise<unknown> {
    return unwrapData(await this.requestWithReauth(path, init));
  }

  async checkStatus(): Promise<E2eeStatus> {
    if (this.store.hasOwnKeys() && !this.store.needsUnlock()) return "unlocked";
    if (this.store.hasOwnKeys()) return "locked";
    try {
      const raw = parseJsonObject(await this.requestRaw("/api/e2ee/secret_storage")) ?? {};
      return asString(raw.default_key_id) ? "locked" : "needs_setup";
    } catch (error) {
      const status = (error as E2eeError).status;
      if (status === 401 || status === 403) return "error";
      return "locked";
    }
  }

  async start(): Promise<void> {
    await this.ensureRegistered();
  }

  async ensureRegistered(): Promise<void> {
    if (!this.store.isRegistered()) {
      const request = parseJsonObject(JSON.parse(this.store.registrationRequest()));
      if (!request) throw new Error("Invalid registration request");
      request.display_name = this.callbacks.displayName;
      const data = await this.requestData("/api/e2ee/devices", {
        method: "POST",
        body: JSON.stringify(request),
      });
      this.store.markRegistered();
      await this.save();
      await this.replenishKeys(parseCounts(data));
      return;
    }
    await this.replenishKeys();
  }

  async replenishKeys(counts?: { oneTime: number; hasFallback: boolean }): Promise<void> {
    let current = counts;
    if (!current) {
      const data = await this.requestData("/api/e2ee/keys/upload", {
        method: "POST",
        body: JSON.stringify({
          device_id: this.store.deviceId(),
          one_time_keys: {},
          fallback_keys: {},
        }),
      });
      current = parseCounts(data);
    }
    const uploadJson = this.store.prepareKeyUpload(current.oneTime, current.hasFallback);
    if (uploadJson) {
      const upload = parseJsonObject(JSON.parse(uploadJson)) ?? {};
      await this.requestData("/api/e2ee/keys/upload", {
        method: "POST",
        body: JSON.stringify({
          device_id: this.store.deviceId(),
          one_time_keys: upload.one_time_keys ?? {},
          fallback_keys: upload.fallback_keys ?? {},
        }),
      });
      this.store.markKeysPublished();
    }
    await this.save();
  }

  async queryKeys(userIds: string[]): Promise<Row> {
    const merged: Row = {
      device_keys: {},
      master_keys: {},
      self_signing_keys: {},
      user_signing_keys: {},
      tofu_pins: {},
      signatures: [],
    };
    const unique = [...new Set(userIds.filter((id) => id !== ""))];
    for (let offset = 0; offset < unique.length; offset += 50) {
      const chunk = unique.slice(offset, offset + 50);
      const raw = await this.requestRaw("/api/e2ee/keys/query", {
        method: "POST",
        body: JSON.stringify({ user_ids: chunk }),
      });
      const response = parseJsonObject(raw) ?? {};
      for (const field of [
        "device_keys",
        "master_keys",
        "self_signing_keys",
        "user_signing_keys",
        "tofu_pins",
      ]) {
        const incoming = parseJsonObject(response[field]);
        const target = parseJsonObject(merged[field]) ?? {};
        if (incoming) Object.assign(target, incoming);
        merged[field] = target;
      }
      if (Array.isArray(response.signatures)) {
        (merged.signatures as unknown[]).push(...response.signatures);
      }
    }
    return merged;
  }

  async processToDeviceRows(rows: unknown[]): Promise<{
    processed: string[];
    roomKeys: number;
    dropped: number;
    newOlmSessions: number;
    verificationUpdates: SasUpdate[];
  }> {
    const input = rows
      .map((row) => parseJsonObject(row))
      .filter((row): row is Row => row !== null)
      .map(parseToDeviceRow)
      .filter((row) => row.id !== "");
    input.sort((a, b) => a.id.length - b.id.length || a.id.localeCompare(b.id));
    const senders = [...new Set(input.map((row) => row.sender_user_id).filter(Boolean))];
    senders.push(this.userId);
    const query = await this.queryKeys(senders);
    const parsed = JSON.parse(
      this.store.processToDevice(JSON.stringify(input), JSON.stringify(query), Date.now()),
    ) as {
      processed: string[];
      roomKeys: number;
      dropped: number;
      newOlmSessions: number;
      verificationUpdates?: unknown[];
    };
    const verificationUpdates = Array.isArray(parsed.verificationUpdates)
      ? parsed.verificationUpdates
          .map(parseSasUpdate)
          .filter((update): update is SasUpdate => update !== null)
      : [];
    const result = { ...parsed, verificationUpdates };
    await this.save();
    if (result.processed.length > 0) {
      await this.requestData("/api/e2ee/to_device/ack", {
        method: "POST",
        body: JSON.stringify({
          device_id: this.store.deviceId(),
          ids: result.processed,
        }),
      });
      this.store.acknowledged(JSON.stringify(result.processed));
      await this.save();
    }
    if (result.newOlmSessions > 0) {
      try {
        await this.replenishKeys();
      } catch {
        // Key replenishment retries on the next device startup.
      }
    }
    if (result.roomKeys > 0) this.requestBackupSync();
    if (result.verificationUpdates.length > 0) {
      const outgoing = result.verificationUpdates.flatMap((update) => update.outgoing);
      this.enqueueVerificationOutgoing(outgoing);
      this.callbacks.onSasChanged?.();
    }
    return result;
  }

  private storeSasCall(run: () => string): string {
    try {
      return run();
    } catch (error) {
      throw decodeStoreError(error);
    }
  }

  private async finishSas(raw: string): Promise<SasUpdate> {
    const update = parseSasUpdate(JSON.parse(raw));
    if (!update) throw new Error("Invalid SAS update");
    await this.save();
    await this.deliverVerificationOutgoing(update.outgoing);
    this.callbacks.onSasChanged?.();
    return update;
  }

  private async deliverVerificationOutgoing(outgoing: SasOutgoing[]): Promise<void> {
    for (const item of outgoing) {
      let encrypted =
        parseJsonObject(
          JSON.parse(this.store.sasEncrypt(JSON.stringify(item), "null")),
        ) ?? {};
      const claim = parseJsonObject(encrypted.claim) ?? {};
      if (Object.keys(claim).length > 0) {
        const claimed = await this.claimKeys(claim);
        encrypted =
          parseJsonObject(
            JSON.parse(
              this.store.sasEncrypt(JSON.stringify(item), JSON.stringify(claimed)),
            ),
          ) ?? {};
      }
      await this.save();
      const missing = Array.isArray(encrypted.missing) ? encrypted.missing : [];
      if (missing.length > 0) {
        throw makeError("Some devices could not be reached", undefined, "sendFailed");
      }
      const batches = Array.isArray(encrypted.batches) ? encrypted.batches : [];
      for (const rawBatch of batches) {
        const batch = parseJsonObject(rawBatch) ?? {};
        const undelivered = await this.sendToDevice(batch);
        if (undelivered.length > 0) {
          throw makeError("Some devices could not be reached", undefined, "sendFailed");
        }
      }
    }
  }

  private enqueueVerificationOutgoing(outgoing: SasOutgoing[]): void {
    if (outgoing.length === 0) return;
    this.pendingVerificationOutgoing.push(...outgoing);
    this.kickVerificationOutgoing();
  }

  private kickVerificationOutgoing(): void {
    if (this.verificationSending) return;
    const task = (async () => {
      while (this.pendingVerificationOutgoing.length > 0) {
        const next = this.pendingVerificationOutgoing[0];
        try {
          await this.deliverVerificationOutgoing([next]);
        } catch {
          if (this.verificationRetryTimer === null) {
            this.verificationRetryTimer = setTimeout(() => {
              this.verificationRetryTimer = null;
              this.verificationSending = null;
              this.kickVerificationOutgoing();
            }, 5000);
          }
          return;
        }
        this.pendingVerificationOutgoing.shift();
      }
      this.callbacks.onSasChanged?.();
    })().finally(() => {
      if (this.verificationSending === task) this.verificationSending = null;
    });
    this.verificationSending = task;
  }

  /** 進行中の他のユーザーの検証（SAS / QR）。 */
  async sasList(): Promise<SasView[]> {
    try {
      const parsed = JSON.parse(this.store.sasViews()) as unknown;
      return Array.isArray(parsed) ? (parsed as SasView[]) : [];
    } catch (error) {
      throw decodeStoreError(error);
    }
  }

  async sasRequest(theirUserId: string): Promise<SasUpdate> {
    const query = await this.queryKeys([theirUserId]);
    const raw = this.storeSasCall(() =>
      this.store.sasRequest(theirUserId, JSON.stringify(query), Date.now()),
    );
    return await this.finishSas(raw);
  }

  async sasAccept(transactionId: string): Promise<SasUpdate> {
    const raw = this.storeSasCall(() => this.store.sasAccept(transactionId));
    return await this.finishSas(raw);
  }

  async sasStartSas(transactionId: string): Promise<SasUpdate> {
    const raw = this.storeSasCall(() => this.store.sasStartSas(transactionId));
    return await this.finishSas(raw);
  }

  async sasConfirm(transactionId: string): Promise<SasUpdate> {
    const raw = this.storeSasCall(() => this.store.sasConfirm(transactionId));
    return await this.finishSas(raw);
  }

  async sasConfirmQr(transactionId: string): Promise<SasUpdate> {
    const raw = this.storeSasCall(() => this.store.sasConfirmQr(transactionId));
    return await this.finishSas(raw);
  }

  async sasMismatch(transactionId: string): Promise<SasUpdate> {
    const raw = this.storeSasCall(() => this.store.sasMismatch(transactionId));
    return await this.finishSas(raw);
  }

  async sasCancel(transactionId: string): Promise<SasUpdate> {
    const raw = this.storeSasCall(() => this.store.sasCancel(transactionId));
    return await this.finishSas(raw);
  }

  sasForget(transactionId: string): void {
    this.store.sasForget(transactionId);
    this.callbacks.onSasChanged?.();
  }

  async sasExpire(): Promise<SasUpdate[]> {
    const raw = this.storeSasCall(() => this.store.sasExpire(Date.now()));
    const parsed = JSON.parse(raw) as unknown;
    const updates: SasUpdate[] = [];
    for (const value of Array.isArray(parsed) ? parsed : []) {
      const update = parseSasUpdate(value);
      if (!update) continue;
      updates.push(update);
      try {
        await this.deliverVerificationOutgoing(update.outgoing);
      } catch {
        this.enqueueVerificationOutgoing(update.outgoing);
      }
    }
    if (updates.length > 0) this.callbacks.onSasChanged?.();
    return updates;
  }

  async sasScanQr(
    transactionId: string,
    imageBytes: Uint8Array,
  ): Promise<{ status: SasScanResult; update?: SasUpdate }> {
    let decoded: Uint8Array | null = null;
    try {
      decoded = Zoo.decodeQrImage(imageBytes);
    } catch {
      decoded = null;
    }
    if (!decoded || decoded.byteLength === 0) return { status: "noQr" };
    try {
      const raw = this.storeSasCall(() => this.store.sasScanQr(transactionId, decoded!));
      const update = await this.finishSas(raw);
      return { status: "accepted", update };
    } catch (error) {
      if ((error as E2eeError).code === "SasRetry") return { status: "retry" };
      throw error;
    }
  }

  async sasSign(transactionId: string, masterKey: Row, token: string | null): Promise<Row> {
    let accepted: Row;
    try {
      accepted =
        parseJsonObject(
          JSON.parse(this.store.sasSignMasterKey(transactionId, JSON.stringify(masterKey))),
        ) ?? {};
    } catch (error) {
      throw decodeStoreError(error);
    }
    await this.save();
    const pin = parseJsonObject(accepted.pin) ?? {};
    const pinBody = {
      target_user_id: pin.target_user_id,
      master_key: pin.master_key,
      signatures: pin.signatures,
    };
    if (!pinBody.target_user_id || !pinBody.master_key || !Array.isArray(pinBody.signatures)) {
      throw new Error("Invalid pin");
    }
    const reauthHeaders: Record<string, string> | undefined = token
      ? { "X-Zoo-Reauth": token }
      : undefined;
    await this.requestRaw("/api/e2ee/tofu_pins", {
      method: "POST",
      body: JSON.stringify({ pins: [pinBody], replace: true }),
      headers: reauthHeaders,
    });
    await this.requestRaw("/api/e2ee/cross_signing/signatures", {
      method: "POST",
      body: JSON.stringify({ signatures: [accepted.signature] }),
      headers: reauthHeaders,
    });
    const target = asString(accepted.target_user_id) ?? "";
    const master = asString(accepted.master_key) ?? "";
    if (target && master) {
      this.store.sasConfirmAccepted(target, master);
      await this.save();
    }
    this.callbacks.onSasChanged?.();
    return accepted;
  }

  async prepareSetup(): Promise<{ recoveryKey: string; keyId: string }> {
    const begin = parseJsonObject(JSON.parse(this.store.beginSetup())) ?? {};
    const recoveryKey = asString(begin.recoveryKey) ?? "";
    const keyId = asString(begin.keyId) ?? "";
    this.pendingSetup = { request: begin.secretStorageRequest, keyId, mode: "setup" };
    return { recoveryKey, keyId };
  }

  /** E2EE のリセット（SSSS を開けないとき）を始める。今の SSSS の鍵と版を前提にする。 */
  async beginReset(): Promise<{ recoveryKey: string; keyId: string }> {
    const storage = await this.requestRaw("/api/e2ee/secret_storage");
    if (!parseJsonObject(storage)?.default_key_id) {
      throw makeError("Encryption is not set up", 404, "not_set_up");
    }
    let raw: string;
    try {
      raw = this.store.beginReset(JSON.stringify(storage));
    } catch (error) {
      throw makeError(error instanceof Error ? error.message : String(error), 400);
    }
    const begin = parseJsonObject(JSON.parse(raw)) ?? {};
    const recoveryKey = asString(begin.recoveryKey) ?? "";
    const keyId = asString(begin.keyId) ?? "";
    if (!recoveryKey || !keyId) throw new Error("Invalid reset request");
    this.pendingSetup = {
      request: begin.secretStorageRequest,
      keyId,
      mode: "reset",
    };
    return { recoveryKey, keyId };
  }

  private async planResume(): Promise<Row> {
    const keysQuery = await this.queryKeys([this.userId]);
    const versions = await this.requestRaw("/api/e2ee/key_backup/versions");
    const plan = JSON.parse(
      this.store.planResume(JSON.stringify(keysQuery), JSON.stringify(versions ?? { versions: [] })),
    );
    return parseJsonObject(plan) ?? {};
  }

  private async planReset(): Promise<Row> {
    const keysQuery = await this.queryKeys([this.userId]);
    const versions = await this.requestRaw("/api/e2ee/key_backup/versions");
    const plan = JSON.parse(
      this.store.planReset(JSON.stringify(keysQuery), JSON.stringify(versions ?? { versions: [] })),
    );
    return parseJsonObject(plan) ?? {};
  }

  private async applyPlan(plan: Row, keyId: string): Promise<void> {
    const crossSigning = parseJsonObject(plan.crossSigning);
    if (crossSigning) {
      await this.requestDataWithReauth("/api/e2ee/cross_signing/keys", {
        method: "POST",
        body: JSON.stringify({ ...crossSigning, expected_default_key_id: keyId }),
      });
    }
    const signature = parseJsonObject(plan.deviceSignature);
    if (signature) {
      await this.requestData("/api/e2ee/cross_signing/signatures", {
        method: "POST",
        body: JSON.stringify({ signatures: [signature] }),
      });
    }
    const backupVersion = parseJsonObject(plan.backupVersion);
    if (backupVersion) {
      await this.requestDataWithReauth("/api/e2ee/key_backup/versions", {
        method: "POST",
        body: JSON.stringify({ ...backupVersion, expected_default_key_id: keyId }),
      });
    }
  }

  private async readSecretStorage(): Promise<Row> {
    const raw = await this.requestRaw("/api/e2ee/secret_storage");
    return parseJsonObject(raw) ?? {};
  }

  async completeSetup(): Promise<void> {
    const pending = this.pendingSetup;
    if (!pending) throw new Error("Encryption setup was not started");
    let data: unknown;
    try {
      data = await this.requestDataWithReauth("/api/e2ee/secret_storage/keys", {
        method: "POST",
        body: JSON.stringify(pending.request),
      });
    } catch (error) {
      const e2eeError = error as E2eeError;
      if (e2eeError.status === 409 && e2eeError.code === "E2EE_SSSS_CONFLICT") {
        // 応答をなくして送り直したか、別の端末が先に初回設定を始めた。
        const current = await this.readSecretStorage();
        if (asString(current.default_key_id) === pending.keyId) {
          data = { secrets_revision: current.secrets_revision };
        } else {
          this.store.discardSetup();
          this.pendingSetup = null;
          throw makeError(
            "Another device started encryption setup first. The recovery key shown here can't be used.",
            409,
            "E2EE_SSSS_CONFLICT",
          );
        }
      } else {
        throw error;
      }
    }
    const object = parseJsonObject(data) ?? {};
    const revision =
      typeof object.secrets_revision === "number" ? object.secrets_revision : null;
    const plan = pending.mode === "reset" ? await this.planReset() : await this.planResume();
    try {
      await this.applyPlan(plan, pending.keyId);
    } catch (error) {
      const e2eeError = error as E2eeError;
      if (e2eeError.status === 409 && e2eeError.code === "E2EE_SSSS_CONFLICT") {
        const current = await this.readSecretStorage();
        if (asString(current.default_key_id) !== pending.keyId) {
          this.store.discardSetup();
          this.pendingSetup = null;
        }
        throw makeError(
          asString(current.default_key_id) === pending.keyId
            ? "Encryption setup conflicted with another device. Try again, or unlock with your recovery key."
            : "Another device started encryption setup first. The recovery key shown here can't be used.",
          409,
          "E2EE_SSSS_CONFLICT",
        );
      }
      throw error;
    }
    const planRevision =
      typeof plan.secretsRevision === "number" ? plan.secretsRevision : null;
    this.store.completeSetup(revision ?? planRevision);
    this.pendingSetup = null;
    await this.save();
  }

  async unlockWithRecoveryKey(recoveryKey: string): Promise<void> {
    const storage = await this.requestRaw("/api/e2ee/secret_storage");
    if (!parseJsonObject(storage)?.default_key_id) {
      throw makeError("Encryption is not set up", 404, "not_set_up");
    }
    const resultRaw = (() => {
      try {
        return this.store.unlockWithRecoveryKey(JSON.stringify(storage), recoveryKey.trim());
      } catch {
        throw makeError("Recovery key does not match", 400, "invalid_recovery_key");
      }
    })();
    const result = parseJsonObject(JSON.parse(resultRaw));
    if (!result) throw makeError("Recovery key does not match", 400, "invalid_recovery_key");
    const plan = await this.planResume();
    await this.applyPlan(plan, asString(plan.keyId) ?? asString(result.keyId) ?? "");
    const planRevision =
      typeof plan.secretsRevision === "number" ? plan.secretsRevision : null;
    const unlockRevision =
      typeof result.secretsRevision === "number" ? result.secretsRevision : null;
    this.store.completeSetup(planRevision ?? unlockRevision);
    await this.save();
    const storageObject = parseJsonObject(storage) ?? {};
    const slots = Array.isArray(storageObject.slots) ? storageObject.slots : [];
    for (const entry of slots) {
      const slot = parseJsonObject(entry);
      if (asString(slot?.kind) === "recovery" && typeof slot?.id === "string") {
        try {
          await this.requestData(
            `/api/e2ee/secret_storage/slots/${encodeURIComponent(slot.id)}/used`,
            { method: "POST", body: "{}" },
          );
        } catch {
          // The used marker is only informational.
        }
        break;
      }
    }
  }

  private async fetchRecipientPages(
    channelId: string,
    minEpoch: number | null,
  ): Promise<Row[]> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      let after: string | null = null;
      let epoch: string | null = null;
      const seen = new Set<string>();
      const pages: Row[] = [];
      let stale = false;
      let tooOld = false;
      for (let pageIndex = 0; pageIndex < 1000; pageIndex += 1) {
        const params = new URLSearchParams();
        if (after) params.set("after", after);
        if (epoch) params.set("epoch", epoch);
        const query = params.toString();
        try {
          const raw = await this.requestRaw(
            `/api/e2ee/channels/${encodeURIComponent(channelId)}/recipients${query ? `?${query}` : ""}`,
          );
          const page = parseJsonObject(unwrapData(raw)) ?? {};
          if (!epoch) {
            epoch = asString(page.membership_epoch) ?? "0";
            if (minEpoch !== null && (Number(epoch) || 0) < minEpoch) {
              tooOld = true;
              break;
            }
          }
          after = asString(page.next_after);
          pages.push(page);
          if (!after) break;
          if (seen.has(after)) throw new Error("Recipient page cursor looped");
          seen.add(after);
        } catch (error) {
          if ((error as E2eeError).code === "E2EE_STALE_EPOCH") {
            stale = true;
            break;
          }
          throw error;
        }
      }
      if (stale || tooOld) continue;
      return pages;
    }
    throw new Error("Could not fetch recipient snapshot");
  }

  private async evaluateRecipients(channelId: string, minEpoch: number | null): Promise<Row> {
    let pages = await this.fetchRecipientPages(channelId, minEpoch);
    let round = 0;
    while (true) {
      const summary = parseJsonObject(
        JSON.parse(this.store.megolmEvaluate(channelId, JSON.stringify(pages))),
      ) ?? {};
      const pins = Array.isArray(summary.newPins) ? summary.newPins : [];
      const confirmed: unknown[] = [];
      const discarded: unknown[] = [];
      for (const pinEntry of pins) {
        const pin = parseJsonObject(pinEntry);
        if (!pin) continue;
        let accepted = true;
        try {
          await this.requestData("/api/e2ee/tofu_pins", {
            method: "POST",
            body: JSON.stringify({ pins: [pin.pin], replace: false }),
          });
        } catch (error) {
          if ((error as E2eeError).code === "E2EE_PIN_CONFLICT") accepted = false;
          else throw error;
        }
        if (accepted) confirmed.push(pin);
        else discarded.push(pin);
      }
      const settled = confirmed.length > 0 || discarded.length > 0;
      if (settled) {
        this.store.megolmSettlePins(JSON.stringify(confirmed), JSON.stringify(discarded));
      }
      if (settled && round < 2) {
        round += 1;
        if (discarded.length > 0) pages = await this.fetchRecipientPages(channelId, minEpoch);
        continue;
      }
      const userIds = Array.isArray(summary.userIds) ? summary.userIds : [];
      const added = JSON.parse(
        this.store.megolmNoteRecipients(channelId, JSON.stringify(userIds)),
      );
      await this.save();
      return { ...summary, addedUserIds: added };
    }
  }

  private async claimKeys(claim: Row): Promise<Row> {
    const entries: { userId: string; deviceId: string }[] = [];
    for (const [userId, devices] of Object.entries(claim)) {
      if (!Array.isArray(devices)) continue;
      for (const deviceId of devices) {
        if (typeof deviceId === "string") entries.push({ userId, deviceId });
      }
    }
    const merged: Row = {};
    for (let offset = 0; offset < entries.length; offset += 1000) {
      const batch: Row = {};
      for (const entry of entries.slice(offset, offset + 1000)) {
        const devices = parseJsonObject(batch[entry.userId]) ?? {};
        devices[entry.deviceId] = "signed_curve25519";
        batch[entry.userId] = devices;
      }
      const data = parseJsonObject(
        await this.requestData("/api/e2ee/keys/claim", {
          method: "POST",
          body: JSON.stringify({ one_time_keys: batch }),
        }),
      ) ?? {};
      const keys = parseJsonObject(data.one_time_keys) ?? {};
      for (const [userId, devices] of Object.entries(keys)) {
        const target = parseJsonObject(merged[userId]) ?? {};
        const incoming = parseJsonObject(devices) ?? {};
        Object.assign(target, incoming);
        merged[userId] = target;
      }
    }
    return merged;
  }

  private async sendToDevice(messages: Row): Promise<Row[]> {
    const entries: { userId: string; deviceId: string; content: unknown }[] = [];
    for (const [userId, devices] of Object.entries(messages)) {
      const deviceMap = parseJsonObject(devices) ?? {};
      for (const [deviceId, content] of Object.entries(deviceMap)) {
        entries.push({ userId, deviceId, content });
      }
    }
    const undelivered: Row[] = [];
    for (let offset = 0; offset < entries.length; offset += 100) {
      const batch: Row = {};
      for (const entry of entries.slice(offset, offset + 100)) {
        const devices = parseJsonObject(batch[entry.userId]) ?? {};
        devices[entry.deviceId] = entry.content;
        batch[entry.userId] = devices;
      }
      const txn =
        typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `nsh-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const data = parseJsonObject(
        await this.requestData("/api/e2ee/to_device", {
          method: "POST",
          body: JSON.stringify({
            device_id: this.store.deviceId(),
            txn_id: txn,
            type: "m.room.encrypted",
            messages: batch,
          }),
        }),
      ) ?? {};
      if (Array.isArray(data.undelivered)) {
        for (const target of data.undelivered) {
          const object = parseJsonObject(target);
          if (object) undelivered.push(object);
        }
      }
    }
    return undelivered;
  }

  private async sharePending(channelId: string): Promise<void> {
    const start = parseJsonObject(
      JSON.parse(this.store.megolmStart(channelId, Date.now())),
    ) ?? {};
    const pending = typeof start.pending === "number" ? start.pending : 0;
    if (pending === 0) return;
    const claim = parseJsonObject(start.claim) ?? {};
    const claimed = Object.keys(claim).length > 0 ? await this.claimKeys(claim) : {};
    let share: Row;
    try {
      share = parseJsonObject(
        JSON.parse(this.store.megolmShare(channelId, JSON.stringify(claimed))),
      ) ?? {};
      const messages = parseJsonObject(share.messages) ?? {};
      const undelivered = await this.sendToDevice(messages);
      const undeliveredSet = new Set(
        undelivered.map((target) => `${asString(target.user_id)}:${asString(target.device_id)}`),
      );
      const delivered: Row[] = [];
      for (const [userId, devices] of Object.entries(messages)) {
        const deviceMap = parseJsonObject(devices) ?? {};
        for (const deviceId of Object.keys(deviceMap)) {
          if (!undeliveredSet.has(`${userId}:${deviceId}`)) {
            delivered.push({ user_id: userId, device_id: deviceId });
          }
        }
      }
      this.store.megolmMarkShared(channelId, JSON.stringify(delivered));
      await this.save();
    } catch (error) {
      this.store.megolmDiscard(channelId);
      await this.save();
      throw error;
    }
  }

  private async withChannelLock<T>(channelId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.channelLocks.get(channelId) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(task);
    this.channelLocks.set(
      channelId,
      run.catch(() => {}),
    );
    try {
      return await run;
    } finally {
      if (this.channelLocks.get(channelId) === run) {
        // Keep the resolved promise; it only holds the lock chain.
      }
    }
  }

  private async encryptAndSubmit(
    channelId: string,
    shapeEpoch: number | null,
    message:
      | {
          messageId: string;
          parentId: string | null;
          revision: number;
          body: string;
          kind: string;
          mentions: Record<string, unknown>;
          attachments: EncryptedAttachmentInfo[];
        },
    submit: (encrypted: {
      ciphertext: Record<string, unknown>;
      epoch: number;
    }) => Promise<void>,
  ): Promise<{ ciphertext: Record<string, unknown>; epoch: number }> {
    let minEpoch: number | null = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const epochHint = Math.max(shapeEpoch ?? 0, minEpoch ?? 0);
      const needsSnapshot =
        minEpoch !== null ||
        this.store.megolmNeedsSnapshot(channelId, epochHint, Date.now());
      if (needsSnapshot) {
        await this.evaluateRecipients(channelId, minEpoch);
      }
      await this.sharePending(channelId);
      const encrypted =
        parseJsonObject(
          JSON.parse(
            this.store.megolmEncrypt(
              channelId,
              JSON.stringify({
                message_id: message.messageId,
                parent_id: message.parentId,
                revision: message.revision,
                body: message.body,
                kind: message.kind,
                mentions: message.mentions,
                attachments: message.attachments,
              }),
            ),
          ),
        ) ?? {};
      const epoch = Number(encrypted.epoch);
      const ciphertext = parseJsonObject(encrypted.ciphertext);
      if (!Number.isFinite(epoch) || !ciphertext) {
        throw new Error("Invalid encrypted message");
      }
      try {
        await submit({ ciphertext, epoch });
        await this.save();
        return { ciphertext, epoch };
      } catch (error) {
        const apiError = error as E2eeError;
        if (apiError.code === "E2EE_STALE_EPOCH") {
          const current = Number(asString(apiError.body?.current_epoch) ?? "0") || 0;
          minEpoch = Math.max(minEpoch ?? 0, current);
          continue;
        }
        throw error;
      }
    }
    throw makeError("Could not send after membership changes", 409, "E2EE_STALE_EPOCH");
  }

  async sendEncryptedMessage(input: {
    channelId: string;
    messageId: string;
    parentId: string | null;
    body: string;
    kind: string;
    shapeEpoch: number | null;
    mentions: Record<string, unknown>;
    attachments?: EncryptedAttachmentInfo[];
  }): Promise<void> {
    if (!this.store.hasOwnKeys() || this.store.needsUnlock()) {
      throw makeError("Encryption is locked", 401, "needs_unlock");
    }
    const attachments = input.attachments ?? [];
    await this.withChannelLock(input.channelId, async () => {
      await this.encryptAndSubmit(
        input.channelId,
        input.shapeEpoch,
        {
          messageId: input.messageId,
          parentId: input.parentId,
          revision: 0,
          body: input.body,
          kind: input.kind,
          mentions: input.mentions,
          attachments,
        },
        async (encrypted) => {
          await this.requestData("/api/messages", {
            method: "POST",
            body: JSON.stringify({
              id: input.messageId,
              channel_id: input.channelId,
              content: "",
              kind: input.kind,
              ...(input.parentId ? { parent_id: input.parentId } : {}),
              epoch: encrypted.epoch,
              revision: 0,
              ciphertext: encrypted.ciphertext,
              mentions: input.mentions,
              ...(attachments.length > 0
                ? { attachment_ids: attachments.map((attachment) => attachment.attachment_id) }
                : {}),
            }),
          });
        },
      );
      this.requestBackupSync();
    });
  }

  async editEncryptedMessage(input: {
    channelId: string;
    messageId: string;
    parentId: string | null;
    revision: number;
    body: string;
    kind: string;
    shapeEpoch: number | null;
    mentions: Record<string, unknown>;
    attachments?: EncryptedAttachmentInfo[];
  }): Promise<{ ciphertext: Record<string, unknown>; epoch: number }> {
    if (!this.store.hasOwnKeys() || this.store.needsUnlock()) {
      throw makeError("Encryption is locked", 401, "needs_unlock");
    }
    let result: { ciphertext: Record<string, unknown>; epoch: number } | null = null;
    await this.withChannelLock(input.channelId, async () => {
      result = await this.encryptAndSubmit(
        input.channelId,
        input.shapeEpoch,
        {
          messageId: input.messageId,
          parentId: input.parentId,
          revision: input.revision,
          body: input.body,
          kind: input.kind,
          mentions: input.mentions,
          attachments: input.attachments ?? [],
        },
        async (encrypted) => {
          await this.requestData(`/api/messages/${encodeURIComponent(input.messageId)}`, {
            method: "PATCH",
            body: JSON.stringify({
              content: "",
              epoch: encrypted.epoch,
              revision: input.revision,
              ciphertext: encrypted.ciphertext,
            }),
          });
        },
      );
    });
    if (!result) throw new Error("Invalid encrypted message");
    return result;
  }

  /** 自分の端末の一覧（削除済みを除く）。 */
  async listDevices(): Promise<unknown[]> {
    const raw = await this.requestRaw("/api/e2ee/devices");
    if (Array.isArray(raw)) return raw;
    const data = unwrapData(raw);
    return Array.isArray(data) ? data : [];
  }

  async renameDevice(deviceId: string, displayName: string): Promise<void> {
    await this.requestData(`/api/e2ee/devices/${encodeURIComponent(deviceId)}`, {
      method: "PATCH",
      body: JSON.stringify({ display_name: displayName }),
    });
  }

  async deleteDevice(deviceId: string): Promise<void> {
    try {
      await this.requestData(`/api/e2ee/devices/${encodeURIComponent(deviceId)}`, {
        method: "DELETE",
      });
    } catch (error) {
      if ((error as E2eeError).status === 404) return;
      throw error;
    }
  }

  /** 解錠の手段（鍵スロット）の一覧。 */
  async listKeySlots(): Promise<E2eeKeySlot[]> {
    const storage = parseJsonObject(await this.requestRaw("/api/e2ee/secret_storage")) ?? {};
    const entries = Array.isArray(storage.slots) ? storage.slots : [];
    const slots: E2eeKeySlot[] = [];
    for (const entry of entries) {
      const slot = parseJsonObject(entry);
      const id = asString(slot?.id);
      if (!slot || !id) continue;
      slots.push({
        id,
        kind: asString(slot.kind) === "passkey" ? "passkey" : "recovery",
        label: asString(slot.label),
        created_at: asString(slot.created_at),
        last_used_at: asString(slot.last_used_at),
      });
    }
    return slots;
  }

  /** リカバリーキーで SSSS を開け直し、新しいリカバリーキーのスロットを用意する。 */
  async prepareRecoverySlot(recoveryKey: string): Promise<{
    recoveryKey: string;
    keyId: string;
    slot: Row;
  }> {
    const storage = await this.requestRaw("/api/e2ee/secret_storage");
    if (!parseJsonObject(storage)?.default_key_id) {
      throw makeError("Encryption is not set up", 404, "not_set_up");
    }
    let raw: string;
    try {
      raw = this.store.prepareRecoverySlot(JSON.stringify(storage), recoveryKey.trim());
    } catch (error) {
      throw decodeStoreError(error);
    }
    const result = parseJsonObject(JSON.parse(raw)) ?? {};
    const newRecoveryKey = asString(result.recoveryKey) ?? "";
    const keyId = asString(result.keyId) ?? "";
    const slot = parseJsonObject(result.slot);
    if (!newRecoveryKey || !keyId || !slot) throw new Error("Invalid recovery slot");
    return { recoveryKey: newRecoveryKey, keyId, slot };
  }

  /** 用意したリカバリーキーのスロットを保存する（既存のリカバリーキーのスロットを置き換える）。 */
  async saveRecoverySlot(keyId: string, slot: Row): Promise<void> {
    await this.requestWithReauth("/api/e2ee/secret_storage/slots", {
      method: "POST",
      body: JSON.stringify({ ...slot, key_id: keyId }),
    });
  }

  /** 鍵スロットを削除する（最後の 1 つはサーバーが拒否する）。 */
  async deleteKeySlot(slotId: string): Promise<void> {
    try {
      await this.requestWithReauth(
        `/api/e2ee/secret_storage/slots/${encodeURIComponent(slotId)}`,
        { method: "DELETE" },
      );
    } catch (error) {
      if ((error as E2eeError).status === 404) return;
      throw error;
    }
  }

  // ------------------------------------------------------------------
  // 端末の失効（zoo-crypto の Revocation を呼ぶ。通信は呼び出し側が行う）

  async checkRevocationRecoveryKey(recoveryKey: string, secretStorage: Row): Promise<void> {
    try {
      this.store.checkRecoveryKey(JSON.stringify(secretStorage), recoveryKey);
    } catch (error) {
      throw decodeStoreError(error);
    }
  }

  trustRecordedUsers(): string[] {
    try {
      const raw = JSON.parse(this.store.trustRecordedUsers()) as unknown;
      return Array.isArray(raw)
        ? raw.filter((item): item is string => typeof item === "string")
        : [];
    } catch {
      return [];
    }
  }

  async revocationStatus(): Promise<RevocationSummary | null> {
    try {
      const raw = JSON.parse(this.store.revocationStatus()) as unknown;
      const object = parseJsonObject(raw);
      return object ? (object as unknown as RevocationSummary) : null;
    } catch (error) {
      throw decodeStoreError(error);
    }
  }

  async revocationIntent(): Promise<Record<string, unknown> | null> {
    try {
      return parseJsonObject(JSON.parse(this.store.revocationIntent()));
    } catch (error) {
      throw decodeStoreError(error);
    }
  }

  async saveRevocationIntent(intent: { scope: RevocationScope; deleted_devices: string[] }): Promise<void> {
    try {
      this.store.saveRevocationIntent(JSON.stringify(intent));
      await this.save();
    } catch (error) {
      throw decodeStoreError(error);
    }
  }

  async clearRevocationIntent(): Promise<void> {
    try {
      this.store.clearRevocationIntent();
      await this.save();
    } catch (error) {
      throw decodeStoreError(error);
    }
  }

  async revocationBegin(input: {
    scope: RevocationScope;
    recoveryKey: string;
    secretStorage: Row;
    keysQuery: Row;
    versions: Row;
    pins: Row[];
    targetsQuery: Row;
    deletedDevices: string[];
    replacing?: string | null;
  }): Promise<RevocationSummary> {
    try {
      const raw = this.store.revocationBegin(
        input.recoveryKey,
        JSON.stringify(input.secretStorage),
        JSON.stringify({
          scope: input.scope,
          keys_query: input.keysQuery,
          versions: input.versions,
          pins: input.pins,
          targets_query: input.targetsQuery,
          deleted_devices: input.deletedDevices,
          replacing: input.replacing ?? null,
        }),
      );
      await this.save();
      return parseJsonObject(JSON.parse(raw)) as unknown as RevocationSummary;
    } catch (error) {
      throw decodeStoreError(error);
    }
  }

  async revocationResume(
    recoveryKey: string,
    secretStorage: Row,
    expectedId?: string | null,
  ): Promise<RevocationSummary> {
    try {
      const raw = this.store.revocationResume(
        recoveryKey,
        JSON.stringify(secretStorage),
        expectedId ?? null,
      );
      await this.save();
      return parseJsonObject(JSON.parse(raw)) as unknown as RevocationSummary;
    } catch (error) {
      throw decodeStoreError(error);
    }
  }

  async revocationAbandon(expectedId?: string | null): Promise<void> {
    try {
      this.store.revocationAbandon(expectedId ?? null);
      await this.save();
    } catch (error) {
      throw decodeStoreError(error);
    }
  }

  revocationNewRecoveryKey(): string {
    try {
      return this.store.revocationNewRecovery();
    } catch (error) {
      throw decodeStoreError(error);
    }
  }

  async revocationSecretStorageRequest(): Promise<Row> {
    try {
      return parseJsonObject(JSON.parse(this.store.revocationSecretStorageRequest())) ?? {};
    } catch (error) {
      throw decodeStoreError(error);
    }
  }

  async revocationSecretStorageSaved(secretsRevision: number | null): Promise<RevocationSummary> {
    try {
      const raw = this.store.revocationSecretStorageSaved(secretsRevision);
      await this.save();
      return parseJsonObject(JSON.parse(raw)) as unknown as RevocationSummary;
    } catch (error) {
      throw decodeStoreError(error);
    }
  }

  async revocationCrossSigningRequest(): Promise<Row> {
    try {
      return parseJsonObject(JSON.parse(this.store.revocationCrossSigningRequest())) ?? {};
    } catch (error) {
      throw decodeStoreError(error);
    }
  }

  async revocationCrossSigningSaved(secretsRevision: number | null): Promise<RevocationSummary> {
    try {
      const raw = this.store.revocationCrossSigningSaved(secretsRevision);
      await this.save();
      return parseJsonObject(JSON.parse(raw)) as unknown as RevocationSummary;
    } catch (error) {
      throw decodeStoreError(error);
    }
  }

  async revocationSignatures(): Promise<RevocationSignatures> {
    try {
      const raw = parseJsonObject(JSON.parse(this.store.revocationSignatures())) ?? {};
      return {
        device: parseJsonObject(raw.device) ?? {},
        master_keys: Array.isArray(raw.master_keys)
          ? raw.master_keys.map((item) => parseJsonObject(item) ?? {})
          : [],
        pins: Array.isArray(raw.pins)
          ? raw.pins.map((item) => parseJsonObject(item) ?? {})
          : [],
      };
    } catch (error) {
      throw decodeStoreError(error);
    }
  }

  async revocationDropStaleMasterKeys(masterKeys: Row): Promise<string[]> {
    try {
      const raw = JSON.parse(this.store.revocationDropStaleMasterKeys(JSON.stringify(masterKeys)));
      const dropped = Array.isArray(raw)
        ? raw.filter((item): item is string => typeof item === "string")
        : [];
      if (dropped.length > 0) await this.save();
      return dropped;
    } catch (error) {
      throw decodeStoreError(error);
    }
  }

  async revocationAdvance(stage: "signatures_saved" | "migrated"): Promise<RevocationSummary> {
    try {
      const raw = this.store.revocationAdvance(stage);
      await this.save();
      return parseJsonObject(JSON.parse(raw)) as unknown as RevocationSummary;
    } catch (error) {
      throw decodeStoreError(error);
    }
  }

  async revocationBackupVersionRequest(): Promise<Row> {
    try {
      return parseJsonObject(JSON.parse(this.store.revocationBackupVersionRequest())) ?? {};
    } catch (error) {
      throw decodeStoreError(error);
    }
  }

  async revocationBackupCreated(version: string): Promise<RevocationSummary> {
    try {
      const raw = this.store.revocationBackupCreated(version);
      await this.save();
      return parseJsonObject(JSON.parse(raw)) as unknown as RevocationSummary;
    } catch (error) {
      throw decodeStoreError(error);
    }
  }

  async revocationVersionsToMigrate(versions: Row): Promise<string[]> {
    try {
      const raw = JSON.parse(this.store.revocationVersionsToMigrate(JSON.stringify(versions)));
      return Array.isArray(raw)
        ? raw.filter((item): item is string => typeof item === "string")
        : [];
    } catch (error) {
      throw decodeStoreError(error);
    }
  }

  async revocationReencrypt(
    version: string,
    rows: Row[],
  ): Promise<{ rows: Row[]; dropped: number }> {
    try {
      const raw = parseJsonObject(
        JSON.parse(this.store.revocationReencrypt(version, JSON.stringify(rows))),
      ) ?? {};
      const outRows = Array.isArray(raw.rows)
        ? raw.rows.map((item) => parseJsonObject(item) ?? {})
        : [];
      const dropped = typeof raw.dropped === "number" ? raw.dropped : 0;
      await this.save();
      return { rows: outRows, dropped };
    } catch (error) {
      throw decodeStoreError(error);
    }
  }

  revocationUploadProof(uploadKey: string, version: string): string {
    try {
      return this.store.revocationUploadProof(uploadKey, version);
    } catch (error) {
      throw decodeStoreError(error);
    }
  }

  async revocationVerify(
    secretStorage: Row,
    keysQuery: Row,
    currentVersion: Row,
  ): Promise<void> {
    try {
      this.store.revocationVerify(
        JSON.stringify(secretStorage),
        JSON.stringify(keysQuery),
        JSON.stringify(currentVersion),
      );
      await this.save();
    } catch (error) {
      throw decodeStoreError(error);
    }
  }

  async setEncryptionReady(channelId: string): Promise<void> {
    this.store.rememberEncryptedChannel(channelId);
    await this.save();
  }

  /** 添付の平文を AES-256-CTR で暗号化し、S3 に上げる暗号文と `EncryptedFile` を返す。 */
  encryptAttachment(plaintext: Uint8Array): {
    ciphertext: Uint8Array;
    file: EncryptedFile;
  } {
    const result = this.store.encryptAttachment(plaintext);
    const file = parseJsonObject(JSON.parse(result.file));
    if (!file) throw new Error("Invalid encrypted file");
    return { ciphertext: result.ciphertext, file: file as unknown as EncryptedFile };
  }

  /** 暗号文の SHA-256 を確かめて復号し、平文の長さが本文の `size` と一致することを確かめる。 */
  decryptAttachment(info: EncryptedAttachmentInfo, ciphertext: Uint8Array): Uint8Array {
    const plaintext = this.store.decryptAttachment(JSON.stringify(info.file), ciphertext);
    if (plaintext.byteLength !== info.size) {
      throw new Error("Attachment size mismatch");
    }
    return plaintext;
  }

  private async currentBackupVersion(): Promise<unknown | null> {
    try {
      return await this.requestRaw("/api/e2ee/key_backup/versions/current");
    } catch (error) {
      if ((error as E2eeError).status === 404) return null;
      throw error;
    }
  }

  /** 鍵バックアップの取り込みとアップロードを、重ならないように 1 つずつ行う。 */
  requestBackupSync(): void {
    if (this.backupSync) return;
    const task = (async () => {
      try {
        await this.importKeyBackup();
      } catch {
        // Backup import retries on the next start or unlock.
      }
      try {
        await this.uploadKeyBackup();
      } catch {
        // Backup upload retries on the next start, unlock, send, or key receipt.
      }
    })().finally(() => {
      if (this.backupSync === task) this.backupSync = null;
    });
    this.backupSync = task;
  }

  async importKeyBackup(): Promise<number> {
    if (!this.store.hasOwnKeys() || this.store.needsUnlock()) return 0;
    const current = await this.currentBackupVersion();
    const start =
      parseJsonObject(
        JSON.parse(
          this.store.prepareBackupImport(current === null ? "null" : JSON.stringify(current)),
        ),
      ) ?? {};
    await this.save();
    if (asString(start.status) !== "import") return 0;
    const version = asString(start.version) ?? "";
    if (!version) return 0;
    let after = asString(start.after);
    let imported = 0;
    const seen = new Set<string>();
    for (let page = 0; page < 1000; page += 1) {
      const params = new URLSearchParams();
      params.set("version", version);
      if (after) params.set("after", after);
      let raw: unknown;
      try {
        raw = await this.requestRaw(`/api/e2ee/key_backup/keys?${params.toString()}`);
      } catch (error) {
        if ((error as E2eeError).status === 404) return imported;
        throw error;
      }
      const object = parseJsonObject(raw) ?? {};
      const sessions = Array.isArray(object.sessions) ? object.sessions.slice(0, 1000) : [];
      const nextRaw = object.next;
      const next = typeof nextRaw === "string" && nextRaw !== "" ? nextRaw : null;
      if (next !== null && (next === after || seen.has(next))) {
        throw new Error("Backup cursor looped");
      }
      const count = Number(
        this.store.importBackupPage(version, JSON.stringify(sessions), next),
      );
      if (Number.isFinite(count) && count > 0) imported += count;
      await this.save();
      if (next === null) break;
      seen.add(next);
      after = next;
    }
    if (imported > 0) this.callbacks.onBackupImported?.();
    return imported;
  }

  async uploadKeyBackup(): Promise<void> {
    if (!this.store.hasOwnKeys() || this.store.needsUnlock()) return;
    for (let round = 0; round < 100; round += 1) {
      const current = await this.currentBackupVersion();
      const prepared =
        parseJsonObject(
          JSON.parse(
            this.store.prepareBackupUpload(
              current === null ? "null" : JSON.stringify(current),
              1000,
            ),
          ),
        ) ?? {};
      await this.save();
      if (asString(prepared.status) !== "upload") return;
      const uploadId = Number(prepared.uploadId);
      const version = asString(prepared.version) ?? "";
      const secretsRevision = Number(prepared.secretsRevision);
      const proof = typeof prepared.proof === "string" ? prepared.proof : null;
      if (!Number.isFinite(uploadId) || !version || !Number.isFinite(secretsRevision)) return;
      const params = new URLSearchParams();
      params.set("version", version);
      params.set("secrets_revision", String(secretsRevision));
      try {
        await this.requestData(`/api/e2ee/key_backup/keys?${params.toString()}`, {
          method: "POST",
          headers: proof ? { "X-Zoo-Backup-Proof": proof } : undefined,
          body: JSON.stringify(prepared.body ?? {}),
        });
        this.store.backupUploadSucceeded(uploadId);
        await this.save();
      } catch (error) {
        const code = (error as E2eeError).code;
        const conflict =
          code === "E2EE_WRONG_BACKUP_VERSION" || code === "E2EE_SSSS_CONFLICT";
        this.store.backupUploadFailed(uploadId, conflict);
        await this.save();
        if (!conflict) throw error;
        return;
      }
    }
  }
}
