import { Storage } from "nsh";
import { isSecureTransport, trimBaseUrl } from "../auth";
import type { StoredAuth } from "../auth";
import { asString, normalizeAuthZAccount, normalizeWorkspaceEmoji, parseJsonObject } from "../types";
import type { AuthZAccount, WorkspaceEmoji } from "../types";
import { ApiError, EMOJI_ACCOUNTS_TTL, EMOJI_CACHE_KEY, EMOJI_CACHE_TTL } from "./contract";
import type { EmojiCacheData } from "./contract";
import { Zoo } from "zoo-native";
import type { SessionMutableState } from "./state";
import type { Signal } from "nsh";

export interface EmojiRuntimeDeps {
  apiFetch: (path: string, init?: RequestInit, retry?: boolean) => Promise<Response>;
  auth: Signal<StoredAuth | null>;
  emojiAccountsVersion: Signal<number>;
  emojiCatalogVersion: Signal<number>;
  isCurrent: () => boolean;
  sessionState: SessionMutableState;
  workspaceEmojiMap: Signal<Record<string, WorkspaceEmoji>>;
}

export interface EmojiRuntime {
  applyEmojiCatalog: (baseUrl: string, emojis: WorkspaceEmoji[], shortcodes: Record<string, string>, fetchedAt: number) => void;
  parseEmojiCache: (raw: string | null) => EmojiCacheData | null;
  safeEmojiUrl: (url: string) => string | null;
  parseManagedEmojis: (raw: unknown) => WorkspaceEmoji[] | null;
  applyManagedEmojiCatalog: (emojis: WorkspaceEmoji[]) => void;
  emojiOperationError: (error: unknown) => { ok: boolean; error: string; status?: number };
  applyEmojiAccounts: (base: string, accounts: AuthZAccount[], fetchedAt: number) => void;
  clearEmojiAccounts: () => void;
  loadEmojiAccounts: (baseUrl: string) => Promise<void>;
  startEmojiAccountsRefresh: (baseUrl: string) => void;
  loadEmojiCatalogs: (baseUrl: string) => Promise<void>;
}

export function createEmojiRuntime(deps: EmojiRuntimeDeps): EmojiRuntime {
  const {
    auth,
    emojiCatalogVersion,
    emojiAccountsVersion,
    workspaceEmojiMap,
    sessionState,
    isCurrent,
    apiFetch,
  } = deps;

  function applyEmojiCatalog(
    baseUrl: string,
    emojis: WorkspaceEmoji[],
    shortcodes: Record<string, string>,
    fetchedAt: number,
  ) {
    const map: Record<string, WorkspaceEmoji> = {};
    for (const emoji of emojis) {
      if (emoji.name && emoji.url) map[emoji.name] = emoji;
    }
    const custom = new Set<string>(Object.keys(map));
    for (const emoji of emojis) {
      for (const alias of emoji.aliases) {
        if (!alias) continue;
        custom.add(alias);
        if (!(alias in map)) map[alias] = emoji;
      }
    }
    sessionState.emojiList = emojis;
    sessionState.emojiShortcodes = shortcodes;
    sessionState.emojiCatalogBase = baseUrl;
    sessionState.emojiCatalogFetchedAt = fetchedAt;
    workspaceEmojiMap.set(map);
    try {
      Zoo.setEmojiCatalog(JSON.stringify(shortcodes), JSON.stringify([...custom]));
    } catch {
      // The parser still resolves built-in shortcodes if the module is unavailable.
    }
    emojiCatalogVersion.update((value) => value + 1);
  }

  function parseEmojiCache(raw: string | null): EmojiCacheData | null {
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const object = parsed as Record<string, unknown>;
      if (object.version !== 1) return null;
      const baseUrl = asString(object.baseUrl);
      if (!baseUrl) return null;
      const emojis: WorkspaceEmoji[] = [];
      if (Array.isArray(object.emojis)) {
        for (const entry of object.emojis) {
          const emoji = normalizeWorkspaceEmoji(entry);
          if (emoji && safeEmojiUrl(emoji.url)) emojis.push(emoji);
        }
      }
      const shortcodes: Record<string, string> = {};
      if (
        object.shortcodes &&
        typeof object.shortcodes === "object" &&
        !Array.isArray(object.shortcodes)
      ) {
        for (const [key, value] of Object.entries(
          object.shortcodes as Record<string, unknown>,
        )) {
          if (typeof value === "string" && value !== "") shortcodes[key] = value;
        }
      }
      return {
        version: 1,
        baseUrl,
        emojis,
        shortcodes,
        fetchedAt: typeof object.fetchedAt === "number" ? object.fetchedAt : 0,
      };
    } catch {
      return null;
    }
  }

  function safeEmojiUrl(url: string): string | null {
    if (url.startsWith("/") && !url.startsWith("//")) return url;
    return isSecureTransport(url) ? url : null;
  }

  function parseManagedEmojis(raw: unknown): WorkspaceEmoji[] | null {
    if (!Array.isArray(raw)) return null;
    const parsed: WorkspaceEmoji[] = [];
    for (const entry of raw) {
      const emoji = normalizeWorkspaceEmoji(entry);
      if (emoji && safeEmojiUrl(emoji.url)) parsed.push(emoji);
    }
    return parsed;
  }

  function applyManagedEmojiCatalog(emojis: WorkspaceEmoji[]) {
    const current = auth();
    if (!current) return;
    const base = trimBaseUrl(current.apiBaseUrl);
    const fetchedAt = Date.now();
    applyEmojiCatalog(base, emojis, sessionState.emojiShortcodes, fetchedAt);
    const cache: EmojiCacheData = {
      version: 1,
      baseUrl: base,
      emojis,
      shortcodes: sessionState.emojiShortcodes,
      fetchedAt,
    };
    void Storage.setItem(EMOJI_CACHE_KEY, JSON.stringify(cache)).catch(() => {});
  }

  function emojiOperationError(error: unknown) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      status: error instanceof ApiError ? error.status : undefined,
    };
  }

  function applyEmojiAccounts(base: string, accounts: AuthZAccount[], fetchedAt: number) {
    sessionState.emojiAccountsBase = base;
    sessionState.emojiAccountsFetchedAt = fetchedAt;
    try {
      Zoo.setAccountProfiles(JSON.stringify(accounts));
    } catch {
      // The parser keeps its previous directory if the native module is unavailable.
    }
    emojiAccountsVersion.update((value) => value + 1);
  }

  function clearEmojiAccounts() {
    sessionState.emojiAccountsGeneration += 1;
    sessionState.emojiAccountsLoading = null;
    sessionState.emojiAccountsBase = null;
    sessionState.emojiAccountsFetchedAt = 0;
    if (sessionState.emojiAccountsTimer !== null) {
      clearInterval(sessionState.emojiAccountsTimer);
      sessionState.emojiAccountsTimer = null;
    }
    try {
      Zoo.setAccountProfiles("[]");
    } catch {
      // Ignore an unavailable native module.
    }
    emojiAccountsVersion.update((value) => value + 1);
  }

  async function loadEmojiAccounts(baseUrl: string) {
    if (sessionState.disposed) return;
    const base = trimBaseUrl(baseUrl);
    if (
      sessionState.emojiAccountsBase === base &&
      sessionState.emojiAccountsFetchedAt > 0 &&
      Date.now() - sessionState.emojiAccountsFetchedAt < EMOJI_ACCOUNTS_TTL
    ) {
      return;
    }
    if (sessionState.emojiAccountsLoading && sessionState.emojiAccountsBase === base) { return sessionState.emojiAccountsLoading; }
    if (sessionState.emojiAccountsBase !== base) {
      sessionState.emojiAccountsBase = base;
      sessionState.emojiAccountsFetchedAt = 0;
      try {
        Zoo.setAccountProfiles("[]");
      } catch {
        // Ignore an unavailable native module.
      }
      emojiAccountsVersion.update((value) => value + 1);
    }
    const generation = ++sessionState.emojiAccountsGeneration;
    const task = (async () => {
      let accounts: AuthZAccount[] = [];
      try {
        const response = await apiFetch("/api/emoji-accounts");
        const raw: unknown = await response.json();
        const object = parseJsonObject(raw);
        if (object && Array.isArray(object.accounts)) {
          for (const entry of object.accounts) {
            const account = normalizeAuthZAccount(entry);
            if (account) accounts.push(account);
          }
        }
      } catch {
        accounts = [];
      }
      if (!isCurrent() || generation !== sessionState.emojiAccountsGeneration) return;
      const currentBase = auth()?.apiBaseUrl;
      if (!currentBase || trimBaseUrl(currentBase) !== base) return;
      applyEmojiAccounts(base, accounts, Date.now());
    })();
    sessionState.emojiAccountsLoading = task;
    try {
      await task;
    } finally {
      if (sessionState.emojiAccountsLoading === task) sessionState.emojiAccountsLoading = null;
    }
  }

  function startEmojiAccountsRefresh(baseUrl: string) {
    if (sessionState.emojiAccountsTimer === null) {
      sessionState.emojiAccountsTimer = setInterval(() => {
        const current = auth();
        if (current) void loadEmojiAccounts(trimBaseUrl(current.apiBaseUrl));
      }, EMOJI_ACCOUNTS_TTL);
    }
    void loadEmojiAccounts(baseUrl);
  }

  async function loadEmojiCatalogs(baseUrl: string) {
    if (sessionState.disposed) return;
    const base = trimBaseUrl(baseUrl);
    if (sessionState.emojiCatalogLoading) return sessionState.emojiCatalogLoading;
    if (
      sessionState.emojiCatalogBase === base &&
      sessionState.emojiCatalogFetchedAt > 0 &&
      Date.now() - sessionState.emojiCatalogFetchedAt < EMOJI_CACHE_TTL
    ) {
      return;
    }
    const task = (async () => {
      try {
        let cached: EmojiCacheData | null = null;
        try {
          cached = parseEmojiCache(await Storage.getItem(EMOJI_CACHE_KEY));
        } catch {
          // Ignore unreadable caches.
        }
        if (!isCurrent()) return;
        if (cached && cached.baseUrl === base) {
          if (sessionState.emojiCatalogBase !== base) {
            applyEmojiCatalog(base, cached.emojis, cached.shortcodes, cached.fetchedAt);
          }
          if (Date.now() - cached.fetchedAt < EMOJI_CACHE_TTL) return;
        }
        if (sessionState.emojiCatalogBase !== base) {
          applyEmojiCatalog(base, [], {}, 0);
        }
        const [emojisRaw, shortcodesRaw] = await Promise.all([
          apiFetch("/api/emojis")
            .then((response) => response.json())
            .catch(() => null),
          apiFetch("/api/emoji-shortcodes")
            .then((response) => response.json())
            .catch(() => null),
        ]);
        if (!isCurrent()) return;
        const currentBase = auth()?.apiBaseUrl;
        if (!currentBase || trimBaseUrl(currentBase) !== base) return;
        let updated = false;
        let nextList = sessionState.emojiList;
        if (Array.isArray(emojisRaw)) {
          const parsed: WorkspaceEmoji[] = [];
          for (const entry of emojisRaw) {
            const emoji = normalizeWorkspaceEmoji(entry);
            if (emoji && safeEmojiUrl(emoji.url)) parsed.push(emoji);
          }
          nextList = parsed;
          updated = true;
        }
        let nextShortcodes = sessionState.emojiShortcodes;
        if (
          shortcodesRaw &&
          typeof shortcodesRaw === "object" &&
          !Array.isArray(shortcodesRaw)
        ) {
          const object = shortcodesRaw as Record<string, unknown>;
          const source =
            object.shortcodes &&
            typeof object.shortcodes === "object" &&
            !Array.isArray(object.shortcodes)
              ? (object.shortcodes as Record<string, unknown>)
              : object;
          const parsed: Record<string, string> = {};
          for (const [key, value] of Object.entries(source)) {
            if (typeof value === "string" && value !== "") parsed[key] = value;
          }
          if (Object.keys(parsed).length > 0) {
            nextShortcodes = parsed;
            updated = true;
          }
        }
        if (!updated) return;
        const fetchedAt = Date.now();
        applyEmojiCatalog(base, nextList, nextShortcodes, fetchedAt);
        const cache: EmojiCacheData = {
          version: 1,
          baseUrl: base,
          emojis: nextList,
          shortcodes: nextShortcodes,
          fetchedAt,
        };
        try {
          await Storage.setItem(EMOJI_CACHE_KEY, JSON.stringify(cache));
        } catch {
          // The cache is best-effort.
        }
      } catch {
        // Offline or a transient failure: keep the last catalog.
      }
    })();
    sessionState.emojiCatalogLoading = task;
    try {
      await task;
    } finally {
      if (sessionState.emojiCatalogLoading === task) sessionState.emojiCatalogLoading = null;
    }
  }

  return {
    applyEmojiCatalog,
    parseEmojiCache,
    safeEmojiUrl,
    parseManagedEmojis,
    applyManagedEmojiCatalog,
    emojiOperationError,
    applyEmojiAccounts,
    clearEmojiAccounts,
    loadEmojiAccounts,
    startEmojiAccountsRefresh,
    loadEmojiCatalogs,
  };
}
