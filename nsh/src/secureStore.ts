import { Storage } from "nsh";
import { SecureStorage } from "nsh-secure-storage";
import { rustBackend } from "nsh-secure-storage/rust";

/** The fallback storage used where the platform secret store is unavailable. */
export interface SecretFallback {
  read(key: string): Promise<string | null>;
  write(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

const storageFallback: SecretFallback = {
  read: (key) => Storage.getItem(key),
  write: (key, value) => Storage.setItem(key, value),
  delete: (key) => Storage.removeItem(key),
};

function errorCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return "";
}

/**
 * The platform refuses or lacks its secret store (headless runs, an embedding
 * without the host handlers, a missing entitlement). Other failures (a locked
 * device or an invalidated key) are surfaced instead of silently writing
 * plaintext to NSH Storage.
 */
function unavailable(error: unknown): boolean {
  const code = errorCode(error);
  return (
    code === "ERR_SECURE_STORAGE_NOT_AVAILABLE" ||
    code === "ERR_SECURE_STORAGE_MISSING_ENTITLEMENT" ||
    code === "ERR_SECURE_STORAGE_BACKEND"
  );
}

/**
 * Secrets live in the OS secret store (Keychain / AndroidKeyStore / Windows
 * Credential Manager / Secret Service / WebCrypto+IndexedDB) and are migrated
 * from the legacy NSH Storage entry on first read. Where no secret store is
 * available, reads and writes continue through NSH Storage as before.
 */
export class SecretStore {
  private secureUnavailable = false;

  constructor(
    private readonly secure: SecureStorage | null,
    private readonly fallback: SecretFallback = storageFallback,
  ) {}

  get usesSecureStorage(): boolean {
    return this.secure !== null && !this.secureUnavailable;
  }

  async read(key: string): Promise<string | null> {
    let legacy: string | null = null;
    if (this.secure && !this.secureUnavailable) {
      try {
        const value = await this.secure.read({ key });
        if (value !== null) return value;
      } catch (error) {
        if (unavailable(error)) this.secureUnavailable = true;
        else throw error;
      }
    }
    // 読み取り失敗は「未登録」と区別する。空の状態で上書きしないよう、呼び出し側へ伝える。
    legacy = await this.fallback.read(key);
    if (legacy === null || !this.secure || this.secureUnavailable) return legacy;
    // Migrate the legacy plaintext entry once the secret store accepts writes.
    try {
      await this.secure.write({ key, value: legacy });
      await this.fallback.delete(key).catch(() => {});
    } catch (error) {
      if (unavailable(error)) this.secureUnavailable = true;
    }
    return legacy;
  }

  async write(key: string, value: string): Promise<void> {
    if (this.secure && !this.secureUnavailable) {
      try {
        await this.secure.write({ key, value });
        await this.fallback.delete(key).catch(() => {});
        return;
      } catch (error) {
        if (!unavailable(error)) throw error;
        this.secureUnavailable = true;
      }
    }
    await this.fallback.write(key, value);
  }

  async remove(key: string): Promise<void> {
    await this.fallback.delete(key).catch(() => {});
    if (this.secure && !this.secureUnavailable) {
      try {
        await this.secure.delete({ key });
      } catch (error) {
        if (!unavailable(error)) throw error;
        this.secureUnavailable = true;
      }
    }
  }
}

let defaultStore: SecretStore | null = null;

export function secretStore(): SecretStore {
  if (defaultStore) return defaultStore;
  let secure: SecureStorage | null = null;
  try {
    secure = new SecureStorage({
      backend: rustBackend,
      storeName: "works.zli.zoo.nsh",
      iOptions: { accessibility: "firstUnlockThisDevice" },
      aOptions: { storageNamespace: "works.zli.zoo.nsh" },
      webOptions: { dbName: "works.zli.zoo.nsh" },
    });
  } catch {
    secure = null;
  }
  defaultStore = new SecretStore(secure);
  return defaultStore;
}

/** Replaces the process-wide store in tests. */
export function setDefaultSecretStore(store: SecretStore | null): void {
  defaultStore = store;
}
