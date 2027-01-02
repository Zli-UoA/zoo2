import { expect, test } from "nsh/test";
import { SecureStorage } from "nsh-secure-storage";
import type { Signal } from "nsh";
import {
  authStorageKey,
  parseStoredAuth,
  sameAuthSession,
  type OidcStoredAuth,
  type StoredAuth,
} from "../auth";
import { initialCallState } from "../call";
import { SecretStore, setDefaultSecretStore } from "../secureStore";
import { createLoginAndPrefs } from "./loginAndPrefs";
import { createSessionMutableState } from "./state";

function fakeSignal<T>(initial: T): Signal<T> {
  let current = initial;
  const accessor = (() => current) as Signal<T>;
  accessor.set = (next) => {
    current = next;
  };
  accessor.update = (update) => {
    current = update(current);
  };
  return accessor;
}

function oidc(
  userId: string,
  accessToken: string,
  refreshToken: string,
): OidcStoredAuth {
  return {
    mode: "oidc",
    apiBaseUrl: "https://zoo.test",
    issuer: "https://account.zli.works/api/auth",
    clientId: "client-1",
    resource: "https://zoo.test/api",
    scope: "openid profile offline_access",
    userId,
    tokens: {
      access_token: accessToken,
      refresh_token: refreshToken,
      expires_at: 123,
      token_type: "Bearer",
    },
  };
}

function storedToken(raw: string | null): string | null {
  const stored = parseStoredAuth(raw);
  return stored?.mode === "oidc" ? stored.tokens.access_token : null;
}

test("does not write an old tab's token refresh or logout over another account", async () => {
  const storage = SecureStorage.memory({});
  const store = new SecretStore(storage);
  setDefaultSecretStore(store);
  try {
    const notice = fakeSignal<string | null>(null);
    const { saveAuth } = createLoginAndPrefs({
      browserLoginUrl: fakeSignal<string | null>(null),
      deviceFlow: fakeSignal<null>(null),
      loginBusy: fakeSignal(false),
      loginPrefs: fakeSignal({
        mode: "oidc",
        oidc: {
          apiBaseUrl: "https://zoo.test",
          issuer: "https://account.zli.works/api/auth",
          clientId: "client-1",
          resource: "https://zoo.test/api",
          scope: "openid profile offline_access",
        },
        dev: { apiBaseUrl: "http://localhost:8000", devUserId: "u1" },
      }),
      notice,
      sessionState: createSessionMutableState(initialCallState),
    });

    const alice = oidc("u-alice", "alice-access-1", "alice-refresh-1");
    const refreshedAlice = oidc("u-alice", "alice-access-2", "alice-refresh-2");
    const bob = oidc("u-bob", "bob-access-1", "bob-refresh-1");

    expect(
      sameAuthSession(
        alice,
        oidc("u-alice", "alice-access-new", "alice-refresh-1"),
      ),
    ).toBe(true);
    expect(sameAuthSession(alice, refreshedAlice)).toBe(false);
    expect(sameAuthSession(alice, bob)).toBe(false);
    expect(
      sameAuthSession(
        { mode: "dev", apiBaseUrl: "https://zoo.test", devUserId: "u1" },
        { mode: "dev", apiBaseUrl: "https://zoo.test", devUserId: "u2" },
      ),
    ).toBe(false);

    await saveAuth(alice);
    await saveAuth(refreshedAlice, alice);
    expect(storedToken(await store.read(authStorageKey()))).toBe("alice-access-2");

    // 別タブで bob に切り替わった後に、旧タブの alice がトークン更新とログアウトを行う。
    await saveAuth(bob);
    expect(
      await saveAuth(oidc("u-alice", "alice-access-3", "alice-refresh-3"), refreshedAlice),
    ).toBe(false);
    expect(storedToken(await store.read(authStorageKey()))).toBe("bob-access-1");
    await saveAuth(null, refreshedAlice);
    expect(storedToken(await store.read(authStorageKey()))).toBe("bob-access-1");

    // 保存済みのセッションと一致するときは、更新と削除を反映する。
    await saveAuth(alice);
    await saveAuth(refreshedAlice, alice);
    expect(storedToken(await store.read(authStorageKey()))).toBe("alice-access-2");
    await saveAuth(null, refreshedAlice);
    expect(await store.read(authStorageKey())).toBeNull();
    expect(await saveAuth(alice, refreshedAlice)).toBe(false);
    expect(await store.read(authStorageKey())).toBeNull();
  } finally {
    setDefaultSecretStore(null);
  }
});

test("claims a refresh token once across tabs and removes rotated auth after logout", async () => {
  const storage = SecureStorage.memory({});
  const store = new SecretStore(storage);
  setDefaultSecretStore(store);
  try {
    const makeTab = () =>
      createLoginAndPrefs({
        browserLoginUrl: fakeSignal<string | null>(null),
        deviceFlow: fakeSignal<null>(null),
        loginBusy: fakeSignal(false),
        loginPrefs: fakeSignal({
          mode: "oidc",
          oidc: {
            apiBaseUrl: "https://zoo.test",
            issuer: "https://account.zli.works/api/auth",
            clientId: "client-1",
            resource: "https://zoo.test/api",
            scope: "openid profile offline_access",
          },
          dev: { apiBaseUrl: "http://localhost:8000", devUserId: "u1" },
        }),
        notice: fakeSignal<string | null>(null),
        sessionState: createSessionMutableState(initialCallState),
      });
    const tab1 = makeTab();
    const tab2 = makeTab();
    const alice: OidcStoredAuth = {
      ...oidc("u-alice", "alice-access-1", "alice-refresh-1"),
      sessionId: "session-a",
    };
    const refreshed: OidcStoredAuth = {
      ...alice,
      tokens: {
        ...alice.tokens,
        access_token: "alice-access-2",
        refresh_token: "alice-refresh-2",
      },
    };
    await tab1.saveAuth(alice);
    const claims = await Promise.all([
      tab1.claimRefreshToken(alice),
      tab2.claimRefreshToken(alice),
    ]);
    expect(claims.map((claim) => claim.status)).toEqual(["claimed", "unknown"]);
    const marked = parseStoredAuth(await store.read(authStorageKey()));
    expect(marked?.mode === "oidc" && marked.refreshTokenUnknown).toBe(true);
    expect(marked?.mode === "oidc" && marked.tokens.refresh_token).toBe("alice-refresh-1");
    expect((await tab2.recoverRefreshAuth(alice)).status).toBe("unknown");
    await tab1.releaseRefreshTokenClaim(alice);
    const released = parseStoredAuth(await store.read(authStorageKey()));
    expect(released?.mode === "oidc" && released.refreshTokenUnknown).toBeUndefined();
    const reclaimed = await tab1.claimRefreshToken(alice);
    expect(reclaimed.status).toBe("claimed");
    if (reclaimed.status === "claimed") reclaimed.release();

    // 交換結果の保存中にログアウトしても、ローテーション後の同じセッションを削除する。
    await tab1.saveAuth(alice);
    const saving = tab1.saveAuth(refreshed, alice);
    const removing = tab1.saveAuth(null, alice);
    expect(await saving).toBe(true);
    expect(await removing).toBe(true);
    expect(await store.read(authStorageKey())).toBeNull();

    // 別タブが同じセッションのトークンを更新済みなら、その認証情報を返す。
    await tab1.saveAuth(alice);
    await tab1.saveAuth(refreshed, alice);
    const adopted = await tab2.claimRefreshToken(alice);
    expect(adopted.status).toBe("reloaded");
    expect(adopted.status === "reloaded" && adopted.auth.tokens.refresh_token).toBe(
      "alice-refresh-2",
    );
    const recovered = await tab1.recoverRefreshAuth(alice);
    expect(recovered.status).toBe("reloaded");
    expect(recovered.status === "reloaded" && recovered.auth.tokens.refresh_token).toBe(
      "alice-refresh-2",
    );
    const afterAdopt = parseStoredAuth(await store.read(authStorageKey()));
    expect(afterAdopt?.mode === "oidc" && afterAdopt.refreshTokenUnknown).toBeUndefined();



    // 別セッションのログインは更新結果・ログアウトのどちらでも上書き・削除しない。
    const bob: OidcStoredAuth = {
      ...oidc("u-bob", "bob-access", "bob-refresh"),
      sessionId: "session-b",
    };
    await tab1.saveAuth(bob);
    expect(await tab1.saveAuth(null, alice)).toBe(false);
    expect(await tab1.saveAuth(refreshed, alice)).toBe(false);
    const storedBob = parseStoredAuth(await store.read(authStorageKey()));
    expect(storedBob?.mode === "oidc" && storedBob.tokens.refresh_token).toBe("bob-refresh");
  } finally {
    setDefaultSecretStore(null);
  }
});

test("waits for another tab's token exchange and adopts its saved result", async () => {
  const storage = SecureStorage.memory({});
  const store = new SecretStore(storage);
  setDefaultSecretStore(store);
  const chains = new Map<string, Promise<void>>();
  const locks = {
    request<T>(name: string, callback: () => Promise<T>): Promise<T> {
      const previous = chains.get(name) ?? Promise.resolve();
      const run = previous.then(() => callback());
      chains.set(
        name,
        run.then(
          () => undefined,
          () => undefined,
        ),
      );
      return run;
    },
  };
  const globalWithNavigator = globalThis as { navigator?: unknown };
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { locks },
  });
  try {
    const makeTab = () =>
      createLoginAndPrefs({
        browserLoginUrl: fakeSignal<string | null>(null),
        deviceFlow: fakeSignal<null>(null),
        loginBusy: fakeSignal(false),
        loginPrefs: fakeSignal({
          mode: "oidc",
          oidc: {
            apiBaseUrl: "https://zoo.test",
            issuer: "https://account.zli.works/api/auth",
            clientId: "client-1",
            resource: "https://zoo.test/api",
            scope: "openid profile offline_access",
          },
          dev: { apiBaseUrl: "http://localhost:8000", devUserId: "u1" },
        }),
        notice: fakeSignal<string | null>(null),
        sessionState: createSessionMutableState(initialCallState),
      });
    const tab1 = makeTab();
    const tab2 = makeTab();
    const alice: OidcStoredAuth = {
      ...oidc("u-alice", "alice-access-1", "alice-refresh-1"),
      sessionId: "session-a",
    };
    const refreshed: OidcStoredAuth = {
      ...alice,
      tokens: {
        ...alice.tokens,
        access_token: "alice-access-2",
        refresh_token: "alice-refresh-2",
      },
    };
    await tab1.saveAuth(alice);
    const claim = await tab1.claimRefreshToken(alice);
    expect(claim.status).toBe("claimed");
    if (claim.status !== "claimed") throw new Error("claim failed");

    let resolved = false;
    const waitingClaim = tab2.claimRefreshToken(alice).then((result) => {
      resolved = true;
      return result;
    });
    const waitingRecovery = tab2.recoverRefreshAuth(alice).then((result) => {
      resolved = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(resolved).toBe(false);
    const otherSession = await tab2.claimRefreshToken({
      ...alice,
      sessionId: "session-b",
      tokens: { ...alice.tokens, refresh_token: "other-refresh" },
    });
    expect(otherSession.status).toBe("stale");
    expect(await tab1.saveAuth(refreshed, alice)).toBe(true);
    claim.release();
    const [nextClaim, nextRecovery] = await Promise.all([waitingClaim, waitingRecovery]);
    expect(nextClaim.status).toBe("reloaded");
    expect(nextClaim.status === "reloaded" && nextClaim.auth.tokens.refresh_token).toBe(
      "alice-refresh-2",
    );
    expect(nextRecovery.status).toBe("reloaded");
    expect(nextRecovery.status === "reloaded" && nextRecovery.auth.tokens.refresh_token).toBe(
      "alice-refresh-2",
    );
  } finally {
    if (previousNavigator) {
      Object.defineProperty(globalThis, "navigator", previousNavigator);
    } else {
      delete globalWithNavigator.navigator;
    }
    setDefaultSecretStore(null);
  }
});
