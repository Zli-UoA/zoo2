import { expect, it } from "vite-plus/test";
import { OidcClient, createBrowserEnvironment } from "./client";

it("restores an OAuth login without the original tab's storage and observes its logout", async () => {
  const issuer = "https://auth.example";
  const clientId = "zoo";
  const base = createBrowserEnvironment();
  const callback = new URL("/auth/callback", window.location.origin);
  const newTab = () => {
    const store = new Map<string, string>();
    return {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    };
  };
  let nextUrl = "";
  let requestedNonce: string | null = null;
  const originalStorage = newTab();
  const environment = {
    ...base,
    storage: originalStorage,
    href: callback.href,
    assign: (url: string) => {
      nextUrl = url;
      requestedNonce =
        new URL(url, window.location.origin).searchParams.get("nonce") ?? requestedNonce;
    },
    fetch: async (url: string) => {
      if (url.endsWith("openid-configuration")) {
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
        });
      }
      const claims = btoa(
        JSON.stringify({
          iss: issuer,
          aud: clientId,
          sub: "alice",
          nonce: requestedNonce,
          exp: Math.floor(Date.now() / 1000) + 300,
        }),
      );
      return Response.json({
        access_token: "access",
        refresh_token: "refresh",
        id_token: `e30.${claims.replace(/=+$/, "")}.test`,
        expires_in: 300,
      });
    },
  };
  const login = new OidcClient({ issuer, clientId, environment });
  await login.login("/");
  callback.searchParams.set("code", "code");
  callback.searchParams.set("state", new URL(nextUrl).searchParams.get("state")!);
  await login.handleCallback(callback.href);

  const reopened = new OidcClient({
    issuer,
    clientId,
    environment: { ...environment, storage: newTab() },
  });
  const wrongClient = new OidcClient({
    issuer,
    clientId: "other",
    environment: { ...environment, storage: newTab() },
  });
  try {
    expect(originalStorage.getItem("zoo.oidc.session")).toBeNull();
    await reopened.restoreSession();
    await expect(reopened.getAccessToken()).resolves.toBe("access");
    await wrongClient.restoreSession();
    expect(wrongClient.hasSession).toBe(false);
    await reopened.login("/");
    callback.searchParams.set("state", new URL(nextUrl).searchParams.get("state")!);
    await login.logout();
    await expect(reopened.handleCallback(callback.href)).rejects.toMatchObject({
      code: "session_reset",
    });
    await reopened.checkActiveSession();
    expect(reopened.isPersistedLogout).toBe(true);
    await expect(reopened.getAccessToken()).resolves.toBeNull();
  } finally {
    await login.logout();
  }
});
