import { Text, View } from "nsh";
import { t } from "nsh/i18n";
import type { Session } from "../src/session";
import type { Channel } from "../src/types";

export function ChannelRow(props: { channel: () => Channel; session: Session }) {
  const session = props.session;
  const unread = () => session.unreadState(props.channel().id);
  const showUnread = () =>
    unread()?.has_unread === true &&
    session.activeChannelId() !== props.channel().id;
  return (
    <View
      testID={`channel-${props.channel().id}`}
      onPress={() => session.selectChannel(props.channel().id)}
      role="button"
      class={
        session.activeChannelId() === props.channel().id
          ? "flex-row items-center gap-3 rounded-lg bg-primary/10 px-3 py-2"
          : "flex-row items-center gap-3 rounded-lg px-3 py-2 hover:bg-accent active:bg-accent"
      }
    >
      <View class="size-8 shrink-0 items-center justify-center rounded-full bg-secondary">
        <Text class="text-sm font-semibold text-secondary-foreground">
          {props.channel().is_dm ? "@" : "#"}
        </Text>
      </View>
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class="text-sm font-medium text-foreground line-clamp-1">
          {session.channelTitle(props.channel())}
        </Text>
        <If when={props.channel().is_private || session.isChannelEncrypted(props.channel())}>
          <Text class="text-xs text-muted-foreground">
            {session.isChannelEncrypted(props.channel()) ? t("chat.encrypted") : t("chat.membersOnly")}
          </Text>
        </If>
      </View>
      <If when={showUnread()}>
        <View
          testID={`channel-unread-${props.channel().id}`}
          accessibilityLabel={t("channels.unread")}
          class="min-w-5 shrink-0 items-center justify-center rounded-full bg-primary px-1.5 py-0.5"
        >
          <Text class="text-xs font-semibold text-primary-foreground">
            {unread()?.unread_count && unread()!.unread_count! > 0
              ? String(Math.min(unread()!.unread_count!, 99))
              : ""}
          </Text>
          <If when={!(unread()?.unread_count && unread()!.unread_count! > 0)}>
            <View class="size-1.5 rounded-full bg-primary-foreground" />
          </If>
        </View>
      </If>
    </View>
  );
}
