import { expect, it, vi } from "vite-plus/test";
import { OidcClient, createBrowserEnvironment } from "./client";

const issuer = "https://auth.example";
const clientId = "zoo";
const callbackUrl = new URL("/auth/callback", window.location.origin);
const base = createBrowserEnvironment();

function tab(client = clientId) {
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  };
  const assign = vi.fn<(url: string) => void>();
  const environment = {
    ...base,
    storage,
    href: callbackUrl.href,
    assign,
    fetch: async (url: string, init?: RequestInit) => {
      if (url.endsWith("openid-configuration")) {
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
        });
      }
      const nonce = new URLSearchParams(typeof init?.body === "string" ? init.body : "").get(
        "code",
      );
      const claims = btoa(
        JSON.stringify({
          iss: issuer,
          aud: clientId,
          sub: "alice",
          nonce,
          exp: Math.floor(Date.now() / 1000) + 300,
        }),
      );
      return Response.json({
        access_token: `access-${nonce}`,
        refresh_token: "refresh",
        id_token: `e30.${claims.replace(/=+$/, "")}.test`,
        expires_in: 300,
      });
    },
  };
  return {
    client: new OidcClient({ issuer, clientId: client, environment }),
    reopen: () => new OidcClient({ issuer, clientId: client, environment }),
    storage,
    assign,
  };
}

async function beginLogin(client: OidcClient) {
  const authorize = new URL(await client.login("/"));
  const callback = new URL(callbackUrl);
  const nonce = authorize.searchParams.get("nonce")!;
  callback.searchParams.set("code", nonce);
  callback.searchParams.set("state", authorize.searchParams.get("state")!);
  return { callback: callback.href, access: `access-${nonce}` };
}

it("adopts the winning tab's login without navigating another tab for the same viewer", async () => {
  const original = tab();
  const first = await beginLogin(original.client);
  await original.client.handleCallback(first.callback);
  const observer = tab();
  const contender = tab();
  const stale = tab();
  const wrongClient = tab("other");
  try {
    expect(original.storage.getItem("zoo.oidc.session")).toBeNull();
    await observer.client.restoreSession();
    await expect(observer.client.getAccessToken()).resolves.toBe(first.access);
    await wrongClient.client.restoreSession();
    expect(wrongClient.client.hasSession).toBe(false);

    await stale.client.restoreSession();
    original.client.resetSession("expired");
    const winner = await beginLogin(original.client);
    await observer.client.checkActiveSession();
    expect(observer.assign).not.toHaveBeenCalled();
    const later = await beginLogin(contender.client);
    await original.client.handleCallback(winner.callback);
    await expect(contender.client.handleCallback(later.callback)).resolves.toMatchObject({
      reusedViewer: true,
    });
    await expect(contender.client.getAccessToken()).resolves.toBe(winner.access);
    await expect(observer.client.getAccessToken()).resolves.toBe(winner.access);
    expect(observer.assign).not.toHaveBeenCalled();
    await stale.client.logout();
    await expect(observer.client.getAccessToken()).resolves.toBeNull();
    expect(observer.client.isPersistedLogout).toBe(true);
  } finally {
    await original.client.logout();
  }
});

it("retains a failed logout across reload and invalidates a login started before logout", async () => {
  const original = tab();
  const first = await beginLogin(original.client);
  await original.client.handleCallback(first.callback);
  const other = tab();
  const later = await beginLogin(other.client);

  const storageFailure = vi.spyOn(indexedDB, "open").mockImplementation(() => {
    throw new DOMException("Storage unavailable", "InvalidStateError");
  });
  try {
    await original.client.logout();
    const reopened = original.reopen();
    await reopened.restoreSession();
    expect(reopened.isPersistedLogoutPending).toBe(true);
    expect(reopened.hasSession).toBe(false);
  } finally {
    storageFailure.mockRestore();
  }

  const reopened = original.reopen();
  await reopened.restoreSession();
  expect(reopened.isPersistedLogout).toBe(true);
  await expect(other.client.handleCallback(later.callback)).rejects.toMatchObject({
    code: "session_reset",
  });
});

it("can reauthorize after the tab handling recovery stops making progress", async () => {
  const original = tab();
  const first = await beginLogin(original.client);
  await original.client.handleCallback(first.callback);
  const remaining = tab();
  try {
    await remaining.client.restoreSession();
    original.client.resetSession("expired");
    await beginLogin(original.client);
    const reauthorize = vi.fn();
    remaining.client.setReauthorizeHandler(reauthorize);
    await expect(remaining.client.getAccessToken()).rejects.toMatchObject({
      code: "session_reset",
    });
    expect(reauthorize).not.toHaveBeenCalled();
    const later = Date.now() + 31_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(later);
    try {
      await expect(remaining.client.getAccessToken()).rejects.toMatchObject({
        code: "session_reset",
      });
      expect(reauthorize).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  } finally {
    await original.client.logout();
  }
});

it("logs out a tab-only login without using IndexedDB or ending a different shared session", async () => {
  const shared = tab();
  const sharedLogin = await beginLogin(shared.client);
  await shared.client.handleCallback(sharedLogin.callback);
  const current = tab();
  const storageFailure = vi.spyOn(indexedDB, "open").mockImplementation(() => {
    throw new DOMException("Storage unavailable", "InvalidStateError");
  });
  try {
    await current.client.restoreSession();
    expect(current.client.hasSession).toBe(false);
    const login = await beginLogin(current.client);
    await current.client.handleCallback(login.callback);
    const reopened = current.reopen();
    await reopened.restoreSession();
    await expect(reopened.getAccessToken()).resolves.toBe(login.access);
    expect(JSON.parse(current.storage.getItem("zoo.oidc.session")!).tokens.refreshToken).toBeNull();
    storageFailure.mockClear();
    await current.client.logout();
    expect(storageFailure).not.toHaveBeenCalled();
    expect(current.assign).toHaveBeenLastCalledWith(new URL("/", window.location.origin).href);
  } finally {
    storageFailure.mockRestore();
  }
  try {
    const signedOut = current.reopen();
    await signedOut.restoreSession();
    expect(signedOut.isPersistedLogout).toBe(true);
    await expect(shared.client.getAccessToken()).resolves.toBe(sharedLogin.access);
  } finally {
    await shared.client.logout();
  }
});
