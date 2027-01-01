import { effect, linkedSignal, Text, View, List, Image, openUrl } from "nsh";
import { Avatar } from "nsh/base";
import { paneHeaderClass, UiButton } from "../ui/controls";
import { t } from "nsh/i18n";
import { type Session } from "../src/session";
import { formatTimestamp, type ApubNotification, type NotificationItem } from "../src/types";
import { ApubEmojiText } from "../home/HomeParts";
import { MfmContent, emojiImageSize } from "../mfm/MfmContent";
import { apubNotificationActorName, apubNotificationActorTarget, apubNotificationAvatar, apubNotificationKindText, notificationExcerpt, notificationFeed, notificationText, unreadNotificationsTotal } from "./notificationLogic";

export function NotificationRow(props: {
  item: () => NotificationItem;
  session: Session;
  mirrorUnread?: () => boolean;
  onOpen: (item: NotificationItem) => void;
}) {
  const session = props.session;
  const unread = () => !props.item().is_read || (props.mirrorUnread?.() ?? false);
  return (
    <View
      testID={`notification-${props.item().id}`}
      onPress={() => props.onOpen(props.item())}
      role="button"
      class={
        unread()
          ? "flex-row gap-3 bg-primary/5 px-4 py-3 active:bg-accent"
          : "flex-row gap-3 px-4 py-3 active:bg-accent"
      }
    >
      <View
        class={
          unread()
            ? "mt-1.5 size-2 rounded-full bg-primary"
            : "mt-1.5 size-2 rounded-full bg-transparent"
        }
      />
      <View class="min-w-0 flex-1 gap-1">
        <Text class="text-sm font-medium text-foreground">
          {notificationText(props.item(), session)}
        </Text>
        <If when={notificationExcerpt(props.item()) !== ""}>
          <Text class="text-sm text-muted-foreground line-clamp-2">
            {notificationExcerpt(props.item())}
          </Text>
        </If>
        <Text class="text-xs text-muted-foreground">
          {formatTimestamp(props.item().created_at)}
        </Text>
      </View>
    </View>
  );
}

export function ApubNotificationBadge(props: {
  item: () => ApubNotification;
  session: Session;
}) {
  const failed = linkedSignal(() => {
    props.item().id;
    props.item().reaction;
    return false;
  });
  const reaction = () => props.item().reaction ?? "";
  const emoji = () => props.item().emoji;
  const source = () => {
    const current = emoji();
    if (!current?.url) return null;
    return {
      src: props.session.resolveUrl(current.url),
      width: current.width ?? 0,
      height: current.height ?? 0,
    };
  };
  const image = () => (failed() ? null : source());
  const size = () => (image() ? emojiImageSize(image()!, 18) : { width: 0, height: 0 });
  return (
    <View class="flex-row items-center gap-1 self-start rounded-full border border-border bg-secondary px-2 py-0.5">
      <If when={image() !== null}>
        <Image
          src={image()!.src}
          onError={() => failed.set(true)}
          accessibilityLabel={reaction() || "reaction"}
          style={{ width: size().width, height: size().height }}
        />
      </If>
      <If when={reaction() !== "" && image() === null}>
        <Text class="text-sm text-foreground">{reaction()}</Text>
      </If>
    </View>
  );
}

export function ApubNotificationRow(props: {
  item: () => ApubNotification;
  session: Session;
  onOpenPost: (item: ApubNotification) => void;
  onOpenActor: (actorId: string) => void;
  onRead: (ids: string[]) => void;
}) {
  const session = props.session;
  const item = props.item;
  const acting = linkedSignal(() => {
    item().id;
    return false;
  });
  const failed = linkedSignal(() => {
    item().id;
    return false;
  });
  const actorName = () => apubNotificationActorName(item());
  const actorTarget = () => apubNotificationActorTarget(item().actor_id);
  const kindText = () => apubNotificationKindText(item());
  const hasPost = () =>
    Boolean((item().post_id ?? item().target_post_id ?? "").trim());
  const unread = () => !item().is_read;
  const respond = async (accept: boolean) => {
    if (acting()) return;
    acting.set(true);
    failed.set(false);
    const result = await session.respondApubFollowRequest(
      item().actor_id,
      item().activity_id,
      accept,
    );
    acting.set(false);
    if (!result.ok) failed.set(true);
  };
  const openActor = () => {
    props.onRead([item().id]);
    props.onOpenActor(actorTarget());
  };
  const openPost = () => {
    props.onRead([item().id]);
    props.onOpenPost(item());
  };
  return (
    <View
      testID={`apub-notification-${item().id}`}
      class={
        unread()
          ? "flex-row gap-3 bg-primary/5 px-4 py-3"
          : "flex-row gap-3 px-4 py-3"
      }
    >
      <View
        class={
          unread()
            ? "mt-1.5 size-2 rounded-full bg-primary"
            : "mt-1.5 size-2 rounded-full bg-transparent"
        }
      />
      <View
        testID={`apub-notification-actor-${item().id}`}
        onPress={openActor}
        role="button"
        accessibilityLabel={t("apub.openAuthorProfile", { author: actorName() })}
        class="rounded-full active:opacity-70"
      >
        <Avatar
          class="size-9 rounded-full"
          name={actorName()}
          src={apubNotificationAvatar(item(), session)}
          fallbackClass="items-center justify-center rounded-full bg-secondary text-xs font-semibold text-secondary-foreground"
        />
      </View>
      <View class="min-w-0 flex-1 gap-1">
        <View class="flex-row flex-wrap items-center gap-1.5">
          <View
            onPress={openActor}
            role="button"
            accessibilityLabel={actorName()}
            class="active:opacity-70"
          >
            <ApubEmojiText
              text={actorName}
              session={session}
              emojis={() => item().actor_emojis}
              class="text-sm font-semibold text-foreground"
            />
          </View>
          <Text class="text-sm text-muted-foreground">{kindText()}</Text>
        </View>
        <If when={item().kind === "like" && (item().reaction ?? "") !== ""}>
          <ApubNotificationBadge item={item} session={session} />
        </If>
        <If when={(item().content ?? "").trim() !== ""}>
          <MfmContent
            content={() => item().content ?? ""}
            session={session}
            emojis={() => item().content_emojis}
          />
        </If>
        <If when={hasPost()}>
          <UiButton
            variant="secondary"
            size="sm"
            class="self-start"
            testID={`apub-notification-open-${item().id}`}
            onPress={openPost}
          >
            <Text class="text-xs font-medium text-secondary-foreground">
              {t("notifications.apub.openPost")}
            </Text>
          </UiButton>
        </If>
        <If when={item().kind === "follow_request" && item().pending}>
          <View class="flex-row flex-wrap gap-2">
            <UiButton
              variant="primary"
              size="sm"
              testID={`apub-notification-approve-${item().id}`}
              disabled={acting()}
              onPress={() => void respond(true)}
            >
              <Text class="text-xs font-medium text-primary-foreground">
                {acting() ? "…" : t("notifications.apub.approve")}
              </Text>
            </UiButton>
            <UiButton
              variant="secondary"
              size="sm"
              testID={`apub-notification-reject-${item().id}`}
              disabled={acting()}
              onPress={() => void respond(false)}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {t("notifications.apub.reject")}
              </Text>
            </UiButton>
          </View>
          <If when={failed()}>
            <Text
              testID={`apub-notification-error-${item().id}`}
              class="text-xs text-destructive"
            >
              {t("notifications.apub.respondError")}
            </Text>
          </If>
        </If>
        <Text class="text-xs text-muted-foreground">
          {formatTimestamp(item().created_at)}
        </Text>
      </View>
    </View>
  );
}

export function NotificationsPane(props: {
  session: Session;
  close: () => void;
  onOpenPost?: (postId: string) => void;
  onOpenActor?: (actorId: string) => void;
}) {
  const session = props.session;
  effect(() => {
    void Promise.resolve().then(() => session.refreshApubNotifications());
  });
  const feed = () => notificationFeed(session);
  const markAll = async () => {
    const channelIds = session
      .notifications()
      .filter((item) => !item.is_read)
      .map((item) => item.id);
    await Promise.all([
      session.markNotificationsRead(channelIds),
      session.markApubNotificationsRead(),
    ]);
  };
  const openApubPost = (item: ApubNotification) => {
    const id = (item.post_id ?? item.target_post_id ?? "").trim();
    if (!id) return;
    if (id.startsWith("https://")) {
      void openUrl(id).catch((failure) => {
        session.notice.set(
          failure instanceof Error ? failure.message : String(failure),
        );
      });
      return;
    }
    props.onOpenPost?.(id);
  };
  return (
    <View class="flex-1 bg-background">
      <View class={`${paneHeaderClass} justify-between`}>
        <Text class="text-base font-semibold text-foreground">
          {t("notifications.title")}
        </Text>
        <UiButton
          variant="ghost"
          size="sm"
          onPress={() => void markAll()}
          disabled={unreadNotificationsTotal(session) === 0}
        >
          <Text class="text-xs font-medium text-primary">
            {t("notifications.markAllRead")}
          </Text>
        </UiButton>
      </View>
      <If when={session.apubNotificationsError() !== null}>
        <View class="mx-4 mt-2 flex-row flex-wrap items-center gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2">
          <Text class="min-w-0 flex-1 text-xs text-destructive">
            {session.apubNotificationsError() ?? ""}
          </Text>
          <UiButton
            variant="secondary"
            size="sm"
            testID="apub-notifications-retry"
            onPress={() => void session.refreshApubNotifications()}
          >
            <Text class="text-xs font-medium text-secondary-foreground">
              {t("common.retry")}
            </Text>
          </UiButton>
        </View>
      </If>
      <List
        testID="notification-list"
        class="flex-1"
        each={feed().entries}
        keyExtractor={(entry) => entry.key}
        alignment="top"
        contentClass="py-1"
        empty={
          <View class="items-center justify-center gap-2 px-6 py-12">
            <If when={session.apubNotificationsLoading()}>
              <Text class="text-sm text-muted-foreground">
                {t("notifications.apub.loading")}
              </Text>
            </If>
            <If when={!session.apubNotificationsLoading()}>
              <Text class="text-sm text-muted-foreground">{t("notifications.empty")}</Text>
            </If>
          </View>
        }
      >
        {(entry) => (
          <View>
            <If when={entry().channel !== null}>
              <NotificationRow
                item={() => entry().channel!}
                session={session}
                mirrorUnread={() =>
                  entry().mirrors.some((mirror) => !mirror.is_read)
                }
                onOpen={(target) => {
                  const mirrors = entry().mirrors;
                  void session.markNotificationsRead([target.id]);
                  const unreadMirrorIds = mirrors
                    .filter((mirror) => !mirror.is_read)
                    .map((mirror) => mirror.id);
                  if (unreadMirrorIds.length > 0) {
                    void session.markApubNotificationsRead(unreadMirrorIds);
                  }
                  session.selectChannel(target.channel_id);
                  props.close();
                }}
              />
            </If>
            <If when={entry().apub !== null}>
              <ApubNotificationRow
                item={() => entry().apub!}
                session={session}
                onOpenPost={openApubPost}
                onOpenActor={(actorId) => props.onOpenActor?.(actorId)}
                onRead={(ids) => void session.markApubNotificationsRead(ids)}
              />
            </If>
          </View>
        )}
      </List>
      <If when={session.apubNotificationsNextCursor() !== null}>
        <View class="border-t border-border p-3">
          <UiButton
            variant="secondary"
            size="md"
            testID="apub-notifications-more"
            onPress={() => void session.loadMoreApubNotifications()}
            disabled={session.apubNotificationsLoadingMore()}
          >
            <Text class="text-sm font-medium text-secondary-foreground">
              {session.apubNotificationsLoadingMore()
                ? t("notifications.apub.loadingMore")
                : t("notifications.apub.loadOlder")}
            </Text>
          </UiButton>
        </View>
      </If>
    </View>
  );
}
