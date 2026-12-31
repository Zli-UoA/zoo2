import { effect, host, linkedSignal, signal, Text, untracked, View, Scroll, Picker, WebView } from "nsh";
import { Sheet } from "nsh/base";
import { sheetPopupClass, sheetScrollMaxHeight, UiButton } from "../ui/controls";
import { hasNativeWebViewSurface, isWeb } from "../src/capabilities";
import { t } from "nsh/i18n";
import { type Session } from "../src/session";
import { QR_CAMERA_HTML, decodeQrCameraFrame, parseQrScannerEvent, type QrCameraErrorCode } from "../src/qrScanner";
import { displayNameOf } from "../src/types";
import { SasEmojiList, SasQrGrid, sasCancelMessage } from "../app/Notices";

export function SasVerificationSheet(props: { session: Session }) {
  const session = props.session;
  const entry = () => session.sasEntries()[0] ?? null;
  const view = () => entry()?.view ?? null;
  const busy = () => entry()?.busy ?? false;
  const name = () => {
    const userId = view()?.their_user_id ?? "";
    const user = session.users()[userId];
    return user ? displayNameOf(user) : userId.slice(0, 8);
  };
  const qrError = linkedSignal<string | null>(() => {
    view()?.transaction_id;
    return null;
  });
  const cameraSupported = signal(isWeb && host.available());
  const scanning = signal(false);
  const cameraReady = signal(false);
  const cameraError = linkedSignal<QrCameraErrorCode | null>(() => {
    view()?.transaction_id;
    return null;
  });
  let qrFrameBusy = false;
  effect(() => {
    if (!hasNativeWebViewSurface) return;
    let active = true;
    void WebView.available()
      .then((available) => {
        if (active) cameraSupported.set(available);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  });
  effect(() => {
    const current = view();
    const canScan =
      current !== null &&
      (current.phase === "requested" || current.phase === "choose_method") &&
      (current.can_scan_qr_code ?? false);
    if (!canScan) {
      untracked(() => {
        scanning.set(false);
        cameraReady.set(false);
      });
    }
  });
  const cameraErrorText = () => {
    switch (cameraError()) {
      case "unsupported":
        return t("e2ee.qr.camera.unsupported");
      case "denied":
        return t("e2ee.qr.camera.denied");
      case "noCamera":
        return t("e2ee.qr.camera.noCamera");
      case "failed":
        return t("e2ee.qr.camera.failed");
      default:
        return "";
    }
  };
  const stopCameraScan = () => {
    scanning.set(false);
    cameraReady.set(false);
  };
  const startCameraScan = () => {
    const current = entry();
    if (!current || current.busy) return;
    qrError.set(null);
    cameraError.set(null);
    cameraReady.set(false);
    scanning.set(true);
  };
  const onCameraError = (code: QrCameraErrorCode) => {
    if (!scanning()) return;
    cameraError.set(code);
    stopCameraScan();
  };
  const scanQrFrame = (image: Uint8Array) => {
    if (!scanning()) return;
    if (!cameraReady()) cameraReady.set(true);
    if (qrFrameBusy) return;
    const current = entry();
    if (!current || current.busy) return;
    const transactionId = current.view.transaction_id;
    qrFrameBusy = true;
    void session
      .scanEncryptionVerificationQr(transactionId, image)
      .then((result) => {
        if (!scanning() || entry()?.view.transaction_id !== transactionId) return;
        if (result.ok) {
          stopCameraScan();
          return;
        }
        if (result.status === "noQr") return;
        if (result.status === "retry") {
          qrError.set(result.error ?? t("e2ee.qr.otherCode"));
          return;
        }
        if (result.error) qrError.set(result.error);
        stopCameraScan();
      })
      .catch((error) => {
        if (!scanning()) return;
        qrError.set(error instanceof Error ? error.message : String(error));
        stopCameraScan();
      })
      .finally(() => {
        qrFrameBusy = false;
      });
  };
  const onCameraMessage = (data: string) => {
    const event = parseQrScannerEvent(data);
    if (!event) return;
    if (event.type === "ready") {
      if (scanning()) cameraReady.set(true);
      return;
    }
    if (event.type === "error") {
      onCameraError(event.code);
      return;
    }
    scanQrFrame(event.image);
  };
  effect(() => {
    if (!isWeb || !scanning() || !host.available()) return;
    const offFrame = host.on("camera.qrFrame", (payload) => {
      if (!scanning()) return;
      const data =
        payload && typeof payload === "object" && !Array.isArray(payload)
          ? (payload as { data?: unknown }).data
          : null;
      if (typeof data !== "string") return;
      const image = decodeQrCameraFrame(data);
      if (image) scanQrFrame(image);
    });
    const offError = host.on("camera.qrError", (payload) => {
      if (!scanning()) return;
      const code =
        payload && typeof payload === "object" && !Array.isArray(payload)
          ? (payload as { code?: unknown }).code
          : null;
      onCameraError(
        code === "unsupported" ||
          code === "denied" ||
          code === "noCamera" ||
          code === "failed"
          ? code
          : "failed",
      );
    });
    try {
      host.post("camera.startQr");
    } catch {
      onCameraError("failed");
    }
    return () => {
      offFrame();
      offError();
      try {
        host.post("camera.stopQr");
      } catch {
        // The embedding page may be gone while the app tears down.
      }
    };
  });
  const close = () => {
    stopCameraScan();
    const current = entry();
    if (current) void session.dismissEncryptionVerification(current.view.transaction_id);
  };
  const act = (
    action: (transactionId: string) => Promise<{ ok: boolean; error?: string }>,
  ) => {
    stopCameraScan();
    const current = entry();
    if (!current) return;
    qrError.set(null);
    void action(current.view.transaction_id);
  };
  const pickQr = async () => {
    stopCameraScan();
    const current = entry();
    if (!current || current.busy) return;
    qrError.set(null);
    let images;
    try {
      images = await Picker.pickImages({ limit: 1 });
    } catch (error) {
      qrError.set(error instanceof Error ? error.message : String(error));
      return;
    }
    if (images.length === 0) return;
    try {
      const bytes = new Uint8Array(await images[0].file.arrayBuffer());
      const result = await session.scanEncryptionVerificationQr(
        current.view.transaction_id,
        bytes,
      );
      if (!result.ok && result.error) qrError.set(result.error);
    } catch (error) {
      qrError.set(error instanceof Error ? error.message : String(error));
    }
  };
  const errorText = () => {
    const current = entry();
    if (!current?.error) return null;
    if (current.error === "needsUnlock") {
      return t("e2ee.sas.needsUnlock", { section: t("settings.security") });
    }
    if (current.error === "sendFailed") return t("e2ee.sas.sendFailed");
    if (current.error === "receiveFailed") return t("e2ee.sas.receiveFailed");
    return t("e2ee.sas.failed");
  };
  const title = () => {
    const v = view();
    if (!v) return "";
    switch (v.phase) {
      case "incoming":
        return t("e2ee.sas.incomingTitle", { name: name() });
      case "requested":
        return v.qr_code || v.can_start_sas
          ? t("e2ee.qr.title", { name: name() })
          : t("e2ee.sas.requestedTitle", { name: name() });
      case "choose_method":
        return t("e2ee.qr.title", { name: name() });
      case "qr_scanned":
        return t("e2ee.qr.scannedTitle", { name: name() });
      case "qr_confirm":
        return t("e2ee.qr.confirmTitle", { name: name() });
      case "exchanging":
      case "compare":
      case "confirmed":
        return t("e2ee.sas.compareTitle", { name: name() });
      case "done":
        if (entry()?.save === "saved") {
          return t("e2ee.sas.savedTitle", { name: name() });
        }
        return v.method === "qr"
          ? t("e2ee.qr.verifiedTitle", { name: name() })
          : t("e2ee.sas.compareTitle", { name: name() });
      case "cancelled":
        return t("e2ee.sas.cancelledTitle");
    }
  };
  const description = () => {
    const v = view();
    if (!v) return null;
    if (v.phase === "incoming") return t("e2ee.sas.incomingDescription");
    if (v.phase === "requested" && !v.qr_code && !v.can_start_sas) {
      return t("e2ee.sas.requestedDescription");
    }
    if (v.phase === "qr_confirm") {
      return t("e2ee.qr.confirmDescription", { name: name() });
    }
    if (v.phase === "compare") return t("e2ee.sas.compareDescription");
    if (v.phase === "done" && entry()?.save === "saved") {
      return t("e2ee.sas.savedDescription", { name: name() });
    }
    return null;
  };
  const isWaitMethod = () =>
    view() !== null && (view()!.phase === "requested" || view()!.phase === "choose_method");
  return (
    <Sheet
      open={session.sasEntries().length > 0}
      onOpenChange={({ open }) => {
        if (!open) close();
      }}
      accessibilityLabel={title()}
      popupClass={sheetPopupClass}
      backdropClass="bg-black/30"
    >
      <View class="flex-row items-start justify-between gap-3">
        <View class="min-w-0 flex-1 gap-1">
          <Text class="text-lg font-bold text-card-foreground">{title()}</Text>
          <If when={description() !== null}>
            <Text class="text-sm text-muted-foreground">{description() ?? ""}</Text>
          </If>
        </View>
        <UiButton
          variant="ghost"
          size="sm"
          testID="sas-close"
          onPress={close}
        >
          <Text class="text-sm text-muted-foreground">{t("common.close")}</Text>
        </UiButton>
      </View>
      <Scroll style={{ maxHeight: sheetScrollMaxHeight(500) }} contentClass="gap-3">
        <If when={view() !== null}>
          <If when={isWaitMethod()}>
            <View class="items-center gap-3">
              <If when={(view()?.qr_code ?? false) && view()?.qr !== null}>
                <SasQrGrid qr={() => view()?.qr ?? null} />
              </If>
              <If when={(view()?.qr_code ?? false) && view()?.qr !== null}>
                <Text class="text-center text-sm text-muted-foreground">
                  {view()?.phase === "requested"
                    ? t("e2ee.qr.waitingForAccept", { name: name() })
                    : t("e2ee.qr.showHint", { name: name() })}
                </Text>
              </If>
              <If when={view()?.phase === "requested" && !(view()?.qr_code ?? false) && !(view()?.can_start_sas ?? false)}>
                <Text class="text-sm text-muted-foreground">
                  {t("e2ee.sas.requestedTitle", { name: name() })}
                </Text>
              </If>
              <If when={view()?.can_scan_qr_code ?? false}>
                <If when={!scanning()}>
                  <If when={cameraSupported()}>
                    <UiButton
                      variant="primary"
                      size="md"
                      testID="sas-scan-qr"
                      disabled={busy()}
                      onPress={startCameraScan}
                    >
                      <Text class="text-sm font-semibold text-primary-foreground">
                        {t("e2ee.qr.scan")}
                      </Text>
                    </UiButton>
                    <Text class="text-center text-xs text-muted-foreground">
                      {t("e2ee.qr.scanHint")}
                    </Text>
                  </If>
                  <If when={cameraError() !== null}>
                    <View role="alert">
                      <Text
                        testID="sas-qr-camera-error"
                        class="text-center text-xs text-destructive"
                      >
                        {cameraErrorText()}
                      </Text>
                    </View>
                  </If>
                  <UiButton
                    variant="secondary"
                    size="md"
                    testID="sas-pick-qr"
                    disabled={busy()}
                    onPress={() => void pickQr()}
                  >
                    <Text class="text-sm font-semibold text-secondary-foreground">
                      {t("e2ee.qr.pickImage")}
                    </Text>
                  </UiButton>
                  <Text class="text-center text-xs text-muted-foreground">
                    {t("e2ee.qr.pickHint")}
                  </Text>
                </If>
                <If when={scanning()}>
                  <View class="items-center gap-2">
                    <If when={hasNativeWebViewSurface}>
                      <View
                        class="overflow-hidden rounded-xl bg-black"
                        style={{ width: 240, height: 240 }}
                      >
                        <WebView
                          testID="sas-qr-camera"
                          html={QR_CAMERA_HTML}
                          baseUrl="https://localhost/"
                          scrollable={false}
                          javaScriptEnabled
                          accessibilityLabel={t("e2ee.qr.camera.label")}
                          style={{ width: 240, height: 240 }}
                          onMessage={(event) => onCameraMessage(event.data)}
                          onError={() => onCameraError("failed")}
                        />
                      </View>
                    </If>
                    <Text
                      testID="sas-qr-camera-hint"
                      class="text-center text-xs text-muted-foreground"
                    >
                      {cameraReady()
                        ? t("e2ee.qr.scanHint")
                        : t("e2ee.qr.camera.starting")}
                    </Text>
                    <UiButton
                      variant="secondary"
                      size="md"
                      testID="sas-scan-qr-stop"
                      onPress={stopCameraScan}
                    >
                      <Text class="text-sm font-semibold text-secondary-foreground">
                        {t("common.cancel")}
                      </Text>
                    </UiButton>
                  </View>
                </If>
              </If>
              <If when={view()?.can_start_sas ?? false}>
                <UiButton
                  variant="secondary"
                  size="md"
                  testID="sas-use-emoji"
                  disabled={busy()}
                  onPress={() => act(session.startEncryptionVerificationSas)}
                >
                  <Text class="text-sm font-semibold text-secondary-foreground">
                    {t("e2ee.qr.useEmoji")}
                  </Text>
                </UiButton>
              </If>
            </View>
          </If>
          <If when={view()?.phase === "qr_scanned"}>
            <Text class="text-sm text-muted-foreground">
              {t("e2ee.qr.waitingForConfirm")}
            </Text>
          </If>
          <If when={view()?.phase === "exchanging"}>
            <Text class="text-sm text-muted-foreground">
              {t("e2ee.sas.exchanging")}
            </Text>
          </If>
          <If when={view()?.phase === "compare" || view()?.phase === "confirmed"}>
            <SasEmojiList emoji={() => view()?.emoji ?? []} />
          </If>
          <If when={view()?.phase === "confirmed"}>
            <Text class="text-sm text-muted-foreground">{t("e2ee.sas.confirmed")}</Text>
          </If>
          <If when={view()?.phase === "done"}>
            <If when={entry()?.save === "saved"}>
              <Text class="text-sm font-medium text-primary">
                {t("e2ee.verification.trusted.user_signing_signature")}
              </Text>
            </If>
            <If when={entry()?.save === "login"}>
              <Text class="text-sm text-muted-foreground">{t("e2ee.qr.needsLogin")}</Text>
            </If>
            <If when={entry()?.save === "reauth" || entry()?.save === "failed"}>
              <Text testID="sas-save-error" class="text-sm text-destructive">
                {entry()?.save === "reauth" ? t("e2ee.sas.reauth") : t("e2ee.sas.saveFailed")}
              </Text>
            </If>
            <If when={entry()?.save === "idle" || entry()?.save === "saving"}>
              <Text class="text-sm text-muted-foreground">{t("e2ee.sas.saving")}</Text>
            </If>
          </If>
          <If when={view()?.phase === "cancelled"}>
            <Text class="text-sm text-muted-foreground">
              {entry() ? sasCancelMessage(entry()!) : ""}
            </Text>
          </If>
        </If>
      </Scroll>
      <If when={errorText() !== null}>
        <Text testID="sas-error" class="text-xs text-destructive">
          {errorText() ?? ""}
        </Text>
      </If>
      <If when={qrError() !== null}>
        <Text testID="sas-qr-error" class="text-xs text-destructive">
          {qrError() ?? ""}
        </Text>
      </If>
      <View class="flex-row flex-wrap justify-end gap-2">
        <If when={view()?.phase === "incoming"}>
          <UiButton
            variant="ghost"
            size="md"
            testID="sas-decline"
            disabled={busy()}
            onPress={() => act(session.cancelEncryptionVerification)}
          >
            <Text class="text-sm font-medium text-muted-foreground">
              {t("e2ee.sas.decline")}
            </Text>
          </UiButton>
          <UiButton
            variant="primary"
            size="md"
            testID="sas-accept"
            disabled={busy()}
            onPress={() => act(session.acceptEncryptionVerification)}
          >
            <Text class="text-sm font-semibold text-primary-foreground">
              {t("e2ee.sas.accept")}
            </Text>
          </UiButton>
        </If>
        <If when={view()?.phase === "compare"}>
          <UiButton
            variant="ghost"
            size="md"
            testID="sas-mismatch"
            disabled={busy()}
            onPress={() => act(session.mismatchEncryptionVerification)}
          >
            <Text class="text-sm font-medium text-destructive">
              {t("e2ee.sas.mismatch")}
            </Text>
          </UiButton>
          <UiButton
            variant="primary"
            size="md"
            testID="sas-match"
            disabled={busy()}
            onPress={() => act(session.confirmEncryptionVerification)}
          >
            <Text class="text-sm font-semibold text-primary-foreground">
              {t("e2ee.sas.match")}
            </Text>
          </UiButton>
        </If>
        <If when={view()?.phase === "qr_confirm"}>
          <UiButton
            variant="ghost"
            size="md"
            testID="sas-qr-confirm-no"
            disabled={busy()}
            onPress={() => act(session.cancelEncryptionVerification)}
          >
            <Text class="text-sm font-medium text-muted-foreground">
              {t("e2ee.qr.confirmNo")}
            </Text>
          </UiButton>
          <UiButton
            variant="primary"
            size="md"
            testID="sas-qr-confirm-yes"
            disabled={busy()}
            onPress={() => act(session.confirmEncryptionVerificationQr)}
          >
            <Text class="text-sm font-semibold text-primary-foreground">
              {t("e2ee.qr.confirmYes")}
            </Text>
          </UiButton>
        </If>
        <If
          when={
            view() !== null &&
            view()!.phase !== "incoming" &&
            view()!.phase !== "compare" &&
            view()!.phase !== "qr_confirm" &&
            view()!.phase !== "done" &&
            view()!.phase !== "cancelled"
          }
        >
          <UiButton
            variant="ghost"
            size="md"
            testID="sas-cancel"
            disabled={busy()}
            onPress={() => act(session.cancelEncryptionVerification)}
          >
            <Text class="text-sm font-medium text-muted-foreground">
              {t("e2ee.sas.cancel")}
            </Text>
          </UiButton>
        </If>
        <If
          when={
            view()?.phase === "done" &&
            entry()?.save !== "saved" &&
            entry()?.save !== "idle" &&
            entry()?.save !== "saving"
          }
        >
          <UiButton
            variant="primary"
            size="md"
            testID="sas-retry-save"
            disabled={busy()}
            onPress={() =>
              entry() && void session.retrySaveEncryptionVerification(entry()!.view.transaction_id)
            }
          >
            <Text class="text-sm font-semibold text-primary-foreground">
              {entry()?.save === "login" ? t("e2ee.qr.login") : t("e2ee.sas.retrySave")}
            </Text>
          </UiButton>
        </If>
        <If when={view()?.phase === "done" || view()?.phase === "cancelled"}>
          <UiButton
            variant="secondary"
            size="md"
            testID="sas-done-close"
            onPress={close}
          >
            <Text class="text-sm font-semibold text-secondary-foreground">
              {t("e2ee.sas.close")}
            </Text>
          </UiButton>
        </If>
      </View>
    </Sheet>
  );
}
