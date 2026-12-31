import { Animated, createAnimatedValue, effect, linkedSignal, signal, Text, View, locale, reduceMotion } from "nsh";
import { Avatar } from "nsh/base";
import { UiButton } from "../ui/controls";
import { showConfirm } from "../ui/confirm";
import { ReactionPickerSheet } from "../emojis/EmojiPickerSheet";
import { t } from "nsh/i18n";
import { type Session } from "../src/session";
import { formatTimestamp, type EncryptedAttachmentInfo, type Message } from "../src/types";
import { type EncryptionMark, QUICK_REACTIONS, messageIsEncrypted, undecryptableLabel } from "../app/prelude";
import { AttachmentView, EncryptedMessageAttachments } from "../attachments/AttachmentViews";
import { LinkPreviews } from "../links/Links";
import { MfmContent } from "../mfm/MfmContent";
import { ReactionEmojiView, reactionGroups } from "./Reactions";

export function EditedIndicator(props: {
  messageId: string;
  at: () => string;
  inThread?: boolean;
}) {
  return (
    <Text
      testID={`edited-${props.messageId}${props.inThread ? "-thread" : ""}`}
      accessibilityLabel={t("chat.edited")}
      class="text-xs text-muted-foreground"
    >
      {t("chat.edited")} · {formatTimestamp(props.at())}
    </Text>
  );
}

export function MessageRow(props: {
  item: () => Message;
  session: Session;
  inThread?: boolean;
  onEdit?: (message: Message) => void;
  mark?: () => EncryptionMark | null;
  highlightNonce?: () => number | null;
}) {
  const session = props.session;
  const highlightValue = createAnimatedValue(0);
  effect(() => {
    const nonce = props.highlightNonce?.() ?? null;
    if (nonce === null) {
      highlightValue.set(0);
      return;
    }
    highlightValue.set(0);
    const keyframes = reduceMotion()
      ? [
          { offset: 0, value: 1 },
          { offset: 0.8, value: 1 },
          { offset: 1, value: 0 },
        ]
      : [
          { offset: 0, value: 1 },
          { offset: 0.033, value: 0.15 },
          { offset: 0.067, value: 1 },
          { offset: 0.1, value: 0.15 },
          { offset: 0.133, value: 1 },
          { offset: 0.167, value: 0.15 },
          { offset: 0.2, value: 1 },
          { offset: 0.8, value: 1 },
          { offset: 1, value: 0 },
        ];
    const animation = Animated.keyframes(highlightValue, {
      keyframes,
      duration: 2500,
      easing: "linear",
    });
    void animation.start();
    return () => animation.stop();
  });
  const showReactions = linkedSignal(() => {
    props.item().id;
    return false;
  });
  const reactionOpen = linkedSignal(() => {
    props.item().id;
    return false;
  });
  const reactionTab = linkedSignal<"emoji" | "kitchen">(() => {
    props.item().id;
    return "emoji";
  });
  const translation = linkedSignal<{
    status: "idle" | "loading" | "done" | "error";
    text: string;
    error: string;
  }>(() => {
    props.item().id;
    props.item().updated_at;
    return { status: "idle", text: "", error: "" };
  });
  const translationVisible = signal(false);
  const decrypted = () => session.decryptedMessage(props.item().id);
  const encryptedAttachments = (): EncryptedAttachmentInfo[] => {
    const message = props.item();
    if (message.optimistic_text !== undefined) {
      return message.optimistic_attachments ?? [];
    }
    if (!messageIsEncrypted(message)) return [];
    const result = session.decryptedMessage(message.id);
    return result?.status === "decrypted" ? result.attachments ?? [] : [];
  };
  const activeEncrypted = () => {
    const id = session.activeChannelId();
    const channel = id ? session.channels().find((item) => item.id === id) : undefined;
    return session.isChannelEncrypted(channel);
  };
  const canTranslate = () => {
    const currentMe = session.me();
    const message = props.item();
    return (
      session.translationEnabled() &&
      currentMe !== null &&
      message.user_id !== currentMe.id &&
      message.content.trim() !== "" &&
      !message.ciphertext &&
      message.epoch === null &&
      message.pending === undefined &&
      !activeEncrypted()
    );
  };
  const translationTarget = (): "ja" | "en" => {
    const current = locale().toLowerCase();
    return current.startsWith("ja") ? "ja" : "en";
  };
  const translate = async () => {
    const state = translation();
    if (state.status === "loading") return;
    if (state.status === "done") {
      translationVisible.update((value) => !value);
      return;
    }
    const message = props.item();
    translation.set({ status: "loading", text: "", error: "" });
    translationVisible.set(true);
    const result = await session.translateMessage(
      message.id,
      message.updated_at ?? message.created_at,
      translationTarget(),
    );
    if (!result.ok || !result.text) {
      let text = t("translation.errors.failed");
      if (result.code === "E2EE_TRANSLATION_UNAVAILABLE") {
        text = t("translation.errors.encrypted");
      } else if (result.code === "TRANSLATION_TEXT_TOO_LONG") {
        text = t("translation.errors.tooLong");
      } else if (result.status === 429) {
        text = t("translation.errors.busy");
      } else if (result.status === 503) {
        text = t("translation.errors.unavailable");
      }
      translation.set({ status: "error", text: "", error: text });
      return;
    }
    translation.set({ status: "done", text: result.text, error: "" });
    translationVisible.set(true);
  };
  const translationLabel = () => {
    const state = translation();
    if (state.status === "loading") return t("translation.translating");
    if (state.status === "done") {
      return translationVisible()
        ? t("translation.showOriginal")
        : t("translation.showTranslation");
    }
    return t("translation.translateMessage");
  };
  const bodyText = (message: Message) => {
    if (message.optimistic_text !== undefined) {
      return message.optimistic_text;
    }
    if (messageIsEncrypted(message)) {
      const result = session.decryptedMessage(message.id);
      return result?.status === "decrypted" ? result.body ?? "" : "";
    }
    if (message.content.trim() !== "") return message.content;
    if ((message.display_data.attachments ?? []).length > 0) return "";
    return t("chat.unavailable");
  };
  const replyLabel = (message: Message) => {
    const count = message.display_data.reply_count ?? 0;
    return count > 0 ? t("chat.replies", { count }) : t("chat.reply");
  };
  const canManage = (message: Message) => {
    const currentMe = session.me();
    return (
      currentMe !== null &&
      message.user_id === currentMe.id &&
      message.pending === undefined
    );
  };
  const canEdit = (message: Message) => {
    if (!canManage(message)) return false;
    const channel = session.channels().find((item) => item.id === message.channel_id);
    if (!session.isChannelEncrypted(channel)) return true;
    if (message.optimistic_text !== undefined) return true;
    if (!messageIsEncrypted(message)) return false;
    const result = session.decryptedMessage(message.id);
    return result?.status === "decrypted";
  };
  const isEdited = () => {
    const message = props.item();
    return (
      message.pending === undefined &&
      !message.deleted_at &&
      message.updated_at !== null &&
      message.updated_at !== ""
    );
  };
  const confirmDelete = async () => {
    const messageId = props.item().id;
    const result = await showConfirm({
      title: t("chat.deleteConfirmTitle"),
      description: t("chat.deleteConfirmDescription"),
      actions: [
        { id: "delete", label: t("chat.delete"), role: "destructive" },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (result.action === "delete") {
      void session.deleteMessage(messageId);
    }
  };
  return (
    <View>
      <If when={props.mark?.() === "divider"}>
        <View
          testID={`encryption-divider-${props.item().id}${props.inThread ? "-thread" : ""}`}
          class="flex-row items-center gap-2 px-4 py-2"
        >
          <View class="h-[1px] flex-1 bg-border" />
          <Text class="text-xs font-medium text-muted-foreground">
            {t("e2ee.legacy.divider")}
          </Text>
          <View class="h-[1px] flex-1 bg-border" />
        </View>
      </If>
      <View
        testID={`message-${props.item().id}${props.inThread ? "-thread" : ""}`}
        class="flex-row gap-3 px-3 py-2"
        style={{ position: "relative" }}
      >
      <View
        testID={`message-highlight-${props.item().id}${props.inThread ? "-thread" : ""}`}
        class="absolute bg-primary/20"
        style={{
          top: 0,
          right: 0,
          bottom: 0,
          left: 0,
          opacity: highlightValue,
          pointerEvents: "none",
        }}
      />
      <View
        class="absolute bg-primary"
        style={{
          top: 0,
          left: 0,
          bottom: 0,
          width: 4,
          opacity: highlightValue,
          pointerEvents: "none",
        }}
      />
      <Avatar
        class="size-9 rounded-full"
        name={session.authorName(props.item())}
        src={session.authorAvatar(props.item())}
        fallbackClass="items-center justify-center rounded-full bg-secondary text-xs font-semibold text-secondary-foreground"
      />
      <View class="min-w-0 flex-1 gap-0.5">
        <View class="flex-row items-baseline gap-2">
          <Text class="text-sm font-semibold text-foreground">
            {session.authorName(props.item())}
          </Text>
          <Text class="text-xs text-muted-foreground">
            {formatTimestamp(props.item().created_at)}
          </Text>
          <If when={props.item().pending === "sending"}>
            <Text class="text-xs text-muted-foreground">{t("chat.sending")}</Text>
          </If>
        </View>
        <If when={props.mark?.() === "unencrypted"}>
          <View
            testID={`unencrypted-badge-${props.item().id}${props.inThread ? "-thread" : ""}`}
            accessibilityLabel={t("e2ee.legacy.unencryptedBadgeHelp")}
            class="flex-row items-center self-start rounded-full border border-destructive/30 bg-destructive/10 px-2 py-0.5"
          >
            <Text class="text-xs font-medium text-destructive">
              {t("e2ee.legacy.unencryptedBadge")}
            </Text>
          </View>
        </If>
        <If when={messageIsEncrypted(props.item())}>
          <View class="gap-1">
            <If
              when={
                decrypted()?.status === "decrypted" ||
                props.item().optimistic_text !== undefined
              }
            >
              <MfmContent
                content={() => bodyText(props.item())}
                session={session}
                emojis={() => props.item().display_data.emojis}
              />
              <If when={props.item().optimistic_text === undefined}>
                <LinkPreviews
                  content={() => bodyText(props.item())}
                  session={session}
                  manualExternal
                />
              </If>
              <If
                when={
                  props.item().optimistic_text === undefined &&
                  (decrypted()?.sender === "unverified" ||
                    decrypted()?.sender === "unauthenticated")
                }
              >
                <View class="flex-row flex-wrap items-center gap-1 pt-0.5">
                  <Text class="rounded-full border border-destructive/30 bg-destructive/10 px-2 py-0.5 text-xs font-medium text-destructive">
                    {decrypted()?.sender === "unauthenticated"
                      ? t("e2ee.sender.unauthenticated")
                      : t("e2ee.sender.unverified")}
                  </Text>
                </View>
              </If>
              <If
                when={
                  props.item().optimistic_text === undefined &&
                  (decrypted()?.revision?.status === "stale" ||
                    decrypted()?.revision?.status === "conflict")
                }
              >
                <Text class="text-xs font-medium text-destructive">
                  {decrypted()?.revision?.status === "stale"
                    ? t("e2ee.revision.stale")
                    : t("e2ee.revision.conflict")}
                </Text>
              </If>
            </If>
            <If
              when={
                decrypted()?.status !== "decrypted" &&
                props.item().optimistic_text === undefined
              }
            >
              <Text class="text-sm italic text-muted-foreground">
                {decrypted()
                  ? undecryptableLabel(decrypted()?.reason)
                  : t("e2ee.undecryptable.loading")}
              </Text>
            </If>
          </View>
        </If>
        <If when={!messageIsEncrypted(props.item())}>
          <If when={props.item().content.trim() !== ""}>
            <MfmContent
              content={() => props.item().content}
              session={session}
              emojis={() => props.item().display_data.emojis}
            />
            <LinkPreviews content={() => props.item().content} session={session} />
          </If>
          <If when={props.item().content.trim() === "" && bodyText(props.item()) !== ""}>
            <Text class="text-base leading-relaxed text-foreground">
              {bodyText(props.item())}
            </Text>
          </If>
        </If>
        <If when={isEdited()}>
          <EditedIndicator
            messageId={props.item().id}
            at={() => props.item().updated_at ?? ""}
            inThread={props.inThread}
          />
        </If>
        <If when={translation().status === "error"}>
          <Text class="text-xs text-destructive">{translation().error}</Text>
        </If>
        <If
          when={
            translation().status === "done" &&
            translationVisible() &&
            translation().text !== ""
          }
        >
          <View
            testID={`translation-${props.item().id}${props.inThread ? "-thread" : ""}`}
            class="gap-1 rounded-xl border border-border bg-secondary/40 p-2.5"
          >
            <Text class="text-base leading-relaxed text-foreground">
              {translation().text}
            </Text>
            <Text class="text-xs text-muted-foreground">
              {t("translation.attribution")}
            </Text>
          </View>
        </If>
        <If
          when={
            !messageIsEncrypted(props.item()) &&
            (props.item().display_data.attachments ?? []).length > 0
          }
        >
          <View class="flex-row flex-wrap gap-2 pt-1">
            <Each
              of={props.item().display_data.attachments ?? []}
              key={(attachment, index) => attachment.id ?? `${attachment.file_name ?? "file"}:${index}`}
            >
              {(attachment) => (
                <AttachmentView attachment={attachment} session={session} />
              )}
            </Each>
          </View>
        </If>
        <If when={encryptedAttachments().length > 0}>
          <EncryptedMessageAttachments
            session={session}
            item={props.item}
            attachments={encryptedAttachments}
          />
        </If>
        <If when={reactionGroups(props.item(), session).length > 0}>
          <View class="flex-row flex-wrap gap-1.5 pt-1">
            <Each of={reactionGroups(props.item(), session)} key={(group) => group.emoji}>
              {(group) => (
                <View
                  onPress={() => void session.toggleReaction(props.item().id, group().emoji)}
                  role="button"
                  accessibilityLabel={`${group().emoji} ${group().count}`}
                  class={
                    group().mine
                      ? "flex-row items-center gap-1 rounded-full border border-primary/40 bg-primary/10 px-2 py-0.5 active:opacity-70"
                      : "flex-row items-center gap-1 rounded-full border border-border bg-secondary px-2 py-0.5 active:opacity-70"
                  }
                >
                  <ReactionEmojiView
                    emoji={group().emoji}
                    session={session}
                    emojis={() => props.item().display_data.emojis}
                  />
                  <Text class="text-xs font-medium text-foreground">{group().count}</Text>
                </View>
              )}
            </Each>
          </View>
        </If>
        <If
          when={
            props.item().pending === "unconfirmed" ||
            props.item().pending === "failed"
          }
        >
          <View class="gap-1 pt-0.5">
            <Text
              testID={`pending-unconfirmed-${props.item().id}${props.inThread ? "-thread" : ""}`}
              class="text-xs text-muted-foreground"
            >
              {t("chat.sendUnconfirmed")}
            </Text>
            <View class="flex-row flex-wrap items-center gap-1">
              <If when={props.item().pending === "failed"}>
                <UiButton
                  variant="ghost"
                  size="sm"
                  testID={`pending-restore-${props.item().id}${props.inThread ? "-thread" : ""}`}
                  onPress={() => void session.recoverPendingSend(props.item().id)}
                >
                  <Text class="text-xs font-medium text-primary">
                    {t("chat.restoreDraft")}
                  </Text>
                </UiButton>
              </If>
              <UiButton
                variant="ghost"
                size="sm"
                testID={`pending-recheck-${props.item().id}${props.inThread ? "-thread" : ""}`}
                onPress={() => session.recheckPendingSends()}
              >
                <Text class="text-xs font-medium text-muted-foreground">
                  {t("chat.recheckDelivery")}
                </Text>
              </UiButton>
            </View>
          </View>
        </If>
        <If when={props.item().pending === undefined}>
        <View class="flex-row flex-wrap items-center gap-1 pt-0.5">
          <If when={!props.inThread}>
            <UiButton
              variant="ghost"
              size="sm"
              onPress={() => session.openThread(props.item().id)}
              accessibilityLabel={replyLabel(props.item())}
            >
              <Text class="text-xs font-medium text-primary">{replyLabel(props.item())}</Text>
            </UiButton>
          </If>
          <UiButton
            variant="ghost"
            size="sm"
            onPress={() => showReactions.update((open) => !open)}
            accessibilityLabel={t("chat.react")}
          >
            <Text class="text-xs font-medium text-muted-foreground">{t("chat.react")}</Text>
          </UiButton>
          <If when={canTranslate()}>
            <UiButton
              variant="ghost"
              size="sm"
              testID={`translate-${props.item().id}${props.inThread ? "-thread" : ""}`}
              onPress={() => void translate()}
              disabled={translation().status === "loading"}
            >
              <Text class="text-xs font-medium text-muted-foreground">
                {translationLabel()}
              </Text>
            </UiButton>
          </If>
          <If when={canManage(props.item())}>
            <If when={canEdit(props.item())}>
              <UiButton
                variant="ghost"
                size="sm"
                onPress={() => props.onEdit?.(props.item())}
              >
                <Text class="text-xs font-medium text-muted-foreground">{t("chat.edit")}</Text>
              </UiButton>
            </If>
            <UiButton
              variant="ghost"
              size="sm"
              onPress={() => void confirmDelete()}
            >
              <Text class="text-xs font-medium text-destructive">{t("chat.delete")}</Text>
            </UiButton>
          </If>
        </View>
        <If when={showReactions()}>
          <View class="flex-row flex-wrap items-center gap-1 rounded-xl bg-secondary/60 p-1">
            <Each of={QUICK_REACTIONS} key={(emoji) => emoji}>
              {(emoji) => (
                <UiButton
                  variant="ghost"
                  size="icon"
                  onPress={() => {
                    void session.toggleReaction(props.item().id, emoji());
                    showReactions.set(false);
                  }}
                  accessibilityLabel={emoji()}
                >
                  <Text class="text-lg">{emoji()}</Text>
                </UiButton>
              )}
            </Each>
            <UiButton
              variant="secondary"
              size="sm"
              testID={`message-reaction-more-${props.item().id}`}
              onPress={() => {
                showReactions.set(false);
                reactionTab.set("emoji");
                reactionOpen.set(true);
              }}
              accessibilityLabel={t("chat.moreReactions")}
            >
              <Text class="text-xs font-medium text-foreground">
                {t("chat.moreReactions")}
              </Text>
            </UiButton>
          </View>
        </If>
        </If>
      </View>
      </View>
      <ReactionPickerSheet
        session={session}
        open={reactionOpen}
        tab={reactionTab}
        title={t("chat.react")}
        testIDPrefix={`message-react-${props.item().id}`}
        onPick={(value) => {
          void session.toggleReaction(props.item().id, value);
        }}
      />
    </View>
  );
}
