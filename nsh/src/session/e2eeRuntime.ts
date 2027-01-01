import { signal } from "nsh";
import { fetchDiscovery, trimBaseUrl } from "../auth";
import type { StoredAuth } from "../auth";
import { BrowserAuthError } from "../browserAuth";
import { E2eeManager, isE2eeUserId } from "../e2ee";
import type { E2eeStatus, RevocationSummary, SasUpdate, SasView } from "../e2ee";
import { ShapeStream } from "../electric";
import { reauthenticate } from "../reauth";
import { revocationIntent as loadRevocationIntent } from "../revocation";
import type { RevocationIntent } from "../revocation";
import { asString, parseJsonObject } from "../types";
import type { DecryptedMessage, User } from "../types";
import { ApiError, loadPendingE2eeDeletions, savePendingE2eeDeletions } from "./contract";
import type { PendingE2eeDeletion, SasEntry, SasErrorCode, SasSaveState, SendResult } from "./contract";
import { t } from "nsh/i18n";
import { Zoo } from "zoo-native";
import type { SessionMutableState } from "./state";
import type { Signal } from "nsh";

export interface E2eeRuntimeDeps {
  apiFetch: (path: string, init?: RequestInit, retry?: boolean) => Promise<Response>;
  auth: Signal<StoredAuth | null>;
  decryptVisibleMessages: () => void;
  decryptedMessages: Signal<Record<string, DecryptedMessage>>;
  e2eeDeviceId: Signal<string | null>;
  e2eeError: Signal<string | null>;
  e2eeErrorMessage: (error: unknown) => { message: string; code?: string };
  e2eeRevocationIntent: Signal<RevocationIntent | null>;
  e2eeRevocationStatus: Signal<RevocationSummary | null>;
  e2eeStatus: Signal<E2eeStatus>;
  handleUnauthorized: () => Promise<boolean>;
  headersForShape: () => Promise<Record<string, string>>;
  isCurrent: () => boolean;
  me: Signal<User | null>;
  rememberedEncryptedChannels: Set<string>;
  sasEntries: Signal<SasEntry[]>;
  sasReauths: Map<string, Promise<string | null>>;
  sessionState: SessionMutableState;
  syncRememberedEncryptedChannels: () => void;
}

export interface E2eeRuntime {
  startToDeviceShape: (baseUrl: string, manager: E2eeManager, seq: number) => void;
  runToDevice: (seq: number) => Promise<void>;
  deleteE2eeDevice: (deviceId: string) => Promise<boolean>;
  retryPendingE2eeDeletions: (baseUrl: string, userId: string) => Promise<void>;
  performReauth: () => Promise<string | null>;
  startE2ee: () => Promise<void>;
  refreshRevocationStatus: () => Promise<void>;
  refreshEncryptionStatus: () => Promise<void>;
  updateSasExpireTimer: () => void;
  patchSasEntry: (transactionId: string, patch: Partial<Omit<SasEntry, "view">>) => void;
  upsertSasView: (view: SasView) => void;
  applySasUpdate: (update: SasUpdate) => void;
  sasErrorMessage: (error: unknown) => { message: string; code: SasErrorCode };
  refreshSas: () => Promise<void>;
  saveSas: (transactionId: string) => Promise<void>;
  startSasReauth: (transactionId: string) => void;
  performSasAction: (transactionId: string, action: (manager: E2eeManager) => Promise<SasUpdate>) => Promise<SendResult & { code?: string }>;
  expireSas: () => Promise<void>;
}

export function createE2eeRuntime(deps: E2eeRuntimeDeps): E2eeRuntime {
  const {
    auth,
    me,
    e2eeStatus,
    e2eeError,
    e2eeDeviceId,
    decryptedMessages,
    e2eeRevocationStatus,
    e2eeRevocationIntent,
    sasEntries,
    sasReauths,
    sessionState,
    rememberedEncryptedChannels,
    isCurrent,
    headersForShape,
    handleUnauthorized,
    apiFetch,
    syncRememberedEncryptedChannels,
    e2eeErrorMessage,
    decryptVisibleMessages,
  } = deps;



  function startToDeviceShape(baseUrl: string, manager: E2eeManager, seq: number) {
    if (sessionState.e2eeAbort) sessionState.e2eeAbort.abort();
    const abort = new AbortController();
    sessionState.e2eeAbort = abort;
    sessionState.toDeviceRows = new Map();
    const stream = new ShapeStream({
      url: `${baseUrl}/api/shapes/e2ee_to_device`,
      params: { device_id: manager.deviceId },
      headers: headersForShape,
      signal: abort.signal,
      onBatch: (batch) => {
        if (seq !== sessionState.e2eeStartSeq || !isCurrent()) return;
        if (batch.reset) sessionState.toDeviceRows.clear();
        for (const change of batch.changes) {
          if (change.op === "delete") {
            sessionState.toDeviceRows.delete(change.key);
          } else if (change.row) {
            sessionState.toDeviceRows.set(change.key, change.row);
          }
        }
        if (sessionState.toDeviceRows.size > 0) void runToDevice(seq);
      },
      onRecoverableError: (message) => {
        if (seq === sessionState.e2eeStartSeq && isCurrent()) e2eeError.set(message);
      },
      onFatalError: (failure, message) => {
        if (seq !== sessionState.e2eeStartSeq || !isCurrent() || failure === "unauthorized") return;
        e2eeError.set(message);
      },
      onUnauthorized: handleUnauthorized,
    });
    void stream.run();
  }

  async function runToDevice(seq: number) {
    const manager = sessionState.e2eeManager;
    if (!manager || seq !== sessionState.e2eeStartSeq || !isCurrent()) return;
    if (sessionState.toDeviceBusy) {
      sessionState.toDeviceAgain = true;
      return;
    }
    sessionState.toDeviceBusy = true;
    try {
      while (
        sessionState.toDeviceRows.size > 0 &&
        sessionState.e2eeManager === manager &&
        seq === sessionState.e2eeStartSeq &&
        !sessionState.disposed
      ) {
        const rows = [...sessionState.toDeviceRows.entries()].map(([key, row]) => ({
          ...row,
          id: asString(row.id) ?? key,
        }));
        const result = await manager.processToDeviceRows(rows);
        if (seq !== sessionState.e2eeStartSeq || !isCurrent()) return;
        for (const id of result.processed) {
          sessionState.toDeviceRows.delete(id);
          for (const [key, row] of [...sessionState.toDeviceRows.entries()]) {
            if (asString(row.id) === id) sessionState.toDeviceRows.delete(key);
          }
        }
        if (result.roomKeys > 0) decryptVisibleMessages();
        if (result.processed.length === 0) break;
      }
      if (seq === sessionState.e2eeStartSeq) e2eeError.set(null);
    } catch (error) {
      if (seq === sessionState.e2eeStartSeq && isCurrent()) {
        e2eeError.set(error instanceof Error ? error.message : String(error));
        if (sessionState.toDeviceRetryTimer !== null) clearTimeout(sessionState.toDeviceRetryTimer);
        sessionState.toDeviceRetryTimer = setTimeout(() => {
          sessionState.toDeviceRetryTimer = null;
          if (seq === sessionState.e2eeStartSeq && isCurrent() && sessionState.e2eeManager === manager) {
            void runToDevice(seq);
          }
        }, 5000);
      }
    } finally {
      sessionState.toDeviceBusy = false;
      if (sessionState.toDeviceAgain) {
        sessionState.toDeviceAgain = false;
        if (seq === sessionState.e2eeStartSeq) void runToDevice(seq);
      }
    }
  }

  async function deleteE2eeDevice(deviceId: string): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      await apiFetch(`/api/e2ee/devices/${encodeURIComponent(deviceId)}`, {
        method: "DELETE",
        signal: controller.signal,
      });
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return true;
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async function retryPendingE2eeDeletions(baseUrl: string, userId: string) {
    const list = await loadPendingE2eeDeletions();
    if (list.length === 0) return;
    const remaining: PendingE2eeDeletion[] = [];
    let changed = false;
    for (const item of list) {
      if (item.baseUrl === baseUrl && item.userId === userId) {
        if (await deleteE2eeDevice(item.deviceId)) changed = true;
        else remaining.push(item);
      } else {
        remaining.push(item);
      }
    }
    if (changed) await savePendingE2eeDeletions(remaining);
  }

  async function performReauth(): Promise<string | null> {
    const current = auth();
    if (!current) throw new Error("Not signed in");
    if (current.mode === "dev") return null;
    let ep = sessionState.discovery;
    if (!ep || sessionState.discoveryIssuer !== current.issuer) {
      ep = await fetchDiscovery(current.issuer);
      sessionState.discovery = ep;
      sessionState.discoveryIssuer = current.issuer;
    }
    return await reauthenticate(current, ep);
  }

  async function startE2ee() {
    const current = auth();
    const currentMe = me();
    const seq = ++sessionState.e2eeStartSeq;
    sessionState.e2eeManager = null;
    sasReauths.clear();
    sasEntries.set([]);
    if (sessionState.sasExpireTimer !== null) {
      clearInterval(sessionState.sasExpireTimer);
      sessionState.sasExpireTimer = null;
    }
    if (sessionState.e2eeAbort) {
      sessionState.e2eeAbort.abort();
      sessionState.e2eeAbort = null;
    }
    if (!current || !currentMe || !isCurrent()) return;
    const userId = currentMe.id;
    if (!isE2eeUserId(userId)) {
      e2eeStatus.set("unavailable");
      e2eeError.set(null);
      e2eeDeviceId.set(null);
      decryptedMessages.set({});
      return;
    }
    const base = trimBaseUrl(current.apiBaseUrl);
    void retryPendingE2eeDeletions(base, userId);
    e2eeStatus.set("loading");
    e2eeError.set(null);
    sessionState.e2eeUserId = userId;
    try {
      const manager = await E2eeManager.open(
        {
          api: apiFetch,
          baseUrl: () => trimBaseUrl(auth()?.apiBaseUrl ?? ""),
          userId: () => userId,
          displayName: "Zoo NSH",
          reauth: performReauth,
          onBackupImported: () => {
            if (isCurrent() && seq === sessionState.e2eeStartSeq) decryptVisibleMessages();
          },
          onSasChanged: () => {
            if (isCurrent() && seq === sessionState.e2eeStartSeq) void refreshSas();
          },
        },
        base,
      );
      if (seq !== sessionState.e2eeStartSeq || !isCurrent()) return;
      sessionState.e2eeManager = manager;
      e2eeDeviceId.set(manager.deviceId);
      void refreshRevocationStatus();
      try {
        const stored = JSON.parse(manager.store.encryptedChannels());
        if (Array.isArray(stored)) {
          for (const id of stored) {
            if (typeof id === "string" && id !== "") {
              rememberedEncryptedChannels.add(id);
            }
          }
        }
      } catch {
        // Ignore a malformed remembered-channel list.
      }
      syncRememberedEncryptedChannels();
      try {
        await manager.start();
      } catch (error) {
        if (seq !== sessionState.e2eeStartSeq || !isCurrent()) return;
        e2eeError.set(e2eeErrorMessage(error).message);
        if (!manager.store.isRegistered()) {
          e2eeStatus.set("error");
          decryptVisibleMessages();
          return;
        }
      }
      if (seq !== sessionState.e2eeStartSeq || !isCurrent()) return;
      const status = await manager.checkStatus();
      if (seq !== sessionState.e2eeStartSeq || !isCurrent()) return;
      e2eeStatus.set(status);
      if (manager.store.isRegistered()) startToDeviceShape(base, manager, seq);
      decryptVisibleMessages();
      void refreshSas();
      if (status === "unlocked") manager.requestBackupSync();
    } catch (error) {
      if (seq !== sessionState.e2eeStartSeq || !isCurrent()) return;
      e2eeStatus.set("error");
      e2eeError.set(e2eeErrorMessage(error).message);
    }
  }

  async function refreshRevocationStatus() {
    const manager = sessionState.e2eeManager;
    if (!manager) {
      e2eeRevocationStatus.set(null);
      e2eeRevocationIntent.set(null);
      return;
    }
    try {
      const [status, intent] = await Promise.all([
        manager.revocationStatus(),
        loadRevocationIntent(manager),
      ]);
      if (sessionState.e2eeManager !== manager) return;
      e2eeRevocationStatus.set(status);
      e2eeRevocationIntent.set(intent);
    } catch {
      // A corrupt or unavailable revocation record is surfaced when the user opens devices.
    }
  }

  async function refreshEncryptionStatus() {
    const manager = sessionState.e2eeManager;
    const current = auth();
    const currentMe = me();
    if (!manager || !current || !currentMe || !isCurrent()) {
      await startE2ee();
      return;
    }
    const seq = sessionState.e2eeStartSeq;
    try {
      await manager.start();
      if (seq !== sessionState.e2eeStartSeq || !isCurrent() || sessionState.e2eeManager !== manager) return;
      e2eeError.set(null);
      if (!sessionState.e2eeAbort) {
        startToDeviceShape(trimBaseUrl(current.apiBaseUrl), manager, seq);
      }
      const status = await manager.checkStatus();
      if (seq !== sessionState.e2eeStartSeq || !isCurrent() || sessionState.e2eeManager !== manager) return;
      e2eeStatus.set(status);
      void refreshRevocationStatus();
      decryptVisibleMessages();
      if (status === "unlocked") manager.requestBackupSync();
    } catch (error) {
      if (seq !== sessionState.e2eeStartSeq || !isCurrent() || sessionState.e2eeManager !== manager) return;
      e2eeStatus.set("error");
      e2eeError.set(e2eeErrorMessage(error).message);
    }
  }

  function updateSasExpireTimer() {
    const active = sasEntries().some(
      (entry) => entry.view.phase !== "done" && entry.view.phase !== "cancelled",
    );
    if (active && sessionState.sasExpireTimer === null) {
      sessionState.sasExpireTimer = setInterval(() => {
        void expireSas();
      }, 5000);
    } else if (!active && sessionState.sasExpireTimer !== null) {
      clearInterval(sessionState.sasExpireTimer);
      sessionState.sasExpireTimer = null;
    }
  }

  function patchSasEntry(
    transactionId: string,
    patch: Partial<Omit<SasEntry, "view">>,
  ): void {
    const current = sasEntries();
    let changed = false;
    const next = current.map((entry) => {
      if (entry.view.transaction_id !== transactionId) return entry;
      changed = true;
      return { ...entry, ...patch };
    });
    if (changed) {
      sasEntries.set(next);
      updateSasExpireTimer();
    }
  }

  function upsertSasView(view: SasView): void {
    const current = sasEntries();
    const index = current.findIndex(
      (entry) => entry.view.transaction_id === view.transaction_id,
    );
    if (index >= 0) {
      const next = current.slice();
      next[index] = { ...current[index], view };
      sasEntries.set(next);
    } else {
      sasEntries.set(
        [
          ...current,
          { view, busy: false, save: "idle" as SasSaveState, error: null },
        ].sort((a, b) => a.view.started_at - b.view.started_at),
      );
    }
    updateSasExpireTimer();
  }

  function applySasUpdate(update: SasUpdate): void {
    upsertSasView(update.view);
    if (update.view.phase === "done") void saveSas(update.view.transaction_id);
  }

  function sasErrorMessage(error: unknown): { message: string; code: SasErrorCode } {
    const object =
      error && typeof error === "object"
        ? (error as { code?: unknown; message?: unknown; name?: unknown })
        : {};
    const code = asString(object.code) ?? undefined;
    if (code === "SasNeedsUnlock" || code === "needs_unlock") {
      return {
        message: t("e2ee.sas.needsUnlock", { section: t("settings.security") }),
        code: "needsUnlock",
      };
    }
    if (code === "sendFailed") {
      return { message: t("e2ee.sas.sendFailed"), code: "sendFailed" };
    }
    if (error instanceof Error && error.name === "BrowserAuthError") {
      return { message: error.message, code: "failed" };
    }
    return { message: t("e2ee.sas.failed"), code: "failed" };
  }

  async function refreshSas(): Promise<void> {
    const manager = sessionState.e2eeManager;
    if (!manager) {
      sasEntries.set([]);
      return;
    }
    try {
      const views = await manager.sasList();
      if (sessionState.e2eeManager !== manager || !isCurrent()) return;
      const previous = new Map(sasEntries().map((entry) => [entry.view.transaction_id, entry]));
      const next: SasEntry[] = views
        .map((view) => {
          const prev = previous.get(view.transaction_id);
          return {
            view,
            busy: prev?.busy ?? false,
            save: prev?.save ?? "idle",
            error: prev?.error ?? null,
          };
        })
        .sort((a, b) => a.view.started_at - b.view.started_at);
      sasEntries.set(next);
      updateSasExpireTimer();
      for (const entry of next) {
        if (entry.view.phase === "done" && entry.save === "idle") {
          void saveSas(entry.view.transaction_id);
        }
      }
    } catch {
      // 一時的に読めなくても、次の変化で読み直す。
    }
  }

  async function saveSas(transactionId: string): Promise<void> {
    const entry = sasEntries().find((item) => item.view.transaction_id === transactionId);
    if (
      !entry ||
      entry.view.phase !== "done" ||
      entry.save === "saving" ||
      entry.save === "saved"
    ) {
      return;
    }
    const tokenPromise = sasReauths.get(transactionId);
    if (!tokenPromise) {
      if (entry.save === "idle") patchSasEntry(transactionId, { save: "login" });
      return;
    }
    patchSasEntry(transactionId, { save: "saving", error: null });
    try {
      const token = await tokenPromise;
      const manager = sessionState.e2eeManager;
      if (!manager) throw new Error("not ready");
      const keysQuery = await manager.queryKeys([entry.view.their_user_id]);
      const masterKeys = parseJsonObject(keysQuery.master_keys);
      const masterKey = parseJsonObject(masterKeys?.[entry.view.their_user_id]);
      if (!masterKey) throw new Error("No master key");
      await manager.sasSign(transactionId, masterKey, token);
      sasReauths.delete(transactionId);
      patchSasEntry(transactionId, { save: "saved", error: null });
    } catch (error) {
      sasReauths.delete(transactionId);
      const code =
        error && typeof error === "object"
          ? asString((error as { code?: unknown }).code)
          : null;
      const name = error instanceof Error ? error.name : "";
      if (code === "E2EE_REAUTH_REQUIRED" || name === "BrowserAuthError") {
        patchSasEntry(transactionId, { save: "reauth" });
      } else {
        patchSasEntry(transactionId, { save: "failed" });
      }
    }
  }

  function startSasReauth(transactionId: string): void {
    const promise = performReauth();
    promise.catch(() => undefined);
    sasReauths.set(transactionId, promise);
  }

  async function performSasAction(
    transactionId: string,
    action: (manager: E2eeManager) => Promise<SasUpdate>,
  ): Promise<SendResult & { code?: string }> {
    const manager = sessionState.e2eeManager;
    if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
    const entry = sasEntries().find((item) => item.view.transaction_id === transactionId);
    if (!entry) return { ok: false, error: t("e2ee.sas.failed") };
    if (entry.busy) return { ok: false, error: "" };
    patchSasEntry(transactionId, { busy: true, error: null });
    try {
      const update = await action(manager);
      patchSasEntry(transactionId, { busy: false });
      applySasUpdate(update);
      return { ok: true };
    } catch (error) {
      const failure = sasErrorMessage(error);
      patchSasEntry(transactionId, { busy: false, error: failure.code });
      return { ok: false, error: failure.message, code: failure.code };
    }
  }

  async function expireSas(): Promise<void> {
    const manager = sessionState.e2eeManager;
    if (!manager) return;
    try {
      const updates = await manager.sasExpire();
      if (sessionState.e2eeManager !== manager || !isCurrent()) return;
      for (const update of updates) applySasUpdate(update);
      if (updates.length > 0) await refreshSas();
    } catch {
      // 次の確認でやり直す。
    }
  }

  return {
    startToDeviceShape,
    runToDevice,
    deleteE2eeDevice,
    retryPendingE2eeDeletions,
    performReauth,
    startE2ee,
    refreshRevocationStatus,
    refreshEncryptionStatus,
    updateSasExpireTimer,
    patchSasEntry,
    upsertSasView,
    applySasUpdate,
    sasErrorMessage,
    refreshSas,
    saveSas,
    startSasReauth,
    performSasAction,
    expireSas,
  };
}
