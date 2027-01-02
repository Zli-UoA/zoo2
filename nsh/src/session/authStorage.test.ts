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
