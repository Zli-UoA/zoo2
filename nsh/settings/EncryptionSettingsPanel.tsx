import { effect, signal, Text, View, Scroll, Clipboard, Storage, type Signal } from "nsh";
import { Sheet } from "nsh/base";
import type { E2eeKeySlot, RevocationScope } from "../src/e2ee";
import { CheckboxField, SegmentedTabs, SheetHeader, sheetPopupClass, sheetScrollMaxHeight, SwitchRow, TextField, UiButton, UiSwitch } from "../ui/controls";
import { showConfirm } from "../ui/confirm";
import { isWeb } from "../src/capabilities";
import { SipSettingsScreen } from "../sip/SipPanel";
import { availableLocales, setLocale, t } from "nsh/i18n";
import { type E2eeDevice, type Session } from "../src/session";
import { displayNameOf, formatTimestamp, type ApubProfile, type Row } from "../src/types";
import { AdminSettingsPanel } from "../admin/AdminPanels";
import { AuthzSteps } from "../app/Notices";
import { LOCALE_KEY, languageName } from "../app/prelude";
import { AppsSettingsScreen } from "../apps/AppsPanel";
import { EmojiSettingsPanel, NativePushSettings, WebPushSettings } from "./EmojiSettingsPanel";
import { NotificationKeywordsPanel } from "./NotificationKeywordsPanel";

export function EncryptionSettingsPanel(props: { session: Session; open: Signal<boolean>; revStarted: Signal<boolean> }) {
  const session = props.session;
  const e2eeBusy = signal(false);
  const e2eeError = signal<string | null>(null);
  const e2eeRecoveryKey = signal<string | null>(null);
  const e2eeRecoveryInput = signal("");
  const e2eeCopied = signal(false);
  const e2eeResetMode = signal(false);
  const e2eeDevices = signal<E2eeDevice[] | null>(null);
  const e2eeDevicesError = signal<string | null>(null);
  const e2eeDevicesLoading = signal(false);
  const e2eeRenamingId = signal<string | null>(null);
  const e2eeRenameValue = signal("");
  const e2eeSlots = signal<E2eeKeySlot[] | null>(null);
  const e2eeSlotsError = signal<string | null>(null);
  const e2eeSlotsLoading = signal(false);
  const slotRegenOpen = signal(false);
  const slotRegenInput = signal("");
  const slotNewKey = signal<string | null>(null);
  const slotNewKeyId = signal<string | null>(null);
  const slotNewSlot = signal<Row | null>(null);
  const slotNewCopied = signal(false);
  const verifyError = signal<string | null>(null);
  const revScope = signal<RevocationScope>("full");
  const revRecoveryKey = signal("");
  const revSelected = signal<string[]>([]);
  const revStarted = props.revStarted;
  const revNewKey = signal<string | null>(null);
  const revBusy = signal(false);
  const revError = signal<string | null>(null);
  const revSuccess = signal<string | null>(null);
  const revCopied = signal(false);
  const revAuthzChecked = signal(false);
  const resetSelected = signal<string[]>([]);
  const resetDevicesChecked = signal(false);
  const authzUrls = () => {
    const current = session.auth();
    if (!current || current.mode !== "oidc") return null;
    try {
      const origin = new URL(current.issuer).origin;
      return {
        security: `${origin}/settings/security`,
        services: `${origin}/settings/services`,
      };
    } catch {
      return null;
    }
  };

  const startEncryptionSetup = async () => {
    if (e2eeBusy()) return;
    e2eeBusy.set(true);
    e2eeError.set(null);
    e2eeCopied.set(false);
    const result = await session.prepareEncryptionSetup();
    e2eeBusy.set(false);
    if (result.ok && result.recoveryKey) {
      e2eeRecoveryKey.set(result.recoveryKey);
    } else {
      e2eeError.set(result.error ?? t("common.error"));
    }
  };
  const confirmEncryptionSetup = async () => {
    if (e2eeBusy()) return;
    e2eeBusy.set(true);
    e2eeError.set(null);
    const result = await session.completeEncryptionSetup();
    e2eeBusy.set(false);
    if (result.ok) {
      e2eeRecoveryKey.set(null);
      e2eeRecoveryInput.set("");
      e2eeCopied.set(false);
      e2eeResetMode.set(false);
    } else {
      e2eeError.set(result.error ?? t("common.error"));
    }
  };
  const startEncryptionReset = async () => {
    if (e2eeBusy()) return;
    const confirmed = await showConfirm({
      title: t("e2ee.reset.confirmTitle"),
      description: t("e2ee.reset.confirmDescription"),
      actions: [
        { id: "reset", label: t("e2ee.reset.start"), role: "destructive" },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (confirmed.action !== "reset") return;
    e2eeBusy.set(true);
    e2eeError.set(null);
    e2eeCopied.set(false);
    for (const deviceId of resetSelected()) {
      const removed = await session.deleteEncryptionDevice(deviceId);
      if (!removed.ok) {
        e2eeBusy.set(false);
        e2eeError.set(removed.error ?? t("common.error"));
        await refreshEncryptionDevices();
        return;
      }
    }
    const result = await session.beginEncryptionReset();
    e2eeBusy.set(false);
    if (result.ok && result.recoveryKey) {
      e2eeResetMode.set(true);
      e2eeRecoveryKey.set(result.recoveryKey);
      resetSelected.set([]);
      resetDevicesChecked.set(false);
      await refreshEncryptionDevices();
    } else {
      e2eeError.set(result.error ?? t("common.error"));
    }
  };
  const refreshEncryptionDevices = async () => {
    const status = session.e2eeStatus();
    if (status === "unavailable" || status === "loading") return;
    if (e2eeDevicesLoading()) return;
    e2eeDevicesLoading.set(true);
    e2eeDevicesError.set(null);
    const result = await session.listEncryptionDevices();
    e2eeDevicesLoading.set(false);
    if (result.ok && result.devices) {
      e2eeDevices.set(result.devices);
    } else {
      e2eeDevicesError.set(result.error ?? t("common.error"));
    }
  };
  const renameEncryptionDevice = async (deviceId: string) => {
    if (e2eeBusy()) return;
    e2eeBusy.set(true);
    const result = await session.renameEncryptionDevice(deviceId, e2eeRenameValue());
    e2eeBusy.set(false);
    if (result.ok) {
      e2eeRenamingId.set(null);
      e2eeRenameValue.set("");
      await refreshEncryptionDevices();
    } else {
      e2eeDevicesError.set(result.error ?? t("common.error"));
    }
  };
  const deleteEncryptionDevice = async (device: E2eeDevice) => {
    if (e2eeBusy() || device.current) return;
    const confirmed = await showConfirm({
      title: t("e2ee.devices.deleteConfirmTitle"),
      description: t("e2ee.devices.deleteConfirmDescription"),
      actions: [
        { id: "delete", label: t("e2ee.devices.delete"), role: "destructive" },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (confirmed.action !== "delete") return;
    e2eeBusy.set(true);
    const result = await session.deleteEncryptionDevice(device.device_id);
    e2eeBusy.set(false);
    if (result.ok) {
      await refreshEncryptionDevices();
    } else {
      e2eeDevicesError.set(result.error ?? t("common.error"));
    }
  };
  const refreshEncryptionSlots = async () => {
    const status = session.e2eeStatus();
    if (status === "unavailable" || status === "loading") return;
    if (e2eeSlotsLoading()) return;
    e2eeSlotsLoading.set(true);
    const result = await session.listEncryptionKeySlots();
    e2eeSlotsLoading.set(false);
    if (result.ok && result.slots) {
      e2eeSlots.set(result.slots);
    } else {
      e2eeSlotsError.set(result.error ?? t("common.error"));
    }
  };
  const openRecoverySlotForm = () => {
    slotRegenOpen.set(true);
    slotRegenInput.set("");
    slotNewKey.set(null);
    slotNewKeyId.set(null);
    slotNewSlot.set(null);
    slotNewCopied.set(false);
    e2eeSlotsError.set(null);
  };
  const cancelRecoverySlotRegen = () => {
    slotRegenOpen.set(false);
    slotRegenInput.set("");
    slotNewKey.set(null);
    slotNewKeyId.set(null);
    slotNewSlot.set(null);
    slotNewCopied.set(false);
    e2eeSlotsError.set(null);
  };
  const prepareRecoverySlot = async () => {
    if (e2eeBusy()) return;
    const key = slotRegenInput().trim();
    if (!key) {
      e2eeSlotsError.set(t("e2ee.errors.invalidRecoveryKey"));
      return;
    }
    e2eeBusy.set(true);
    e2eeSlotsError.set(null);
    const result = await session.prepareEncryptionRecoverySlot(key);
    e2eeBusy.set(false);
    if (result.ok && result.recoveryKey && result.keyId && result.slot) {
      slotNewKey.set(result.recoveryKey);
      slotNewKeyId.set(result.keyId);
      slotNewSlot.set(result.slot);
      slotRegenInput.set("");
      slotNewCopied.set(false);
    } else {
      e2eeSlotsError.set(result.error ?? t("common.error"));
    }
  };
  const saveRecoverySlot = async () => {
    if (e2eeBusy()) return;
    const keyId = slotNewKeyId();
    const slot = slotNewSlot();
    if (!keyId || !slot) return;
    e2eeBusy.set(true);
    e2eeSlotsError.set(null);
    const result = await session.saveEncryptionRecoverySlot(keyId, slot);
    e2eeBusy.set(false);
    if (result.ok) {
      slotRegenOpen.set(false);
      slotRegenInput.set("");
      slotNewKey.set(null);
      slotNewKeyId.set(null);
      slotNewSlot.set(null);
      slotNewCopied.set(false);
      await refreshEncryptionSlots();
    } else if (result.code === "E2EE_SSSS_CONFLICT") {
      slotRegenOpen.set(false);
      slotRegenInput.set("");
      slotNewKey.set(null);
      slotNewKeyId.set(null);
      slotNewSlot.set(null);
      await refreshEncryptionSlots();
      e2eeSlotsError.set(result.error ?? t("e2ee.errors.ssssConflict"));
    } else {
      e2eeSlotsError.set(result.error ?? t("common.error"));
    }
  };
  const copyNewRecoveryKey = async () => {
    const key = slotNewKey();
    if (!key) return;
    try {
      const result = await Clipboard.writeText(key);
      if (result !== "failed") slotNewCopied.set(true);
    } catch (error) {
      e2eeSlotsError.set(error instanceof Error ? error.message : String(error));
    }
  };
  const deleteEncryptionSlot = async (slot: E2eeKeySlot) => {
    if (e2eeBusy()) return;
    if ((e2eeSlots() ?? []).length <= 1) {
      e2eeSlotsError.set(t("e2ee.errors.lastSlot"));
      return;
    }
    const confirmed = await showConfirm({
      title:
        slot.kind === "recovery"
          ? t("e2ee.slots.removeRecoveryTitle")
          : t("e2ee.slots.removePasskeyTitle"),
      description:
        slot.kind === "recovery"
          ? t("e2ee.slots.removeRecoveryDescription")
          : t("e2ee.slots.removePasskeyDescription"),
      actions: [
        { id: "remove", label: t("e2ee.slots.removeConfirm"), role: "destructive" },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (confirmed.action !== "remove") return;
    e2eeBusy.set(true);
    e2eeSlotsError.set(null);
    const result = await session.deleteEncryptionKeySlot(slot.id);
    e2eeBusy.set(false);
    if (!result.ok) {
      e2eeSlotsError.set(result.error ?? t("common.error"));
      return;
    }
    await refreshEncryptionSlots();
  };
  const verifyPeers = () => {
    const currentMe = session.me();
    if (!currentMe) return [];
    const encryptedChannels = new Set(
      session
        .channels()
        .filter((channel) => session.isChannelEncrypted(channel))
        .map((channel) => channel.id),
    );
    const ids = new Set<string>();
    for (const key of Object.keys(session.memberships())) {
      const separator = key.indexOf(":");
      if (separator < 0) continue;
      const channelId = key.slice(0, separator);
      const userId = key.slice(separator + 1);
      if (encryptedChannels.has(channelId) && userId !== currentMe.id) {
        ids.add(userId);
      }
    }
    return [...ids]
      .map((id) => session.users()[id])
      .filter((user): user is NonNullable<typeof user> => user !== undefined)
      .sort((a, b) => displayNameOf(a).localeCompare(displayNameOf(b)));
  };
  const startVerification = async (userId: string) => {
    if (e2eeBusy()) return;
    e2eeBusy.set(true);
    verifyError.set(null);
    const result = await session.requestEncryptionVerification(userId);
    e2eeBusy.set(false);
    if (!result.ok) verifyError.set(result.error ?? t("common.error"));
  };
  const revNotes = () =>
    Object.entries(session.e2eeRevocationStatus()?.notes ?? {}).map(
      ([user, notes]) => `${user}: ${notes.join(", ")}`,
    );
  const toggleRevDevice = (deviceId: string) => {
    revSelected.update((list) =>
      list.includes(deviceId) ? list.filter((id) => id !== deviceId) : [...list, deviceId],
    );
  };
  const startRevocation = async () => {
    if (revBusy()) return;
    const key = revRecoveryKey().trim();
    if (!key) {
      revError.set(t("e2ee.errors.invalidRecoveryKey"));
      return;
    }
    revBusy.set(true);
    revError.set(null);
    revSuccess.set(null);
    const result = await session.startEncryptionRevocation(revScope(), key, revSelected());
    revBusy.set(false);
    if (!result.ok) {
      revError.set(result.error ?? t("common.error"));
      return;
    }
    revStarted.set(true);
    revNewKey.set(result.recoveryKey ?? null);
    revRecoveryKey.set("");
    revCopied.set(false);
  };
  const resumeEncryptionRevocation = async () => {
    if (revBusy()) return;
    const key = revRecoveryKey().trim();
    if (!key) {
      revError.set(t("e2ee.errors.invalidRecoveryKey"));
      return;
    }
    revBusy.set(true);
    revError.set(null);
    revSuccess.set(null);
    const result = await session.resumeEncryptionRevocation(key);
    revBusy.set(false);
    if (!result.ok) {
      revError.set(result.error ?? t("common.error"));
      return;
    }
    revStarted.set(true);
    revNewKey.set(null);
    revRecoveryKey.set("");
    revCopied.set(false);
  };
  const confirmRevocation = async () => {
    if (revBusy()) return;
    revBusy.set(true);
    revError.set(null);
    const result = await session.continueEncryptionRevocation();
    revBusy.set(false);
    if (!result.ok) {
      revError.set(result.error ?? t("common.error"));
      void session.refreshRevocationStatus();
      return;
    }
    revStarted.set(false);
    revNewKey.set(null);
    revSelected.set([]);
    revAuthzChecked.set(false);
    revSuccess.set(t("e2ee.revocation.success"));
    await refreshEncryptionDevices();
  };
  const discardRevocation = async () => {
    if (revBusy()) return;
    const confirmed = await showConfirm({
      title: t("e2ee.revocation.discard"),
      description: t("e2ee.revocation.pendingDescription"),
      actions: [
        { id: "discard", label: t("e2ee.revocation.discard"), role: "destructive" },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (confirmed.action !== "discard") return;
    revBusy.set(true);
    const result = await session.abandonEncryptionRevocation();
    revBusy.set(false);
    if (!result.ok) {
      revError.set(result.error ?? t("common.error"));
      return;
    }
    revStarted.set(false);
    revNewKey.set(null);
    revSelected.set([]);
    revAuthzChecked.set(false);
    revError.set(null);
  };
  const copyRevocationKey = async () => {
    const key = revNewKey();
    if (!key) return;
    try {
      const result = await Clipboard.writeText(key);
      if (result !== "failed") revCopied.set(true);
    } catch (error) {
      revError.set(error instanceof Error ? error.message : String(error));
    }
  };
  effect(() => {
    if (!props.open()) return;
    void Promise.resolve().then(() => session.refreshRevocationStatus());
    const status = session.e2eeStatus();
    if (status === "unavailable" || status === "loading") return;
    void Promise.resolve().then(() => {
      void refreshEncryptionDevices();
      void refreshEncryptionSlots();
    });
  });
  const unlockEncryption = async () => {
    if (e2eeBusy()) return;
    const key = e2eeRecoveryInput().trim();
    if (!key) {
      e2eeError.set(t("e2ee.errors.invalidRecoveryKey"));
      return;
    }
    e2eeBusy.set(true);
    e2eeError.set(null);
    const result = await session.unlockEncryption(key);
    e2eeBusy.set(false);
    if (result.ok) {
      e2eeRecoveryInput.set("");
    } else {
      e2eeError.set(result.error ?? t("common.error"));
    }
  };
  const copyRecoveryKey = async () => {
    const key = e2eeRecoveryKey();
    if (!key) return;
    try {
      const result = await Clipboard.writeText(key);
      if (result !== "failed") e2eeCopied.set(true);
    } catch (error) {
      e2eeError.set(error instanceof Error ? error.message : String(error));
    }
  };
  return (
        <View class="gap-2 rounded-xl border border-border p-3">
          <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t("e2ee.title")}
          </Text>
          <Text class="text-xs text-muted-foreground">{t("e2ee.description")}</Text>
          <If when={session.e2eeStatus() === "unavailable"}>
            <Text class="text-sm text-muted-foreground">{t("e2ee.unavailable")}</Text>
          </If>
          <If when={session.e2eeStatus() === "loading"}>
            <Text class="text-sm text-muted-foreground">{t("e2ee.loading")}</Text>
          </If>
          <If when={session.e2eeStatus() === "error"}>
            <View class="gap-2">
              <Text class="text-sm font-medium text-destructive">
                {t("e2ee.notReadyTitle")}
              </Text>
              <If when={(session.e2eeError() ?? "") !== ""}>
                <Text class="text-xs text-destructive">{session.e2eeError() ?? ""}</Text>
              </If>
              <UiButton
                variant="secondary"
                size="md"
                testID="e2ee-retry"
                onPress={() => void session.refreshEncryptionStatus()}
              >
                <Text class="text-sm font-semibold text-secondary-foreground">
                  {t("common.retry")}
                </Text>
              </UiButton>
            </View>
          </If>
          <If when={session.e2eeStatus() === "needs_setup"}>
            <If when={e2eeRecoveryKey() !== null}>
              <View class="gap-2 rounded-xl bg-secondary p-3">
                <Text class="text-sm font-semibold text-secondary-foreground">
                  {t("e2ee.recoveryKeyTitle")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("e2ee.recoveryKeyDescription")}
                </Text>
                <View testID="e2ee-recovery-key" class="rounded-lg bg-card px-3 py-2.5">
                  <Text
                    class="text-base text-card-foreground"
                    style={{ fontFamily: "monospace", lineHeight: 24, letterSpacing: 0.5 }}
                  >
                    {e2eeRecoveryKey() ?? ""}
                  </Text>
                </View>
                <View class="flex-row flex-wrap items-center gap-2">
                  <UiButton
                    variant="ghost"
                    size="md"
                    testID="e2ee-copy-recovery"
                    onPress={() => void copyRecoveryKey()}
                  >
                    <Text class="text-xs font-medium text-primary">
                      {e2eeCopied()
                        ? t("e2ee.recoveryKeyCopied")
                        : t("e2ee.recoveryKeyCopy")}
                    </Text>
                  </UiButton>
                  <UiButton
                    variant="primary"
                    size="md"
                    testID="e2ee-confirm-recovery"
                    disabled={e2eeBusy()}
                    onPress={() => void confirmEncryptionSetup()}
                  >
                    <Text class="text-sm font-semibold text-primary-foreground">
                      {e2eeBusy()
                        ? t("e2ee.recoveryKeySaving")
                        : t("e2ee.recoveryKeyConfirm")}
                    </Text>
                  </UiButton>
                </View>
              </View>
            </If>
            <If when={e2eeRecoveryKey() === null}>
              <View class="gap-2">
                <Text class="text-sm font-semibold text-foreground">
                  {t("e2ee.setupTitle")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("e2ee.setupDescription")}
                </Text>
                <UiButton
                  variant="primary"
                  size="md"
                  testID="e2ee-setup"
                  disabled={e2eeBusy()}
                  onPress={() => void startEncryptionSetup()}
                >
                  <Text class="text-sm font-semibold text-primary-foreground">
                    {e2eeBusy() ? t("e2ee.setupPreparing") : t("e2ee.setupStart")}
                  </Text>
                </UiButton>
              </View>
            </If>
          </If>
          <If when={session.e2eeStatus() === "locked"}>
            <If when={!(e2eeResetMode() && e2eeRecoveryKey() !== null)}>
              <View class="gap-2">
                <Text class="text-sm font-semibold text-foreground">
                  {t("e2ee.lockedTitle")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("e2ee.lockedDescription")}
                </Text>
                <TextField
                  testID="e2ee-recovery-input"
                  value={e2eeRecoveryInput()}
                  placeholder={t("e2ee.recoveryKeyPlaceholder")}
                  autoCapitalize="none"
                  autoCorrect={false}
                  onChange={(event) => e2eeRecoveryInput.set(event.value)}
                />
                <UiButton
                  variant="primary"
                  size="md"
                  testID="e2ee-unlock"
                  disabled={e2eeBusy() || e2eeRecoveryInput().trim() === ""}
                  onPress={() => void unlockEncryption()}
                >
                  <Text class="text-sm font-semibold text-primary-foreground">
                    {e2eeBusy() ? t("e2ee.unlocking") : t("e2ee.unlock")}
                  </Text>
                </UiButton>
                <View class="gap-2 border-t border-border pt-3">
                  <Text class="text-sm font-semibold text-foreground">
                    {t("e2ee.reset.title")}
                  </Text>
                  <Text class="text-xs text-muted-foreground">
                    {t("e2ee.reset.description")}
                  </Text>
                  <Text class="text-xs font-medium text-foreground">
                    {t("e2ee.reset.devicesTitle")}
                  </Text>
                  <Text class="text-xs text-muted-foreground">
                    {t("e2ee.reset.devicesDescription")}
                  </Text>
                  <View class="flex-row flex-wrap gap-2">
                    <Each
                      of={(e2eeDevices() ?? []).filter(
                        (device) =>
                          !device.current &&
                          device.device_id !== (session.e2eeDeviceId() ?? ""),
                      )}
                      key={(device) => device.device_id}
                    >
                      {(device) => (
                        <CheckboxField
                          inline
                          testID={`e2ee-reset-device-${device().device_id}`}
                          label={
                            device().display_name ||
                            device().device_id.slice(0, 8)
                          }
                          checked={resetSelected().includes(
                            device().device_id,
                          )}
                          onChange={(checked) =>
                            resetSelected.update((list) =>
                              checked
                                ? list.includes(device().device_id)
                                  ? list
                                  : [...list, device().device_id]
                                : list.filter(
                                    (id) => id !== device().device_id,
                                  ),
                            )
                          }
                        />
                      )}
                    </Each>
                  </View>
                  <CheckboxField
                    inline
                    testID="e2ee-reset-devices-confirm"
                    label={t("e2ee.reset.devicesConfirm")}
                    checked={resetDevicesChecked()}
                    onChange={(checked) => resetDevicesChecked.set(checked)}
                    class="self-start"
                  />
                  <UiButton
                    variant="secondary"
                    size="md"
                    testID="e2ee-reset"
                    disabled={e2eeBusy() || !resetDevicesChecked()}
                    onPress={() => void startEncryptionReset()}
                  >
                    <Text class="text-sm font-semibold text-secondary-foreground">
                      {t("e2ee.reset.start")}
                    </Text>
                  </UiButton>
                </View>
              </View>
            </If>
            <If when={e2eeResetMode() && e2eeRecoveryKey() !== null}>
              <View class="gap-2 rounded-xl bg-secondary p-3">
                <Text class="text-sm font-semibold text-secondary-foreground">
                  {t("e2ee.reset.recoveryTitle")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("e2ee.recoveryKeyDescription")}
                </Text>
                <View testID="e2ee-recovery-key" class="rounded-lg bg-card px-3 py-2.5">
                  <Text
                    class="text-base text-card-foreground"
                    style={{ fontFamily: "monospace", lineHeight: 24, letterSpacing: 0.5 }}
                  >
                    {e2eeRecoveryKey() ?? ""}
                  </Text>
                </View>
                <View class="flex-row flex-wrap items-center gap-2">
                  <UiButton
                    variant="ghost"
                    size="md"
                    testID="e2ee-copy-recovery"
                    onPress={() => void copyRecoveryKey()}
                  >
                    <Text class="text-xs font-medium text-primary">
                      {e2eeCopied()
                        ? t("e2ee.recoveryKeyCopied")
                        : t("e2ee.recoveryKeyCopy")}
                    </Text>
                  </UiButton>
                  <UiButton
                    variant="primary"
                    size="md"
                    testID="e2ee-confirm-recovery"
                    disabled={e2eeBusy()}
                    onPress={() => void confirmEncryptionSetup()}
                  >
                    <Text class="text-sm font-semibold text-primary-foreground">
                      {e2eeBusy() ? t("e2ee.recoveryKeySaving") : t("e2ee.reset.save")}
                    </Text>
                  </UiButton>
                </View>
                <If when={authzUrls() !== null}>
                  <AuthzSteps urls={authzUrls} after={false} />
                  <AuthzSteps urls={authzUrls} after />
                </If>
              </View>
            </If>
          </If>
          <If when={session.e2eeStatus() === "unlocked"}>
            <View class="gap-1">
              <Text class="text-sm font-semibold text-foreground">
                {t("e2ee.unlockedTitle")}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {t("e2ee.unlockedDescription")}
              </Text>
              <If when={(session.e2eeDeviceId() ?? "") !== ""}>
                <Text class="text-xs text-muted-foreground">
                  {t("e2ee.device", {
                    id: (session.e2eeDeviceId() ?? "").slice(0, 8),
                  })}
                </Text>
              </If>
            </View>
            <View testID="e2ee-slots-section" class="gap-2 border-t border-border pt-3">
              <View class="gap-0.5">
                <Text class="text-sm font-semibold text-foreground">
                  {t("e2ee.slots.title")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("e2ee.slots.description")}
                </Text>
              </View>
              <If when={e2eeSlotsError() !== null}>
                <Text testID="e2ee-slots-error" class="text-xs text-destructive">
                  {e2eeSlotsError() ?? ""}
                </Text>
              </If>
              <If when={e2eeSlotsLoading() && e2eeSlots() === null}>
                <Text class="text-xs text-muted-foreground">
                  {t("e2ee.slots.loading")}
                </Text>
              </If>
              <If when={e2eeSlots() !== null && (e2eeSlots() ?? []).length === 0}>
                <Text class="text-xs text-muted-foreground">
                  {t("e2ee.slots.empty")}
                </Text>
              </If>
              <If when={(e2eeSlots() ?? []).length > 0}>
                <View class="gap-2">
                  <Each of={e2eeSlots() ?? []} key={(slot) => slot.id}>
                    {(slot) => (
                      <View
                        testID={`e2ee-slot-${slot().id}`}
                        class="gap-1.5 rounded-xl border border-border bg-background p-2.5"
                      >
                        <View class="flex-row items-center justify-between gap-2">
                          <View class="min-w-0 flex-1 gap-0.5">
                            <Text class="text-sm font-medium text-foreground">
                              {slot().kind === "recovery"
                                ? t("e2ee.slots.recovery")
                                : slot().label || t("e2ee.slots.passkey")}
                            </Text>
                            <Text class="text-xs text-muted-foreground">
                              {[
                                slot().created_at
                                  ? t("e2ee.slots.created", {
                                      date: formatTimestamp(slot().created_at ?? ""),
                                    })
                                  : "",
                                slot().last_used_at
                                  ? t("e2ee.slots.lastUsed", {
                                      date: formatTimestamp(slot().last_used_at ?? ""),
                                    })
                                  : t("e2ee.slots.neverUsed"),
                              ]
                                .filter((line) => line !== "")
                                .join(" · ")}
                            </Text>
                          </View>
                          <UiButton
                            variant="ghost"
                            size="sm"
                            testID={`e2ee-slot-delete-${slot().id}`}
                            accessibilityLabel={t("e2ee.slots.remove", {
                              name:
                                slot().kind === "recovery"
                                  ? t("e2ee.slots.recovery")
                                  : slot().label || t("e2ee.slots.passkey"),
                            })}
                            disabled={e2eeBusy() || (e2eeSlots() ?? []).length <= 1}
                            onPress={() => void deleteEncryptionSlot(slot())}
                          >
                            <Text class="text-xs font-medium text-destructive">
                              {t("e2ee.slots.removeConfirm")}
                            </Text>
                          </UiButton>
                        </View>
                      </View>
                    )}
                  </Each>
                </View>
              </If>
              <If
                when={
                  (e2eeSlots() ?? []).some((slot) => slot.kind === "recovery") &&
                  slotNewKey() === null
                }
              >
                <If when={!slotRegenOpen()}>
                  <UiButton
                    variant="secondary"
                    size="md"
                    testID="e2ee-regenerate-recovery"
                    disabled={e2eeBusy()}
                    onPress={openRecoverySlotForm}
                  >
                    <Text class="text-sm font-semibold text-secondary-foreground">
                      {t("e2ee.slots.regenerate")}
                    </Text>
                  </UiButton>
                </If>
                <If when={slotRegenOpen()}>
                  <View class="gap-2 rounded-xl border border-border bg-background p-3">
                    <Text class="text-xs font-medium text-foreground">
                      {t("e2ee.slots.inputLabel")}
                    </Text>
                    <TextField
                      testID="e2ee-regenerate-recovery-input"
                      value={slotRegenInput()}
                      placeholder={t("e2ee.recoveryKeyPlaceholder")}
                      autoCapitalize="none"
                      autoCorrect={false}
                      onChange={(event) => slotRegenInput.set(event.value)}
                    />
                    <View class="flex-row flex-wrap items-center gap-2">
                      <UiButton
                        variant="primary"
                        size="md"
                        testID="e2ee-regenerate-recovery-start"
                        disabled={e2eeBusy() || slotRegenInput().trim() === ""}
                        onPress={() => void prepareRecoverySlot()}
                      >
                        <Text class="text-sm font-semibold text-primary-foreground">
                          {e2eeBusy()
                            ? t("e2ee.recoveryKeySaving")
                            : t("e2ee.slots.createNew")}
                        </Text>
                      </UiButton>
                      <UiButton
                        variant="ghost"
                        size="md"
                        disabled={e2eeBusy()}
                        onPress={cancelRecoverySlotRegen}
                      >
                        <Text class="text-xs font-medium text-muted-foreground">
                          {t("e2ee.slots.cancel")}
                        </Text>
                      </UiButton>
                    </View>
                  </View>
                </If>
              </If>
              <If when={slotNewKey() !== null}>
                <View class="gap-2 rounded-xl bg-secondary p-3">
                  <Text class="text-sm font-semibold text-secondary-foreground">
                    {t("e2ee.slots.newTitle")}
                  </Text>
                  <Text class="text-xs text-muted-foreground">
                    {t("e2ee.slots.newDescription")}
                  </Text>
                  <View testID="e2ee-new-recovery-key" class="rounded-lg bg-card px-3 py-2.5">
                    <Text
                      class="text-base text-card-foreground"
                      style={{ fontFamily: "monospace", lineHeight: 24, letterSpacing: 0.5 }}
                    >
                      {slotNewKey() ?? ""}
                    </Text>
                  </View>
                  <View class="flex-row flex-wrap items-center gap-2">
                    <UiButton
                      variant="ghost"
                      size="md"
                      testID="e2ee-copy-new-recovery"
                      onPress={() => void copyNewRecoveryKey()}
                    >
                      <Text class="text-xs font-medium text-primary">
                        {slotNewCopied()
                          ? t("e2ee.recoveryKeyCopied")
                          : t("e2ee.recoveryKeyCopy")}
                      </Text>
                    </UiButton>
                    <UiButton
                      variant="primary"
                      size="md"
                      testID="e2ee-save-new-recovery"
                      disabled={e2eeBusy()}
                      onPress={() => void saveRecoverySlot()}
                    >
                      <Text class="text-sm font-semibold text-primary-foreground">
                        {e2eeBusy() ? t("e2ee.recoveryKeySaving") : t("e2ee.slots.save")}
                      </Text>
                    </UiButton>
                    <UiButton
                      variant="ghost"
                      size="md"
                      disabled={e2eeBusy()}
                      onPress={cancelRecoverySlotRegen}
                    >
                      <Text class="text-xs font-medium text-muted-foreground">
                        {t("e2ee.slots.cancel")}
                      </Text>
                    </UiButton>
                  </View>
                </View>
              </If>
            </View>
            <View testID="e2ee-verify-section" class="gap-2 border-t border-border pt-3">
              <View class="gap-0.5">
                <Text class="text-sm font-semibold text-foreground">
                  {t("e2ee.verification.title")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("e2ee.verification.description")}
                </Text>
              </View>
              <If when={verifyError() !== null}>
                <Text testID="e2ee-verify-error" class="text-xs text-destructive">
                  {verifyError() ?? ""}
                </Text>
              </If>
              <If when={verifyPeers().length === 0}>
                <Text class="text-xs text-muted-foreground">
                  {t("e2ee.verification.empty")}
                </Text>
              </If>
              <Each of={verifyPeers()} key={(user) => user.id}>
                {(user) => (
                  <View class="flex-row items-center justify-between gap-2 rounded-xl border border-border bg-background p-2.5">
                    <View class="min-w-0 flex-1 gap-0.5">
                      <Text class="text-sm font-medium text-foreground line-clamp-1">
                        {displayNameOf(user())}
                      </Text>
                      <Text class="text-xs text-muted-foreground">@{user().user_name}</Text>
                    </View>
                    <UiButton
                      variant="secondary"
                      size="sm"
                      testID={`e2ee-verify-${user().id}`}
                      disabled={e2eeBusy()}
                      onPress={() => void startVerification(user().id)}
                    >
                      <Text class="text-xs font-medium text-secondary-foreground">
                        {t("e2ee.sas.start")}
                      </Text>
                    </UiButton>
                  </View>
                )}
              </Each>
            </View>
            <View class="gap-2 border-t border-border pt-3">
              <View class="flex-row items-center justify-between gap-2">
                <View class="min-w-0 flex-1 gap-0.5">
                  <Text class="text-sm font-semibold text-foreground">
                    {t("e2ee.devices.title")}
                  </Text>
                  <Text class="text-xs text-muted-foreground">
                    {t("e2ee.devices.description")}
                  </Text>
                </View>
                <UiButton
                  variant="secondary"
                  size="sm"
                  testID="e2ee-devices-refresh"
                  onPress={() => void refreshEncryptionDevices()}
                >
                  <Text class="text-xs font-medium text-secondary-foreground">
                    {t("e2ee.devices.refresh")}
                  </Text>
                </UiButton>
              </View>
              <If when={e2eeDevicesError() !== null}>
                <Text class="text-xs text-destructive">{e2eeDevicesError() ?? ""}</Text>
              </If>
              <If when={e2eeDevicesLoading() && e2eeDevices() === null}>
                <Text class="text-xs text-muted-foreground">{t("e2ee.devices.loading")}</Text>
              </If>
              <If when={e2eeDevices() !== null && (e2eeDevices() ?? []).length === 0}>
                <Text class="text-xs text-muted-foreground">{t("e2ee.devices.empty")}</Text>
              </If>
              <If when={e2eeDevices() !== null && (e2eeDevices() ?? []).length > 0}>
                <View class="gap-2">
                  <Each of={e2eeDevices() ?? []} key={(device) => device.device_id}>
                    {(device) => (
                      <View
                        testID={`e2ee-device-${device().device_id}`}
                        class="gap-1.5 rounded-xl border border-border bg-background p-2.5"
                      >
                        <View class="flex-row flex-wrap items-center gap-1.5">
                          <Text class="text-sm font-medium text-foreground">
                            {device().display_name || device().device_id.slice(0, 8)}
                          </Text>
                          <If when={device().current}>
                            <Text class="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
                              {t("e2ee.devices.current")}
                            </Text>
                          </If>
                          <If when={!device().signed}>
                            <Text class="rounded-full bg-destructive/10 px-2 py-0.5 text-xs font-medium text-destructive">
                              {t("e2ee.devices.unsigned")}
                            </Text>
                          </If>
                        </View>
                        <Text class="text-xs text-muted-foreground">
                          {device().device_id}
                        </Text>
                        <Text class="text-xs text-muted-foreground">
                          {t("e2ee.devices.created")}: {formatTimestamp(device().created_at)}
                        </Text>
                        <If when={device().last_seen_at !== null}>
                          <Text class="text-xs text-muted-foreground">
                            {t("e2ee.devices.lastSeen")}: {formatTimestamp(device().last_seen_at ?? "")}
                          </Text>
                        </If>
                        <If when={e2eeRenamingId() === device().device_id}>
                          <View class="gap-1.5">
                            <TextField
                              testID={`e2ee-device-name-${device().device_id}`}
                              value={e2eeRenameValue()}
                              placeholder={t("e2ee.devices.namePlaceholder")}
                              onChange={(event) => e2eeRenameValue.set(event.value)}
                            />
                            <View class="flex-row flex-wrap gap-1.5">
                              <UiButton
                                variant="primary"
                                size="sm"
                                testID={`e2ee-device-save-${device().device_id}`}
                                disabled={e2eeBusy() || e2eeRenameValue().trim() === ""}
                                onPress={() => void renameEncryptionDevice(device().device_id)}
                              >
                                <Text class="text-xs font-medium text-primary-foreground">
                                  {t("e2ee.devices.saveName")}
                                </Text>
                              </UiButton>
                              <UiButton
                                variant="ghost"
                                size="sm"
                                onPress={() => {
                                  e2eeRenamingId.set(null);
                                  e2eeRenameValue.set("");
                                }}
                              >
                                <Text class="text-xs text-muted-foreground">
                                  {t("common.cancel")}
                                </Text>
                              </UiButton>
                            </View>
                          </View>
                        </If>
                        <If when={e2eeRenamingId() !== device().device_id}>
                          <View class="flex-row flex-wrap gap-1.5 pt-0.5">
                            <UiButton
                              variant="secondary"
                              size="sm"
                              testID={`e2ee-device-rename-${device().device_id}`}
                              onPress={() => {
                                e2eeRenamingId.set(device().device_id);
                                e2eeRenameValue.set(device().display_name ?? "");
                              }}
                            >
                              <Text class="text-xs font-medium text-secondary-foreground">
                                {t("e2ee.devices.rename")}
                              </Text>
                            </UiButton>
                            <If when={!device().current}>
                              <UiButton
                                variant="ghost"
                                size="sm"
                                testID={`e2ee-device-delete-${device().device_id}`}
                                disabled={e2eeBusy()}
                                onPress={() => void deleteEncryptionDevice(device())}
                              >
                                <Text class="text-xs font-medium text-destructive">
                                  {t("e2ee.devices.delete")}
                                </Text>
                              </UiButton>
                            </If>
                          </View>
                        </If>
                      </View>
                    )}
                  </Each>
                </View>
              </If>
            </View>
            <View testID="e2ee-revocation-section" class="gap-2 border-t border-border pt-3">
              <Text class="text-sm font-semibold text-foreground">
                {t("e2ee.revocation.title")}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {t("e2ee.revocation.description")}
              </Text>
              <If when={revSuccess() !== null}>
                <Text testID="e2ee-revocation-success" class="text-xs font-medium text-primary">
                  {revSuccess() ?? ""}
                </Text>
              </If>
              <If when={revSuccess() !== null && authzUrls() !== null}>
                <AuthzSteps urls={authzUrls} after />
              </If>
              <If when={revError() !== null}>
                <Text testID="e2ee-revocation-error" class="text-xs text-destructive">
                  {revError() ?? ""}
                </Text>
              </If>
              <If when={revStarted() && session.e2eeRevocationStatus() !== null}>
                <View testID="e2ee-revocation-summary" class="gap-2 rounded-xl border border-border bg-background p-3">
                  <Text class="text-xs text-muted-foreground">
                    {t("e2ee.revocation.scope")}:{" "}
                    {session.e2eeRevocationStatus()?.scope === "full"
                      ? t("e2ee.revocation.scopeFull")
                      : t("e2ee.revocation.scopeDeviceOnly")}
                  </Text>
                  <Text class="text-xs text-muted-foreground">
                    {t("e2ee.revocation.stage")}: {session.e2eeRevocationStatus()?.stage ?? ""}
                  </Text>
                  <If when={(session.e2eeRevocationStatus()?.deleted_devices.length ?? 0) > 0}>
                    <Text class="text-xs text-muted-foreground">
                      {t("e2ee.revocation.deletedDevices")}:{" "}
                      {(session.e2eeRevocationStatus()?.deleted_devices ?? []).length}
                    </Text>
                  </If>
                  <If when={revNotes().length > 0}>
                    <Text class="text-xs font-medium text-foreground">
                      {t("e2ee.revocation.notesTitle")}
                    </Text>
                    <Text class="text-xs text-muted-foreground">
                      {t("e2ee.revocation.notesHint")}
                    </Text>
                    <Each of={revNotes()} key={(line) => line}>
                      {(line) => (
                        <Text class="text-xs text-muted-foreground">{line()}</Text>
                      )}
                    </Each>
                  </If>
                  <If when={(session.e2eeRevocationStatus()?.versions_without_key.length ?? 0) > 0}>
                    <Text class="text-xs font-medium text-foreground">
                      {t("e2ee.revocation.versionsWithoutKey")}
                    </Text>
                    <Each
                      of={session.e2eeRevocationStatus()?.versions_without_key ?? []}
                      key={(version) => version}
                    >
                      {(version) => (
                        <Text class="text-xs text-muted-foreground">{version()}</Text>
                      )}
                    </Each>
                  </If>
                  <If when={(session.e2eeRevocationStatus()?.dropped_sessions ?? 0) > 0}>
                    <Text class="text-xs text-muted-foreground">
                      {t("e2ee.revocation.droppedSessions", {
                        count: session.e2eeRevocationStatus()?.dropped_sessions ?? 0,
                      })}
                    </Text>
                  </If>
                  <If when={revNewKey() !== null}>
                    <View class="gap-1.5 rounded-lg bg-secondary p-2.5">
                      <Text class="text-sm font-semibold text-secondary-foreground">
                        {t("e2ee.revocation.newRecoveryTitle")}
                      </Text>
                      <Text class="text-xs text-muted-foreground">
                        {t("e2ee.revocation.newRecoveryDescription")}
                      </Text>
                      <View testID="e2ee-revocation-new-key" class="rounded-lg bg-card px-3 py-2.5">
                        <Text
                          class="text-base text-card-foreground"
                          style={{ fontFamily: "monospace", lineHeight: 24, letterSpacing: 0.5 }}
                        >
                          {revNewKey() ?? ""}
                        </Text>
                      </View>
                      <UiButton
                        variant="ghost"
                        size="md"
                        class="self-start"
                        testID="e2ee-revocation-copy-key"
                        onPress={() => void copyRevocationKey()}
                      >
                        <Text class="text-xs font-medium text-primary">
                          {revCopied()
                            ? t("e2ee.revocation.copied")
                            : t("e2ee.revocation.copy")}
                        </Text>
                      </UiButton>
                    </View>
                  </If>
                  <UiButton
                    variant="primary"
                    size="md"
                    testID="e2ee-revocation-confirm"
                    disabled={revBusy()}
                    onPress={() => void confirmRevocation()}
                  >
                    <Text class="text-sm font-semibold text-primary-foreground">
                      {revBusy()
                        ? t("e2ee.revocation.confirm")
                        : revNewKey() !== null
                          ? t("e2ee.revocation.confirmWithKey")
                          : t("e2ee.revocation.confirm")}
                    </Text>
                  </UiButton>
                </View>
              </If>
              <If when={!revStarted() && session.e2eeRevocationStatus() !== null}>
                <View testID="e2ee-revocation-pending" class="gap-2 rounded-xl border border-destructive/30 bg-destructive/5 p-3">
                  <Text class="text-sm font-semibold text-foreground">
                    {t("e2ee.revocation.pendingTitle")}
                  </Text>
                  <Text class="text-xs text-muted-foreground">
                    {t("e2ee.revocation.pendingDescription")}
                  </Text>
                  <Text class="text-xs text-muted-foreground">
                    {t("e2ee.revocation.scope")}:{" "}
                    {session.e2eeRevocationStatus()?.scope === "full"
                      ? t("e2ee.revocation.scopeFull")
                      : t("e2ee.revocation.scopeDeviceOnly")}
                    {" · "}
                    {session.e2eeRevocationStatus()?.stage ?? ""}
                  </Text>
                  <If when={revNotes().length > 0}>
                    <Each of={revNotes()} key={(line) => line}>
                      {(line) => (
                        <Text class="text-xs text-muted-foreground">{line()}</Text>
                      )}
                    </Each>
                  </If>
                  <TextField
                    testID="e2ee-revocation-resume-key"
                    value={revRecoveryKey()}
                    placeholder={t("e2ee.revocation.resumeRecoveryPlaceholder")}
                    autoCapitalize="none"
                    autoCorrect={false}
                    onChange={(event) => revRecoveryKey.set(event.value)}
                  />
                  <View class="flex-row flex-wrap gap-2">
                    <UiButton
                      variant="primary"
                      size="md"
                      testID="e2ee-revocation-resume"
                      disabled={revBusy() || revRecoveryKey().trim() === ""}
                      onPress={() => void resumeEncryptionRevocation()}
                    >
                      <Text class="text-sm font-semibold text-primary-foreground">
                        {t("e2ee.revocation.resume")}
                      </Text>
                    </UiButton>
                    <UiButton
                      variant="ghost"
                      size="md"
                      testID="e2ee-revocation-discard"
                      disabled={revBusy()}
                      onPress={() => void discardRevocation()}
                    >
                      <Text class="text-sm font-medium text-destructive">
                        {t("e2ee.revocation.discard")}
                      </Text>
                    </UiButton>
                  </View>
                </View>
              </If>
              <If when={!revStarted() && session.e2eeRevocationStatus() === null}>
                <View class="gap-2">
                  <If when={authzUrls() !== null}>
                    <AuthzSteps urls={authzUrls} after={false} />
                    <CheckboxField
                      inline
                      testID="e2ee-revocation-authz-confirm"
                      label={t("e2ee.authz.acknowledge")}
                      checked={revAuthzChecked()}
                      onChange={(checked) => revAuthzChecked.set(checked)}
                      class="self-start"
                    />
                  </If>
                  <Text class="text-xs font-medium text-foreground">
                    {t("e2ee.revocation.scopeTitle")}
                  </Text>
                  <SegmentedTabs
                    value={revScope()}
                    onChange={(value) => revScope.set(value)}
                    accessibilityLabel={t("e2ee.revocation.scopeTitle")}
                    options={[
                      {
                        value: "full" as const,
                        testID: "e2ee-revocation-scope-full",
                        label: t("e2ee.revocation.scopeFull"),
                      },
                      {
                        value: "device_only" as const,
                        testID: "e2ee-revocation-scope-device",
                        label: t("e2ee.revocation.scopeDeviceOnly"),
                      },
                    ]}
                  />
                  <Text class="text-xs font-medium text-foreground">
                    {t("e2ee.revocation.devicesTitle")}
                  </Text>
                  <Text class="text-xs text-muted-foreground">
                    {t("e2ee.revocation.devicesHint")}
                  </Text>
                  <View class="flex-row flex-wrap gap-2">
                    <Each
                      of={(e2eeDevices() ?? []).filter((device) => !device.current)}
                      key={(device) => device.device_id}
                    >
                      {(device) => (
                        <CheckboxField
                          inline
                          testID={`e2ee-revocation-device-${device().device_id}`}
                          label={
                            device().display_name ||
                            device().device_id.slice(0, 8)
                          }
                          checked={revSelected().includes(device().device_id)}
                          onChange={() => toggleRevDevice(device().device_id)}
                        />
                      )}
                    </Each>
                  </View>
                  <TextField
                    testID="e2ee-revocation-recovery-key"
                    value={revRecoveryKey()}
                    placeholder={t("e2ee.revocation.recoveryPlaceholder")}
                    autoCapitalize="none"
                    autoCorrect={false}
                    onChange={(event) => revRecoveryKey.set(event.value)}
                  />
                  <UiButton
                    variant="secondary"
                    size="md"
                    testID="e2ee-revocation-start"
                    disabled={
                      revBusy() ||
                      revRecoveryKey().trim() === "" ||
                      (authzUrls() !== null && !revAuthzChecked())
                    }
                    onPress={() => void startRevocation()}
                  >
                    <Text class="text-sm font-semibold text-secondary-foreground">
                      {t("e2ee.revocation.start")}
                    </Text>
                  </UiButton>
                </View>
              </If>
            </View>
          </If>
          <If when={e2eeError() !== null}>
            <Text class="text-xs text-destructive">{e2eeError() ?? ""}</Text>
          </If>
        </View>
  );
}
