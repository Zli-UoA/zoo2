import { signal, Storage } from "nsh";
import { trimBaseUrl } from "../auth";
import type { StoredAuth } from "../auth";
import { NativePushController, normalizeApnsConfig } from "../nativePush";
import type { ApnsConfig, PushNotice } from "../nativePush";
import { asString, parseJsonObject } from "../types";
import type { User } from "../types";
import { NATIVE_PUSH_PREFS_KEY } from "./contract";
import type { SessionMutableState } from "./state";
import type { Signal } from "nsh";

export interface NativePushRuntimeDeps {
  apiFetch: (path: string, init?: RequestInit, retry?: boolean) => Promise<Response>;
  auth: Signal<StoredAuth | null>;
  flushPendingNotificationPress: () => void;
  me: Signal<User | null>;
  getNativePushController: () => NativePushController;
  notice: Signal<string | null>;
  sessionState: SessionMutableState;
}

export interface NativePushRuntime {
  readNativePushPrefs: () => Promise<{
    enabled: Record<string, boolean>;
    tests: Record<string, { id: string; received: boolean }>;
  }>;
  updateNativePushPrefs: (update: (current: {
      enabled: Record<string, boolean>;
      tests: Record<string, { id: string; received: boolean }>;
    }) => {
      enabled: Record<string, boolean>;
      tests: Record<string, { id: string; received: boolean }>;
    }) => Promise<void>;
  fetchApnsConfigInternal: (signal?: AbortSignal) => Promise<ApnsConfig>;
  subscribeApnsInternal: (body: {
      device_token: string;
      environment: "sandbox" | "production";
      kind: "alert";
      revocation_secret: string;
      created_at: number;
    }, signal?: AbortSignal) => Promise<{ id: string }>;
  revokeApnsInternal: (server: string, body: { id: string; revocation_secret: string }) => Promise<void>;
  sendApnsTestInternal: (body: {
    id: string;
    revocation_secret: string;
    test_id: string;
  }) => Promise<boolean>;
  syncNativePushAccount: () => void;
  handleNativePushNotice: (notice: PushNotice) => void;
}

export function createNativePushRuntime(deps: NativePushRuntimeDeps): NativePushRuntime {
  const {
    notice,
    auth,
    me,
    sessionState,
    apiFetch,
    flushPendingNotificationPress,
    getNativePushController,
  } = deps;



  async function readNativePushPrefs(): Promise<{
    enabled: Record<string, boolean>;
    tests: Record<string, { id: string; received: boolean }>;
  }> {
    if (sessionState.nativePushPrefsCache) return sessionState.nativePushPrefsCache;
    const enabled: Record<string, boolean> = {};
    const tests: Record<string, { id: string; received: boolean }> = {};
    try {
      const raw = await Storage.getItem(NATIVE_PUSH_PREFS_KEY);
      const parsed = raw ? parseJsonObject(JSON.parse(raw)) : null;
      if (parsed) {
        const rawEnabled = parseJsonObject(parsed.enabled);
        if (rawEnabled) {
          for (const [key, value] of Object.entries(rawEnabled)) {
            if (value === true) enabled[key] = true;
          }
        }
        const rawTests = parseJsonObject(parsed.tests);
        if (rawTests) {
          for (const [key, value] of Object.entries(rawTests)) {
            const entry = parseJsonObject(value);
            const id = asString(entry?.id);
            if (id) tests[key] = { id, received: entry?.received === true };
          }
        }
      }
    } catch {
      // Unreadable preferences behave as a fresh install.
    }
    sessionState.nativePushPrefsCache = { enabled, tests };
    return sessionState.nativePushPrefsCache;
  }

  async function updateNativePushPrefs(
    update: (current: {
      enabled: Record<string, boolean>;
      tests: Record<string, { id: string; received: boolean }>;
    }) => {
      enabled: Record<string, boolean>;
      tests: Record<string, { id: string; received: boolean }>;
    },
  ): Promise<void> {
    const next = update(await readNativePushPrefs());
    sessionState.nativePushPrefsCache = next;
    const write = sessionState.nativePushPrefsWrite.then(async () => {
      try {
        await Storage.setItem(NATIVE_PUSH_PREFS_KEY, JSON.stringify(next));
      } catch {
        // Preferences are best-effort; registration state still lives in the secret store.
      }
    });
    sessionState.nativePushPrefsWrite = write.catch(() => {});
    await write;
  }

  async function fetchApnsConfigInternal(signal?: AbortSignal): Promise<ApnsConfig> {
    const response = await apiFetch("/api/push/apns/config", { signal });
    const config = normalizeApnsConfig(await response.json());
    if (!config) throw new Error("Invalid APNs configuration");
    return config;
  }

  async function subscribeApnsInternal(
    body: {
      device_token: string;
      environment: "sandbox" | "production";
      kind: "alert";
      revocation_secret: string;
      created_at: number;
    },
    signal?: AbortSignal,
  ): Promise<{ id: string }> {
    const response = await apiFetch("/api/push/apns/subscriptions", {
      method: "POST",
      body: JSON.stringify(body),
      signal,
    });
    const object = parseJsonObject(await response.json());
    const id = asString(object?.id);
    if (!id) throw new Error("Invalid APNs registration response");
    return { id };
  }

  async function revokeApnsInternal(
    server: string,
    body: { id: string; revocation_secret: string },
  ): Promise<void> {
    const response = await fetch(
      `${server.replace(/\/+$/, "")}/api/push/apns/revoke`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(body),
      },
    );
    if (!response.ok) {
      throw new Error(`APNs revoke failed (${response.status})`);
    }
  }

  async function sendApnsTestInternal(body: {
    id: string;
    revocation_secret: string;
    test_id: string;
  }): Promise<boolean> {
    const response = await apiFetch("/api/push/apns/test", {
      method: "POST",
      body: JSON.stringify(body),
    });
    const object = parseJsonObject(await response.json());
    return object?.ok === true;
  }

  function syncNativePushAccount() {
    const current = auth();
    const currentMe = me();
    void getNativePushController().setAccount(
      current && currentMe
        ? { server: trimBaseUrl(current.apiBaseUrl), userId: currentMe.id }
        : null,
    );
  }

  function handleNativePushNotice(notice: PushNotice) {
    if (notice.kind !== "message" || !notice.channel_id) return;
    sessionState.pendingNotificationPress = {
      notificationId: notice.notification_id ?? "",
      channelId: notice.channel_id,
      messageId: notice.message_id ?? null,
    };
    flushPendingNotificationPress();
  }

  return {
    readNativePushPrefs,
    updateNativePushPrefs,
    fetchApnsConfigInternal,
    subscribeApnsInternal,
    revokeApnsInternal,
    sendApnsTestInternal,
    syncNativePushAccount,
    handleNativePushNotice,
  };
}
