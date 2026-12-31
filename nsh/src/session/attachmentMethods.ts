import { openUrl, signal } from "nsh";
import { ENCRYPTED_ATTACHMENT_CONTENT_TYPE, ENCRYPTED_ATTACHMENT_FILE_NAME, MAX_ATTACHMENT_FILE_SIZE, MAX_PDF_PREVIEW_BYTES, attachmentFileName, encryptedAttachmentCacheKey, isBlockedAttachment, resolveAttachmentContentType } from "../attachments";
import { sameAuthIdentity, type StoredAuth } from "../auth";
import type { E2eeStatus } from "../e2ee";
import { asString } from "../types";
import type { AttachmentDisplay, EncryptedAttachmentInfo } from "../types";
import type { AttachmentBytesResult, EncryptedAttachmentLoadCode, EncryptedAttachmentLoadResult, Session } from "./contract";
import { t } from "nsh/i18n";
import type { Signal } from "nsh";
import type { SessionMutableState } from "./state";

export interface AttachmentMethodsDeps {
  loadEncryptedAttachment: (info: EncryptedAttachmentInfo, options?: { retry?: boolean }) => Promise<EncryptedAttachmentLoadResult>;
  apiFetch: (path: string, init?: RequestInit, retry?: boolean) => Promise<Response>;
  auth: Signal<StoredAuth | null>;
  attachmentUrls: Signal<Record<string, string>>;
  e2eeStatus: Signal<E2eeStatus>;
  encryptedAttachmentFailures: Map<string, EncryptedAttachmentLoadCode>;
  encryptedAttachmentViewer: Signal<EncryptedAttachmentInfo | null>;
  isChannelEncryptedById: (channelId: string) => boolean;
  loadPlainAttachmentBytes: (attachmentId: string, maxBytes?: number, signal?: AbortSignal) => Promise<AttachmentBytesResult>;
  notice: Signal<string | null>;
  peekEncryptedAttachment: (key: string) => Uint8Array | null;
  plainAttachmentViewer: Signal<AttachmentDisplay | null>;
  readAttachmentImageSize: (file: File, contentType: string) => Promise<{ width: number; height: number } | null>;
  requestAttachmentUrl: (attachmentId: string) => Promise<string | null>;
  sessionState: SessionMutableState;
}

export function createAttachmentMethods(deps: AttachmentMethodsDeps): Pick<Session, "uploadAttachment" | "uploadEncryptedAttachment" | "attachmentUrl" | "loadAttachmentBytes" | "openPlainAttachment" | "closePlainAttachment" | "openAttachment" | "encryptedAttachmentBytes" | "encryptedAttachmentFailure" | "loadEncryptedAttachment" | "openEncryptedAttachment" | "closeEncryptedAttachment"> {
  const {
    loadEncryptedAttachment,
    apiFetch,
    auth,
    attachmentUrls,
    e2eeStatus,
    encryptedAttachmentFailures,
    encryptedAttachmentViewer,
    isChannelEncryptedById,
    loadPlainAttachmentBytes,
    notice,
    peekEncryptedAttachment,
    plainAttachmentViewer,
    readAttachmentImageSize,
    requestAttachmentUrl,
    sessionState,
  } = deps;

  return {
    async uploadAttachment(channelId, file) {
      const session = auth();
      if (!session) return { ok: false, error: "Not signed in", sessionChanged: true };
      const sessionIsCurrent = () => {
        const latest = auth();
        return latest !== null && sameAuthIdentity(latest, session);
      };
      const sessionChanged = () => !sessionIsCurrent();
      if (isChannelEncryptedById(channelId)) {
        const message = t("e2ee.errors.plaintextAttachment");
        notice.set(message);
        return { ok: false, error: message };
      }
      const contentType = file.type.trim() || "application/octet-stream";
      try {
        if (sessionChanged()) {
          return { ok: false, error: "Session changed", sessionChanged: true };
        }
        const presignResponse = await apiFetch("/api/attachments/presign", {
          method: "POST",
          body: JSON.stringify({
            channel_id: channelId,
            file_name: file.name,
            file_size: file.size,
            content_type: contentType,
          }),
        });
        if (sessionChanged()) {
          return { ok: false, error: "Session changed", sessionChanged: true };
        }
        const raw: unknown = await presignResponse.json();
        const envelope =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : null;
        const data =
          envelope?.data && typeof envelope.data === "object" && !Array.isArray(envelope.data)
            ? (envelope.data as Record<string, unknown>)
            : envelope;
        const attachmentId = asString(data?.attachment_id);
        const uploadUrl = asString(data?.upload_url);
        if (!attachmentId || !uploadUrl) {
          throw new Error("Invalid presign response");
        }
        if (sessionChanged()) {
          return { ok: false, error: "Session changed", sessionChanged: true };
        }
        const response = await fetch(uploadUrl, {
          method: "PUT",
          headers: { "Content-Type": contentType },
          body: file,
        });
        if (!response.ok) {
          const detail = await response.text().catch(() => "");
          throw new Error(`Upload failed: HTTP ${response.status}${detail ? ` ${detail}` : ""}`);
        }
        if (sessionChanged()) {
          return { ok: false, error: "Session changed", sessionChanged: true };
        }
        const attachment: AttachmentDisplay = {
          id: attachmentId,
          file_name: file.name,
          file_size: file.size,
          content_type: contentType,
        };
        return { ok: true, attachment };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (sessionChanged()) {
          return { ok: false, error: message, sessionChanged: true };
        }
        notice.set(message);
        return { ok: false, error: message };
      }
    },

    async uploadEncryptedAttachment(channelId, file) {
      const session = auth();
      if (!session) return { ok: false, error: "Not signed in", sessionChanged: true };
      const sessionIsCurrent = () => {
        const latest = auth();
        return latest !== null && sameAuthIdentity(latest, session);
      };
      const sessionChanged = () => !sessionIsCurrent();
      if (!isChannelEncryptedById(channelId)) {
        const message = t("e2ee.errors.encryptedAttachmentOnly");
        notice.set(message);
        return { ok: false, error: message };
      }
      const manager = sessionState.e2eeManager;
      if (!manager || e2eeStatus() !== "unlocked") {
        const status = e2eeStatus();
        const key =
          status === "locked"
            ? "e2ee.errors.locked"
            : status === "needs_setup"
              ? "e2ee.errors.needsSetup"
              : "e2ee.errors.notReady";
        const message = t(key);
        notice.set(message);
        return { ok: false, error: message };
      }
      if (file.size <= 0) {
        const message = t("chat.attachmentEmpty");
        notice.set(message);
        return { ok: false, error: message };
      }
      if (file.size > MAX_ATTACHMENT_FILE_SIZE) {
        const message = t("chat.attachmentTooLarge", { name: file.name });
        notice.set(message);
        return { ok: false, error: message };
      }
      if (isBlockedAttachment({ name: file.name, type: file.type })) {
        const message = t("chat.attachmentUnsupported");
        notice.set(message);
        return { ok: false, error: message };
      }
      const contentType = resolveAttachmentContentType({ name: file.name, type: file.type });
      if (!contentType) {
        const message = t("chat.attachmentUnsupported");
        notice.set(message);
        return { ok: false, error: message };
      }
      try {
        if (sessionChanged()) {
          return { ok: false, error: "Session changed", sessionChanged: true };
        }
        const name = attachmentFileName(file, contentType);
        const plaintext = new Uint8Array(await file.arrayBuffer());
        const dimensions = await readAttachmentImageSize(file, contentType);
        if (sessionChanged()) {
          return { ok: false, error: "Session changed", sessionChanged: true };
        }
        const encrypted = manager.encryptAttachment(plaintext);
        const ciphertext = encrypted.ciphertext;
        const presignResponse = await apiFetch("/api/attachments/presign", {
          method: "POST",
          body: JSON.stringify({
            channel_id: channelId,
            file_name: ENCRYPTED_ATTACHMENT_FILE_NAME,
            file_size: ciphertext.byteLength,
            content_type: ENCRYPTED_ATTACHMENT_CONTENT_TYPE,
          }),
        });
        if (sessionChanged()) {
          return { ok: false, error: "Session changed", sessionChanged: true };
        }
        const raw: unknown = await presignResponse.json();
        const envelope =
          raw && typeof raw === "object" && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : null;
        const data =
          envelope?.data && typeof envelope.data === "object" && !Array.isArray(envelope.data)
            ? (envelope.data as Record<string, unknown>)
            : envelope;
        const attachmentId = asString(data?.attachment_id);
        const uploadUrl = asString(data?.upload_url);
        if (!attachmentId || !uploadUrl) {
          throw new Error("Invalid presign response");
        }
        if (sessionChanged()) {
          return { ok: false, error: "Session changed", sessionChanged: true };
        }
        const response = await fetch(uploadUrl, {
          method: "PUT",
          headers: { "Content-Type": ENCRYPTED_ATTACHMENT_CONTENT_TYPE },
          body: ciphertext,
        });
        if (!response.ok) {
          const detail = await response.text().catch(() => "");
          throw new Error(`Upload failed: HTTP ${response.status}${detail ? ` ${detail}` : ""}`);
        }
        if (sessionChanged()) {
          return { ok: false, error: "Session changed", sessionChanged: true };
        }
        const attachment: EncryptedAttachmentInfo = {
          attachment_id: attachmentId,
          name,
          mimetype: contentType,
          size: plaintext.byteLength,
          ...(dimensions ? { width: dimensions.width, height: dimensions.height } : {}),
          file: encrypted.file,
        };
        return { ok: true, attachment };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (sessionChanged()) {
          return { ok: false, error: message, sessionChanged: true };
        }
        notice.set(message);
        return { ok: false, error: message };
      }
    },

    attachmentUrl(attachmentId) {
      return attachmentUrls()[attachmentId] ?? null;
    },

    loadAttachmentBytes(attachmentId, maxBytes, signal) {
      return loadPlainAttachmentBytes(
        attachmentId,
        maxBytes ?? MAX_PDF_PREVIEW_BYTES,
        signal,
      );
    },

    openPlainAttachment(attachment) {
      plainAttachmentViewer.set(attachment);
    },

    closePlainAttachment() {
      plainAttachmentViewer.set(null);
    },

    async openAttachment(attachmentId) {
      const url =
        sessionState.attachmentUrlRows[attachmentId] ?? (await requestAttachmentUrl(attachmentId));
      if (!url) {
        notice.set("Could not get the attachment URL");
        return;
      }
      try {
        await openUrl(url);
      } catch (error) {
        notice.set(error instanceof Error ? error.message : String(error));
      }
    },

    encryptedAttachmentBytes(info) {
      return peekEncryptedAttachment(encryptedAttachmentCacheKey(info));
    },

    encryptedAttachmentFailure(info) {
      return encryptedAttachmentFailures.get(encryptedAttachmentCacheKey(info)) ?? null;
    },

    loadEncryptedAttachment(info, options) {
      return loadEncryptedAttachment(info, options);
    },

    openEncryptedAttachment(info) {
      encryptedAttachmentViewer.set(info);
    },

    closeEncryptedAttachment() {
      encryptedAttachmentViewer.set(null);
    },
  };
}
