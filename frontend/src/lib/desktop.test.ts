import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  DESKTOP_PROTOCOL_VERSION,
  DesktopDownloadDestinationError,
  DesktopDownloadLimitError,
  desktopAccessToken,
  desktopDownloadBegin,
  desktopDownloadSettings,
  desktopDetectionFailure,
  desktopMainWindowVisible,
  desktopNotificationSettings,
  desktopPickDownloadDirectory,
  desktopSetBadge,
  desktopHoldNotifications,
  desktopSetDnd,
  desktopSetDownloadSettings,
  desktopSetNotifications,
  detectDesktop,
  hasDesktopBridge,
  isDesktopSession,
  resetDesktopForTest,
} from "./desktop";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import {
  GetNotificationKeywordsResponseSchema,
  UpdateNotificationKeywordRequestSchema,
  UpdateNotificationKeywordResponseSchema,
} from "./api/generated/zoo/keywords/v1/keywords_pb";
import { createApiClient, type FetchLike, type NotificationKeyword } from "./api/client";
import type { AppConfig } from "./config";
import { ReauthError, startReauth } from "./e2ee/reauth";

type Internals = { invoke: ReturnType<typeof vi.fn>; transformCallback: ReturnType<typeof vi.fn> };

function install(handler: (cmd: string, args?: unknown, options?: unknown) => unknown): Internals {
  const internals = {
    invoke: vi.fn(async (cmd: string, args?: unknown, options?: unknown) =>
      handler(cmd, args, options),
    ),
    transformCallback: vi.fn(() => 1),
  };
  // unit テストは node で動くので、Tauri の WebView の window を差し込む。
  vi.stubGlobal("window", { __TAURI_INTERNALS__: internals });
  return internals;
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetDesktopForTest();
  vi.useRealTimers();
});

const session = (protocol: number, ui: string) => ({
  protocol,
  ui,
  api_base_url: "https://zli.chat",
  state: { state: "ready" },
});

describe("detectDesktop", () => {
  it("is false in a normal browser", async () => {
    expect(hasDesktopBridge()).toBe(false);
    await expect(detectDesktop()).resolves.toBe(false);
  });

  it("accepts only the same protocol in remote mode", async () => {
    install(() => session(DESKTOP_PROTOCOL_VERSION, "remote"));
    await expect(detectDesktop()).resolves.toBe(true);
    expect(isDesktopSession()).toBe(true);
  });

  it("falls back to the web for another protocol or the bundled UI", async () => {
    install(() => session(DESKTOP_PROTOCOL_VERSION + 1, "remote"));
    await expect(detectDesktop()).resolves.toBe(false);
    resetDesktopForTest();
    install(() => session(DESKTOP_PROTOCOL_VERSION, "bundled"));
    await expect(detectDesktop()).resolves.toBe(false);
  });

  it("does not remember a temporary failure of the session check", async () => {
    install((cmd) => {
      if (cmd === "zoo_session") throw new Error("通信に失敗しました");
      return undefined;
    });
    await expect(detectDesktop()).resolves.toBe(false);
    expect(desktopDetectionFailure()).toBeInstanceOf(Error);

    // 失敗を覚えないので、次はもう一度確かめる。
    install(() => session(DESKTOP_PROTOCOL_VERSION, "remote"));
    await expect(detectDesktop()).resolves.toBe(true);
    expect(desktopDetectionFailure()).toBeNull();
  });
});

describe("desktopNotificationSettings", () => {
  it("reads and writes the app's notification setting", async () => {
    const internals = install((cmd) => {
      if (cmd === "zoo_session") return session(DESKTOP_PROTOCOL_VERSION, "remote");
      if (cmd === "zoo_notification_settings") return { enabled: false };
      return undefined;
    });
    await detectDesktop();
    await expect(desktopNotificationSettings()).resolves.toEqual({ enabled: false });
    await desktopSetNotifications(true);
    expect(internals.invoke).toHaveBeenCalledWith("zoo_set_notifications", {
      settings: { enabled: true },
    });
  });
});

describe("download commands", () => {
  it("reads and writes the save location used by the app", async () => {
    const internals = install((cmd, args) => {
      if (cmd === "zoo_session") return session(DESKTOP_PROTOCOL_VERSION, "remote");
      if (cmd === "zoo_download_settings") return { ask_every_time: true, directory: null };
      if (cmd === "zoo_set_download_settings")
        return {
          ask_every_time:
            (args as { settings?: { ask_every_time?: boolean } }).settings?.ask_every_time ?? true,
          directory: null,
        };
      if (cmd === "zoo_pick_download_directory")
        return { ask_every_time: false, directory: "C:\\Users\\zoo\\Downloads" };
      return undefined;
    });
    await detectDesktop();

    await expect(desktopDownloadSettings()).resolves.toEqual({
      ask_every_time: true,
      directory: null,
    });
    await expect(desktopSetDownloadSettings({ ask_every_time: false })).resolves.toEqual({
      ask_every_time: false,
      directory: null,
    });
    expect(internals.invoke).toHaveBeenLastCalledWith("zoo_set_download_settings", {
      settings: { ask_every_time: false },
    });
    await expect(desktopPickDownloadDirectory()).resolves.toEqual({
      ask_every_time: false,
      directory: "C:\\Users\\zoo\\Downloads",
    });
  });

  it("marks a save destination that cannot be written without overwriting", async () => {
    install((cmd) => {
      if (cmd === "zoo_session") return session(DESKTOP_PROTOCOL_VERSION, "remote");
      throw { code: "unsupported_destination", message: "この保存先には保存できません" };
    });
    await detectDesktop();

    await expect(desktopDownloadBegin("a.exe")).rejects.toBeInstanceOf(
      DesktopDownloadDestinationError,
    );
  });

  it("marks a download limit so the UI can ask the user to wait", async () => {
    install((cmd) => {
      if (cmd === "zoo_session") return session(DESKTOP_PROTOCOL_VERSION, "remote");
      throw { code: "too_many_downloads", message: "同時に保存できるのは 3 件までです" };
    });
    await detectDesktop();

    await expect(desktopDownloadBegin("a.exe")).rejects.toBeInstanceOf(DesktopDownloadLimitError);
  });

  it("keeps a temporary settings failure instead of calling the app old", async () => {
    install((cmd) => {
      if (cmd === "zoo_session") return session(DESKTOP_PROTOCOL_VERSION, "remote");
      throw new Error("設定を読めません");
    });
    await detectDesktop();
    await expect(desktopDownloadSettings()).rejects.toThrow("設定を読めません");
  });
});

describe("desktopAccessToken", () => {
  it("reuses the token until a minute before it expires", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-11T00:00:00Z"));
    const now = Date.now() / 1000;
    const internals = install((cmd) =>
      cmd === "zoo_session"
        ? session(DESKTOP_PROTOCOL_VERSION, "remote")
        : { access_token: "t1", expires_at: now + 300 },
    );
    await detectDesktop();
    await expect(desktopAccessToken()).resolves.toBe("t1");
    await expect(desktopAccessToken()).resolves.toBe("t1");
    expect(internals.invoke).toHaveBeenCalledTimes(2);

    vi.setSystemTime(new Date((now + 241) * 1000));
    await desktopAccessToken();
    expect(internals.invoke).toHaveBeenCalledTimes(3);
  });

  it("throws on a transient failure so the request is retried instead of logging out", async () => {
    install((cmd) => {
      if (cmd === "zoo_session") return session(DESKTOP_PROTOCOL_VERSION, "remote");
      throw { code: "network", message: "IdP が応答しません" };
    });
    await detectDesktop();
    await expect(desktopAccessToken()).rejects.toThrow("IdP が応答しません");
  });

  it("returns null in dev mode so requests go out with X-Dev-User", async () => {
    install((cmd) => {
      if (cmd === "zoo_session") return session(DESKTOP_PROTOCOL_VERSION, "remote");
      throw { code: "wrong_mode", message: "dev モードではトークンがありません" };
    });
    await detectDesktop();
    await expect(desktopAccessToken()).resolves.toBeNull();
  });

  it("returns null when the shell refuses", async () => {
    install((cmd) => {
      if (cmd === "zoo_session") return session(DESKTOP_PROTOCOL_VERSION, "remote");
      throw { code: "not_logged_in", message: "x" };
    });
    await detectDesktop();
    await expect(desktopAccessToken()).resolves.toBeNull();
  });
});

describe("startReauth on the desktop app", () => {
  const config = {} as AppConfig;

  async function desktop(reauth: () => unknown) {
    const internals = install((cmd) =>
      cmd === "zoo_session" ? session(DESKTOP_PROTOCOL_VERSION, "remote") : reauth(),
    );
    await detectDesktop();
    return internals;
  }

  it("asks the app instead of opening a window", async () => {
    const internals = await desktop(() => "id-token");
    const open = vi.fn();
    vi.stubGlobal("open", open);
    await expect(startReauth(config)()).resolves.toBe("id-token");
    expect(internals.invoke).toHaveBeenLastCalledWith("zoo_reauthenticate", undefined);
    expect(open).not.toHaveBeenCalled();
  });

  it("needs no re-authentication when the app runs in dev mode", async () => {
    await desktop(() => {
      throw { code: "wrong_mode", message: "dev" };
    });
    await expect(startReauth(config)()).resolves.toBeNull();
  });

  it.each([
    [{ code: "timeout", message: "t" }, "timeout"],
    [{ code: "cancelled", message: "c" }, "aborted"],
    [{ code: "rejected", message: "r" }, "denied"],
    // 古い版のアプリには、コマンドがない（型の付かない文字列のエラーになる）。
    ["Command zoo_reauthenticate not found", "desktopOutdated"],
  ])("maps %j to %s", async (failure, code) => {
    await desktop(() => {
      throw failure;
    });
    const result = startReauth(config)();
    await expect(result).rejects.toBeInstanceOf(ReauthError);
    await expect(result).rejects.toMatchObject({ code });
  });
});

describe("desktopSetBadge", () => {
  it("sends one call at a time and only the latest pending value", async () => {
    const releases: Array<() => void> = [];
    const internals = install((cmd) =>
      cmd === "zoo_session"
        ? session(DESKTOP_PROTOCOL_VERSION, "remote")
        : new Promise<void>((resolve) => {
            releases.push(resolve);
          }),
    );
    await detectDesktop();
    internals.invoke.mockClear();
    desktopSetBadge(5);
    desktopSetBadge(3);
    desktopSetBadge(0);
    expect(internals.invoke).toHaveBeenCalledTimes(1);
    expect(internals.invoke).toHaveBeenLastCalledWith("zoo_set_badge", { count: 5 });
    releases[0]?.();
    await vi.waitFor(() => expect(internals.invoke).toHaveBeenCalledTimes(2));
    expect(internals.invoke).toHaveBeenLastCalledWith("zoo_set_badge", { count: 0 });
    releases[1]?.();
  });
});

describe("desktopSetDnd", () => {
  it("passes the saved pause to the app one call at a time, and ignores an old app", async () => {
    const releases: Array<(fail: boolean) => void> = [];
    const internals = install((cmd) =>
      cmd === "zoo_session"
        ? session(DESKTOP_PROTOCOL_VERSION, "remote")
        : new Promise<void>((resolve, reject) => {
            releases.push((fail) => (fail ? reject(new Error("unknown command")) : resolve()));
          }),
    );
    await detectDesktop();
    internals.invoke.mockClear();
    desktopSetDnd("me", "2026-12-29T01:00:00.000Z");
    desktopSetDnd("me", "2026-12-29T02:00:00.000Z");
    desktopSetDnd("me", null, 7);
    expect(internals.invoke).toHaveBeenCalledTimes(1);
    expect(internals.invoke).toHaveBeenLastCalledWith("zoo_set_dnd", {
      dnd: { user_id: "me", dnd_until: "2026-12-29T01:00:00.000Z" },
    });
    // An app without the command fails; the latest value is still sent next.
    releases[0]?.(true);
    await vi.waitFor(() => expect(internals.invoke).toHaveBeenCalledTimes(2));
    expect(internals.invoke).toHaveBeenLastCalledWith("zoo_set_dnd", {
      dnd: { user_id: "me", dnd_until: null, profile_rev: 7 },
    });
    releases[1]?.(false);
    await vi.waitFor(() => expect(internals.invoke).toHaveBeenCalledTimes(2));
    // While a pause save's outcome is unknown, the app is told to hold new notifications.
    desktopSetDnd("me", null, 7, true);
    await vi.waitFor(() => expect(internals.invoke).toHaveBeenCalledTimes(3));
    expect(internals.invoke).toHaveBeenLastCalledWith("zoo_set_dnd", {
      dnd: { user_id: "me", dnd_until: null, profile_rev: 7, settling: true },
    });
    releases[2]?.(false);
    // After going offline, until this connection confirms the settings, it holds them too.
    desktopSetDnd("me", null, 7, false, true);
    await vi.waitFor(() => expect(internals.invoke).toHaveBeenCalledTimes(4));
    expect(internals.invoke).toHaveBeenLastCalledWith("zoo_set_dnd", {
      dnd: { user_id: "me", dnd_until: null, profile_rev: 7, unconfirmed: true },
    });
    releases[3]?.(false);
    // Before any value is known: only the hold, marked so the app keeps its own value.
    desktopHoldNotifications("me");
    await vi.waitFor(() => expect(internals.invoke).toHaveBeenCalledTimes(5));
    expect(internals.invoke).toHaveBeenLastCalledWith("zoo_set_dnd", {
      dnd: { user_id: "me", dnd_until: null, unconfirmed: true, dnd_unknown: true },
    });
    releases[4]?.(false);
  });
});

describe("desktopMainWindowVisible", () => {
  it("reads whether the window is shown, and counts an old app or the web as shown", async () => {
    expect(await desktopMainWindowVisible()).toBe(true);
    let visible: unknown = false;
    install((cmd) => {
      if (cmd === "zoo_session") return session(DESKTOP_PROTOCOL_VERSION, "remote");
      if (cmd === "zoo_main_window_visible") {
        if (visible instanceof Error) throw visible;
        return visible;
      }
      throw new Error(`unexpected ${cmd}`);
    });
    await detectDesktop();
    expect(await desktopMainWindowVisible()).toBe(false);
    visible = true;
    expect(await desktopMainWindowVisible()).toBe(true);
    visible = new Error("unknown command");
    expect(await desktopMainWindowVisible()).toBe(true);
  });
});

it("shares keyword settings between Web and the authenticated Tauri WebView", async () => {
  install((cmd) =>
    cmd === "zoo_session"
      ? session(DESKTOP_PROTOCOL_VERSION, "remote")
      : { access_token: "desktop", expires_at: Date.now() / 1000 + 300 },
  );
  expect(await detectDesktop()).toBe(true);
  const headers: string[] = [];
  let rows: NotificationKeyword[] = [];
  const fetch: FetchLike = async (url, options) => {
    const h = new Headers(options?.headers);
    headers.push(h.get("Authorization") ?? "");
    expect(h.get("Content-Type")).toBe("application/proto");
    expect(options?.redirect).toBe("error");
    const get = url.endsWith("/GetNotificationKeywords");
    if (!get) {
      expect(url).toBe(
        "https://zli.chat/api/rpc/zoo.keywords.v1.KeywordService/UpdateNotificationKeyword",
      );
      const body = await new Response(options?.body).arrayBuffer();
      const { change } = fromBinary(UpdateNotificationKeywordRequestSchema, new Uint8Array(body));
      if (change.case === "remove") rows = rows.filter((row) => row.keyword !== change.value);
      else if (change.case) rows = [change.value];
    }
    const bytes = get
      ? toBinary(
          GetNotificationKeywordsResponseSchema,
          create(GetNotificationKeywordsResponseSchema, { keywords: rows }),
        )
      : toBinary(
          UpdateNotificationKeywordResponseSchema,
          create(UpdateNotificationKeywordResponseSchema, { keywords: rows }),
        );
    return new Response(new Uint8Array(bytes), {
      headers: { "Content-Type": "application/proto" },
    });
  };
  const options = { baseUrl: "https://zli.chat", fetch };
  const desktop = createApiClient({ ...options, getToken: desktopAccessToken });
  const web = createApiClient({ ...options, getToken: () => "web" });
  const word = { keyword: "開発", inAppOnly: true };
  await desktop.updateNotificationKeyword({ case: "add", value: word });
  expect(await web.getNotificationKeywords()).toMatchObject([word]);
  await web.updateNotificationKeyword({
    case: "setDelivery",
    value: { ...word, inAppOnly: false },
  });
  expect(await desktop.getNotificationKeywords()).toMatchObject([{ ...word, inAppOnly: false }]);
  await desktop.updateNotificationKeyword({ case: "remove", value: word.keyword });
  expect(await web.getNotificationKeywords()).toEqual([]);
  expect(headers).toEqual([
    "Bearer desktop",
    "Bearer web",
    "Bearer web",
    "Bearer desktop",
    "Bearer desktop",
    "Bearer web",
  ]);
});
