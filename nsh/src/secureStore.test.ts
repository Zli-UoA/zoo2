import { expect, test } from "nsh/test";
import { SecureStorage } from "nsh-secure-storage";
import { SecretStore, type SecretFallback } from "./secureStore";

function memoryFallback(initial: Record<string, string> = {}): {
  fallback: SecretFallback;
  values: Record<string, string>;
} {
  const values = { ...initial };
  return {
    values,
    fallback: {
      read: async (key) => values[key] ?? null,
      write: async (key, value) => {
        values[key] = value;
      },
      delete: async (key) => {
        delete values[key];
      },
    },
  };
}

test("secret store uses the secret backend and migrates legacy entries", async () => {
  const secure = SecureStorage.memory({ "zoo.nsh.auth": "secure-token" });
  const legacy = memoryFallback({ "zoo.nsh.old": "legacy-value" });
  const store = new SecretStore(secure, legacy.fallback);
  expect(store.usesSecureStorage).toBe(true);
  expect(await store.read("zoo.nsh.auth")).toBe("secure-token");
  expect(await store.read("zoo.nsh.old")).toBe("legacy-value");
  expect(legacy.values["zoo.nsh.old"]).toBeUndefined();
  expect(await secure.read({ key: "zoo.nsh.old" })).toBe("legacy-value");

  await store.write("zoo.nsh.auth", "next-token");
  expect(await secure.read({ key: "zoo.nsh.auth" })).toBe("next-token");
  expect(await legacy.fallback.read("zoo.nsh.auth")).toBeNull();
  await store.remove("zoo.nsh.auth");
  expect(await secure.read({ key: "zoo.nsh.auth" })).toBeNull();
});

test("secret store falls back when the platform secret store is unavailable", async () => {
  const legacy = memoryFallback({ "zoo.nsh.auth": "legacy" });
  const store = new SecretStore(null, legacy.fallback);
  expect(store.usesSecureStorage).toBe(false);
  expect(await store.read("zoo.nsh.auth")).toBe("legacy");
  await store.write("zoo.nsh.auth", "updated");
  expect(legacy.values["zoo.nsh.auth"]).toBe("updated");
  await store.remove("zoo.nsh.auth");
  expect(legacy.values["zoo.nsh.auth"]).toBeUndefined();
});

test("secret store does not treat read failures as missing entries", async () => {
  const locked = {
    read: async () => {
      const error = new Error("locked") as Error & { code: string };
      error.code = "ERR_SECURE_STORAGE_LOCKED";
      throw error;
    },
    write: async () => {},
    delete: async () => {},
    containsKey: async () => false,
    readAll: async () => ({}),
    deleteAll: async () => {},
    isProtectedDataAvailable: async () => true,
    protectedDataAvailable: () => true,
    onProtectedDataChange: () => () => {},
  };
  const legacy = memoryFallback({ "zoo.nsh.auth": "legacy" });
  const store = new SecretStore(locked as unknown as SecureStorage, legacy.fallback);
  let failed = false;
  try {
    await store.read("zoo.nsh.auth");
  } catch {
    failed = true;
  }
  expect(failed).toBe(true);
  expect(legacy.values["zoo.nsh.auth"]).toBe("legacy");

  const failingFallback: SecretFallback = {
    read: async () => {
      throw new Error("storage unavailable");
    },
    write: async () => {},
    delete: async () => {},
  };
  const fallbackOnly = new SecretStore(null, failingFallback);
  let fallbackFailed = false;
  try {
    await fallbackOnly.read("zoo.nsh.auth");
  } catch {
    fallbackFailed = true;
  }
  expect(fallbackFailed).toBe(true);
});
