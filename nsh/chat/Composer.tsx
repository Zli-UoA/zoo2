import { effect, linkedSignal, signal, Text, untracked, View, Picker, type InputRef, type Signal } from "nsh";
import { Radio, RadioGroup, Sheet } from "nsh/base";
import { sheetPopupClass, TextField, UiButton } from "../ui/controls";
import { showConfirm } from "../ui/confirm";
import { canInsertTextAtCursor } from "../src/capabilities";
import { EmojiPickerSheet } from "../emojis/EmojiPickerSheet";
import { t } from "nsh/i18n";
import { sameAuthIdentity } from "../src/auth";
import { draftKey, type Session } from "../src/session";
import { MAX_ATTACHMENTS_PER_MESSAGE } from "../src/attachments";
import { DRAFT_TRANSLATION_OPTIONS, isTranslationTextTooLong, type DraftTranslationOption, type TranslationForm, type TranslationTarget } from "../src/translation";
import { isDmName, type AttachmentDisplay, type EncryptedAttachmentInfo, type Message, type NotificationLevel } from "../src/types";
import { NOTIFICATION_LEVELS, messageEditableText, notificationLevelHelp, notificationLevelLabel } from "../app/prelude";

export type PendingAttachment =
  | { kind: "plain"; id: string; attachment: AttachmentDisplay }
  | { kind: "encrypted"; id: string; attachment: EncryptedAttachmentInfo };

export const DRAFT_TARGET_KEYS = {
  ja: "translation.targets.ja",
  en: "translation.targets.en",
  "zh-hans": "translation.targets.zh-hans",
  "zh-hant": "translation.targets.zh-hant",
  ko: "translation.targets.ko",
} as const;

export const DRAFT_FORM_KEYS = {
  polite: "translation.forms.polite",
  plain: "translation.forms.plain",
} as const;

export function draftTranslationLabel(option: DraftTranslationOption): string {
  const language = t(DRAFT_TARGET_KEYS[option.target]);
  if (!option.form) return language;
  return t("translation.targetWithForm", {
    language,
    form: t(DRAFT_FORM_KEYS[option.form]),
  });
}

export function pendingAttachmentName(item: PendingAttachment): string {
  return item.kind === "encrypted"
    ? item.attachment.name
    : item.attachment.file_name ?? t("chat.attachment");
}

export function Composer(props: {
  session: Session;
  parentId?: () => string | null;
  editing?: () => Message | null;
  onFinishEdit?: () => void;
  onOpenSettings?: () => void;
}) {
  const session = props.session;
  const editing = () => (props.editing ? props.editing() : null);
  const targetParentId = () => (props.parentId ? props.parentId() : null);
  const key = () => {
    const channelId = session.activeChannelId();
    if (!channelId) return null;
    return draftKey(channelId, targetParentId());
  };
  const draft = linkedSignal(() => {
    const editingMessage = editing();
    if (editingMessage) return messageEditableText(session, editingMessage);
    const currentKey = key();
    return currentKey ? session.getDraft(currentKey) : "";
  });
  const sending = signal(false);
  const uploading = signal(false);
  const emojiOpen = signal(false);
  const draftTranslateOpen = linkedSignal(() => {
    key();
    return false;
  });
  const draftTranslateBusy = linkedSignal(() => {
    key();
    return false;
  });
  const draftTranslateError = linkedSignal<string | null>(() => {
    key();
    return null;
  });
  const draftUndo = linkedSignal<{ original: string; translated: string } | null>(() => {
    key();
    return null;
  });
  let draftEditGeneration = 0;
  let lastDraftValue = draft();
  let ownDraftChange: string | null = null;
  effect(() => {
    const value = draft();
    if (value === lastDraftValue) return;
    lastDraftValue = value;
    if (ownDraftChange !== null && value === ownDraftChange) {
      ownDraftChange = null;
      return;
    }
    ownDraftChange = null;
    untracked(() => {
      draftEditGeneration += 1;
      draftUndo.set(null);
      draftTranslateError.set(null);
    });
  });
  const inputRef = signal<InputRef | null>(null);
  const pendingAttachments = linkedSignal<PendingAttachment[]>(() => {
    key();
    return [];
  });
  let consumedRecoveredAttachments: unknown = null;
  let consumedRecoveredKey: string | null = null;
  effect(() => {
    const currentKey = key();
    if (!currentKey) return;
    session.setComposerAttachmentCount(
      currentKey,
      editing() ? 0 : pendingAttachments().length,
    );
  });
  effect(() => {
    if (editing()) return;
    const currentKey = key();
    if (!currentKey) return;
    if (consumedRecoveredKey !== currentKey) {
      consumedRecoveredKey = currentKey;
      consumedRecoveredAttachments = null;
    }
    const recovered = session.recoveredSends()[currentKey];
    if (!recovered || recovered === consumedRecoveredAttachments) return;
    consumedRecoveredAttachments = recovered;
    if (
      pendingAttachments().length > 0 ||
      !recovered.attachments ||
      recovered.attachments.length === 0
    ) {
      return;
    }
    pendingAttachments.set(
      recovered.attachments.map((attachment, index) => ({
        kind: "plain" as const,
        id: attachment.id ?? `${attachment.file_name ?? "file"}:${index}`,
        attachment,
      })),
    );
  });
  const currentChannel = () => {
    const id = session.activeChannelId();
    return id ? session.channels().find((item) => item.id === id) : undefined;
  };
  const encrypted = () => session.isChannelEncrypted(currentChannel());
  const encryptionReady = () => session.e2eeStatus() === "unlocked";
  const encryptedBlocked = () => encrypted() && !encryptionReady();
  const encryptionMessage = () => {
    const status = session.e2eeStatus();
    if (status === "unavailable") return t("chat.encryptedUnsupported");
    if (status === "loading") return t("e2ee.loading");
    if (status === "needs_setup") return t("e2ee.errors.needsSetup");
    if (status === "locked") return t("e2ee.errors.locked");
    return t("e2ee.errors.notReady");
  };
  const updateDraft = (value: string) => {
    if (!(ownDraftChange !== null && value === ownDraftChange)) {
      ownDraftChange = null;
      draftEditGeneration += 1;
      draftUndo.set(null);
      draftTranslateError.set(null);
    }
    draft.set(value);
    if (editing()) return;
    const currentKey = key();
    if (currentKey) session.setDraft(currentKey, value);
  };
  const translationChannelId = () => {
    if (!session.translationEnabled()) return null;
    const channel = currentChannel();
    if (!channel || session.isChannelEncrypted(channel)) return null;
    return channel.id;
  };
  const canShowDraftTranslate = () => translationChannelId() !== null;
  const draftTranslationErrorText = (result: {
    status?: number;
    code?: string;
  }): string => {
    if (result.code === "E2EE_TRANSLATION_UNAVAILABLE") {
      return t("translation.errors.encrypted");
    }
    if (result.code === "TRANSLATION_TEXT_TOO_LONG") {
      return t("translation.errors.tooLong");
    }
    if (result.status === 429) return t("translation.errors.busy");
    if (result.status === 503) return t("translation.errors.unavailable");
    return t("translation.errors.failed");
  };
  const translateDraftTo = async (
    target: TranslationTarget,
    form?: TranslationForm,
  ) => {
    const channelId = translationChannelId();
    const original = draft();
    if (!channelId || draftTranslateBusy() || original.trim() === "") return;
    if (isTranslationTextTooLong(original)) {
      draftTranslateError.set(t("translation.errors.tooLong"));
      return;
    }
    const generation = draftEditGeneration;
    const currentKey = key();
    draftTranslateBusy.set(true);
    draftTranslateError.set(null);
    const result = await session.translateDraft(channelId, original, target, form);
    if (key() !== currentKey || translationChannelId() !== channelId) {
      draftTranslateBusy.set(false);
      return;
    }
    if (draftEditGeneration !== generation) {
      draftTranslateBusy.set(false);
      draftTranslateError.set(t("translation.errors.draftChanged"));
      return;
    }
    draftTranslateBusy.set(false);
    if (!result.ok || !result.text) {
      draftTranslateError.set(draftTranslationErrorText(result));
      return;
    }
    if (result.text === original) {
      draftTranslateOpen.set(false);
      return;
    }
    if (draft() !== original) {
      draftTranslateError.set(t("translation.errors.draftChanged"));
      return;
    }
    draftUndo.set({ original, translated: result.text });
    ownDraftChange = result.text;
    updateDraft(result.text);
    draftTranslateOpen.set(false);
  };
  const undoDraftTranslation = () => {
    const undo = draftUndo();
    if (!undo) return;
    ownDraftChange = undo.original;
    updateDraft(undo.original);
    draftUndo.set(null);
    draftEditGeneration += 1;
    draftTranslateError.set(null);
  };
  const insertEmoji = (value: string) => {
    const before = draft();
    const input = inputRef();
    if (input && canInsertTextAtCursor) {
      input.insertText(value);
      return;
    }
    updateDraft(`${before}${value}`);
  };
  const attach = async () => {
    const channelId = session.activeChannelId();
    if (!channelId || uploading() || editing()) return;
    const parentIdAtPick = targetParentId();
    const keyAtPick = key();
    const authAtPick = session.auth();
    const targetUnchanged = () => {
      const latest = session.auth();
      return (
        authAtPick !== null &&
        latest !== null &&
        sameAuthIdentity(latest, authAtPick) &&
        session.activeChannelId() === channelId &&
        targetParentId() === parentIdAtPick &&
        key() === keyAtPick
      );
    };
    let picked;
    try {
      picked = await Picker.pickFiles({
        multiple: true,
        limit: Math.max(1, 10 - pendingAttachments().length),
        maxSize: 50 * 1024 * 1024,
      });
    } catch (error) {
      session.notice.set(error instanceof Error ? error.message : String(error));
      return;
    }
    if (picked.length === 0 || !targetUnchanged()) return;
    uploading.set(true);
    const encryptedChannel = encrypted();
    for (const entry of picked) {
      if (!targetUnchanged()) break;
      if (pendingAttachments().length >= MAX_ATTACHMENTS_PER_MESSAGE) break;
      if (entry.status !== "read" || !entry.file) {
        session.notice.set(t("chat.attachmentTooLarge", { name: entry.name }));
        continue;
      }
      if (encryptedChannel) {
        const result = await session.uploadEncryptedAttachment(channelId, entry.file);
        if (!targetUnchanged() || result.sessionChanged) break;
        if (result.ok && result.attachment) {
          const attachment = result.attachment;
          pendingAttachments.update((list) => [
            ...list,
            { kind: "encrypted", id: attachment.attachment_id, attachment },
          ]);
        }
      } else {
        const result = await session.uploadAttachment(channelId, entry.file);
        if (!targetUnchanged() || result.sessionChanged) break;
        if (result.ok && result.attachment) {
          const attachment = result.attachment;
          pendingAttachments.update((list) => [
            ...list,
            {
              kind: "plain",
              id: attachment.id ?? `${attachment.file_name ?? "file"}:${list.length}`,
              attachment,
            },
          ]);
        }
      }
    }
    uploading.set(false);
  };
  const send = () => {
    const content = draft();
    const pending = editing() ? [] : pendingAttachments();
    if (
      (content.trim() === "" && pending.length === 0) ||
      sending() ||
      uploading() ||
      (encrypted() && !encryptionReady())
    ) {
      return;
    }
    sending.set(true);
    const editingMessage = editing();
    if (editingMessage) {
      void session.editMessage(editingMessage.id, content).then((result) => {
        sending.set(false);
        if (result.ok) props.onFinishEdit?.();
      });
      return;
    }
    const parentId = targetParentId();
    const currentKey = key();
    const plainAttachments = pending
      .filter(
        (item): item is Extract<PendingAttachment, { kind: "plain" }> =>
          item.kind === "plain",
      )
      .map((item) => item.attachment);
    const encryptedAttachments = pending
      .filter(
        (item): item is Extract<PendingAttachment, { kind: "encrypted" }> =>
          item.kind === "encrypted",
      )
      .map((item) => item.attachment);
    const wasEncrypted = encrypted();
    const authAtSend = session.auth();
    const result = session.sendMessage(
      content,
      parentId,
      plainAttachments,
      encryptedAttachments,
    );
    if (!wasEncrypted) {
      // 平文チャンネルは本文をすぐ入力欄から消し、添付も送信待ちへ移す。
      if (draft() === content) draft.set("");
      pendingAttachments.set([]);
    }
    void result.then((outcome) => {
      sending.set(false);
      const latestAuth = session.auth();
      if (
        outcome.sessionChanged ||
        !authAtSend ||
        !latestAuth ||
        !sameAuthIdentity(latestAuth, authAtSend)
      ) {
        return;
      }
      if (wasEncrypted) {
        if (outcome.ok) {
          if (draft() === content) {
            draft.set("");
            if (currentKey) session.clearDraft(currentKey);
          }
          pendingAttachments.set([]);
        } else if (outcome.error && draft() === "") {
          draft.set(content);
          if (currentKey) session.setDraft(currentKey, content);
        }
      }
    });
  };
  const placeholder = () => {
    if (editing()) return t("chat.editPlaceholder");
    if (props.parentId && props.parentId() !== null) {
      return t("chat.threadPlaceholder");
    }
    const id = session.activeChannelId();
    const channel = id ? session.channels().find((item) => item.id === id) : undefined;
    if (!channel || channel.is_dm || isDmName(channel.channel_name)) {
      return t("chat.messagePlaceholderDm");
    }
    return t("chat.messagePlaceholder", { channel: channel.channel_name });
  };
  return (
    <View>
      <If when={encryptedBlocked()}>
        <View class="gap-2 border-t border-border bg-background px-4 pb-[calc(env(safe-area-inset-bottom)+14px)] pt-3">
          <Text class="text-sm text-muted-foreground">{encryptionMessage()}</Text>
          <If
            when={
              session.e2eeStatus() === "error" &&
              (session.e2eeError() ?? "") !== ""
            }
          >
            <Text class="text-xs text-destructive">{session.e2eeError() ?? ""}</Text>
          </If>
          <View class="flex-row flex-wrap items-center gap-2">
            <If
              when={
                session.e2eeStatus() !== "unavailable" &&
                props.onOpenSettings !== undefined
              }
            >
              <UiButton
                variant="secondary"
                size="md"
                testID="open-encryption-settings"
                onPress={() => props.onOpenSettings?.()}
              >
                <Text class="text-xs font-medium text-secondary-foreground">
                  {t("e2ee.openSettings")}
                </Text>
              </UiButton>
            </If>
            <If when={session.e2eeStatus() === "error"}>
              <UiButton
                variant="ghost"
                size="md"
                onPress={() => void session.refreshEncryptionStatus()}
              >
                <Text class="text-xs font-medium text-primary">{t("common.retry")}</Text>
              </UiButton>
            </If>
          </View>
        </View>
      </If>
      <If when={!encryptedBlocked()}>
        <View class="gap-2 border-t border-border bg-background px-3 pb-[calc(env(safe-area-inset-bottom)+10px)] pt-2">
          <If when={editing() !== null}>
            <View class="flex-row items-center gap-2">
              <Text class="flex-1 text-xs font-medium text-muted-foreground">
                {t("chat.editing")}
              </Text>
              <UiButton
                variant="ghost"
                size="sm"
                onPress={() => props.onFinishEdit?.()}
              >
                <Text class="text-xs text-muted-foreground">{t("common.cancel")}</Text>
              </UiButton>
            </View>
          </If>
          <If when={editing() === null && pendingAttachments().length > 0}>
            <View class="flex-row flex-wrap gap-2">
              <Each
                of={pendingAttachments()}
                key={(attachment) => attachment.id}
              >
                {(attachment) => (
                  <View class="flex-row items-center gap-1 rounded-full bg-secondary px-2.5 py-1">
                    <Text
                      class="text-xs text-secondary-foreground line-clamp-1"
                      style={{ maxWidth: 180 }}
                    >
                      {pendingAttachmentName(attachment())}
                    </Text>
                    <UiButton
                      variant="ghost"
                      size="iconSm"
                      onPress={() => {
                        const attachmentId = attachment().id;
                        pendingAttachments.update((list) =>
                          list.filter((item) => item.id !== attachmentId),
                        );
                        const currentKey = key();
                        if (currentKey) {
                          session.removeRecoveredAttachment(currentKey, attachmentId);
                        }
                      }}
                      accessibilityLabel={t("chat.removeAttachment")}
                      class="rounded-full"
                    >
                      <Text class="text-xs text-muted-foreground">×</Text>
                    </UiButton>
                  </View>
                )}
              </Each>
            </View>
          </If>
          <If when={draftUndo() !== null}>
            <View class="flex-row items-center justify-between gap-2 rounded-xl bg-secondary/50 px-3 py-2">
              <Text class="min-w-0 flex-1 text-xs text-muted-foreground">
                {t("translation.translatedDraft")}
              </Text>
              <UiButton
                variant="ghost"
                size="sm"
                testID="composer-translate-undo"
                onPress={undoDraftTranslation}
              >
                <Text class="text-xs font-medium text-primary">
                  {t("translation.undo")}
                </Text>
              </UiButton>
            </View>
          </If>
          <View class="flex-row items-end gap-2">
            <If when={editing() === null}>
              <UiButton
                testID="composer-attach"
                variant="secondary"
                size="iconLg"
                onPress={() => void attach()}
                disabled={uploading()}
                accessibilityLabel={t("chat.attach")}
              >
                <Text class="text-xl font-normal leading-none text-secondary-foreground">
                  {uploading() ? "…" : "+"}
                </Text>
              </UiButton>
            </If>
            <If when={editing() === null}>
              <UiButton
                testID="composer-emoji"
                variant="secondary"
                size="iconLg"
                onPress={() => emojiOpen.set(true)}
                accessibilityLabel={t("chat.emojiPicker")}
              >
                <Text class="text-[11px] font-medium text-secondary-foreground">
                  {t("chat.emoji")}
                </Text>
              </UiButton>
            </If>
            <If when={canShowDraftTranslate()}>
              <UiButton
                variant="secondary"
                size="lg"
                testID="composer-translate"
                onPress={() => {
                  draftTranslateError.set(null);
                  draftTranslateOpen.set(true);
                }}
                disabled={
                  draft().trim() === "" ||
                  draftTranslateBusy() ||
                  sending() ||
                  uploading()
                }
                accessibilityLabel={t("translation.translateDraft")}
              >
                <Text class="text-xs font-medium text-secondary-foreground">
                  {t("translation.translateDraftShort")}
                </Text>
              </UiButton>
            </If>
            <TextField
              testID="composer"
              ref={(node) => inputRef.set(node)}
              style={{ minHeight: 46, maxHeight: 160 }}
              value={draft()}
              placeholder={placeholder()}
              multiline
              class="flex-1"
              onChange={(event) => updateDraft(event.value)}
            />
            <UiButton
              variant="primary"
              size="lg"
              onPress={send}
              disabled={
                (draft().trim() === "" &&
                  (editing() !== null || pendingAttachments().length === 0)) ||
                sending() ||
                uploading()
              }
              accessibilityLabel={editing() ? t("chat.save") : t("chat.send")}
            >
              <Text class="text-sm font-semibold text-primary-foreground">
                {editing() ? t("chat.save") : t("chat.send")}
              </Text>
            </UiButton>
          </View>
        </View>
      </If>
      <EmojiPickerSheet session={session} open={emojiOpen} onPick={insertEmoji} />
      <Sheet
        open={draftTranslateOpen()}
        onOpenChange={({ open }) => draftTranslateOpen.set(open)}
        accessibilityLabel={t("translation.translateDraft")}
        popupClass={sheetPopupClass}
        backdropClass="bg-black/30"
      >
        <View testID="composer-translate-sheet" class="gap-3">
          <View class="flex-row items-center justify-between gap-3">
            <Text class="text-lg font-bold text-card-foreground">
              {t("translation.translateDraftTo")}
            </Text>
            <UiButton
              variant="ghost"
              size="sm"
              testID="composer-translate-close"
              onPress={() => draftTranslateOpen.set(false)}
            >
              <Text class="text-sm text-muted-foreground">{t("common.close")}</Text>
            </UiButton>
          </View>
          <If when={draftTranslateBusy()}>
            <Text testID="composer-translate-busy" class="text-sm text-muted-foreground">
              {t("translation.translating")}
            </Text>
          </If>
          <If when={draftTranslateError() !== null}>
            <View role="alert">
              <Text
                testID="composer-translate-error"
                class="text-sm text-destructive"
              >
                {draftTranslateError() ?? ""}
              </Text>
            </View>
          </If>
          <Each
            of={[...DRAFT_TRANSLATION_OPTIONS]}
            key={(option) => `${option.target}:${option.form ?? ""}`}
          >
            {(option) => (
              <UiButton
                variant="outline"
                size="md"
                testID={`composer-translate-option-${option().target}${option().form ? `-${option().form}` : ""}`}
                disabled={draftTranslateBusy()}
                onPress={() =>
                  void translateDraftTo(option().target, option().form)
                }
                accessibilityLabel={draftTranslationLabel(option())}
              >
                <Text class="text-sm font-medium text-foreground">
                  {draftTranslationLabel(option())}
                </Text>
              </UiButton>
            )}
          </Each>
        </View>
      </Sheet>
    </View>
  );
}

export function ChannelNotificationSheet(props: {
  session: Session;
  channelId: () => string | null;
  open: Signal<boolean>;
}) {
  const session = props.session;
  const channel = () => {
    const id = props.channelId();
    return id ? session.channels().find((item) => item.id === id) : undefined;
  };
  const member = () => {
    const id = props.channelId();
    return id !== null && session.isMember(id);
  };
  const current = () => {
    const id = props.channelId();
    return id ? session.notificationLevel(id) : "mentions";
  };
  const ready = () => session.notificationSettingsUpToDate();
  const choose = async (level: NotificationLevel) => {
    const id = props.channelId();
    if (!id || !member() || !ready()) return;
    await session.setNotificationLevel(id, level);
  };
  const encryptBusy = signal(false);
  const encryptError = linkedSignal<string | null>(() => {
    props.channelId();
    props.open();
    return null;
  });
  const canEncrypt = () => {
    const current = channel();
    return (
      current !== undefined &&
      member() &&
      current.archive_at === null &&
      !session.isChannelEncrypted(current) &&
      (current.is_private || current.is_dm)
    );
  };
  const startEncrypt = async () => {
    const current = channel();
    if (!current || encryptBusy() || !canEncrypt()) return;
    const isDm = current.is_dm;
    const pointKeys = isDm
      ? (["future", "earlier", "irreversible"] as const)
      : (["future", "earlier", "published", "integrations", "irreversible"] as const);
    const lines = pointKeys.map((key) => `• ${t(`e2ee.convert.points.${key}`)}`).join("\n");
    const confirmed = await showConfirm({
      title: t(isDm ? "e2ee.convert.titleDm" : "e2ee.convert.title"),
      description: `${t("e2ee.convert.description")}\n\n${lines}`,
      actions: [
        { id: "encrypt", label: t("e2ee.convert.confirm"), role: "destructive" },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (confirmed.action !== "encrypt") return;
    encryptBusy.set(true);
    encryptError.set(null);
    const result = await session.encryptChannel(current.id);
    encryptBusy.set(false);
    if (result.ok) {
      props.open.set(false);
    } else {
      encryptError.set(result.error ?? t("common.error"));
    }
  };
  return (
    <Sheet
      open={props.open()}
      onOpenChange={({ open }) => props.open.set(open)}
      accessibilityLabel={t("notifications.channelSettings")}
      popupClass={sheetPopupClass}
      backdropClass="bg-black/30"
    >
      <View class="flex-row items-center justify-between gap-3">
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class="text-xl font-bold text-card-foreground">
            {t("notifications.channelSettings")}
          </Text>
          <Text class="text-sm text-muted-foreground line-clamp-1">
            {t("notifications.channelScope")}
            {channel() ? ` · ${session.channelTitle(channel()!)}` : ""}
          </Text>
        </View>
        <UiButton
          variant="ghost"
          size="sm"
          onPress={() => props.open.set(false)}
        >
          <Text class="text-sm text-muted-foreground">{t("common.close")}</Text>
        </UiButton>
      </View>
      <If when={!member()}>
        <Text class="text-sm text-muted-foreground">{t("notifications.notMember")}</Text>
      </If>
      <If when={member()}>
        <View class="gap-2">
          <View class="flex-row items-center justify-between">
            <Text class="text-sm font-medium text-foreground">
              {t("notifications.levelTitle")}
            </Text>
            <If when={!ready()}>
              <Text class="text-xs text-muted-foreground">
                {t("notifications.levelLoading")}
              </Text>
            </If>
          </View>
          <RadioGroup
            axis="vertical"
            accessibilityLabel={t("notifications.levelTitle")}
            class="gap-2"
          >
            <Each of={NOTIFICATION_LEVELS} key={(level) => level}>
              {(level) => (
                <Radio
                  checked={current() === level()}
                  disabled={!ready()}
                  onChange={() => void choose(level())}
                  accessibilityLabel={notificationLevelLabel(level())}
                  class="group flex-row items-start gap-3 rounded-xl border border-border p-3 active:bg-accent checked:border-primary checked:bg-primary/10 disabled:opacity-50"
                >
                  <View class="mt-0.5 size-5 items-center justify-center rounded-full border border-muted-foreground group-checked:border-primary">
                    <View class="size-2.5 rounded-full bg-primary opacity-0 group-checked:opacity-100" />
                  </View>
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="text-sm font-medium text-foreground">
                      {notificationLevelLabel(level())}
                    </Text>
                    <Text class="text-xs text-muted-foreground">
                      {notificationLevelHelp(level())}
                    </Text>
                  </View>
                </Radio>
              )}
            </Each>
          </RadioGroup>
          <If when={session.isChannelEncrypted(channel())}>
            <Text class="text-xs text-muted-foreground">
              {t("notifications.levelEncryptedHint")}
            </Text>
          </If>
        </View>
      </If>
      <If when={canEncrypt()}>
        <View testID="channel-encrypt-section" class="gap-2 border-t border-border pt-3">
          <Text class="text-sm font-medium text-foreground">
            {channel()?.is_dm ? t("e2ee.convert.actionDm") : t("e2ee.convert.action")}
          </Text>
          <Text class="text-xs text-muted-foreground">{t("e2ee.convert.settingHelp")}</Text>
          <If when={encryptError() !== null}>
            <Text testID="channel-encrypt-error" class="text-xs text-destructive">
              {encryptError() ?? ""}
            </Text>
          </If>
          <UiButton
            variant="primary"
            size="md"
            testID="channel-encrypt"
            disabled={encryptBusy()}
            onPress={() => void startEncrypt()}
          >
            <Text class="text-sm font-semibold text-primary-foreground">
              {encryptBusy() ? t("e2ee.convert.pending") : t("e2ee.convert.start")}
            </Text>
          </UiButton>
        </View>
      </If>
    </Sheet>
  );
}
