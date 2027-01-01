import { expect, open, test } from "nsh/test";
import { Zoo } from "zoo-native";
import { apnsRegistrationId } from "../src/nativePush";
import { type StubRequest, baseRoutes, channelShape, insert, shapeResponse } from "./harness";

test("manages personal SIP lines, edits contacts, and connects and declines incoming calls", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const sessionId = "00000000-0000-4000-8000-000000000001";
  const peerId = "00000000-0000-4000-8000-000000000002";
  let lines: Record<string, unknown>[] = [
    {
      id: "personal",
      name: "Home",
      shared: false,
      owner_user_id: "u1",
      websocket_path: "/sip/ws",
      sip_domain: "pbx.example",
      username: "alice",
      phone_number: "0312345678",
      member_ids: [],
      phones: [{ id: "phone-1", name: "Home desk", extension: "101" }],
      can_manage: true,
      can_connect: true,
    },
  ];
  const createBodies: unknown[] = [];
  const updateBodies: unknown[] = [];
  const commandBodies: unknown[] = [];
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    modules: {
      nsh: {
        "WebView.available": () => false,
      },
    },
    network: baseRoutes({
      "GET https://zoo.test/api/sip/lines": () => ({
        status: 200,
        body: { enabled: true, lines },
      }),
      "POST https://zoo.test/api/sip/lines": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        createBodies.push(body);
        const phones = (body.phones as { name: string; extension: string }[]).map(
          (phone, index) => ({ ...phone, id: `phone-c${index + 1}` }),
        );
        lines = [
          ...lines,
          {
            ...body,
            id: "created-1",
            owner_user_id: "u1",
            can_manage: true,
            can_connect: true,
            phones,
          },
        ];
        return { status: 200, body: { data: { id: "created-1" }, txid: null } };
      },
      "POST https://zoo.test/api/sip/lines/personal": (request: StubRequest) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        updateBodies.push(body);
        lines = lines.map((line) =>
          line.id === "personal" ? { ...line, ...body } : line,
        );
        return { status: 200, body: { data: { id: "personal" }, txid: null } };
      },
      "DELETE https://zoo.test/api/sip/lines/created-1": () => {
        lines = lines.filter((line) => line.id !== "created-1");
        return { status: 200, body: { data: {}, txid: null } };
      },
      "POST https://zoo.test/api/sip/lines/personal/connect": {
        status: 200,
        body: {
          data: {
            session_id: sessionId,
            peer_id: peerId,
            revision: "rev-1",
            ice_servers: [],
            relay_only: false,
          },
          txid: null,
        },
      },
      [`POST https://zoo.test/api/phone/sessions/${sessionId}/stream`]: {
        status: 200,
        headers: { "content-type": "text/event-stream" },
        body: "event: registered\ndata: {}\n\n",
        parts: [
          {
            body: 'event: incoming\ndata: {"signal":{"type":"offer","sdp":"v=0"}}\n\n',
            delay: 300,
          },
        ],
        open: true,
      },
      [`POST https://zoo.test/api/phone/sessions/${sessionId}/command`]: (
        request: StubRequest,
      ) => {
        commandBodies.push(JSON.parse(request.body ?? "{}"));
        return { status: 200, body: { data: {}, txid: null } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:settings-sip");
  await app.press("id:settings-sip");
  await app.waitFor("id:sip-refresh");
  await app.waitFor("id:sip-line-personal");
  const personalText = app.texts("id:sip-line-personal").join(" ");
  expect(personalText).toContain("Home");
  expect(personalText).toContain("Personal");
  expect(personalText).toContain("0312345678");
  expect(personalText).toContain("home-personal");
  expect(personalText).toContain("Home desk · 101");
  expect(personalText).toContain("phone-phone-1");
  expect(app.texts("id:sip-media-notice").join(" ")).toContain("WebRTC");

  await app.press("id:sip-add-line");
  await app.waitFor("id:sip-form");
  await app.press("id:sip-form-save");
  await app.waitFor("id:sip-form-error");
  expect(app.texts("id:sip-form-error").join(" ")).toContain(
    "Enter a line name of up to 100 characters.",
  );
  await app.type("id:sip-form-name", "Office");
  await app.type("id:sip-form-phone-number", "0311112222");
  await app.type("id:sip-form-sip-domain", "pbx.example");
  await app.type("id:sip-form-username", "office");
  await app.type("id:sip-form-password", "secret");
  await app.press("id:sip-phone-add");
  await app.waitFor("id:sip-phone-name-0");
  await app.type("id:sip-phone-name-0", "Desk");
  await app.type("id:sip-phone-extension-0", "201");
  await app.press("id:sip-form-save");
  await app.waitUntil(() => createBodies.length === 1);
  expect(createBodies[0]).toEqual({
    name: "Office",
    shared: false,
    websocket_path: "/sip/ws",
    sip_domain: "pbx.example",
    username: "office",
    password: "secret",
    phone_number: "0311112222",
    member_ids: [],
    phones: [{ name: "Desk", extension: "201" }],
  });
  await app.waitFor("id:sip-line-created-1");

  await app.press("id:sip-edit-personal");
  await app.waitFor("id:sip-form");
  expect(app.value("id:sip-form-name")).toBe("Home");
  expect(app.value("id:sip-form-password")).toBe("");
  await app.clear("id:sip-form-name");
  await app.type("id:sip-form-name", "Home 2");
  await app.press("id:sip-form-save");
  await app.waitUntil(() => updateBodies.length === 1);
  expect(updateBodies[0]).toMatchObject({
    name: "Home 2",
    shared: false,
    password: "",
    member_ids: [],
    phones: [{ id: "phone-1", name: "Home desk", extension: "101" }],
  });
  await app.waitUntil(() =>
    app.texts("id:sip-line-personal").join(" ").includes("Home 2"),
  );

  app.onDialog((dialog) => {
    expect(dialog.title).toBe("Delete this line?");
    return "Delete";
  });
  await app.press("id:sip-delete-created-1");
  await app.waitUntil(() =>
    app
      .requests()
      .some(
        (request) =>
          request.method === "DELETE" &&
          request.url.endsWith("/api/sip/lines/created-1"),
      ),
  );
  await app.waitFor("id:sip-line-created-1", { state: "gone" });

  await app.press("id:sip-line-select-personal");
  await app.press("id:sip-connect");
  await app.waitUntil(() =>
    app.requests().some((request) =>
      request.url.endsWith(`/api/phone/sessions/${sessionId}/stream`),
    ),
  );
  await app.waitFor("id:sip-status");
  await app.waitUntil(
    () => app.texts("id:sip-status").join(" ") === "Ready for calls",
  );
  await app.waitUntil(
    () => app.texts("id:sip-status").join(" ") === "Incoming call",
  );
  expect(app.enabled("id:sip-answer")).toBe(false);
  expect(app.enabled("id:sip-hangup")).toBe(true);
  await app.press("id:sip-hangup");
  await app.waitUntil(() =>
    commandBodies.some(
      (body) => (body as { action?: string }).action === "decline",
    ),
  );
  await app.press("id:sip-disconnect");
  await app.waitUntil(() =>
    commandBodies.some(
      (body) => (body as { action?: string }).action === "disconnect",
    ),
  );
  await app.waitUntil(
    () => app.texts("id:sip-status").join(" ") === "Disconnected",
  );
  await app.waitFor("id:sip-connect");
});

test("registers APNs push, sends a test notification, and revokes on disable", async () => {
  const user = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const token = "ab".repeat(32);
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: user,
  });
  const subscriptions: Record<string, unknown>[] = [];
  const revokes: Record<string, unknown>[] = [];
  const tests: Record<string, unknown>[] = [];
  let registeredId = "";
  const app = await open("../App.tsx", {
    locale: "en-US",
    platform: "ios",
    storage: { "zoo.nsh.auth": auth },
    modules: {
      "nsh-extra": {
        "Push.available": () => true,
        "Push.register": () => ({ token }),
        "Push.on": () => () => {},
        "Push.setForegroundPresentation": () => undefined,
      },
      nsh: {
        "Notifications.permission": () => "granted",
        "Notifications.requestPermission": () => "granted",
        "Notifications.on": () => () => {},
        "WebView.available": () => false,
      },
    },
    network: baseRoutes({
      "GET https://zoo.test/api/users/me": {
        status: 200,
        body: { id: user, user_name: "alice", display_name: "Alice" },
      },
      "GET https://zoo.test/api/push/apns/config": {
        status: 200,
        body: { sandbox: true, production: true, voip: false },
      },
      "POST https://zoo.test/api/push/apns/subscriptions": async (
        request: StubRequest,
      ) => {
        const body = JSON.parse(request.body ?? "{}") as Record<string, unknown>;
        subscriptions.push(body);
        registeredId = await apnsRegistrationId(
          "alert",
          body.environment === "production" ? "production" : "sandbox",
          token,
        );
        return { status: 200, body: { id: registeredId } };
      },
      "POST https://zoo.test/api/push/apns/test": (request: StubRequest) => {
        tests.push(JSON.parse(request.body ?? "{}") as Record<string, unknown>);
        return { status: 200, body: { ok: true } };
      },
      "POST https://zoo.test/api/push/apns/revoke": (request: StubRequest) => {
        revokes.push(JSON.parse(request.body ?? "{}") as Record<string, unknown>);
        return { status: 200, body: { ok: true } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:Settings");
  await app.waitFor("id:native-push-settings");
  expect(app.texts("id:native-push-description").join(" ")).toContain(
    "Turn on to get notifications even when Zoo is closed.",
  );
  await app.press("id:native-push-toggle");
  await app.waitFor("id:native-push-test");
  expect(subscriptions).toHaveLength(1);
  expect(subscriptions[0]).toMatchObject({
    device_token: token,
    kind: "alert",
  });
  expect(["sandbox", "production"]).toContain(subscriptions[0].environment);
  expect(String(subscriptions[0].revocation_secret)).toMatch(/^[0-9a-f]{64}$/);
  expect(app.storage()["zoo.nsh.push.apns"]).toBeDefined();
  expect(app.texts("id:native-push-description").join(" ")).toContain(
    "Notifications arrive even when Zoo is closed.",
  );

  await app.press("id:native-push-test");
  await app.waitUntil(() => tests.length === 1);
  expect(tests[0]).toMatchObject({
    id: registeredId,
    revocation_secret: subscriptions[0].revocation_secret,
  });
  await app.waitUntil(() =>
    app.texts("id:native-push-test-status").join(" ").includes("Test notification sent."),
  );
  expect(tests[0]).toMatchObject({ id: registeredId });

  await app.press("id:native-push-toggle");
  await app.waitUntil(() => revokes.length === 1);
  expect(revokes[0]).toEqual({
    id: registeredId,
    revocation_secret: subscriptions[0].revocation_secret,
  });
  await app.waitUntil(() =>
    app.texts("id:native-push-description").join(" ").includes(
      "Turn on to get notifications even when Zoo is closed.",
    ),
  );
  expect(app.storage()["zoo.nsh.push.apns"]).toBeUndefined();
});

test("starts and joins a channel call, mutes, invites a member, and leaves", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const streamRequests: StubRequest[] = [];
  const stateBodies: Record<string, unknown>[] = [];
  const heartbeatBodies: Record<string, unknown>[] = [];
  const leaveBodies: Record<string, unknown>[] = [];
  const inviteBodies: Record<string, unknown>[] = [];
  const cancelRequests: string[] = [];
  let callSessionId = "";
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: {
      "zoo.nsh.auth": auth,
      "zoo.nsh.callAudioProcessing": JSON.stringify({
        echoCancellation: true,
        noiseSuppression: false,
        autoGainControl: true,
      }),
    },
    modules: {
      nsh: { "WebView.available": () => true },
    },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.searchParams.get("live") === "true") {
          return { status: 204, delay: 60000 };
        }
        if (url.pathname === "/api/shapes/users") {
          return shapeResponse([
            insert("u1", { id: "u1", user_name: "alice", display_name: "Alice", avatar_url: null, is_bot: "f", is_guest: "f" }),
            insert("u2", { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null, is_bot: "f", is_guest: "f" }),
            insert("u3", { id: "u3", user_name: "carol", display_name: "Carol", avatar_url: null, is_bot: "f", is_guest: "f" }),
          ]);
        }
        if (url.pathname === "/api/shapes/channel_users") {
          return shapeResponse([
            insert("c1:u1", { channel_id: "c1", user_id: "u1" }),
            insert("c1:u2", { channel_id: "c1", user_id: "u2" }),
            insert("c1:u3", { channel_id: "c1", user_id: "u3" }),
            insert("c3:u1", { channel_id: "c3", user_id: "u1" }),
          ]);
        }
        if (url.pathname === "/api/shapes/call_invites") return shapeResponse([]);
        return channelShape(request);
      },
      "GET https://zoo.test/api/channels/c1/call/stream*": (
        request: StubRequest,
      ) => {
        streamRequests.push(request);
        callSessionId = new URL(request.url).searchParams.get("session_id") ?? "";
        return {
          status: 200,
          headers: { "content-type": "text/event-stream" },
          body: `event: room_state\ndata: ${JSON.stringify({
            participants: [
              {
                session_id: callSessionId,
                user_id: "u1",
                user_name: "alice",
                display_name: "Alice",
                is_muted: false,
                joined_at: "2026-12-31 00:00:00+00",
              },
              {
                session_id: "22222222-2222-4222-8222-222222222222",
                user_id: "u2",
                user_name: "bob",
                display_name: "Bob",
                is_muted: false,
                joined_at: "2026-12-31 00:00:01+00",
              },
            ],
            max_participants: 6,
            ice_servers: [],
            mode: "mesh",
            epoch: 1,
          })}\n\n`,
          open: true,
        };
      },
      "POST https://zoo.test/api/channels/c1/call/state": (
        request: StubRequest,
      ) => {
        stateBodies.push(JSON.parse(request.body ?? "{}") as Record<string, unknown>);
        return { status: 200, body: { ok: true } };
      },
      "POST https://zoo.test/api/channels/c1/call/heartbeat": (
        request: StubRequest,
      ) => {
        heartbeatBodies.push(
          JSON.parse(request.body ?? "{}") as Record<string, unknown>,
        );
        return { status: 200, body: { ok: true } };
      },
      "POST https://zoo.test/api/channels/c1/call/leave": (
        request: StubRequest,
      ) => {
        leaveBodies.push(JSON.parse(request.body ?? "{}") as Record<string, unknown>);
        return { status: 200, body: { ok: true } };
      },
      "POST https://zoo.test/api/channels/c1/call/invites": (
        request: StubRequest,
      ) => {
        inviteBodies.push(
          JSON.parse(request.body ?? "{}") as Record<string, unknown>,
        );
        return {
          status: 200,
          body: { invites: [{ id: "invite-out-1", invitee_id: "u3" }] },
        };
      },
      "POST https://zoo.test/api/call-invites/invite-out-1/cancel": (
        request: StubRequest,
      ) => {
        cancelRequests.push(request.url);
        return { status: 200, body: { ok: true, channel_id: "c1" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("id:channel-call");
  await app.press("id:channel-call");
  await app.waitFor("id:call-bar");
  await app.waitUntil(() => streamRequests.length === 1);
  expect(streamRequests[0].url).toMatch(
    /\/api\/channels\/c1\/call\/stream\?session_id=[0-9a-f-]{36}&sfu=1$/,
  );
  expect(callSessionId).toMatch(/^[0-9a-f-]{36}$/);
  await app.waitUntil(() =>
    app.texts("id:call-status").join(" ").includes("2 in call"),
  );
  expect(app.texts("id:call-channel").join(" ")).toContain("general");
  expect(app.texts("id:call-participants").join(" ")).toContain("Alice");
  expect(app.texts("id:call-participants").join(" ")).toContain("Bob");
  const playCount = () => app.audio().filter((call) => call.command === "play").length;
  await app.waitUntil(() => playCount() >= 1);

  await app.press("id:call-audio-settings");
  await app.waitFor("id:call-audio-settings-sheet");
  expect(app.shows("id:call-mic-option-default")).toBe(true);
  expect(app.shows("id:call-speaker-unsupported")).toBe(true);
  expect(app.accessibility("id:call-denoise-rnnoise")?.checked).toBe("true");
  expect(app.accessibility("id:call-denoise-off")?.checked).toBe("false");
  expect(
    app.accessibility("id:call-audio-noise-suppression")?.checked,
  ).toBe("false");
  expect(
    app.accessibility("id:call-audio-echo-cancellation")?.checked,
  ).toBe("true");
  expect(app.accessibility("id:call-audio-auto-gain")?.checked).toBe("true");
  await app.press("id:call-denoise-off");
  await app.waitUntil(() =>
    (app.storage()["zoo.nsh.callAudioProcessing"] ?? "").includes(
      '"denoise":"off"',
    ),
  );
  expect(app.accessibility("id:call-denoise-off")?.checked).toBe("true");
  await app.press("id:call-audio-noise-suppression");
  await app.waitUntil(
    () =>
      app.accessibility("id:call-audio-noise-suppression")?.checked === "true",
  );
  await app.waitUntil(() =>
    (app.storage()["zoo.nsh.callAudioProcessing"] ?? "").includes(
      '"noiseSuppression":true',
    ),
  );
  await app.press("id:call-audio-settings-close");
  await app.waitFor("id:call-audio-settings-sheet", { state: "gone" });

  const playsBeforeMute = playCount();
  await app.press("id:call-mute");
  await app.waitUntil(() => stateBodies.length === 1);
  await app.waitUntil(() => playCount() > playsBeforeMute);
  expect(stateBodies[0]).toEqual({
    session_id: callSessionId,
    is_muted: true,
    is_video_on: false,
    is_screen_sharing: false,
  });
  expect(app.texts("id:call-mute").join(" ")).toContain("Unmute");

  await app.press("id:call-invite");
  await app.waitFor("id:call-invite-sheet");
  await app.press("id:call-invite-option-u3");
  await app.press("id:call-invite-submit");
  await app.waitUntil(() => inviteBodies.length === 1);
  expect(inviteBodies[0]).toEqual({ user_ids: ["u3"] });
  await app.waitFor("id:call-cancel-invite-invite-out-1");
  expect(app.shows("text:Calling Carol…")).toBe(true);
  await app.press("id:call-cancel-invite-invite-out-1");
  await app.waitUntil(() => cancelRequests.length === 1);
  await app.waitFor("id:call-cancel-invite-invite-out-1", { state: "gone" });

  const playsBeforeLeave = playCount();
  await app.press("id:call-leave");
  await app.waitUntil(() => leaveBodies.length === 1);
  await app.waitUntil(() => playCount() > playsBeforeLeave);
  expect(leaveBodies[0]).toEqual({ session_id: callSessionId });
  await app.waitFor("id:call-bar", { state: "gone" });
  for (const body of heartbeatBodies) {
    expect(body).toEqual({ session_id: callSessionId });
  }
});

test("joins a large SFU call, shows the SFU status, and reports join failures", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const joinCalls: Record<string, unknown>[] = [];
  const leaveBodies: Record<string, unknown>[] = [];
  let joinShouldFail = false;
  let callSessionId = "";
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    modules: {
      nsh: { "WebView.available": () => true },
    },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.searchParams.get("live") === "true") {
          return { status: 204, delay: 60000 };
        }
        if (url.pathname === "/api/shapes/users") {
          return shapeResponse([
            insert("u1", { id: "u1", user_name: "alice", display_name: "Alice", avatar_url: null, is_bot: "f", is_guest: "f" }),
            insert("u2", { id: "u2", user_name: "bob", display_name: "Bob", avatar_url: null, is_bot: "f", is_guest: "f" }),
          ]);
        }
        if (url.pathname === "/api/shapes/channel_users") {
          return shapeResponse([
            insert("c1:u1", { channel_id: "c1", user_id: "u1" }),
            insert("c1:u2", { channel_id: "c1", user_id: "u2" }),
          ]);
        }
        if (url.pathname === "/api/shapes/call_invites") return shapeResponse([]);
        return channelShape(request);
      },
      "GET https://zoo.test/api/channels/c1/call/stream*": (
        request: StubRequest,
      ) => {
        callSessionId = new URL(request.url).searchParams.get("session_id") ?? "";
        return {
          status: 200,
          headers: { "content-type": "text/event-stream" },
          body: `event: room_state\ndata: ${JSON.stringify({
            participants: [
              {
                session_id: callSessionId,
                user_id: "u1",
                user_name: "alice",
                display_name: "Alice",
                is_muted: false,
                joined_at: "2026-12-31 00:00:00+00",
              },
              {
                session_id: "22222222-2222-4222-8222-222222222222",
                user_id: "u2",
                user_name: "bob",
                display_name: "Bob",
                is_muted: false,
                joined_at: "2026-12-31 00:00:01+00",
              },
            ],
            max_participants: 50,
            ice_servers: [],
            mode: "sfu",
            epoch: 2,
          })}\n\n`,
          open: true,
        };
      },
      "POST https://zoo.test/api/channels/c1/call/sfu/join": (
        request: StubRequest,
      ) => {
        joinCalls.push(JSON.parse(request.body ?? "{}") as Record<string, unknown>);
        if (joinShouldFail) {
          return { status: 404, body: { error: "Call SFU is not enabled" } };
        }
        return {
          status: 200,
          body: { sfu: "cloudflare", epoch: 2, version: 1, tracks: [] },
        };
      },
      "POST https://zoo.test/api/channels/c1/call/leave": (
        request: StubRequest,
      ) => {
        leaveBodies.push(JSON.parse(request.body ?? "{}") as Record<string, unknown>);
        return { status: 200, body: { ok: true } };
      },
      "POST https://zoo.test/api/channels/c1/call/heartbeat": {
        status: 200,
        body: { ok: true },
      },
    }),
  });
  await app.waitFor("text:general");
  await app.press("text:general");
  await app.waitFor("id:channel-call");
  await app.press("id:channel-call");
  await app.waitFor("id:call-bar");
  await app.waitUntil(() => joinCalls.length === 1);
  expect(callSessionId).toMatch(/^[0-9a-f-]{36}$/);
  expect(joinCalls[0]).toEqual({
    session_id: callSessionId,
    cloudflare_only: true,
  });
  await app.waitFor("id:call-sfu-status");
  await app.waitUntil(() =>
    app.texts("id:call-sfu-status").join(" ").includes("Connecting to a large call"),
  );
  expect(app.shows("id:call-sfu-video-unavailable")).toBe(false);
  expect(app.shows("id:call-camera")).toBe(false);
  expect(app.shows("id:call-screen-share")).toBe(false);
  await app.waitUntil(() =>
    app.texts("id:call-status").join(" ").includes("2 in call"),
  );

  await app.press("id:call-leave");
  await app.waitUntil(() => leaveBodies.length === 1);
  await app.waitFor("id:call-bar", { state: "gone" });

  joinShouldFail = true;
  await app.press("id:channel-call");
  await app.waitFor("id:call-error");
  await app.waitUntil(() => joinCalls.length === 2);
  expect(app.texts("id:call-error").join(" ")).toContain(
    "Could not connect to the large call. Please try again.",
  );
  await app.waitUntil(() => leaveBodies.length === 2);
  expect(leaveBodies[1]).toEqual({ session_id: callSessionId });
  await app.press("id:call-dismiss-error");
  await app.waitFor("id:call-bar", { state: "gone" });
});

test("answers an incoming call invite and joins the call", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const now = Date.now();
  const invites = [
    {
      id: "invite-in-1",
      channel_id: "c1",
      inviter_id: "u2",
      invitee_id: "u1",
      status: "pending",
      created_at: new Date(now).toISOString(),
      expires_at: new Date(now + 30_000).toISOString(),
    },
  ];
  const acceptRequests: string[] = [];
  const streamRequests: StubRequest[] = [];
  let callSessionId = "";
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    modules: {
      nsh: { "WebView.available": () => true },
    },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.searchParams.get("live") === "true") {
          return { status: 204, delay: 60000 };
        }
        if (url.pathname === "/api/shapes/call_invites") {
          return shapeResponse(
            invites.map((invite) => insert(invite.id, invite)),
          );
        }
        return channelShape(request);
      },
      "POST https://zoo.test/api/call-invites/invite-in-1/accept": (
        request: StubRequest,
      ) => {
        acceptRequests.push(request.url);
        return { status: 200, body: { ok: true, channel_id: "c1" } };
      },
      "GET https://zoo.test/api/channels/c1/call/stream*": (
        request: StubRequest,
      ) => {
        streamRequests.push(request);
        callSessionId = new URL(request.url).searchParams.get("session_id") ?? "";
        return {
          status: 200,
          headers: { "content-type": "text/event-stream" },
          body: `event: room_state\ndata: ${JSON.stringify({
            participants: [
              {
                session_id: callSessionId,
                user_id: "u1",
                user_name: "alice",
                display_name: "Alice",
                is_muted: false,
                joined_at: "2026-12-31 00:00:00+00",
              },
            ],
            max_participants: 6,
            ice_servers: [],
            mode: "mesh",
            epoch: 1,
          })}\n\n`,
          open: true,
        };
      },
      "POST https://zoo.test/api/channels/c1/call/leave": {
        status: 200,
        body: { ok: true },
      },
      "POST https://zoo.test/api/channels/c1/call/heartbeat": {
        status: 200,
        body: { ok: true },
      },
    }),
  });
  await app.waitFor("text:general");
  await app.waitFor("id:call-incoming");
  expect(app.texts("id:call-incoming").join(" ")).toContain(
    "Bob is inviting you to a call",
  );
  expect(app.texts("id:call-incoming-channel").join(" ")).toContain("general");
  await app.waitUntil(() =>
    app.audio().some((call) => call.command === "play"),
  );
  await app.press("id:call-incoming-accept");
  await app.waitUntil(() => acceptRequests.length === 1);
  await app.waitUntil(() => streamRequests.length === 1);
  await app.waitFor("id:call-bar");
  await app.waitFor("id:call-incoming", { state: "gone" });
  await app.waitUntil(() =>
    app.audio().some((call) => call.command === "stop"),
  );
  await app.waitUntil(() =>
    app.texts("id:call-status").join(" ").includes("1 in call"),
  );
  await app.press("id:call-leave");
  await app.waitFor("id:call-bar", { state: "gone" });
});

test("disables call sounds from settings and persists the preference", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const now = Date.now();
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: {
      "zoo.nsh.auth": auth,
      "zoo.nsh.callSounds": "off",
    },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.searchParams.get("live") === "true") {
          return { status: 204, delay: 60000 };
        }
        if (url.pathname === "/api/shapes/call_invites") {
          return shapeResponse([
            insert("invite-silent-1", {
              id: "invite-silent-1",
              channel_id: "c1",
              inviter_id: "u2",
              invitee_id: "u1",
              status: "pending",
              created_at: new Date(now).toISOString(),
              expires_at: new Date(now + 30_000).toISOString(),
            }),
          ]);
        }
        return channelShape(request);
      },
      "POST https://zoo.test/api/call-invites/invite-silent-1/decline": {
        status: 200,
        body: { ok: true, channel_id: "c1" },
      },
    }),
  });
  await app.waitFor("text:general");
  await app.waitFor("id:call-incoming");
  await app.wait(100);
  expect(app.audio().filter((call) => call.command === "play")).toEqual([]);
  await app.press("id:call-incoming-decline");
  await app.waitFor("id:call-incoming", { state: "gone" });
  await app.press("text:Settings");
  await app.waitFor("id:call-sounds-settings");
  expect(app.accessibility("id:call-sounds-toggle")?.checked).toBe("false");
  await app.press("id:call-sounds-toggle");
  await app.waitUntil(() => app.storage()["zoo.nsh.callSounds"] === "on");
  expect(app.accessibility("id:call-sounds-toggle")?.checked).toBe("true");
});

test("declines an incoming call invite", async () => {
  const auth = JSON.stringify({
    mode: "dev",
    apiBaseUrl: "https://zoo.test",
    devUserId: "u1",
  });
  const now = Date.now();
  const declineRequests: string[] = [];
  const app = await open("../App.tsx", {
    locale: "en-US",
    storage: { "zoo.nsh.auth": auth },
    network: baseRoutes({
      "GET https://zoo.test/api/shapes/*": (request: StubRequest) => {
        const url = new URL(request.url);
        if (url.searchParams.get("live") === "true") {
          return { status: 204, delay: 60000 };
        }
        if (url.pathname === "/api/shapes/call_invites") {
          return shapeResponse([
            insert("invite-in-2", {
              id: "invite-in-2",
              channel_id: "c1",
              inviter_id: "u2",
              invitee_id: "u1",
              status: "pending",
              created_at: new Date(now).toISOString(),
              expires_at: new Date(now + 30_000).toISOString(),
            }),
          ]);
        }
        return channelShape(request);
      },
      "POST https://zoo.test/api/call-invites/invite-in-2/decline": (
        request: StubRequest,
      ) => {
        declineRequests.push(request.url);
        return { status: 200, body: { ok: true, channel_id: "c1" } };
      },
    }),
  });
  await app.waitFor("text:general");
  await app.waitFor("id:call-incoming");
  await app.press("id:call-incoming-decline");
  await app.waitUntil(() => declineRequests.length === 1);
  await app.waitFor("id:call-incoming", { state: "gone" });
});
