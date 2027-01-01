import { Text, View, openUrl } from "nsh";
import { UiButton } from "../ui/controls";
import { t } from "nsh/i18n";
import { type SasEntry, type Session } from "../src/session";
import { SAS_EMOJI } from "../src/sasEmoji";
import { noticeText } from "../notifications/notificationLogic";

export function NoticeBanner(props: { session: Session }) {
  return (
    <If when={props.session.notice()}>
      {() => (
        <View class="mx-4 mt-3 flex-row items-start gap-3 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2.5">
          <Text class="flex-1 text-sm text-destructive">{noticeText(props.session)}</Text>
          <UiButton
            variant="ghost"
            size="sm"
            onPress={() => props.session.clearNotice()}
            accessibilityLabel={t("common.dismissed")}
          >
            <Text class="text-sm font-medium text-destructive">{t("common.dismissed")}</Text>
          </UiButton>
        </View>
      )}
    </If>
  );
}

export function AuthzSteps(props: {
  urls: () => { security: string; services: string } | null;
  after: boolean;
}) {
  const first = () =>
    props.after ? t("e2ee.authz.disconnectAgain") : t("e2ee.authz.revokeSessions");
  const second = () => (props.after ? t("e2ee.authz.signOut") : t("e2ee.authz.disconnect"));
  const open = (url: string | undefined) => {
    if (url) void openUrl(url).catch(() => undefined);
  };
  return (
    <View
      testID={props.after ? "e2ee-authz-after" : "e2ee-authz-before"}
      class="gap-1.5 rounded-xl border border-border bg-background p-3"
    >
      <Text class="text-xs font-medium text-foreground">
        {t(props.after ? "e2ee.authz.afterTitle" : "e2ee.authz.beforeTitle")}
      </Text>
      <Text class="text-xs text-muted-foreground">1. {first()}</Text>
      <Text class="text-xs text-muted-foreground">2. {second()}</Text>
      <Text class="text-xs text-muted-foreground">{t("e2ee.authz.note")}</Text>
      <If when={props.urls() !== null}>
        <View class="flex-row flex-wrap gap-2">
          <UiButton
            variant="secondary"
            size="sm"
            testID={props.after ? "e2ee-authz-open-security-after" : "e2ee-authz-open-security"}
            onPress={() => open(props.urls()?.security)}
          >
            <Text class="text-xs font-medium text-secondary-foreground">
              {t("e2ee.authz.open.security")}
            </Text>
          </UiButton>
          <UiButton
            variant="secondary"
            size="sm"
            testID={props.after ? "e2ee-authz-open-services-after" : "e2ee-authz-open-services"}
            onPress={() => open(props.urls()?.services)}
          >
            <Text class="text-xs font-medium text-secondary-foreground">
              {t("e2ee.authz.open.services")}
            </Text>
          </UiButton>
        </View>
      </If>
    </View>
  );
}

export function SasEmojiList(props: { emoji: () => number[] }) {
  return (
    <View testID="sas-emoji" class="gap-2">
      <Text class="text-xs font-medium text-muted-foreground">
        {t("e2ee.sas.emojiList")}
      </Text>
      <View class="flex-row flex-wrap justify-center gap-2">
        <Each of={props.emoji()} key="index">
          {(index) => (
            <View class="w-16 items-center gap-1 rounded-lg border border-border bg-background px-1 py-2">
              <Text
                class="text-3xl text-foreground"
                accessibilityLabel={t(
                  ("e2ee.sas.emoji." + String(index())) as "e2ee.sas.emoji.0",
                )}
              >
                {SAS_EMOJI[index()] ?? "?"}
              </Text>
              <Text class="text-center text-[10px] text-muted-foreground">
                {t(("e2ee.sas.emoji." + String(index())) as "e2ee.sas.emoji.0")}
              </Text>
            </View>
          )}
        </Each>
      </View>
    </View>
  );
}

export function SasQrGrid(props: { qr: () => { size: number; rows: string[] } | null }) {
  const rows = () => props.qr()?.rows ?? [];
  return (
    <If when={props.qr() !== null}>
      <View
        testID="sas-qr"
        accessibilityLabel={t("e2ee.qr.codeLabel")}
        class="items-center self-center rounded-lg bg-white p-2"
      >
        <Each of={rows()} key="index">
          {(row) => (
            <View class="flex-row">
              <Each of={row().split("")} key="index">
                {(cell) => (
                  <View
                    class={
                      cell() === "1"
                        ? "size-[4px] bg-black"
                        : "size-[4px] bg-white"
                    }
                  />
                )}
              </Each>
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}

export function sasCancelMessage(entry: SasEntry): string {
  const cancel = entry.view.cancel;
  switch (cancel?.code) {
    case "m.user":
      return t(cancel.by_us ? "e2ee.sas.cancelled.user" : "e2ee.sas.cancelled.userByThem");
    case "m.timeout":
      return t("e2ee.sas.cancelled.timeout");
    case "m.mismatched_sas":
      return t("e2ee.sas.cancelled.mismatchedSas");
    case "m.key_mismatch":
      return t(
        entry.view.method === "qr"
          ? "e2ee.qr.keyMismatch"
          : "e2ee.sas.cancelled.keyMismatch",
      );
    case "m.mismatched_commitment":
      return t("e2ee.sas.cancelled.keyMismatch");
    case "m.accepted":
      return t("e2ee.sas.cancelled.accepted");
    case "m.unknown_method":
      return t("e2ee.sas.cancelled.unknownMethod");
    default:
      return t("e2ee.sas.cancelled.other");
  }
}
