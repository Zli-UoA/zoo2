import type { Signal } from "nsh";
import type { StoredAuth } from "../auth";
import { E2eeManager } from "../e2ee";
import type { E2eeStatus, RevocationSummary, SasUpdate, SasView } from "../e2ee";
import { abandonRevocation, beginRevocation, continueRevocation, deleteDevicesForRevocation, newRevocationRecoveryKey, resumeRevocation, revocationErrorMessage, validateRevocationRecoveryKey } from "../revocation";
import type { RevocationIntent } from "../revocation";
import { asString, parseJsonObject } from "../types";
import type { Channel, DecryptedMessage, User } from "../types";
import type { E2eeDevice, Phase, SasEntry, SasErrorCode, SendResult, Session } from "./contract";
import { t } from "nsh/i18n";

export interface E2eeApiDeps {
  applySasUpdate: (update: SasUpdate) => void;
  auth: Signal<StoredAuth | null>;
  decryptVisibleMessages: () => void;
  decryptedMessages: Signal<Record<string, DecryptedMessage>>;
  e2eeError: Signal<string | null>;
  e2eeErrorMessage: (error: unknown) => { message: string; code?: string };
  getE2eeManager: () => E2eeManager | null;
  e2eeRevocationIntent: Signal<RevocationIntent | null>;
  e2eeRevocationStatus: Signal<RevocationSummary | null>;
  e2eeStatus: Signal<E2eeStatus>;
  isChannelEncrypted: (channel: Channel | undefined) => boolean;
  me: Signal<User | null>;
  notice: Signal<string | null>;
  patchSasEntry: (
    transactionId: string,
    patch: Partial<Omit<SasEntry, "view">>,
  ) => void;
  performSasAction: (
    transactionId: string,
    action: (manager: E2eeManager) => Promise<SasUpdate>,
  ) => Promise<SendResult & { code?: string }>;
  phase: Signal<Phase>;
  refreshEncryptionStatus: () => Promise<void>;
  refreshRevocationStatus: () => Promise<void>;
  sasEntries: Signal<SasEntry[]>;
  sasErrorMessage: (error: unknown) => { message: string; code: SasErrorCode };
  sasReauths: Map<string, Promise<string | null>>;
  saveSas: (transactionId: string) => Promise<void>;
  startSasReauth: (transactionId: string) => void;
  updateSasExpireTimer: () => void;
  upsertSasView: (view: SasView) => void;
}

export function createE2eeApi(deps: E2eeApiDeps): Pick<Session, "prepareEncryptionSetup" | "completeEncryptionSetup" | "beginEncryptionReset" | "listEncryptionDevices" | "renameEncryptionDevice" | "deleteEncryptionDevice" | "listEncryptionKeySlots" | "prepareEncryptionRecoverySlot" | "saveEncryptionRecoverySlot" | "deleteEncryptionKeySlot" | "requestEncryptionVerification" | "acceptEncryptionVerification" | "startEncryptionVerificationSas" | "confirmEncryptionVerification" | "mismatchEncryptionVerification" | "cancelEncryptionVerification" | "confirmEncryptionVerificationQr" | "scanEncryptionVerificationQr" | "retrySaveEncryptionVerification" | "dismissEncryptionVerification" | "unlockEncryption" | "startEncryptionRevocation" | "newEncryptionRevocationRecoveryKey" | "resumeEncryptionRevocation" | "continueEncryptionRevocation" | "abandonEncryptionRevocation" | "decryptedMessage"> {
  const {
    applySasUpdate,
    auth,
    decryptVisibleMessages,
    decryptedMessages,
    e2eeError,
    e2eeErrorMessage,
    getE2eeManager,
    e2eeRevocationIntent,
    e2eeRevocationStatus,
    e2eeStatus,
    isChannelEncrypted,
    me,
    notice,
    patchSasEntry,
    performSasAction,
    phase,
    refreshEncryptionStatus,
    refreshRevocationStatus,
    sasEntries,
    sasErrorMessage,
    sasReauths,
    saveSas,
    startSasReauth,
    updateSasExpireTimer,
    upsertSasView,
  } = deps;

  return {
    async prepareEncryptionSetup() {
      const manager = getE2eeManager();
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      try {
        const setup = await manager.prepareSetup();
        return { ok: true, recoveryKey: setup.recoveryKey };
      } catch (error) {
        const failure = e2eeErrorMessage(error);
        return { ok: false, error: failure.message, code: failure.code };
      }
    },

    async completeEncryptionSetup() {
      const manager = getE2eeManager();
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      try {
        await manager.completeSetup();
        if (getE2eeManager() === manager) {
          e2eeStatus.set("unlocked");
          e2eeError.set(null);
          decryptVisibleMessages();
          manager.requestBackupSync();
        }
        return { ok: true };
      } catch (error) {
        const failure = e2eeErrorMessage(error);
        if (getE2eeManager() === manager && failure.code !== "E2EE_SSSS_CONFLICT") {
          e2eeError.set(failure.message);
          void refreshEncryptionStatus();
        }
        notice.set(failure.message);
        return { ok: false, error: failure.message, code: failure.code };
      }
    },

    async beginEncryptionReset() {
      const manager = getE2eeManager();
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      try {
        const reset = await manager.beginReset();
        return { ok: true, recoveryKey: reset.recoveryKey };
      } catch (error) {
        const failure = e2eeErrorMessage(error);
        return { ok: false, error: failure.message, code: failure.code };
      }
    },

    async listEncryptionDevices() {
      const manager = getE2eeManager();
      const currentMe = me();
      if (!manager || !currentMe) return { ok: false, error: t("e2ee.errors.notReady") };
      try {
        const rows = await manager.listDevices();
        const keysQuery = await manager.queryKeys([currentMe.id]);
        const selfSigningMap = parseJsonObject(keysQuery.self_signing_keys);
        const selfSigningKey = parseJsonObject(selfSigningMap?.[currentMe.id]);
        const keyValues = parseJsonObject(selfSigningKey?.keys);
        const selfSigning =
          keyValues && typeof keyValues.ed25519 === "string" ? keyValues.ed25519 : null;
        const signatures = Array.isArray(keysQuery.signatures) ? keysQuery.signatures : [];
        const devices: E2eeDevice[] = [];
        for (const entry of rows) {
          const row = parseJsonObject(entry);
          if (!row) continue;
          const deviceId = asString(row.device_id);
          if (!deviceId) continue;
          const created = asString(row.created_at) ?? "";
          const signed =
            selfSigning !== null &&
            signatures.some((signature) => {
              const item = parseJsonObject(signature);
              return (
                item !== null &&
                asString(item.signer_user_id) === currentMe.id &&
                asString(item.target_user_id) === currentMe.id &&
                asString(item.target_key_id) === deviceId &&
                asString(item.signer_key_id) === `ed25519:${selfSigning}`
              );
            });
          devices.push({
            device_id: deviceId,
            display_name: asString(row.display_name),
            created_at: created,
            last_seen_at: asString(row.last_seen_at),
            current: deviceId === manager.deviceId,
            signed,
          });
        }
        devices.sort((a, b) => b.created_at.localeCompare(a.created_at) || a.device_id.localeCompare(b.device_id));
        return { ok: true, devices };
      } catch (error) {
        const failure = e2eeErrorMessage(error);
        return { ok: false, error: failure.message };
      }
    },

    async renameEncryptionDevice(deviceId, displayName) {
      const manager = getE2eeManager();
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      const name = displayName.trim();
      if (!name) return { ok: false, error: t("e2ee.devices.nameRequired") };
      try {
        await manager.renameDevice(deviceId, name);
        return { ok: true };
      } catch (error) {
        const failure = e2eeErrorMessage(error);
        notice.set(failure.message);
        return { ok: false, error: failure.message };
      }
    },

    async deleteEncryptionDevice(deviceId) {
      const manager = getE2eeManager();
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      if (deviceId === manager.deviceId) {
        return { ok: false, error: t("e2ee.devices.cannotDeleteCurrent") };
      }
      try {
        await manager.deleteDevice(deviceId);
        return { ok: true };
      } catch (error) {
        const failure = e2eeErrorMessage(error);
        notice.set(failure.message);
        return { ok: false, error: failure.message };
      }
    },

    async listEncryptionKeySlots() {
      const manager = getE2eeManager();
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      try {
        const slots = await manager.listKeySlots();
        return { ok: true, slots };
      } catch (error) {
        const failure = e2eeErrorMessage(error);
        return { ok: false, error: failure.message };
      }
    },

    async prepareEncryptionRecoverySlot(recoveryKey) {
      const manager = getE2eeManager();
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      const key = recoveryKey.trim();
      if (!key) return { ok: false, error: t("e2ee.errors.invalidRecoveryKey") };
      try {
        const prepared = await manager.prepareRecoverySlot(key);
        return {
          ok: true,
          recoveryKey: prepared.recoveryKey,
          keyId: prepared.keyId,
          slot: prepared.slot,
        };
      } catch (error) {
        const failure = e2eeErrorMessage(error);
        return { ok: false, error: failure.message, code: failure.code };
      }
    },

    async saveEncryptionRecoverySlot(keyId, slot) {
      const manager = getE2eeManager();
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      try {
        await manager.saveRecoverySlot(keyId, slot);
        return { ok: true };
      } catch (error) {
        const failure = e2eeErrorMessage(error);
        if (failure.code !== "E2EE_SSSS_CONFLICT") notice.set(failure.message);
        return { ok: false, error: failure.message, code: failure.code };
      }
    },

    async deleteEncryptionKeySlot(slotId) {
      const manager = getE2eeManager();
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      try {
        await manager.deleteKeySlot(slotId);
        return { ok: true };
      } catch (error) {
        const failure = e2eeErrorMessage(error);
        notice.set(failure.message);
        return { ok: false, error: failure.message, code: failure.code };
      }
    },

    async requestEncryptionVerification(userId) {
      const manager = getE2eeManager();
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      try {
        const update = await manager.sasRequest(userId);
        upsertSasView(update.view);
        if (update.view.phase === "done") void saveSas(update.view.transaction_id);
        return { ok: true, transactionId: update.view.transaction_id };
      } catch (error) {
        const failure = sasErrorMessage(error);
        notice.set(failure.message);
        return { ok: false, error: failure.message, code: failure.code };
      }
    },

    async acceptEncryptionVerification(transactionId) {
      return await performSasAction(transactionId, (manager) =>
        manager.sasAccept(transactionId),
      );
    },

    async startEncryptionVerificationSas(transactionId) {
      return await performSasAction(transactionId, (manager) =>
        manager.sasStartSas(transactionId),
      );
    },

    async confirmEncryptionVerification(transactionId) {
      const manager = getE2eeManager();
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      startSasReauth(transactionId);
      const result = await performSasAction(transactionId, (m) =>
        m.sasConfirm(transactionId),
      );
      if (!result.ok) sasReauths.delete(transactionId);
      return result;
    },

    async mismatchEncryptionVerification(transactionId) {
      return await performSasAction(transactionId, (manager) =>
        manager.sasMismatch(transactionId),
      );
    },

    async cancelEncryptionVerification(transactionId) {
      const result = await performSasAction(transactionId, (manager) =>
        manager.sasCancel(transactionId),
      );
      sasReauths.delete(transactionId);
      return result;
    },

    async confirmEncryptionVerificationQr(transactionId) {
      const manager = getE2eeManager();
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      startSasReauth(transactionId);
      const result = await performSasAction(transactionId, (m) =>
        m.sasConfirmQr(transactionId),
      );
      if (!result.ok) sasReauths.delete(transactionId);
      return result;
    },

    async scanEncryptionVerificationQr(transactionId, imageBytes) {
      const manager = getE2eeManager();
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      const entry = sasEntries().find((item) => item.view.transaction_id === transactionId);
      if (!entry || entry.busy) return { ok: false, error: "" };
      patchSasEntry(transactionId, { busy: true, error: null });
      try {
        const result = await manager.sasScanQr(transactionId, imageBytes);
        patchSasEntry(transactionId, { busy: false });
        if (result.status === "noQr") {
          return { ok: false, status: "noQr", error: t("e2ee.qr.noQrImage") };
        }
        if (result.status === "retry") {
          return { ok: false, status: "retry", error: t("e2ee.qr.otherCode") };
        }
        if (result.update) applySasUpdate(result.update);
        return { ok: true, status: "accepted" };
      } catch (error) {
        const failure = sasErrorMessage(error);
        patchSasEntry(transactionId, { busy: false, error: failure.code });
        return {
          ok: false,
          status: "accepted",
          error: failure.message,
          code: failure.code,
        };
      }
    },

    async retrySaveEncryptionVerification(transactionId) {
      const manager = getE2eeManager();
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      sasReauths.delete(transactionId);
      startSasReauth(transactionId);
      await saveSas(transactionId);
      return { ok: true };
    },

    async dismissEncryptionVerification(transactionId) {
      const manager = getE2eeManager();
      const entry = sasEntries().find((item) => item.view.transaction_id === transactionId);
      if (
        manager &&
        entry &&
        entry.view.phase !== "done" &&
        entry.view.phase !== "cancelled"
      ) {
        try {
          await manager.sasCancel(transactionId);
        } catch {
          // 閉じるのを止めない。
        }
      }
      try {
        manager?.sasForget(transactionId);
      } catch {
        // すでにない。
      }
      sasReauths.delete(transactionId);
      sasEntries.set(
        sasEntries().filter((item) => item.view.transaction_id !== transactionId),
      );
      updateSasExpireTimer();
    },

    async unlockEncryption(recoveryKey) {
      const manager = getE2eeManager();
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      const trimmed = recoveryKey.trim();
      if (!trimmed) {
        return { ok: false, error: t("e2ee.errors.invalidRecoveryKey") };
      }
      try {
        await manager.unlockWithRecoveryKey(trimmed);
        if (getE2eeManager() === manager) {
          e2eeStatus.set("unlocked");
          e2eeError.set(null);
          decryptVisibleMessages();
          manager.requestBackupSync();
        }
        return { ok: true };
      } catch (error) {
        const failure = e2eeErrorMessage(error);
        if (getE2eeManager() === manager) {
          e2eeError.set(failure.message);
          void refreshEncryptionStatus();
        }
        notice.set(failure.message);
        return { ok: false, error: failure.message, code: failure.code };
      }
    },


    async startEncryptionRevocation(scope, recoveryKey, deviceIds, replacing) {
      const manager = getE2eeManager();
      const current = auth();
      const currentMe = me();
      if (!manager || !current || !currentMe) {
        return { ok: false, error: t("e2ee.errors.notReady") };
      }
      const key = recoveryKey.trim();
      if (!key) return { ok: false, error: t("e2ee.errors.invalidRecoveryKey") };
      try {
        const secretStorage = await validateRevocationRecoveryKey(manager, key);
        const uniqueDevices = [...new Set(deviceIds)].filter(
          (id) => id !== "" && id !== manager.deviceId,
        );
        await manager.saveRevocationIntent({ scope, deleted_devices: uniqueDevices });
        e2eeRevocationIntent.set({ scope, deleted_devices: uniqueDevices });
        await deleteDevicesForRevocation(manager, uniqueDevices);
        const summary = await beginRevocation(manager, currentMe.id, {
          scope,
          recoveryKey: key,
          secretStorage,
          deletedDevices: uniqueDevices,
          replacing: replacing ?? null,
        });
        e2eeRevocationStatus.set(summary);
        e2eeRevocationIntent.set(null);
        e2eeError.set(null);
        const newKey = scope === "full" ? newRevocationRecoveryKey(manager) : undefined;
        return { ok: true, summary, recoveryKey: newKey };
      } catch (error) {
        const failure = revocationErrorMessage(error, t);
        const code = error && typeof error === "object" ? asString((error as { code?: unknown }).code) ?? undefined : undefined;
        notice.set(failure);
        return { ok: false, error: failure, code };
      }
    },

    newEncryptionRevocationRecoveryKey() {
      const manager = getE2eeManager();
      if (!manager) return null;
      try {
        return newRevocationRecoveryKey(manager);
      } catch {
        return null;
      }
    },

    async resumeEncryptionRevocation(recoveryKey) {
      const manager = getE2eeManager();
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      const key = recoveryKey.trim();
      if (!key) return { ok: false, error: t("e2ee.errors.invalidRecoveryKey") };
      try {
        const summary = await resumeRevocation(manager, key);
        e2eeRevocationStatus.set(summary);
        e2eeError.set(null);
        return { ok: true, summary };
      } catch (error) {
        const failure = revocationErrorMessage(error, t);
        const code = error && typeof error === "object" ? asString((error as { code?: unknown }).code) ?? undefined : undefined;
        return { ok: false, error: failure, code };
      }
    },

    async continueEncryptionRevocation() {
      const manager = getE2eeManager();
      const currentMe = me();
      if (!manager || !currentMe) return { ok: false, error: t("e2ee.errors.notReady") };
      try {
        const summary = await continueRevocation(manager, currentMe.id, (next) => {
          e2eeRevocationStatus.set(next);
        });
        e2eeRevocationStatus.set(null);
        e2eeRevocationIntent.set(null);
        e2eeError.set(null);
        if (getE2eeManager() === manager) {
          e2eeStatus.set("unlocked");
          manager.requestBackupSync();
        }
        return { ok: true, summary };
      } catch (error) {
        const failure = revocationErrorMessage(error, t);
        const code = error && typeof error === "object" ? asString((error as { code?: unknown }).code) ?? undefined : undefined;
        notice.set(failure);
        await refreshRevocationStatus();
        return { ok: false, error: failure, code };
      }
    },

    async abandonEncryptionRevocation() {
      const manager = getE2eeManager();
      if (!manager) return { ok: false, error: t("e2ee.errors.notReady") };
      try {
        await abandonRevocation(manager);
        e2eeRevocationStatus.set(null);
        e2eeRevocationIntent.set(null);
        return { ok: true };
      } catch (error) {
        const failure = revocationErrorMessage(error, t);
        return { ok: false, error: failure };
      }
    },


    decryptedMessage(id) {
      return decryptedMessages()[id] ?? null;
    },


  };
}