import { linkedSignal, signal, Text, View } from "nsh";
import { Sheet } from "nsh/base";
import { t } from "nsh/i18n";
import { sheetPopupClass, UiButton } from "../ui/controls";
import { splitCallInvites } from "../src/call";
import type { Session } from "../src/session";
import { displayNameOf } from "../src/types";

export function IncomingCallPrompt(props: { session: Session }) {
  const session = props.session;
  const invite = () =>
    splitCallInvites(session.callInvites(), session.me()?.id ?? null, Date.now())
      .incoming[0] ?? null;
  const channel = () => {
    const current = invite();
    return current
      ? session.channels().find((item) => item.id === current.channel_id)
      : undefined;
  };
  const inviterName = () => {
    const current = invite();
    if (!current) return "";
    const user = session.users()[current.inviter_id];
    return user ? displayNameOf(user) : current.inviter_id.slice(0, 8);
  };
  const busy = signal(false);
  const error = linkedSignal<string | null>(() => {
    invite()?.id;
    return null;
  });
  const accept = async () => {
    const current = invite();
    if (!current || busy()) return;
    busy.set(true);
    error.set(null);
    try {
      const result = await session.acceptCallInvite(current.id);
      if (result.ok && result.channelId) {
        if (session.channels().some((item) => item.id === result.channelId)) {
          session.selectChannel(result.channelId);
        }
        void session.joinCall(result.channelId);
      } else if (result.error === "ended") {
        session.notice.set(t("call.inviteEnded"));
      } else {
        error.set(t("call.inviteAcceptFailed"));
      }
    } catch {
      error.set(t("call.inviteAcceptFailed"));
    } finally {
      busy.set(false);
    }
  };
  const decline = async () => {
    const current = invite();
    if (!current || busy()) return;
    busy.set(true);
    error.set(null);
    try {
      await session.declineCallInvite(current.id);
    } catch {
      error.set(t("call.inviteAcceptFailed"));
    } finally {
      busy.set(false);
    }
  };
  const title = () => {
    const current = invite();
    if (!current) return "";
    return channel()?.is_dm
      ? t("call.incomingDm", { name: inviterName() })
      : t("call.incomingChannel", { name: inviterName() });
  };
  return (
    <Sheet
      open={invite() !== null}
      onOpenChange={({ open }) => {
        if (!open) void decline();
      }}
      accessibilityLabel={t("call.label")}
      popupClass={sheetPopupClass}
      backdropClass="bg-black/30"
    >
      <View testID="call-incoming" class="gap-3">
        <Text class="text-lg font-bold text-card-foreground">{title()}</Text>
        <Text testID="call-incoming-channel" class="text-sm text-muted-foreground">
          {channel() ? session.channelTitle(channel()!) : ""}
        </Text>
        <If when={channel()?.is_dm}>
          <Text class="text-sm text-muted-foreground">{t("call.incomingDmHint")}</Text>
        </If>
        <If when={error() !== null}>
          <Text testID="call-incoming-error" class="text-xs text-destructive">
            {error() ?? ""}
          </Text>
        </If>
        <View class="flex-row flex-wrap justify-end gap-2">
          <UiButton
            variant="ghost"
            size="md"
            testID="call-incoming-decline"
            disabled={busy()}
            onPress={() => void decline()}
          >
            <Text class="text-sm font-medium text-muted-foreground">
              {t("e2ee.sas.decline")}
            </Text>
          </UiButton>
          <UiButton
            variant="primary"
            size="md"
            testID="call-incoming-accept"
            disabled={busy()}
            onPress={() => void accept()}
          >
            <Text class="text-sm font-semibold text-primary-foreground">
              {t("call.join")}
            </Text>
          </UiButton>
        </View>
      </View>
    </Sheet>
  );
}

