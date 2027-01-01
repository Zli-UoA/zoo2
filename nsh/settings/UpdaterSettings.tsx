import { Text, View } from "nsh";
import { Progress } from "nsh/base";
import { t } from "nsh/i18n";
import type { Session } from "../src/session";
import type { UpdaterController } from "../src/updater";
import { showConfirm } from "../ui/confirm";
import { SwitchRow, UiButton } from "../ui/controls";

function percent(value: number | null): number {
  if (value === null) return 0;
  return Math.round(Math.min(1, Math.max(0, value)) * 100);
}

export function UpdaterSettingsPanel(props: {
  session: Session;
  updater: UpdaterController;
}) {
  const updater = props.updater;
  const s = () => updater.state();
  const busy = () =>
    s().checking ||
    s().downloadingPackage ||
    s().downloadingShell ||
    s().installing;
  const inCall = () => {
    if (props.session.callState().phase !== "idle") return true;
    const sip = props.session.sipState().status;
    return sip === "dialing" || sip === "incoming" || sip === "active";
  };
  const currentShell = () => {
    const shell = s().shell;
    if (!shell || shell.version === null || shell.version === undefined) return null;
    return {
      version: shell.version,
      build: shell.build ?? 0,
    };
  };
  const currentPackage = () => {
    const running = s().running;
    if (!running) return null;
    return running;
  };
  const errorText = () => {
    const key = s().error;
    if (!key) return "";
    return t(`updater.errors.${key}`);
  };
  const confirmRestart = async () => {
    const confirmed = await showConfirm({
      title: t("updater.restartConfirmTitle"),
      description: t("updater.restartConfirmDescription"),
      actions: [
        { id: "restart", label: t("updater.restartNow"), role: "destructive" },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (confirmed.action === "restart") void updater.restartPackage();
  };
  const confirmInstallRestart = async () => {
    const confirmed = await showConfirm({
      title: t("updater.restartConfirmTitle"),
      description: t("updater.restartConfirmDescription"),
      actions: [
        { id: "restart", label: t("updater.shellInstallRestart"), role: "destructive" },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (confirmed.action === "restart") void updater.installShell("restart");
  };
  const hasUpdate = () => s().packageUpdate !== null || s().shellUpdate !== null;
  const upToDate = () =>
    s().lastCheckedAt !== null &&
    !s().checking &&
    s().error === null &&
    !hasUpdate();

  return (
    <View testID="updater-settings" class="gap-2 rounded-xl border border-border p-3">
      <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
        {t("updater.title")}
      </Text>
      <View class="gap-0.5">
        <If when={currentShell() !== null}>
          <Text testID="updater-current-version" class="text-sm text-foreground">
            {t("updater.currentVersion", {
              version: currentShell()?.version ?? "",
              build: currentShell()?.build ?? 0,
            })}
          </Text>
        </If>
        <If when={currentPackage() !== null}>
          <Text testID="updater-package-version" class="text-xs text-muted-foreground">
            {t("updater.runningPackage", {
              version: currentPackage()?.version ?? "",
              build: currentPackage()?.build ?? 0,
            })}
          </Text>
        </If>
        <If when={s().shell !== null}>
          <Text testID="updater-runtime" class="text-xs text-muted-foreground">
            {t("updater.runtime", {
              version: s().shell?.nshVersion ?? "",
            })}
          </Text>
        </If>
      </View>
      <SwitchRow
        testID="updater-auto-check"
        label={t("updater.autoCheck")}
        description={t("updater.autoCheckHint")}
        checked={s().autoCheck}
        disabled={!s().loaded || busy()}
        onChange={(checked) => void updater.setAutoCheck(checked)}
      />
      <UiButton
        variant="secondary"
        size="md"
        testID="updater-check"
        disabled={!s().loaded || busy()}
        onPress={() => void updater.check(true)}
      >
        <Text class="text-sm font-medium text-secondary-foreground">
          {s().checking ? t("updater.checking") : t("updater.check")}
        </Text>
      </UiButton>
      <If when={s().error !== null}>
        <Text testID="updater-error" class="text-xs text-destructive">
          {errorText()}
        </Text>
      </If>
      <If when={s().packageUpdate !== null}>
        <View testID="updater-package" class="gap-1.5 rounded-xl bg-secondary/50 p-3">
          <Text class="text-sm font-medium text-foreground">
            {t("updater.packageAvailable", {
              version: s().packageUpdate?.version ?? "",
              build: s().packageUpdate?.build ?? 0,
            })}
          </Text>
          <If
            when={
              s().packageUpdate?.notes !== undefined &&
              s().packageUpdate?.notes !== null &&
              s().packageUpdate?.notes !== ""
            }
          >
            <Text class="text-xs text-muted-foreground">
              {s().packageUpdate?.notes ?? ""}
            </Text>
          </If>
          <If when={s().downloadingPackage}>
            <View testID="updater-package-downloading" class="gap-1">
              <Text class="text-xs text-muted-foreground">
                {s().packageProgress === null
                  ? t("updater.downloadingUnknown")
                  : t("updater.downloading", {
                      percent: percent(s().packageProgress),
                    })}
              </Text>
              <Progress
                testID="updater-package-progress"
                value={percent(s().packageProgress)}
                trackClass="h-1.5 w-full overflow-hidden rounded-full bg-border"
                indicatorClass="h-full bg-primary"
              />
            </View>
          </If>
          <If when={s().packageDownloaded}>
            <Text testID="updater-package-ready" class="text-xs text-muted-foreground">
              {t("updater.packageReady")}
            </Text>
            <UiButton
              variant="primary"
              size="md"
              testID="updater-restart-package"
              disabled={busy() || inCall()}
              onPress={() => void confirmRestart()}
            >
              <Text class="text-sm font-semibold text-primary-foreground">
                {s().installing ? t("updater.restarting") : t("updater.restartNow")}
              </Text>
            </UiButton>
          </If>
        </View>
      </If>
      <If when={s().shellUpdate !== null}>
        <View testID="updater-shell" class="gap-1.5 rounded-xl bg-secondary/50 p-3">
          <Text class="text-sm font-medium text-foreground">
            {t("updater.shellAvailable", {
              version: s().shellUpdate?.version ?? "",
            })}
          </Text>
          <If
            when={
              s().shellUpdate?.notes !== undefined &&
              s().shellUpdate?.notes !== null &&
              s().shellUpdate?.notes !== ""
            }
          >
            <Text class="text-xs text-muted-foreground">
              {s().shellUpdate?.notes ?? ""}
            </Text>
          </If>
          <If when={s().downloadingShell}>
            <View testID="updater-shell-downloading" class="gap-1">
              <Text class="text-xs text-muted-foreground">
                {s().shellProgress === null
                  ? t("updater.downloadingUnknown")
                  : t("updater.downloading", {
                      percent: percent(s().shellProgress),
                    })}
              </Text>
              <Progress
                testID="updater-shell-progress"
                value={percent(s().shellProgress)}
                trackClass="h-1.5 w-full overflow-hidden rounded-full bg-border"
                indicatorClass="h-full bg-primary"
              />
            </View>
          </If>
          <If when={s().shellInstalledOnQuit}>
            <Text testID="updater-shell-installed" class="text-xs text-muted-foreground">
              {t("updater.shellInstalledOnQuit")}
            </Text>
          </If>
          <If when={!s().shellUpdate?.canInstall}>
            <UiButton
              variant="secondary"
              size="md"
              testID="updater-open-download"
              disabled={busy()}
              onPress={() => void updater.openShellDownload()}
            >
              <Text class="text-sm font-medium text-secondary-foreground">
                {t("updater.openDownload")}
              </Text>
            </UiButton>
          </If>
          <If when={s().shellUpdate?.canInstall === true}>
            <View class="flex-row flex-wrap gap-2">
              <UiButton
                variant="secondary"
                size="md"
                testID="updater-install-quit"
                disabled={busy() || s().shellInstalledOnQuit}
                onPress={() => void updater.installShell("quit")}
              >
                <Text class="text-sm font-medium text-secondary-foreground">
                  {s().downloadingShell
                    ? t("updater.downloadingShort")
                    : s().installing
                      ? t("updater.installing")
                      : t("updater.shellInstallQuit")}
                </Text>
              </UiButton>
              <UiButton
                variant="secondary"
                size="md"
                testID="updater-install-restart"
                disabled={busy() || inCall()}
                onPress={() => void confirmInstallRestart()}
              >
                <Text class="text-sm font-medium text-secondary-foreground">
                  {t("updater.shellInstallRestart")}
                </Text>
              </UiButton>
            </View>
          </If>
        </View>
      </If>
      <If when={upToDate()}>
        <Text testID="updater-up-to-date" class="text-xs text-muted-foreground">
          {t("updater.upToDate")}
        </Text>
      </If>
    </View>
  );
}
