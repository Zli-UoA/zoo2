import { effect, host, linkedSignal, resource, signal, Text, View, List, Image, openUrl } from "nsh";
import { Avatar, Button } from "nsh/base";
import { TextField, UiButton } from "../ui/controls";
import { showConfirm } from "../ui/confirm";
import { ReactionPickerSheet } from "../emojis/EmojiPickerSheet";
import { blurhashDataUrl } from "../src/blurhash";
import { t } from "nsh/i18n";
import { type Session } from "../src/session";
import { reactionKey } from "../src/kitchen";
import { homeEntryId } from "../src/homeTimeline";
import { displayNameOf, formatTimestamp, parseTimestamp, type ApubAccount, type ApubFollow, type ApubSearchUser, type DisplayEmoji, type HomeMedia, type HomePost } from "../src/types";
import type { HomeTimeline } from "../app/prelude";
import { attachmentImageHeight } from "../attachments/AttachmentViews";
import { LinkPreviews } from "../links/Links";
import { ReactionEmojiView } from "../messages/Reactions";
import { MfmContent, emojiImageSize, splitEmojiText } from "../mfm/MfmContent";

export function homeVisibilityLabel(post: HomePost): string {
  if (post.visibility === "public") return t("home.publicBadge");
  if (post.visibility === "unlisted") return t("home.unlistedBadge");
  if (post.visibility === "followers") return t("home.followersBadge");
  if (post.visibility === "local") return t("home.localBadge");
  return post.apub ? t("home.publicBadge") : t("home.localBadge");
}

export function homePostName(post: HomePost, session: Session): string {
  if (post.display_name.trim()) return post.display_name.trim();
  if (post.user_name.trim()) return post.user_name.trim();
  const user = session.users()[post.user_id];
  return user ? displayNameOf(user) : post.user_id.slice(0, 8);
}

export function homePostAvatar(post: HomePost, session: Session): string | null {
  return post.avatar_url ?? session.users()[post.user_id]?.avatar_url ?? null;
}

export function homePostBody(post: HomePost): string {
  const quote = post.quote;
  const content = post.content;
  if (!quote) return content;
  const reSuffix = `\n\nRE: <${quote.uri}>`;
  if (content.endsWith(reSuffix)) return content.slice(0, -reSuffix.length);
  if (content === `<${quote.uri}>`) return "";
  const suffix = `\n\n<${quote.uri}>`;
  if (content.endsWith(suffix)) return content.slice(0, -suffix.length);
  return content;
}

export function HomeImageCard(props: {
  media: () => HomeMedia;
  index: () => number;
  postId: string;
  session: Session;
}) {
  const session = props.session;
  const failed = signal(false);
  const revealed = linkedSignal(() => {
    props.media().url;
    return false;
  });
  const sensitive = () => props.media().is_sensitive;
  const covered = () => sensitive() && !revealed();
  const blurhash = () => blurhashDataUrl(props.media().blurhash);
  const url = () => {
    const raw = props.media().url;
    const resolved = session.resolveUrl(raw);
    if (raw.startsWith("/api/home/images/")) {
      return `${resolved}${resolved.includes("?") ? "&" : "?"}thumbnail=true`;
    }
    return resolved;
  };
  const height = () =>
    attachmentImageHeight({
      width: props.media().width,
      height: props.media().height,
    });
  const label = () =>
    props.media().description || props.media().name || t("chat.attachment");
  return (
    <View
      testID={`home-image-${props.postId}-${props.index()}`}
      class="gap-1"
    >
      <If when={covered()}>
        <View
          testID={`home-sensitive-cover-${props.postId}-${props.index()}`}
          onPress={() => revealed.set(true)}
          role="button"
          accessibilityLabel={t("chat.sensitiveImage")}
          class={
            blurhash() !== null
              ? "relative items-center justify-center overflow-hidden rounded-xl border border-border active:opacity-80"
              : "items-center justify-center gap-1 overflow-hidden rounded-xl border border-border bg-secondary active:opacity-80"
          }
          style={{ width: 260, height: height(), position: "relative" }}
        >
          <If when={blurhash() !== null}>
            <Image
              testID={`home-blurhash-${props.postId}-${props.index()}`}
              src={blurhash() ?? undefined}
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                right: 0,
                bottom: 0,
                width: "100%",
                height: "100%",
                objectFit: "fill",
                pointerEvents: "none",
              }}
            />
            <View class="items-center justify-center gap-0.5 rounded-lg bg-background/85 px-3 py-1.5">
              <Text class="text-sm font-medium text-foreground">
                {t("chat.sensitiveImage")}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {t("chat.showSensitive")}
              </Text>
            </View>
          </If>
          <If when={blurhash() === null}>
            <Text class="text-sm font-medium text-secondary-foreground">
              {t("chat.sensitiveImage")}
            </Text>
            <Text class="text-xs text-muted-foreground">
              {t("chat.showSensitive")}
            </Text>
          </If>
        </View>
      </If>
      <If when={!covered()}>
        <If when={!failed()}>
          <View class="overflow-hidden rounded-xl border border-border" style={{ width: 260 }}>
            <Image
              testID={`home-image-view-${props.postId}-${props.index()}`}
              src={url()}
              placeholder={blurhash() ?? undefined}
              onError={() => failed.set(true)}
              accessibilityLabel={label()}
              style={{ width: 260, height: height() }}
            />
          </View>
        </If>
        <If when={failed()}>
          <View
            class="items-center justify-center rounded-xl border border-border bg-secondary"
            style={{ width: 260, height: 96 }}
          >
            <Text class="text-xs text-muted-foreground">
              {t("chat.attachmentImageFailed")}
            </Text>
          </View>
        </If>
        <If when={sensitive()}>
          <UiButton
            variant="ghost"
            size="sm"
            class="self-start"
            testID={`home-sensitive-hide-${props.postId}-${props.index()}`}
            onPress={() => revealed.set(false)}
          >
            <Text class="text-xs font-medium text-muted-foreground">
              {t("chat.hideSensitive")}
            </Text>
          </UiButton>
        </If>
      </If>
      <If when={props.media().description.trim() !== ""}>
        <Text class="text-xs text-muted-foreground">
          {props.media().description}
        </Text>
      </If>
    </View>
  );
}

export function HomePostRow(props: {
  item: () => HomePost;
  session: Session;
  inThread?: boolean;
  onDelete: (id: string) => void;
  onReply: (post: HomePost) => void;
  onQuote: (post: HomePost) => void;
  onOpenPost: (post: HomePost) => void;
  onOpenProfile: (actorId: string) => void;
  onChanged: () => void;
}) {
  const session = props.session;
  const pending = signal(false);
  const editing = signal(false);
  const editText = signal("");
  const editBusy = signal(false);
  const editError = signal<string | null>(null);
  const reactionOpen = linkedSignal(() => {
    props.item().id;
    return false;
  });
  const reactionTab = linkedSignal<"emoji" | "kitchen">(() => {
    props.item().id;
    return "emoji";
  });
  const name = () => homePostName(props.item(), session);
  const quotePost = () => props.item().quote?.post ?? null;
  const isMine = () => {
    const currentMe = session.me();
    return currentMe !== null && props.item().user_id === currentMe.id;
  };
  const canQuote = () =>
    props.item().apub &&
    (props.item().visibility === "public" || props.item().visibility === "unlisted");
  const openExternal = (uri: string) => {
    if (!uri) return;
    void openUrl(uri).catch((error) => {
      session.notice.set(error instanceof Error ? error.message : String(error));
    });
  };
  const openQuotePost = () => {
    const quoted = quotePost();
    if (!quoted) return;
    if (quoted.remote) openExternal(props.item().quote?.uri ?? "");
    else props.onOpenPost(quoted);
  };
  const beginEdit = () => {
    editText.set(props.item().content);
    editError.set(null);
    editing.set(true);
  };
  const cancelEdit = () => {
    if (editBusy()) return;
    editing.set(false);
    editError.set(null);
  };
  const saveEdit = async () => {
    if (editBusy()) return;
    const text = editText().trim();
    if (!text) return;
    editBusy.set(true);
    editError.set(null);
    const result = await session.editHomePost(props.item().id, text);
    editBusy.set(false);
    if (result.ok) {
      editing.set(false);
      props.onChanged();
    } else {
      editError.set(result.error ?? t("home.editError"));
    }
  };
  const confirmDelete = async () => {
    const id = props.item().id;
    const result = await showConfirm({
      title: t("home.deleteConfirmTitle"),
      description: t("home.deleteConfirmDescription"),
      actions: [
        { id: "delete", label: t("home.delete"), role: "destructive" },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (result.action === "delete") props.onDelete(id);
  };
  const react = async (
    reaction: string,
    remove: boolean,
    emojiId?: string | null,
  ) => {
    if (pending()) return;
    pending.set(true);
    const result = await session.setHomeReaction(
      props.item().id,
      reaction,
      remove,
      emojiId,
    );
    pending.set(false);
    if (result.ok) props.onChanged();
  };
  const toggleLike = async () => {
    const reaction = "❤️";
    const remove =
      reactionKey(props.item().my_reaction ?? "") === reactionKey(reaction) ||
      (props.item().liked && props.item().my_reaction === null);
    await react(reaction, remove, null);
  };
  const chooseReaction = (reaction: string, emojiId?: string | null) => {
    const mine = props.item().my_reaction;
    const remove =
      (mine !== null && reactionKey(mine) === reactionKey(reaction)) ||
      (reactionKey(reaction) === "❤️" &&
        props.item().liked &&
        mine === null);
    void react(reaction, remove, emojiId ?? null);
    reactionOpen.set(false);
  };
  const toggleRepost = async () => {
    if (pending()) return;
    pending.set(true);
    const result = await session.toggleHomeRepost(
      props.item().id,
      props.item().reposted,
    );
    pending.set(false);
    if (result.ok) props.onChanged();
  };
  const actionText = (label: string, count: number) =>
    count > 0 ? `${label} · ${count}` : label;
  return (
    <View
      testID={`home-post-${props.item().id}`}
      class="gap-2 border-b border-border px-4 py-3"
    >
      <View class="flex-row items-start gap-3">
        <View
          testID={`home-author-avatar-${props.item().id}`}
          onPress={() => props.onOpenProfile(props.item().user_id)}
          role="button"
          accessibilityLabel={t("apub.openAuthorProfile", { author: name() })}
          class="rounded-full active:opacity-70"
        >
          <Avatar
            class="size-9 rounded-full"
            name={name()}
            src={homePostAvatar(props.item(), session)}
            fallbackClass="items-center justify-center rounded-full bg-secondary text-xs font-semibold text-secondary-foreground"
          />
        </View>
        <View class="min-w-0 flex-1 gap-1">
          <View class="flex-row flex-wrap items-baseline gap-2">
            <Text
              testID={`home-author-name-${props.item().id}`}
              onPress={() => props.onOpenProfile(props.item().user_id)}
              class="text-sm font-semibold text-foreground"
            >
              {name()}
            </Text>
            <Text class="text-xs text-muted-foreground">@{props.item().user_name}</Text>
            <Text class="text-xs text-muted-foreground">
              {formatTimestamp(props.item().created_at)}
            </Text>
            <If when={props.item().visibility !== null || props.item().apub || props.item().remote}>
              <Text class="text-xs font-medium text-primary">
                {homeVisibilityLabel(props.item())}
              </Text>
            </If>
            <If when={props.item().channel_name !== null && props.item().channel_name !== ""}>
              <Text class="text-xs text-muted-foreground">
                #{props.item().channel_name ?? ""}
              </Text>
            </If>
          </View>
          <If when={!props.inThread && props.item().parent !== null}>
            <View class="gap-0.5 border-l-2 border-border pl-2">
              <Text class="text-xs text-muted-foreground">
                {t("home.replyTo", {
                  name: props.item().parent
                    ? homePostName(props.item().parent!, session)
                    : "",
                })}
              </Text>
              <Text class="text-xs text-muted-foreground line-clamp-2">
                {props.item().parent?.content ?? ""}
              </Text>
            </View>
          </If>
          <If when={editing()}>
            <View testID={`home-edit-form-${props.item().id}`} class="gap-1.5">
              <TextField
                testID={`home-edit-input-${props.item().id}`}
                value={editText()}
                multiline
                maxLength={1000}
                onChange={(event) => editText.set(event.value)}
                style={{ minHeight: 60, maxHeight: 160 }}
              />
              <If when={editError() !== null}>
                <Text class="text-xs text-destructive">{editError() ?? ""}</Text>
              </If>
              <View class="flex-row flex-wrap gap-2">
                <UiButton
                  variant="primary"
                  size="sm"
                  testID={`home-edit-save-${props.item().id}`}
                  disabled={editBusy() || editText().trim() === ""}
                  onPress={() => void saveEdit()}
                >
                  <Text class="text-xs font-medium text-primary-foreground">
                    {editBusy() ? t("home.editSaving") : t("home.editSave")}
                  </Text>
                </UiButton>
                <UiButton
                  variant="ghost"
                  size="sm"
                  testID={`home-edit-cancel-${props.item().id}`}
                  disabled={editBusy()}
                  onPress={cancelEdit}
                >
                  <Text class="text-xs font-medium text-muted-foreground">
                    {t("common.cancel")}
                  </Text>
                </UiButton>
              </View>
            </View>
          </If>
          <If when={!editing() && homePostBody(props.item()).trim() !== ""}>
            <MfmContent
              content={() => homePostBody(props.item())}
              session={session}
              emojis={() => props.item().emojis}
            />
            <LinkPreviews
              content={() => homePostBody(props.item())}
              excludeUrl={() => props.item().quote?.uri ?? null}
              limit={1}
              session={session}
            />
          </If>
          <If when={props.item().quote !== null}>
            <View
              testID={`home-quote-card-${props.item().id}`}
              class="gap-1.5 rounded-xl border border-border bg-card p-3"
            >
              <If when={quotePost() !== null}>
                <View
                  testID={`home-quote-author-${props.item().id}`}
                  onPress={() => props.onOpenProfile(quotePost()!.user_id)}
                  role="button"
                  accessibilityLabel={t("apub.openAuthorProfile", {
                    author: homePostName(quotePost()!, session),
                  })}
                  class="flex-row items-center gap-2 rounded-xl active:opacity-70"
                >
                  <Avatar
                    class="size-7 rounded-full"
                    name={homePostName(quotePost()!, session)}
                    src={homePostAvatar(quotePost()!, session)}
                    fallbackClass="items-center justify-center rounded-full bg-secondary text-xs font-semibold text-secondary-foreground"
                  />
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="text-sm font-semibold text-foreground line-clamp-1">
                      {homePostName(quotePost()!, session)}
                    </Text>
                    <Text class="text-xs text-muted-foreground">
                      @{quotePost()!.user_name}
                    </Text>
                  </View>
                </View>
                <If when={homePostBody(quotePost()!).trim() !== ""}>
                  <MfmContent
                    content={() => homePostBody(quotePost()!)}
                    session={session}
                    emojis={() => quotePost()!.emojis}
                  />
                </If>
                <If when={quotePost()!.media.length > 0}>
                  <View class="flex-row flex-wrap gap-2">
                    <Each
                      of={quotePost()!.media.map((media, index) => ({ media, index }))}
                      key={(entry) => `${entry.media.url}:${entry.index}`}
                    >
                      {(entry) => (
                        <HomeImageCard
                          media={() => entry().media}
                          index={() => entry().index}
                          postId={`quote-${props.item().id}`}
                          session={session}
                        />
                      )}
                    </Each>
                  </View>
                </If>
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-xs text-muted-foreground">
                    {formatTimestamp(quotePost()!.created_at)}
                  </Text>
                  <UiButton
                    variant="ghost"
                    size="sm"
                    testID={`home-quote-open-${props.item().id}`}
                    onPress={openQuotePost}
                  >
                    <Text class="text-xs font-medium text-primary">
                      {t("home.open")}
                    </Text>
                  </UiButton>
                </View>
              </If>
              <If when={quotePost() === null}>
                <Text class="text-xs text-muted-foreground">
                  {t("home.quoteUnavailable")}
                </Text>
                <If when={!(props.item().quote?.local ?? false)}>
                  <UiButton
                    variant="ghost"
                    size="sm"
                    class="self-start"
                    testID={`home-quote-external-${props.item().id}`}
                    onPress={() => openExternal(props.item().quote?.uri ?? "")}
                  >
                    <Text class="text-xs font-medium text-primary">
                      {t("home.openQuotedPost")}
                    </Text>
                  </UiButton>
                </If>
              </If>
            </View>
          </If>
          <If when={props.item().media.length > 0}>
            <View
              testID={`home-images-${props.item().id}`}
              class="flex-row flex-wrap gap-2 pt-1"
            >
              <Each
                of={props.item().media.map((media, index) => ({ media, index }))}
                key={(entry) => `${entry.media.url}:${entry.index}`}
              >
                {(entry) => (
                  <HomeImageCard
                    media={() => entry().media}
                    index={() => entry().index}
                    postId={props.item().id}
                    session={session}
                  />
                )}
              </Each>
            </View>
          </If>
          <If when={props.item().reactions.length > 0}>
            <View class="flex-row flex-wrap gap-1 pt-1">
              <Each
                of={props.item().reactions}
                key={(reaction) => reaction.reaction}
              >
                {(reaction) => (
                  <Button
                    onPress={() =>
                      void react(
                        reaction().reaction,
                        reaction().selected,
                        reaction().emoji?.image_id ?? null,
                      )
                    }
                    disabled={pending()}
                    selected={reaction().selected}
                    accessibilityLabel={`${reaction().reaction} ${reaction().count}`}
                    class={
                      reaction().selected
                        ? "flex-row items-center gap-1 rounded-full border border-primary/40 bg-primary/10 px-2 py-0.5 active:opacity-70 disabled:opacity-50"
                        : "flex-row items-center gap-1 rounded-full border border-border bg-secondary px-2 py-0.5 active:opacity-70 disabled:opacity-50"
                    }
                  >
                    <ReactionEmojiView emoji={reaction().reaction} session={session} />
                    <Text class="text-xs font-medium text-foreground">
                      {reaction().count}
                    </Text>
                  </Button>
                )}
              </Each>
            </View>
          </If>
          <View class="flex-row flex-wrap items-center gap-1 pt-1">
            <If when={!props.inThread}>
              <UiButton
                variant="ghost"
                size="sm"
                testID={`home-open-${props.item().id}`}
                onPress={() => props.onOpenPost(props.item())}
              >
                <Text class="text-xs font-medium text-muted-foreground">
                  {t("home.open")}
                </Text>
              </UiButton>
            </If>
            <UiButton
              variant="ghost"
              size="sm"
              testID={`home-reply-${props.item().id}`}
              onPress={() => props.onReply(props.item())}
              accessibilityLabel={t("home.reply")}
            >
              <Text class="text-xs font-medium text-primary">
                {actionText(t("home.reply"), props.item().replies)}
              </Text>
            </UiButton>
            <UiButton
              variant="ghost"
              size="sm"
              testID={`home-repost-${props.item().id}`}
              onPress={() => void toggleRepost()}
              disabled={
                pending() || props.item().visibility === "followers"
              }
              selected={props.item().reposted}
              accessibilityLabel={
                props.item().reposted ? t("home.undoRepost") : t("home.repost")
              }
            >
              <Text
                class={
                  props.item().reposted
                    ? "text-xs font-medium text-primary"
                    : "text-xs font-medium text-muted-foreground"
                }
              >
                {actionText(
                  props.item().reposted ? t("home.undoRepost") : t("home.repost"),
                  props.item().reposts,
                )}
              </Text>
            </UiButton>
            <If when={canQuote() && !editing()}>
              <UiButton
                variant="ghost"
                size="sm"
                testID={`home-quote-${props.item().id}`}
                onPress={() => props.onQuote(props.item())}
                disabled={pending()}
              >
                <Text class="text-xs font-medium text-muted-foreground">
                  {t("home.quote")}
                </Text>
              </UiButton>
            </If>
            <UiButton
              variant="ghost"
              size="sm"
              testID={`home-like-${props.item().id}`}
              onPress={() => void toggleLike()}
              disabled={pending()}
              selected={props.item().liked}
              accessibilityLabel={props.item().liked ? t("home.liked") : t("home.like")}
            >
              <Text
                class={
                  props.item().liked
                    ? "text-xs font-medium text-primary"
                    : "text-xs font-medium text-muted-foreground"
                }
              >
                {actionText(
                  props.item().liked ? t("home.liked") : t("home.like"),
                  props.item().likes,
                )}
              </Text>
            </UiButton>
            <UiButton
              variant="ghost"
              size="sm"
              testID={`home-react-${props.item().id}`}
              onPress={() => {
                reactionTab.set("emoji");
                reactionOpen.set(true);
              }}
              accessibilityLabel={t("home.react")}
            >
              <Text class="text-xs font-medium text-muted-foreground">
                {t("home.react")}
              </Text>
            </UiButton>
            <If when={isMine() && !editing()}>
              <UiButton
                variant="ghost"
                size="sm"
                testID={`home-edit-${props.item().id}`}
                onPress={beginEdit}
              >
                <Text class="text-xs font-medium text-primary">{t("home.edit")}</Text>
              </UiButton>
              <UiButton
                variant="ghost"
                size="sm"
                onPress={() => void confirmDelete()}
              >
                <Text class="text-xs font-medium text-destructive">{t("home.delete")}</Text>
              </UiButton>
            </If>
          </View>
        </View>
      </View>
      <ReactionPickerSheet
        session={session}
        open={reactionOpen}
        tab={reactionTab}
        title={t("home.react")}
        testIDPrefix={`home-react-${props.item().id}`}
        onPick={(value) => chooseReaction(value, null)}
      />
    </View>
  );
}

export function ApubInlineEmoji(props: {
  name: string;
  session: Session;
  emojis?: () => Record<string, DisplayEmoji> | undefined;
}) {
  const failed = signal(false);
  const source = () => {
    const map = props.emojis?.();
    const embedded = map?.[props.name] ?? map?.[`:${props.name}:`];
    if (!embedded?.url) return null;
    return {
      src: props.session.resolveUrl(embedded.url),
      width: embedded.width ?? 0,
      height: embedded.height ?? 0,
    };
  };
  const image = () => (failed() ? null : source());
  const size = () => (image() ? emojiImageSize(image()!, 18) : { width: 0, height: 0 });
  return (
    <Text>
      <If when={image() !== null}>
        <Image
          testID={`apub-emoji-image-${props.name}`}
          src={image()!.src}
          onError={() => failed.set(true)}
          accessibilityLabel={`:${props.name}:`}
          copyText={`:${props.name}:`}
          style={{ width: size().width, height: size().height, verticalAlign: "middle" }}
        />
      </If>
      <If when={image() === null}>
        <Text>{`:${props.name}:`}</Text>
      </If>
    </Text>
  );
}

export function ApubEmojiText(props: {
  text: () => string;
  session: Session;
  emojis?: () => Record<string, DisplayEmoji> | undefined;
  class?: string;
  testID?: string;
}) {
  return (
    <Text testID={props.testID} class={props.class}>
      <Each of={splitEmojiText(props.text())} key="index">
        {(segment) => (
          <Text>
            <If when={segment().kind === "emoji"}>
              <ApubInlineEmoji
                name={segment().name}
                session={props.session}
                emojis={props.emojis}
              />
            </If>
            <If when={segment().kind === "text"}>
              <Text>{segment().text}</Text>
            </If>
          </Text>
        )}
      </Each>
    </Text>
  );
}

export function apubHost(actorId: string): string {
  try {
    const url = new URL(actorId);
    return url.protocol === "https:" ? url.host : "";
  } catch {
    return "";
  }
}

export function apubHandle(userName: string, actorId: string, remote: boolean): string {
  if (!remote) return `@${userName}`;
  const host = apubHost(actorId);
  if (host && userName.endsWith(`@${host}`)) return `@${userName}`;
  return host ? `@${userName}@${host}` : `@${userName}`;
}

export function apubAvatarUrl(
  avatar: { image_id: string } | null,
  avatarUrl: string | null,
  remote: boolean,
  userId: string,
  session: Session,
): string | null {
  if (remote && avatar && /^[a-f0-9]{64}$/.test(avatar.image_id)) {
    return session.resolveUrl(`/api/activitypub/emoji-images/${avatar.image_id}`);
  }
  if (avatarUrl) return session.resolveUrl(avatarUrl);
  if (!remote) {
    const user = session.users()[userId];
    if (user?.avatar_url) return session.resolveUrl(user.avatar_url);
  }
  return null;
}

export function apubJoinedDate(createdAt: string | null): string | null {
  if (!createdAt) return null;
  const date = parseTimestamp(createdAt);
  if (!date) return null;
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(date);
}

export function ApubSearchResult(props: {
  user: () => ApubSearchUser;
  index: () => number;
  session: Session;
  follow: () => ApubFollow | undefined;
  busyActor: () => string | null;
  canFollow: () => boolean;
  onOpen: (actorId: string) => void;
  onToggleFollow: (user: ApubSearchUser, follow: ApubFollow | undefined) => void;
}) {
  const session = props.session;
  const displayName = () =>
    props.user().display_name.trim() || props.user().user_name.trim();
  const joined = () => apubJoinedDate(props.user().created_at);
  const busy = () => props.busyActor() === props.user().id;
  const followLabel = () => (props.follow() ? t("apub.unfollow") : t("apub.follow"));
  const open = () => props.onOpen(props.user().id);
  return (
    <View
      testID={`apub-search-user-${props.index()}`}
      class="gap-2 rounded-xl border border-border bg-background p-3"
    >
      <View class="flex-row items-center gap-3">
        <View
          testID={`apub-search-open-${props.index()}`}
          onPress={open}
          role="button"
          accessibilityLabel={`${t("apub.openProfile")}: ${displayName()}`}
          class="min-w-0 flex-1 flex-row items-center gap-3 rounded-xl active:opacity-70"
        >
          <Avatar
            class="size-10 rounded-full"
            name={displayName()}
            src={apubAvatarUrl(
              props.user().avatar,
              props.user().avatar_url,
              props.user().remote,
              props.user().id,
              session,
            )}
            fallbackClass="items-center justify-center rounded-full bg-secondary text-xs font-semibold text-secondary-foreground"
          />
          <View class="min-w-0 flex-1 gap-0.5">
            <ApubEmojiText
              testID={`apub-search-name-${props.index()}`}
              text={displayName}
              session={session}
              emojis={() => props.user().emojis}
              class="text-sm font-semibold text-foreground"
            />
            <Text
              testID={`apub-search-handle-${props.index()}`}
              class="text-xs text-muted-foreground"
            >
              {apubHandle(props.user().user_name, props.user().id, props.user().remote)}
            </Text>
          </View>
        </View>
      </View>
      <If when={joined() !== null}>
        <Text class="text-xs text-muted-foreground">
          {t("apub.joinedAt", { date: joined() ?? "" })}
        </Text>
      </If>
      <If when={props.user().remote}>
        <View class="flex-row flex-wrap items-center gap-2">
          <UiButton
            variant="primary"
            size="sm"
            testID={`apub-search-follow-${props.index()}`}
            onPress={() => props.onToggleFollow(props.user(), props.follow())}
            disabled={busy() || !props.canFollow()}
            accessibilityLabel={followLabel()}
          >
            <Text class="text-xs font-medium text-primary-foreground">
              {busy() ? "…" : followLabel()}
            </Text>
          </UiButton>
          <If when={props.follow() !== undefined}>
            <Text
              testID={`apub-search-status-${props.index()}`}
              class="text-xs text-muted-foreground"
            >
              {props.follow()!.accepted ? t("apub.following") : t("apub.followPending")}
            </Text>
          </If>
        </View>
      </If>
    </View>
  );
}

export function HomeProfileView(props: {
  session: Session;
  actorId: () => string;
  refreshTick: () => number;
  federationEnabled: () => boolean;
  controlsLoaded: () => boolean;
  controlsLoading: () => boolean;
  controlsError: () => string | null;
  onRetryControls: () => void;
  onFollowChanged: () => void;
  onOpenSettings?: () => void;
  selfProfileVersion: () => number;
  onBack: () => void;
  onOpenPost: (post: HomePost) => void;
  onOpenProfile: (actorId: string) => void;
  onReply: (post: HomePost) => void;
  onQuote: (post: HomePost) => void;
  onChanged: () => void;
  onDelete: (id: string) => void;
}) {
  const session = props.session;
  const account = resource(() => props.actorId(), async (actor, info) => {
    const result = await session.fetchApubAccount(actor, info.signal);
    if (!result.ok || !result.account) {
      throw new Error(result.error ?? t("apub.profileUnavailable"));
    }
    return result.account;
  });
  const page = resource(() => props.actorId(), async (actor, info) => {
    const result = await session.fetchHomeTimeline("social", null, actor, info.signal);
    if (!result.ok || !result.posts) {
      throw new Error(result.error ?? t("apub.postsError"));
    }
    return result.posts;
  });
  const posts = linkedSignal<HomePost[]>(() => page() ?? []);
  const loadingMore = linkedSignal(() => {
    page();
    return false;
  });
  const loadMoreError = linkedSignal<string | null>(() => {
    page();
    return null;
  });
  const exhausted = linkedSignal(() => {
    page();
    return false;
  });
  const followBusy = signal(false);
  const followError = signal<string | null>(null);
  let alive = true;
  let loadMoreAbort: AbortController | null = null;
  effect(() => () => {
    alive = false;
    loadMoreAbort?.abort();
  });
  let seenTick = props.refreshTick();
  effect(() => {
    const tick = props.refreshTick();
    if (tick === seenTick) return;
    seenTick = tick;
    void Promise.resolve().then(() => {
      if (!alive) return;
      loadMoreAbort?.abort();
      account.refetch();
      page.refetch();
    });
  });
  let seenSelfVersion = props.selfProfileVersion();
  effect(() => {
    const version = props.selfProfileVersion();
    if (version === seenSelfVersion) return;
    seenSelfVersion = version;
    void Promise.resolve().then(() => {
      if (!alive) return;
      account.refetch();
      page.refetch();
    });
  });
  const accountFailed = () => Boolean(account.error());
  const postsFailed = () => Boolean(page.error());
  const postsLoading = () =>
    page.state() === "pending" || page.state() === "unresolved";
  const accountLoading = () =>
    account.state() === "pending" || account.state() === "unresolved";
  const openOriginal = () => {
    const url = account()?.url ?? "";
    if (!url.startsWith("https://")) return;
    void openUrl(url).catch((failure) => {
      session.notice.set(failure instanceof Error ? failure.message : String(failure));
    });
  };
  const toggleFollow = async () => {
    const current = account();
    if (!current || !current.remote || followBusy()) return;
    const removing = current.following !== null;
    followBusy.set(true);
    followError.set(null);
    const result = removing
      ? await session.unfollowApubActor(current.id)
      : await session.followApubActor(current.id);
    if (!alive) return;
    if (!result.ok) {
      followBusy.set(false);
      followError.set(t("apub.followError"));
      return;
    }
    account.mutate({ ...current, following: removing ? null : false });
    followBusy.set(false);
    props.onFollowChanged();
    void account.refetch();
  };
  const loadMore = async () => {
    if (loadingMore() || posts().length === 0) return;
    const actor = props.actorId();
    const last = posts()[posts().length - 1];
    const controller = new AbortController();
    loadMoreAbort?.abort();
    loadMoreAbort = controller;
    loadingMore.set(true);
    loadMoreError.set(null);
    const result = await session.fetchHomeTimeline(
      "social",
      homeEntryId(last),
      actor,
      controller.signal,
    );
    if (!alive || props.actorId() !== actor) return;
    loadMoreAbort = null;
    loadingMore.set(false);
    if (!result.ok || !result.posts) {
      loadMoreError.set(t("apub.postsError"));
      return;
    }
    if (result.posts.length === 0) {
      exhausted.set(true);
      return;
    }
    const current = posts();
    const ids = new Set(current.map(homeEntryId));
    posts.set([
      ...current,
      ...result.posts.filter((post) => !ids.has(homeEntryId(post))),
    ]);
  };
  const followStatusLabel = (current: ApubAccount) =>
    current.following ? t("apub.following") : t("apub.followPending");
  const followButtonLabel = (current: ApubAccount) =>
    current.following !== null ? t("apub.unfollow") : t("apub.follow");
  return (
    <View class="flex-1 bg-background">
      <View class="flex-row items-center justify-between border-b border-border px-4 py-2">
        <UiButton
          variant="ghost"
          size="sm"
          testID="profile-back"
          onPress={props.onBack}
        >
          <Text class="text-sm font-medium text-muted-foreground">
            ‹ {t("home.back")}
          </Text>
        </UiButton>
        <Text class="text-sm font-semibold text-foreground">{t("apub.profile")}</Text>
        <View class="w-12" />
      </View>
      <List
        testID="profile-list"
        class="flex-1"
        each={posts()}
        keyExtractor={(post) => homeEntryId(post)}
        alignment="top"
        contentClass="pb-6"
        header={
          <View>
            <View testID="profile-account" class="gap-3 border-b border-border p-4">
              <If when={account()}>
                {(current) => (
                  <View testID="profile-account-card" class="gap-3">
                    <View class="flex-row items-center gap-3">
                      <Avatar
                        class="size-16 rounded-full"
                        name={current().display_name.trim() || current().user_name}
                        src={apubAvatarUrl(
                          current().avatar,
                          current().avatar_url,
                          current().remote,
                          current().id,
                          session,
                        )}
                        fallbackClass="items-center justify-center rounded-full bg-secondary text-base font-semibold text-secondary-foreground"
                      />
                      <View class="min-w-0 flex-1 gap-0.5">
                        <ApubEmojiText
                          testID="profile-name"
                          text={() =>
                            current().display_name.trim() || current().user_name
                          }
                          session={session}
                          emojis={() => current().emojis}
                          class="text-lg font-semibold text-foreground"
                        />
                        <Text
                          testID="profile-handle"
                          class="text-sm text-muted-foreground"
                        >
                          {apubHandle(
                            current().user_name,
                            current().id,
                            current().remote,
                          )}
                        </Text>
                      </View>
                    </View>
                    <If when={current().summary.trim() !== ""}>
                      <View testID="profile-summary">
                        <MfmContent
                          content={() => current().summary}
                          session={session}
                          emojis={() => current().emojis}
                        />
                      </View>
                    </If>
                    <If when={current().remote}>
                      <View class="flex-row flex-wrap items-center gap-2">
                        <UiButton
                          variant="primary"
                          size="sm"
                          testID="profile-follow"
                          onPress={() => void toggleFollow()}
                          disabled={
                            followBusy() ||
                            !props.federationEnabled() ||
                            props.controlsError() !== null ||
                            props.controlsLoading()
                          }
                          accessibilityLabel={followButtonLabel(current())}
                        >
                          <Text class="text-xs font-medium text-primary-foreground">
                            {followBusy() ? "…" : followButtonLabel(current())}
                          </Text>
                        </UiButton>
                        <If when={current().following !== null}>
                          <Text
                            testID="profile-follow-status"
                            class="text-xs text-muted-foreground"
                          >
                            {followStatusLabel(current())}
                          </Text>
                        </If>
                      </View>
                      <If when={followError() !== null}>
                        <Text testID="profile-follow-error" class="text-xs text-destructive">
                          {followError() ?? ""}
                        </Text>
                      </If>
                      <If
                        when={
                          props.controlsError() !== null
                        }
                      >
                        <View class="flex-row flex-wrap items-center gap-2">
                          <Text class="text-xs text-destructive">
                            {props.controlsError() ?? ""}
                          </Text>
                          <UiButton
                            variant="secondary"
                            size="sm"
                            testID="profile-controls-retry"
                            onPress={props.onRetryControls}
                          >
                            <Text class="text-xs font-medium text-secondary-foreground">
                              {t("common.retry")}
                            </Text>
                          </UiButton>
                        </View>
                      </If>
                      <If
                        when={
                          props.controlsLoaded() &&
                          props.controlsError() === null &&
                          !props.controlsLoading() &&
                          !props.federationEnabled()
                        }
                      >
                        <Text class="text-xs text-muted-foreground">
                          {t("apub.federationDisabled")}
                        </Text>
                      </If>
                    </If>
                    <If
                      when={
                        !current().remote &&
                        current().id === (session.me()?.id ?? "")
                      }
                    >
                      <UiButton
                        variant="secondary"
                        size="sm"
                        class="self-start"
                        testID="profile-edit"
                        onPress={() => props.onOpenSettings?.()}
                      >
                        <Text class="text-xs font-medium text-secondary-foreground">
                          {t("apub.profileEdit.editProfile")}
                        </Text>
                      </UiButton>
                    </If>
                    <If
                      when={
                        current().remote &&
                        (current().url ?? "").startsWith("https://")
                      }
                    >
                      <UiButton
                        variant="secondary"
                        size="sm"
                        class="self-start"
                        testID="profile-original"
                        onPress={openOriginal}
                      >
                        <Text class="text-xs font-medium text-secondary-foreground">
                          {t("apub.originalProfile")}
                        </Text>
                      </UiButton>
                    </If>
                  </View>
                )}
              </If>
              <If when={account() === undefined && accountFailed()}>
                <View class="items-center justify-center gap-2 py-4">
                  <Text class="text-sm text-destructive">
                    {t("apub.profileUnavailable")}
                  </Text>
                  <UiButton
                    variant="secondary"
                    size="sm"
                    testID="profile-account-retry"
                    onPress={() => account.refetch()}
                  >
                    <Text class="text-xs font-medium text-secondary-foreground">
                      {t("common.retry")}
                    </Text>
                  </UiButton>
                </View>
              </If>
              <If
                when={
                  account() === undefined &&
                  !accountFailed() &&
                  accountLoading()
                }
              >
                <Text class="text-sm text-muted-foreground">
                  {t("apub.loadingProfile")}
                </Text>
              </If>
            </View>
            <View class="flex-row items-center gap-2 px-4 pb-2 pt-4">
              <Text class="text-sm font-semibold text-foreground">
                {t("apub.posts")}
              </Text>
            </View>
            <If when={page() === undefined && postsLoading()}>
              <View class="items-center justify-center p-6">
                <Text class="text-sm text-muted-foreground">{t("home.loading")}</Text>
              </View>
            </If>
            <If when={page() === undefined && postsFailed()}>
              <View class="items-center justify-center gap-2 p-6">
                <Text class="text-sm text-destructive">{t("apub.postsError")}</Text>
                <UiButton
                  variant="secondary"
                  size="sm"
                  testID="profile-posts-retry"
                  onPress={() => page.refetch()}
                >
                  <Text class="text-xs font-medium text-secondary-foreground">
                    {t("common.retry")}
                  </Text>
                </UiButton>
              </View>
            </If>
            <If when={posts().length === 0 && !postsLoading() && !postsFailed()}>
              <View class="items-center justify-center p-6">
                <Text class="text-sm text-muted-foreground">{t("apub.noPosts")}</Text>
              </View>
            </If>
          </View>
        }
        footer={
          <View class="gap-2 p-4">
            <If when={postsFailed() && posts().length > 0}>
              <View class="items-center justify-center gap-2">
                <Text class="text-sm text-destructive">{t("apub.postsError")}</Text>
                <UiButton
                  variant="secondary"
                  size="sm"
                  testID="profile-posts-retry"
                  onPress={() => page.refetch()}
                >
                  <Text class="text-xs font-medium text-secondary-foreground">
                    {t("common.retry")}
                  </Text>
                </UiButton>
              </View>
            </If>
            <If when={loadMoreError() !== null}>
              <View class="items-center justify-center gap-2">
                <Text class="text-sm text-destructive">{loadMoreError() ?? ""}</Text>
                <UiButton
                  variant="secondary"
                  size="sm"
                  testID="profile-load-more-retry"
                  onPress={() => void loadMore()}
                >
                  <Text class="text-xs font-medium text-secondary-foreground">
                    {t("common.retry")}
                  </Text>
                </UiButton>
              </View>
            </If>
            <If
              when={
                posts().length > 0 &&
                !exhausted() &&
                !postsFailed() &&
                loadMoreError() === null
              }
            >
              <UiButton
                variant="secondary"
                size="md"
                testID="profile-load-more"
                onPress={() => void loadMore()}
                disabled={loadingMore()}
              >
                <Text class="text-sm font-medium text-secondary-foreground">
                  {loadingMore() ? t("home.loading") : t("apub.loadMorePosts")}
                </Text>
              </UiButton>
            </If>
          </View>
        }
      >
        {(post) => (
          <HomePostRow
            item={post}
            session={session}
            onDelete={props.onDelete}
            onReply={props.onReply}
            onQuote={props.onQuote}
            onOpenPost={props.onOpenPost}
            onOpenProfile={props.onOpenProfile}
            onChanged={props.onChanged}
          />
        )}
      </List>
    </View>
  );
}

export function HomeEmpty(props: { loading: () => boolean }) {
  return (
    <View class="items-center justify-center gap-2 px-6 py-12">
      <Text class="text-sm text-muted-foreground">
        {props.loading() ? t("home.loading") : t("home.empty")}
      </Text>
    </View>
  );
}

export interface PendingHomeImage {
  key: string;
  name: string;
  previewUrl: string;
  id: string | null;
  width: number;
  height: number;
  description: string;
  sensitive: boolean;
}

export interface HomeTimelineState {
  timeline: HomeTimeline;
  lastHead: HomePost[];
  visibleIds: string[];
  scrollY: number;
  busy: boolean;
  queued: boolean;
}
