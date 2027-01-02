import { effect, linkedSignal, signal, Text, View, List, type ListRef } from "nsh";
import { paneHeaderClass, UiButton } from "../ui/controls";
import { linkedMessageId } from "../src/channelLinks";
import { t } from "nsh/i18n";
import { type Session } from "../src/session";
import { type Message } from "../src/types";
import { EmptyMessages } from "../app/LoginScreen";
import { encryptedBoundaryMarks, notificationLevelShort } from "../app/prelude";
import { MessageRow } from "../messages/MessageRow";
import { ChannelNotesSheet } from "../notes/ChannelNotesSheet";
import { ChannelNotificationSheet, Composer } from "./Composer";

export function Conversation(props: { session: Session; onOpenSettings: () => void }) {
  const session = props.session;
  const channelId = () => session.activeChannelId();
  const channel = () =>
    channelId() ? session.channels().find((item) => item.id === channelId()) : undefined;
  const editing = linkedSignal<Message | null>(() => {
    session.activeChannelId();
    return null;
  });
  const encryptionMarks = () =>
    encryptedBoundaryMarks(
      [...session.messages()].reverse(),
      session.isChannelEncrypted(channel()),
    );
  const notifyOpen = signal(false);
  const notesOpen = signal(false);
  let listRef: ListRef | null = null;
  let lastScrolledTarget = "";
  effect(() => {
    const request = session.channelLinkRequest();
    const rows = session.messages();
    const active = session.activeChannelId();
    if (!request || !active || request.channelId !== active || !request.messageId) return;
    const index = rows.findIndex((message) => message.id === request.messageId);
    if (index < 0) return;
    const key = `${request.nonce}:${request.messageId}`;
    if (lastScrolledTarget === key) return;
    lastScrolledTarget = key;
    void Promise.resolve().then(() => {
      listRef?.scrollToIndex({ index, animated: true, viewPosition: 0.5 });
    });
  });
  return (
    <View class="flex-1 bg-background">
      <If when={channelId() === null}>
        <View class="flex-1 items-center justify-center gap-2 p-8">
          <Text class="text-lg font-semibold text-foreground">
            {t("chat.noChannelSelected")}
          </Text>
          <Text class="text-sm text-muted-foreground">{t("chat.chooseChannel")}</Text>
        </View>
      </If>
      <If when={channelId() !== null}>
        <View class="flex-1">
          <View testID="conversation-header" class={paneHeaderClass}>
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-sm font-semibold text-foreground line-clamp-1">
                {channel() ? session.channelTitle(channel()!) : ""}
              </Text>
              <If when={channel() && session.channelDescription(channel()!) !== ""}>
                <Text class="text-xs text-muted-foreground line-clamp-1">
                  {channel() ? session.channelDescription(channel()!) : ""}
                </Text>
              </If>
            </View>
            <If when={channel() !== undefined && channel()!.archive_at === null}>
              <UiButton
                testID="channel-call"
                variant="secondary"
                size="sm"
                disabled={
                  !session.callMediaAvailable() ||
                  (session.callState().phase === "connecting" &&
                    session.callState().channelId === channelId())
                }
                onPress={() => {
                  const id = channelId();
                  const state = session.callState();
                  if (!id) return;
                  if (
                    state.channelId === id &&
                    state.phase !== "idle" &&
                    state.phase !== "error"
                  ) {
                    void session.leaveCall();
                  } else {
                    void session.joinCall(id);
                  }
                }}
              >
                <Text class="text-xs font-medium text-secondary-foreground">
                  {session.callState().channelId === channelId() &&
                  session.callState().phase !== "idle" &&
                  session.callState().phase !== "error"
                    ? t("call.inCall")
                    : t("call.start")}
                </Text>
              </UiButton>
            </If>
            <If when={channel() !== undefined && !session.isChannelEncrypted(channel())}>
              <UiButton
                testID="channel-notes"
                variant="ghost"
                size="sm"
                onPress={() => notesOpen.set(true)}
                accessibilityLabel={t("notes.title")}
              >
                <Text class="text-xs font-medium text-muted-foreground">
                  {t("notes.short")}
                </Text>
              </UiButton>
            </If>
            <If when={channel() !== undefined && session.isMember(channelId()!)}>
              <UiButton
                variant="ghost"
                size="sm"
                onPress={() => notifyOpen.set(true)}
                testID="channel-notify"
                accessibilityLabel={t("notifications.channelSettings")}
              >
                <Text class="text-xs font-medium text-muted-foreground">
                  {notificationLevelShort(session.notificationLevel(channelId()!))}
                </Text>
              </UiButton>
              <UiButton
                variant="ghost"
                size="sm"
                onPress={() => void session.togglePin(channelId()!)}
              >
                <Text class="text-xs font-medium text-muted-foreground">
                  {session.pinnedChannels()[channelId()!] !== undefined
                    ? t("chat.unpin")
                    : t("chat.pin")}
                </Text>
              </UiButton>
            </If>
            <If when={channel() !== undefined && !session.isMember(channelId()!)}>
              <UiButton
                variant="primary"
                size="sm"
                onPress={() => void session.joinChannel(channelId()!)}
              >
                <Text class="text-xs font-semibold text-primary-foreground">
                  {t("chat.join")}
                </Text>
              </UiButton>
            </If>
          </View>
          <List
            testID="message-list"
            ref={(node) => {
              listRef = node;
            }}
            class="flex-1"
            each={session.messages()}
            keyExtractor={(message) => message.id}
            inverted
            contentClass="gap-0.5 py-2"
            onLoadMore={() => {
              if (session.messagesHasOlder() && !session.messagesLoadingOlder()) {
                void session.loadOlderMessages();
              }
            }}
            empty={<EmptyMessages session={session} />}
          >
            {(message) => (
              <MessageRow
                item={message}
                session={session}
                onEdit={(target) => editing.set(target)}
                mark={() => encryptionMarks()[message().id] ?? null}
                highlightNonce={() => {
                  const request = session.channelLinkRequest();
                  if (!request || request.channelId !== session.activeChannelId()) return null;
                  return linkedMessageId(request) === message().id ? request.nonce : null;
                }}
              />
            )}
          </List>
          <View testID="conversation-composer">
            <Composer
              session={session}
              editing={() => editing()}
              onFinishEdit={() => editing.set(null)}
              onOpenSettings={props.onOpenSettings}
            />
          </View>
        </View>
      </If>
      <ChannelNotificationSheet session={session} channelId={channelId} open={notifyOpen} />
      <ChannelNotesSheet session={session} channelId={channelId} open={notesOpen} />
    </View>
  );
}

export function ThreadEmpty() {
  return (
    <View class="items-center justify-center gap-2 px-6 py-10">
      <Text class="text-sm text-muted-foreground">{t("chat.threadEmpty")}</Text>
    </View>
  );
}

export function ThreadPane(props: { session: Session; onOpenSettings: () => void }) {
  const session = props.session;
  const orderedReplies = () => [...session.threadReplies()].reverse();
  const chronologicalThread = () => {
    const root = session.threadRoot();
    const replies = session.threadReplies().slice().reverse();
    return root ? [root, ...replies] : replies;
  };
  const threadMarks = () => {
    const root = session.threadRoot();
    const channel = root
      ? session.channels().find((item) => item.id === root.channel_id)
      : undefined;
    return encryptedBoundaryMarks(chronologicalThread(), session.isChannelEncrypted(channel));
  };
  const editing = linkedSignal<Message | null>(() => {
    session.threadRootId();
    return null;
  });
  let threadListRef: ListRef | null = null;
  let lastScrolledReply = "";
  effect(() => {
    const request = session.channelLinkRequest();
    if (!request || request.channelId !== session.activeChannelId()) return;
    const root = session.threadRoot();
    if (!root) return;
    const targetId = linkedMessageId(request);
    if (!targetId || targetId === root.id) return;
    const replies = orderedReplies();
    const index = replies.findIndex((message) => message.id === targetId);
    if (index < 0) return;
    const key = `${request.nonce}:${targetId}`;
    if (lastScrolledReply === key) return;
    lastScrolledReply = key;
    void Promise.resolve().then(() => {
      threadListRef?.scrollToIndex({ index, animated: true, viewPosition: 0.5 });
    });
  });
  return (
    <View class="flex-1 bg-background">
      <View class={`${paneHeaderClass} justify-between`}>
        <Text class="text-base font-semibold text-foreground">{t("chat.thread")}</Text>
        <UiButton
          variant="ghost"
          size="sm"
          onPress={() => session.closeThread()}
        >
          <Text class="text-xs font-medium text-muted-foreground">
            {t("common.close")}
          </Text>
        </UiButton>
      </View>
      <If when={session.threadRoot()}>
        {(root) => (
          <View class="border-b border-border bg-secondary/30">
            <MessageRow
              item={root}
              session={session}
              inThread
              onEdit={(target) => editing.set(target)}
              mark={() => {
                const current = session.threadRoot();
                return current ? threadMarks()[current.id] ?? null : null;
              }}
              highlightNonce={() => {
                const request = session.channelLinkRequest();
                if (!request || request.channelId !== session.activeChannelId()) return null;
                return linkedMessageId(request) === root().id ? request.nonce : null;
              }}
            />
          </View>
        )}
      </If>
      <List
        testID="thread-list"
        ref={(node) => {
          threadListRef = node;
        }}
        class="flex-1"
        each={orderedReplies()}
        keyExtractor={(message) => message.id}
        alignment="top"
        contentClass="py-2"
        empty={<ThreadEmpty />}
      >
        {(message) => (
          <MessageRow
            item={message}
            session={session}
            inThread
            onEdit={(target) => editing.set(target)}
            mark={() => threadMarks()[message().id] ?? null}
            highlightNonce={() => {
              const request = session.channelLinkRequest();
              if (!request || request.channelId !== session.activeChannelId()) return null;
              return linkedMessageId(request) === message().id ? request.nonce : null;
            }}
          />
        )}
      </List>
      <View testID="thread-composer">
        <Composer
          session={session}
          parentId={() => session.threadRootId()}
          editing={() => editing()}
          onFinishEdit={() => editing.set(null)}
          onOpenSettings={props.onOpenSettings}
        />
      </View>
    </View>
  );
}
