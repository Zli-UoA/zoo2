import { expect, test } from "nsh/test";
import {
  APNS_RECEIPT_KEY,
  NativePushController,
  apnsEnvironment,
  apnsRegistrationId,
  normalizeApnsConfig,
  normalizeApnsReceipt,
  parsePushNotice,
  randomSecretHex,
  type ApnsConfig,
  type NativePushAccount,
  type NativePushDeps,
  type NativePushHost,
  type NativePushState,
  type PushBackground,
  type PushNotification,
  type PushToken,
} from "./nativePush";

const USER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CHANNEL = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const MESSAGE = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const TEST_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const TOKEN = "ab".repeat(32);
const NEXT_TOKEN = "ef".repeat(32);
const SECRET = "cd".repeat(32);

test("validates APNs config, receipts and notification payloads", async () => {
  expect(normalizeApnsConfig({ sandbox: true, production: false })).toEqual({
    sandbox: true,
    production: false,
    voip: false,
  });
  expect(normalizeApnsConfig({ sandbox: "yes", production: false })).toBeNull();
  const id = await apnsRegistrationId("alert", "sandbox", TOKEN);
  expect(id).toMatch(/^[0-9a-f]{64}$/);
  expect(await apnsRegistrationId("voip", "sandbox", TOKEN)).not.toBe(id);
  expect(apnsEnvironment(true)).toBe("sandbox");
  expect(apnsEnvironment(false)).toBe("production");
  expect(randomSecretHex()).toMatch(/^[0-9a-f]{64}$/);
  expect(randomSecretHex()).not.toBe(randomSecretHex());

  const receipt = {
    id,
    server: "https://zoo.test",
    user_id: USER,
    token: TOKEN,
    environment: "sandbox",
    secret: SECRET,
    created_at: 1_800_000_000,
  };
  expect(normalizeApnsReceipt(receipt)).toEqual(receipt);
  expect(normalizeApnsReceipt({ ...receipt, secret: "short" })).toBeNull();
  expect(normalizeApnsReceipt({ ...receipt, environment: "staging" })).toBeNull();
  expect(
    normalizeApnsReceipt({ ...receipt, revocation_pending: true })
      ?.revocation_pending,
  ).toBe(true);

  expect(
    parsePushNotice({
      user_id: USER,
      channel_id: CHANNEL,
      message_id: MESSAGE,
      notification_id: "notice-1",
    }),
  ).toEqual({
    kind: "message",
    user_id: USER,
    channel_id: CHANNEL,
    message_id: MESSAGE,
    notification_id: "notice-1",
  });
  expect(
    parsePushNotice({ user_id: USER, channel_id: CHANNEL, message_id: null }),
  ).toEqual({
    kind: "message",
    user_id: USER,
    channel_id: CHANNEL,
    message_id: null,
    notification_id: null,
  });
  expect(
    parsePushNotice({ type: "push_test", user_id: USER, test_id: TEST_ID }),
  ).toEqual({ kind: "test", user_id: USER, test_id: TEST_ID });
  expect(
    parsePushNotice({
      type: "push_test",
      user_id: USER,
      test_id: TEST_ID,
      channel_id: CHANNEL,
    }),
  ).toBeNull();
  expect(parsePushNotice({ user_id: "not-a-uuid", channel_id: CHANNEL })).toBeNull();
  expect(
    parsePushNotice({ user_id: USER, channel_id: CHANNEL, message_id: "bad" }),
  ).toBeNull();
  expect(
    parsePushNotice({ user_id: USER, channel_id: CHANNEL, type: "other" }),
  ).toBeNull();
});

interface Harness {
  deps: NativePushDeps;
  controller: NativePushController;
  receipts: Record<string, string>;
  preferences: Record<string, boolean>;
  tests: Record<string, { id: string; received: boolean }>;
  subscribes: unknown[];
  revokes: { server: string; body: unknown }[];
  notices: unknown[];
  states: NativePushState[];
  config: ApnsConfig;
  configured: boolean;
  registerFails: boolean;
  press(payload: unknown): Promise<void>;
  notification(payload: unknown): Promise<void>;
  setToken(token: string): Promise<void>;
  setPermission(value: "granted" | "denied" | "default"): void;
  permissionRequests(): number;
  background(payload: unknown): Promise<unknown>;
  setAccountForTest(account: NativePushAccount | null): Promise<void>;
}

function harness(): Harness {
  const receipts: Record<string, string> = {};
  const preferences: Record<string, boolean> = {};
  const tests: Record<string, { id: string; received: boolean }> = {};
  const subscribes: unknown[] = [];
  const revokes: { server: string; body: unknown }[] = [];
  const notices: unknown[] = [];
  const states: NativePushState[] = [];
  const tokenListeners: ((token: PushToken) => void)[] = [];
  const pressListeners: ((notification: PushNotification) => void)[] = [];
  const notificationListeners: ((notification: PushNotification) => void)[] = [];
  const backgroundListeners: ((background: PushBackground) => unknown)[] = [];
  let token: string | null = TOKEN;
  let permission: "granted" | "denied" | "default" = "granted";
  let permissionRequestCount = 0;
  let account: NativePushAccount | null = {
    server: "https://zoo.test",
    userId: USER,
  };
  const h = {
    receipts,
    preferences,
    tests,
    subscribes,
    revokes,
    notices,
    states,
    config: { sandbox: true, production: true, voip: false } as ApnsConfig,
    configured: true,
    registerFails: false,
  } as Harness;
  const push: NativePushHost = {
    available: async () => true,
    register: async () => {
      if (h.registerFails) throw new Error("not registered");
      return { token: token ?? TOKEN };
    },
    token: () => (token ? { token } : null),
    onToken: (listener) => {
      tokenListeners.push(listener);
      return () => {
        tokenListeners.splice(tokenListeners.indexOf(listener), 1);
      };
    },
    onPress: (listener) => {
      pressListeners.push(listener);
      return () => {
        pressListeners.splice(pressListeners.indexOf(listener), 1);
      };
    },
    onNotification: (listener) => {
      notificationListeners.push(listener);
      return () => {
        notificationListeners.splice(notificationListeners.indexOf(listener), 1);
      };
    },
    onBackground: (listener) => {
      backgroundListeners.push(listener);
      return () => {
        backgroundListeners.splice(backgroundListeners.indexOf(listener), 1);
      };
    },
    setForegroundPresentation: () => {},
  };
  const deps: NativePushDeps = {
    push,
    api: {
      getConfig: async () => (h.configured ? h.config : null),
      subscribe: async (body) => {
        subscribes.push(body);
        return {
          id: await apnsRegistrationId(
            "alert",
            body.environment,
            body.device_token,
          ),
        };
      },
      revoke: async (server, body) => {
        revokes.push({ server, body });
      },
      sendTest: async () => true,
    },
    secrets: {
      read: async (key) => receipts[key] ?? null,
      write: async (key, value) => {
        receipts[key] = value;
      },
      remove: async (key) => {
        delete receipts[key];
      },
    },
    preferences: {
      isEnabled: async (key) => preferences[key] === true,
      setEnabled: async (key, value) => {
        if (value) preferences[key] = true;
        else delete preferences[key];
      },
      testAttempt: async (key) => tests[key] ?? null,
      saveTestAttempt: async (key, attempt) => {
        if (attempt) tests[key] = attempt;
        else delete tests[key];
      },
    },
    notifications: {
      permission: async () => permission,
      requestPermission: async () => {
        permissionRequestCount += 1;
        permission = "granted";
        return permission;
      },
    },
    account: () => account,
    development: true,
    now: () => 1_800_000_000_000,
    newSecret: () => SECRET,
    registrationId: apnsRegistrationId,
    newTestId: () => TEST_ID,
    onState: (state) => {
      states.push(state);
    },
    onMessageNotice: (notice) => {
      notices.push(notice);
    },
  };
  h.deps = deps;
  h.controller = new NativePushController(deps);
  h.setAccountForTest = async (value) => {
    account = value;
    await h.controller.setAccount(value);
  };
  h.press = async (payload) => {
    for (const listener of pressListeners) {
      listener({ id: "", threadId: CHANNEL, payload });
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  h.notification = async (payload) => {
    for (const listener of notificationListeners) {
      listener({ id: "", threadId: CHANNEL, payload });
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  h.setToken = async (value) => {
    token = value;
    for (const listener of tokenListeners) listener({ token: value });
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  h.setPermission = (value) => {
    permission = value;
  };
  h.permissionRequests = () => permissionRequestCount;
  h.background = async (payload) => {
    return backgroundListeners[0]?.({ threadId: CHANNEL, payload });
  };
  return h;
}

test("registers APNs, revokes on token/account changes, and receives test presses", async () => {
  const h = harness();
  await h.controller.initialize();
  expect(h.controller.snapshot()).toMatchObject({
    supported: true,
    enabled: false,
    permission: "granted",
  });
  expect(h.subscribes).toHaveLength(0);

  await h.controller.setEnabled(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(h.subscribes).toHaveLength(1);
  expect(h.controller.snapshot()).toMatchObject({
    enabled: true,
    registered: true,
    configured: true,
    error: null,
  });
  const first = JSON.parse(h.receipts[APNS_RECEIPT_KEY]!) as Record<string, unknown>;
  expect(first.secret).toBe(SECRET);
  expect(first.environment).toBe("sandbox");
  expect(first.token).toBe(TOKEN);
  expect(first.id).toBe(await apnsRegistrationId("alert", "sandbox", TOKEN));

  expect(await h.controller.sendTest()).toBe(true);
  expect(h.controller.snapshot().test).toBe("sent");
  await h.notification({
    type: "push_test",
    user_id: USER,
    test_id: TEST_ID,
  });
  expect(h.controller.snapshot().test).toBe("received");

  await h.press({
    user_id: USER,
    channel_id: CHANNEL,
    message_id: MESSAGE,
    notification_id: "notice-1",
  });
  expect(h.notices).toEqual([
    {
      kind: "message",
      user_id: USER,
      channel_id: CHANNEL,
      message_id: MESSAGE,
      notification_id: "notice-1",
    },
  ]);

  await h.setToken(NEXT_TOKEN);
  expect(h.revokes).toHaveLength(1);
  expect(h.subscribes).toHaveLength(2);
  const second = JSON.parse(h.receipts[APNS_RECEIPT_KEY]!) as Record<string, unknown>;
  expect(second.token).toBe(NEXT_TOKEN);
  expect(second.secret).toBe(SECRET);

  await h.controller.setEnabled(false);
  expect(h.controller.snapshot()).toMatchObject({
    enabled: false,
    registered: false,
  });
  expect(h.revokes).toHaveLength(2);
  expect(h.receipts[APNS_RECEIPT_KEY]).toBeUndefined();

  await h.controller.setEnabled(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(h.subscribes).toHaveLength(3);
  await h.setAccountForTest({ server: "https://zoo.test", userId: OTHER });
  expect(h.revokes).toHaveLength(3);
  expect(h.receipts[APNS_RECEIPT_KEY]).toBeUndefined();
  h.controller.dispose();
});

test("requests permission when enabling push notifications and reports unconfigured servers", async () => {
  const h = harness();
  h.deps.notifications = {
    permission: async () => "default",
    requestPermission: async () => "granted",
  };
  await h.controller.initialize();
  await h.controller.setEnabled(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(h.controller.snapshot()).toMatchObject({
    permission: "granted",
    enabled: true,
    registered: true,
  });

  const denied = harness();
  denied.deps.notifications = {
    permission: async () => "default",
    requestPermission: async () => "denied",
  };
  await denied.controller.initialize();
  await denied.controller.setEnabled(true);
  expect(denied.controller.snapshot()).toMatchObject({
    enabled: false,
    error: "permission",
  });
  expect(denied.subscribes).toEqual([]);

  const unconfigured = harness();
  unconfigured.config = { sandbox: false, production: true, voip: false };
  await unconfigured.controller.initialize();
  await unconfigured.controller.setEnabled(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(unconfigured.controller.snapshot()).toMatchObject({
    enabled: true,
    configured: false,
    registered: false,
    error: "unconfigured",
  });
  expect(unconfigured.subscribes).toEqual([]);
});
