import { resolvePublicConfig } from "./config";
import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_CONFIG, TXID_MODES, resolveConfig, resolveTxidMode } from "./config";

describe("resolveConfig", () => {
  it("enables the default preview user only with the explicit preview build flag", () => {
    expect(resolveConfig({ DEV: false, VITE_PREVIEW_AUTH: "true" }).devUserId).toBe(
      "00000000-0000-0000-0000-000000000001",
    );
    expect(resolveConfig({ DEV: false, VITE_PREVIEW_AUTH: "false" }).devUserId).toBeNull();
    expect(
      resolveConfig({
        VITE_PREVIEW_AUTH: "true",
        VITE_OIDC_ISSUER: "https://id.example",
        VITE_OIDC_CLIENT_ID: "zoo2",
      }).devUserId,
    ).toBeNull();
  });

  it("requires VITE_DEV_USER_ID for proxy mode in development", () => {
    expect(() => resolveConfig({ DEV: true })).toThrow(/VITE_DEV_USER_ID/);
    expect(() => resolveConfig({ DEV: true, VITE_SHAPE_MODE: "proxy" })).toThrow(
      /VITE_DEV_USER_ID/,
    );
  });

  it("throws on an unrecognized shape mode instead of falling back", () => {
    expect(() => resolveConfig({ VITE_SHAPE_MODE: "bogus" })).toThrow(/VITE_SHAPE_MODE/);
  });

  it("does not require a dev user in direct mode", () => {
    expect(resolveConfig({ DEV: true, VITE_SHAPE_MODE: "direct" }).devUserId).toBeNull();
  });

  it("only honors VITE_DEV_USER_ID in development", () => {
    expect(resolveConfig({ DEV: true, VITE_DEV_USER_ID: "dev-user-1" }).devUserId).toBe(
      "dev-user-1",
    );
    expect(resolveConfig({ DEV: false, VITE_DEV_USER_ID: "dev-user-1" }).devUserId).toBeNull();
    expect(resolveConfig({ VITE_DEV_USER_ID: "dev-user-1" }).devUserId).toBeNull();
  });

  it("leaves OIDC unset so the dev X-Dev-User flow is unchanged", () => {
    expect(resolveConfig({ DEV: true, VITE_DEV_USER_ID: "dev-user-1" }).oidc).toBeNull();
    expect(DEFAULT_CONFIG.oidc).toBeNull();
  });

  it("reads OIDC settings from the environment", () => {
    const config = resolveConfig({
      VITE_OIDC_ISSUER: "https://id.example/oauth2/openid/zoo",
      VITE_OIDC_CLIENT_ID: "zoo",
    });
    expect(config.oidc).toEqual({
      issuer: "https://id.example/oauth2/openid/zoo",
      clientId: "zoo",
      redirectUri: null,
      scope: "openid profile",
      resource: null,
      postLogoutRedirectUri: null,
    });
  });

  it("reads the OIDC resource from the environment", () => {
    const config = resolveConfig({
      VITE_OIDC_ISSUER: "https://id.example/oauth2/openid/zoo",
      VITE_OIDC_CLIENT_ID: "zoo",
      VITE_OIDC_RESOURCE: "https://zoo2.example",
    });
    expect(config.oidc?.resource).toBe("https://zoo2.example");
  });

  it("overrides scope, redirect, and post-logout redirect", () => {
    const config = resolveConfig({
      VITE_OIDC_ISSUER: "https://id.example/oauth2/openid/zoo/",
      VITE_OIDC_CLIENT_ID: "zoo",
      VITE_OIDC_REDIRECT_URI: "https://app.example/auth/callback",
      VITE_OIDC_SCOPE: "openid profile offline_access",
      VITE_OIDC_POST_LOGOUT_REDIRECT_URI: "https://app.example/logged-out",
    });
    expect(config.oidc).toMatchObject({
      redirectUri: "https://app.example/auth/callback",
      scope: "openid profile offline_access",
      postLogoutRedirectUri: "https://app.example/logged-out",
    });
  });

  it("requires issuer and client ID together", () => {
    expect(() => resolveConfig({ VITE_OIDC_ISSUER: "https://id.example" })).toThrow(
      /VITE_OIDC_ISSUER and VITE_OIDC_CLIENT_ID/,
    );
    expect(() => resolveConfig({ VITE_OIDC_CLIENT_ID: "zoo" })).toThrow(
      /VITE_OIDC_ISSUER and VITE_OIDC_CLIENT_ID/,
    );
  });

  it("does not require a dev user once OIDC is configured", () => {
    const config = resolveConfig({
      DEV: true,
      VITE_OIDC_ISSUER: "https://id.example/oauth2/openid/zoo",
      VITE_OIDC_CLIENT_ID: "zoo",
      VITE_DEV_USER_ID: "dev-user-1",
    });
    expect(config.devUserId).toBeNull();
  });
});

describe("resolveTxidMode", () => {
  it("defaults to awaitTxId", () => {
    expect(DEFAULT_CONFIG.txidMode).toBe("awaitTxId");
    expect(resolveConfig({ DEV: true, VITE_DEV_USER_ID: "dev-user-1" }).txidMode).toBe("awaitTxId");
  });

  it("reads a supported mode from the environment", () => {
    expect(TXID_MODES).toEqual(["awaitTxId", "awaitMatch", "skip"]);
    expect(resolveConfig({ VITE_TXID_MODE: "awaitMatch" }).txidMode).toBe("awaitMatch");
    expect(resolveConfig({ VITE_TXID_MODE: "skip" }).txidMode).toBe("skip");
  });

  it("throws on an unrecognized txid mode instead of falling back", () => {
    expect(() => resolveTxidMode("bogus")).toThrow(/VITE_TXID_MODE/);
    expect(() => resolveConfig({ VITE_TXID_MODE: "bogus" })).toThrow(/VITE_TXID_MODE/);
  });

  it("lets explicit overrides win over the environment", () => {
    expect(resolveConfig({ VITE_TXID_MODE: "skip" }, { txidMode: "awaitTxId" }).txidMode).toBe(
      "awaitTxId",
    );
  });
});

describe("anonymous public configuration", () => {
  it("does not require or propagate an identity or OIDC configuration", () => {
    const config = resolvePublicConfig({
      DEV: true,
      VITE_API_BASE_URL: "/",
      VITE_DEV_USER_ID: "private-user",
      VITE_OIDC_ISSUER: "https://idp.example",
      VITE_OIDC_CLIENT_ID: "zoo",
    });
    expect(config.apiBaseUrl).toBe("/");
    expect(config.devUserId).toBeNull();
    expect(config.oidc).toBeNull();
  });
});
