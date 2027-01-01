import type { NotificationPermission } from "nsh";
import { asBoolean, asString, parseJsonObject } from "./types";

export type ApnsEnvironment = "sandbox" | "production";

export interface ApnsConfig {
  sandbox: boolean;
  production: boolean;
  voip: boolean;
}

export interface ApnsSubscribeBody {
  device_token: string;
  environment: ApnsEnvironment;
  kind: "alert";
  revocation_secret: string;
  created_at: number;
}

export interface ApnsRevokeBody {
  id: string;
  revocation_secret: string;
}

export interface ApnsTestBody extends ApnsRevokeBody {
  test_id: string;
}

export interface ApnsPushReceipt {
  id: string;
  server: string;
  user_id: string;
  token: string;
  environment: ApnsEnvironment;
  secret: string;
  created_at: number;
  revocation_pending?: boolean;
}

export interface PushNotice {
  kind: "message" | "test" | "call";
  user_id: string;
  channel_id?: string;
  message_id?: string | null;
  notification_id?: string | null;
  test_id?: string;
  invite_id?: string;
}

export type NativePushError =
  | "unsupported"
  | "unconfigured"
  | "permission"
  | "failed";

export type NativePushTestState =
  | "idle"
  | "sending"
  | "sent"
  | "received"
  | "failed";

export interface NativePushState {
  supported: boolean;
  enabled: boolean;
  permission: NotificationPermission;
  registered: boolean;
  configured: boolean;
  busy: boolean;
  error: NativePushError | null;
  test: NativePushTestState;
  environment: ApnsEnvironment;
}

export const APNS_RECEIPT_KEY = "zoo.nsh.push.apns";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isHex(value: string, min: number, max: number): boolean {
  return (
    value.length >= min &&
    value.length <= max &&
    value.length % 2 === 0 &&
    /^[0-9a-fA-F]+$/.test(value)
  );
}

export function normalizeApnsConfig(value: unknown): ApnsConfig | null {
  const object = parseJsonObject(value);
  if (!object) return null;
  if (typeof object.sandbox !== "boolean" || typeof object.production !== "boolean") {
    return null;
  }
  return {
    sandbox: object.sandbox,
    production: object.production,
    voip: object.voip === true,
  };
}

export function normalizeApnsReceipt(value: unknown): ApnsPushReceipt | null {
  const object = parseJsonObject(value);
  if (!object) return null;
  const id = asString(object.id);
  const server = asString(object.server)?.trim();
  const userId = asString(object.user_id);
  const token = asString(object.token);
  const secret = asString(object.secret);
  const createdAt = object.created_at;
  const environment = object.environment;
  if (
    !id ||
    !isHex(id, 64, 64) ||
    !server ||
    !/^https?:\/\//.test(server) ||
    !userId ||
    !UUID.test(userId) ||
    !token ||
    !isHex(token, 2, 512) ||
    !secret ||
    !isHex(secret, 64, 64) ||
    (environment !== "sandbox" && environment !== "production") ||
    typeof createdAt !== "number" ||
    !Number.isFinite(createdAt)
  ) {
    return null;
  }
  return {
    id,
    server,
    user_id: userId,
    token,
    environment,
    secret,
    created_at: createdAt,
    ...(asBoolean(object.revocation_pending) ? { revocation_pending: true } : {}),
  };
}

/** The alert notification's payload destination, matching the iOS app's PushNotice rules. */
export function parsePushNotice(value: unknown): PushNotice | null {
  const object = parseJsonObject(value);
  if (!object) return null;
  const type = asString(object.type);
  const userId = asString(object.user_id);
  if (!userId || !UUID.test(userId)) return null;
  if (type === "push_test") {
    const testId = asString(object.test_id);
    if (!testId || !UUID.test(testId)) return null;
    if (object.notification_id !== undefined || object.channel_id !== undefined || object.message_id !== undefined) {
      return null;
    }
    return { kind: "test", user_id: userId, test_id: testId };
  }
  const channelId = asString(object.channel_id);
  if (!channelId || !UUID.test(channelId)) return null;
  if (type === "call_invite") {
    const inviteId = asString(object.invite_id);
    if (!inviteId) return null;
    return { kind: "call", user_id: userId, channel_id: channelId, invite_id: inviteId };
  }
  if (type !== null) return null;
  let messageId: string | null = null;
  if (object.message_id !== undefined && object.message_id !== null) {
    const value = asString(object.message_id);
    if (!value || !UUID.test(value)) return null;
    messageId = value;
  }
  let notificationId: string | null = null;
  if (object.notification_id !== undefined && object.notification_id !== null) {
    const value = asString(object.notification_id);
    if (!value || value.trim() === "") return null;
    notificationId = value;
  }
  return {
    kind: "message",
    user_id: userId,
    channel_id: channelId,
    message_id: messageId,
    notification_id: notificationId,
  };
}

export function apnsEnvironment(development: boolean): ApnsEnvironment {
  return development ? "sandbox" : "production";
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export async function apnsRegistrationId(
  kind: "alert" | "voip",
  environment: ApnsEnvironment,
  token: string,
): Promise<string> {
  return sha256Hex(`${kind === "voip" ? "voip:" : ""}${environment}:${token}`);
}

export function randomSecretHex(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export interface PushToken {
  token: string;
}

export interface PushNotification {
  id: string;
  threadId: string;
  payload: unknown;
}

export interface PushBackground {
  threadId: string;
  payload: unknown;
}

export type PushBackgroundResult = "newData" | "noData" | "failed";

/** The subset of `nsh-extra`'s `Push` that the controller uses. */
export interface NativePushHost {
  available(): Promise<boolean>;
  register(): Promise<PushToken>;
  token(): PushToken | null;
  onToken(listener: (token: PushToken) => void): () => void;
  onPress(listener: (notification: PushNotification) => void): () => void;
  onNotification(listener: (notification: PushNotification) => void): () => void;
  onBackground(
    listener: (background: PushBackground) => void | PushBackgroundResult | Promise<void | PushBackgroundResult>,
  ): () => void;
  setForegroundPresentation(
    presentation: { banner?: boolean; list?: boolean; sound?: boolean; badge?: boolean } | null,
    thread?: { threadId: string } | null,
  ): void;
}

export interface ApnsPushApi {
  getConfig(signal?: AbortSignal): Promise<ApnsConfig | null>;
  subscribe(body: ApnsSubscribeBody, signal?: AbortSignal): Promise<{ id: string } | null>;
  revoke(server: string, body: ApnsRevokeBody): Promise<void>;
  sendTest(body: ApnsTestBody): Promise<boolean>;
}

export interface NativePushSecrets {
  read(key: string): Promise<string | null>;
  write(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface TestAttempt {
  id: string;
  received: boolean;
}

export interface NativePushPreferences {
  isEnabled(accountKey: string): Promise<boolean>;
  setEnabled(accountKey: string, enabled: boolean): Promise<void>;
  testAttempt(accountKey: string): Promise<TestAttempt | null>;
  saveTestAttempt(accountKey: string, attempt: TestAttempt | null): Promise<void>;
}

export interface NativePushPermission {
  permission(): Promise<NotificationPermission>;
  requestPermission(): Promise<NotificationPermission>;
}

export interface NativePushAccount {
  server: string;
  userId: string;
}

export interface NativePushDeps {
  push: NativePushHost;
  api: ApnsPushApi;
  secrets: NativePushSecrets;
  preferences: NativePushPreferences;
  notifications: NativePushPermission;
  account(): NativePushAccount | null;
  development: boolean;
  now(): number;
  newSecret(): string;
  registrationId(kind: "alert" | "voip", environment: ApnsEnvironment, token: string): Promise<string>;
  newTestId(): string;
  onState(state: NativePushState): void;
  onMessageNotice(notice: PushNotice): void;
  onBackground?(notice: PushNotice | null): Promise<void | PushBackgroundResult> | void | PushBackgroundResult;
  closeThread?(threadId: string): Promise<void>;
}

function accountKey(account: NativePushAccount): string {
  return `${account.server}|${account.userId}`;
}

/**
 * Registers this device's APNs token with the server, revoking the old
 * registration before changing account, server, environment or token. The
 * receipt and revocation secret live in the platform secret store, so logout
 * can still revoke without the account's token. Operations are serialized.
 */
export class NativePushController {
  private state: NativePushState = {
    supported: false,
    enabled: false,
    permission: "default",
    registered: false,
    configured: false,
    busy: false,
    error: null,
    test: "idle",
    environment: apnsEnvironment(false),
  };
  private initialized = false;
  private disposed = false;
  private token: string | null = null;
  private account: NativePushAccount | null = null;
  private disposers: (() => void)[] = [];
  private queue: Promise<void> = Promise.resolve();
  private openThread: string | null = null;
  private pendingTest: TestAttempt | null = null;

  constructor(private readonly deps: NativePushDeps) {}

  snapshot(): NativePushState {
    return this.state;
  }

  private update(patch: Partial<NativePushState>): void {
    this.state = { ...this.state, ...patch };
    if (!this.disposed) this.deps.onState({ ...this.state });
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const next = this.queue.then(task, task);
    this.queue = next.catch(() => {});
    return next;
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    this.update({ environment: apnsEnvironment(this.deps.development) });
    let available = false;
    try {
      available = await this.deps.push.available();
    } catch {
      available = false;
    }
    if (!available) {
      this.update({ supported: false });
      return;
    }
    if (this.disposed) return;
    this.token = this.deps.push.token()?.token ?? null;
    this.disposers.push(
      this.deps.push.onToken(({ token }) => {
        void this.onToken(String(token));
      }),
    );
    this.disposers.push(
      this.deps.push.onPress((notification) => {
        void this.handleNotice(notification.payload, true);
      }),
    );
    this.disposers.push(
      this.deps.push.onNotification((notification) => {
        void this.handleNotice(notification.payload, false);
      }),
    );
    this.disposers.push(
      this.deps.push.onBackground((background) => {
        let notice: PushNotice | null = null;
        try {
          notice = parsePushNotice(background.payload);
        } catch {
          notice = null;
        }
        return this.deps.onBackground ? this.deps.onBackground(notice) : "noData";
      }),
    );
    this.update({ supported: true, permission: await this.readPermission() });
    this.account = this.deps.account();
    await this.enqueue(() => this.sync());
    this.triggerRegisterIfNeeded();
  }

  dispose(): void {
    this.disposed = true;
    for (const dispose of this.disposers.splice(0)) {
      try {
        dispose();
      } catch {
        // Listener already gone.
      }
    }
  }

  async setAccount(account: NativePushAccount | null): Promise<void> {
    this.account = account;
    if (!this.initialized) return;
    if (this.state.supported) {
      this.update({
        permission: await this.readPermission(),
        enabled: account ? await this.deps.preferences.isEnabled(accountKey(account)) : false,
      });
    }
    await this.enqueue(() => this.sync());
    this.triggerRegisterIfNeeded();
  }

  async refresh(): Promise<void> {
    if (!this.state.supported) return;
    this.update({ permission: await this.readPermission() });
    await this.enqueue(() => this.sync());
    this.triggerRegisterIfNeeded();
  }

  private async readPermission(): Promise<NotificationPermission> {
    try {
      const value = await this.deps.notifications.permission();
      return value === "granted" || value === "denied" || value === "default" || value === "unavailable"
        ? value
        : "unavailable";
    } catch {
      return "unavailable";
    }
  }

  private async rememberAccountState(): Promise<void> {
    const account = this.account;
    if (!account) {
      this.pendingTest = null;
      this.update({ enabled: false, test: "idle" });
      return;
    }
    const key = accountKey(account);
    const enabled = await this.deps.preferences.isEnabled(key);
    const attempt = await this.deps.preferences.testAttempt(key);
    this.pendingTest = attempt;
    this.update({
      enabled,
      test: attempt ? (attempt.received ? "received" : "sent") : "idle",
    });
  }

  async setEnabled(enabled: boolean): Promise<void> {
    if (!this.state.supported) {
      this.update({ error: "unsupported" });
      return;
    }
    const account = this.account;
    if (enabled) {
      this.update({ busy: true, error: null });
      let permission = await this.readPermission();
      if (permission !== "granted") {
        try {
          permission = await this.deps.notifications.requestPermission();
        } catch {
          permission = "unavailable";
        }
      }
      if (permission !== "granted") {
        this.update({ busy: false, permission, error: "permission", enabled: false });
        return;
      }
      if (account) await this.deps.preferences.setEnabled(accountKey(account), true);
      this.update({ busy: false, permission, enabled: true, error: null });
      this.triggerRegisterIfNeeded();
      await this.enqueue(() => this.sync());
    } else {
      if (account) await this.deps.preferences.setEnabled(accountKey(account), false);
      this.update({
        enabled: false,
        registered: false,
        configured: false,
        error: null,
        busy: false,
      });
      try {
        await this.enqueue(() => this.sync());
      } catch {
        this.update({ error: "failed" });
      }
    }
  }

  private triggerRegisterIfNeeded(): void {
    const account = this.account;
    if (!account || !this.state.enabled || this.state.permission !== "granted") return;
    void this.deps.push
      .register()
      .then((result) => this.onToken(String(result.token)))
      .catch(() => {
        if (this.account && accountKey(this.account) === accountKey(account)) {
          this.update({ error: "failed", registered: false });
        }
      });
  }

  private async onToken(token: string): Promise<void> {
    if (this.disposed || !token) return;
    const changed = this.token !== token;
    this.token = token;
    if (changed) await this.enqueue(() => this.sync());
  }

  private async sync(): Promise<void> {
    if (this.disposed || !this.state.supported) return;
    await this.rememberAccountState();
    const account = this.account;
    const environment = apnsEnvironment(this.deps.development);
    this.update({ environment });
    const token = this.token ?? this.deps.push.token()?.token ?? null;
    const allowRegistration =
      account !== null && this.state.enabled && this.state.permission === "granted" && token !== null;
    const raw = await this.deps.secrets.read(APNS_RECEIPT_KEY);
    let receipt = raw ? normalizeApnsReceipt(raw) : null;
    if (raw && !receipt) {
      await this.deps.secrets.remove(APNS_RECEIPT_KEY).catch(() => {});
    }
    try {
      if (
        receipt &&
        (receipt.revocation_pending ||
          !account ||
          !this.state.enabled ||
          this.state.permission !== "granted" ||
          receipt.server !== account.server ||
          receipt.user_id !== account.userId ||
          receipt.environment !== environment ||
          (token !== null && receipt.token !== token))
      ) {
        if (!receipt.revocation_pending) {
          receipt = { ...receipt, revocation_pending: true };
          await this.deps.secrets.write(APNS_RECEIPT_KEY, JSON.stringify(receipt));
        }
        await this.deps.api.revoke(receipt.server, {
          id: receipt.id,
          revocation_secret: receipt.secret,
        });
        receipt = null;
        await this.deps.secrets.remove(APNS_RECEIPT_KEY);
      }
      if (!allowRegistration || !account || !token) {
        this.update({ registered: false, error: null });
        return;
      }
      if (
        receipt &&
        !receipt.revocation_pending &&
        this.state.registered &&
        this.state.configured &&
        receipt.server === account.server &&
        receipt.user_id === account.userId &&
        receipt.token === token &&
        receipt.environment === environment
      ) {
        this.update({ error: null });
        return;
      }
      const config = await this.deps.api.getConfig();
      if (
        !config ||
        !(environment === "sandbox" ? config.sandbox : config.production)
      ) {
        this.update({
          configured: false,
          registered: false,
          error: "unconfigured",
        });
        return;
      }
      this.update({ configured: true });
      const nowSec = Math.floor(this.deps.now() / 1000);
      if (!receipt) {
        const secret = this.deps.newSecret();
        const id = await this.deps.registrationId("alert", environment, token);
        receipt = {
          id,
          server: account.server,
          user_id: account.userId,
          token,
          environment,
          secret,
          created_at: nowSec,
        };
        await this.deps.secrets.write(APNS_RECEIPT_KEY, JSON.stringify(receipt));
      } else if (receipt.created_at < nowSec - 540 || receipt.created_at > nowSec + 30) {
        receipt = { ...receipt, created_at: nowSec };
        await this.deps.secrets.write(APNS_RECEIPT_KEY, JSON.stringify(receipt));
      }
      const saved = await this.deps.api.subscribe({
        device_token: token,
        environment,
        kind: "alert",
        revocation_secret: receipt.secret,
        created_at: receipt.created_at,
      });
      if (!saved || saved.id !== receipt.id) {
        throw new Error("Invalid APNs registration response");
      }
      this.update({ registered: true, error: null });
    } catch {
      this.update({ registered: false, error: "failed" });
    }
  }

  private async handleNotice(payload: unknown, pressed: boolean): Promise<void> {
    if (this.disposed) return;
    const notice = parsePushNotice(payload);
    if (!notice) return;
    const account = this.account;
    if (!account || account.userId.toLowerCase() !== notice.user_id.toLowerCase()) return;
    if (notice.kind === "test") {
      if (this.pendingTest && notice.test_id === this.pendingTest.id) {
        const attempt = { ...this.pendingTest, received: true };
        this.pendingTest = attempt;
        await this.deps.preferences.saveTestAttempt(accountKey(account), attempt);
        this.update({ test: "received" });
      }
      return;
    }
    if (notice.kind === "message" && pressed) {
      this.deps.onMessageNotice(notice);
    }
  }

  async sendTest(): Promise<boolean> {
    if (!this.state.supported || !this.state.registered || !this.account) return false;
    if (this.state.test === "sending") return false;
    const receipt = await this.readReceipt();
    if (!receipt) {
      this.update({ test: "failed", error: "failed" });
      return false;
    }
    const testId = this.deps.newTestId();
    const attempt = { id: testId, received: false };
    this.pendingTest = attempt;
    await this.deps.preferences.saveTestAttempt(accountKey(this.account), attempt);
    this.update({ test: "sending", error: null });
    try {
      const ok = await this.deps.api.sendTest({
        id: receipt.id,
        revocation_secret: receipt.secret,
        test_id: testId,
      });
      this.update({ test: ok ? "sent" : "failed" });
      return ok;
    } catch {
      this.update({ test: "failed" });
      return false;
    }
  }

  private async readReceipt(): Promise<ApnsPushReceipt | null> {
    const raw = await this.deps.secrets.read(APNS_RECEIPT_KEY);
    const receipt = raw ? normalizeApnsReceipt(raw) : null;
    const account = this.account;
    const environment = apnsEnvironment(this.deps.development);
    const token = this.token ?? this.deps.push.token()?.token ?? null;
    if (
      !receipt ||
      receipt.revocation_pending ||
      !account ||
      receipt.server !== account.server ||
      receipt.user_id !== account.userId ||
      receipt.environment !== environment ||
      receipt.token !== token
    ) {
      return null;
    }
    return receipt;
  }

  setOpenThread(threadId: string | null): void {
    if (this.openThread === threadId) return;
    try {
      if (this.openThread) {
        this.deps.push.setForegroundPresentation(null, { threadId: this.openThread });
      }
      this.openThread = threadId;
      if (threadId) {
        this.deps.push.setForegroundPresentation(
          { banner: false, sound: false, list: true },
          { threadId },
        );
      }
    } catch {
      // Foreground presentation is best-effort.
    }
  }
}
