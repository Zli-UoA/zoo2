import { effect, signal, Text, untracked, View, Scroll, Image, Picker, openUrl, type NotificationPermission } from "nsh";
import type { WebPushSubscription } from "../src/webPush";
import { sheetScrollMaxHeight, TextField, UiButton, UiSwitch } from "../ui/controls";
import { showConfirm } from "../ui/confirm";
import { t } from "nsh/i18n";
import { type Session } from "../src/session";
import { bytesToBase64 } from "../src/attachments";
import { type WorkspaceEmoji } from "../src/types";

export const EMOJI_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
export const MAX_EMOJI_IMAGE_BYTES = 2 * 1024 * 1024;

export function sniffEmojiImageFormat(bytes: Uint8Array): string | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "image/jpeg";
  }
  if (bytes.length >= 6) {
    const head = String.fromCharCode(...bytes.subarray(0, 6));
    if (head === "GIF87a" || head === "GIF89a") return "image/gif";
  }
  if (bytes.length >= 12) {
    const riff = String.fromCharCode(...bytes.subarray(0, 4));
    const webp = String.fromCharCode(...bytes.subarray(8, 12));
    if (riff === "RIFF" && webp === "WEBP") return "image/webp";
  }
  return null;
}

export function emojiOperationMessage(status: number | undefined, fallback: string): string {
  if (status === 403) return t("customEmoji.permissionError");
  if (status === 503) return t("customEmoji.pausedError");
  return fallback;
}

export function EmojiSettingsPanel(props: {
  session: Session;
  onBack: () => void;
  onClose: () => void;
}) {
  const session = props.session;
  const serviceLoading = signal(true);
  const serviceReady = signal(false);
  const serviceUrl = signal<string | null>(null);
  const serviceError = signal<string | null>(null);
  const emojis = signal<WorkspaceEmoji[]>([]);
  const loading = signal(false);
  const loadError = signal<string | null>(null);
  const busy = signal(false);
  const formError = signal<string | null>(null);
  const actionError = signal<string | null>(null);
  const editing = signal<string | null>(null);
  const name = signal("");
  const category = signal("");
  const aliasesInput = signal("");
  const imagePreviewUrl = signal<string | null>(null);
  const imageData = signal<{
    contentType: string;
    data: string;
    fileName: string;
  } | null>(null);
  const imageError = signal<string | null>(null);
  const syncing = signal(false);
  const syncError = signal<string | null>(null);
  let alive = true;
  let activePreviewUrl: string | null = null;
  effect(() => () => {
    alive = false;
    if (activePreviewUrl) {
      URL.revokeObjectURL(activePreviewUrl);
      activePreviewUrl = null;
    }
  });

  const clearEmojiImage = () => {
    if (activePreviewUrl) {
      URL.revokeObjectURL(activePreviewUrl);
      activePreviewUrl = null;
    }
    imagePreviewUrl.set(null);
    imageData.set(null);
    imageError.set(null);
  };

  const loadEmojis = async () => {
    loading.set(true);
    loadError.set(null);
    const result = await session.listManagedEmojis();
    if (!alive) return;
    loading.set(false);
    if (!result.ok || !result.emojis) {
      loadError.set(t("customEmoji.loadError"));
      return;
    }
    emojis.set(result.emojis);
  };

  const loadService = async () => {
    serviceReady.set(false);
    serviceLoading.set(true);
    serviceError.set(null);
    const result = await session.fetchEmojiService();
    if (!alive) return;
    serviceLoading.set(false);
    if (!result.ok) {
      serviceError.set(t("customEmoji.serviceError"));
      return;
    }
    const url = result.url ?? null;
    serviceUrl.set(url);
    serviceReady.set(true);
    if (url === null) void loadEmojis();
  };

  effect(() => {
    void Promise.resolve().then(() => {
      void loadService();
    });
  });

  const resetForm = () => {
    editing.set(null);
    name.set("");
    category.set("");
    aliasesInput.set("");
    clearEmojiImage();
    formError.set(null);
    actionError.set(null);
  };

  const startEdit = (emoji: WorkspaceEmoji) => {
    editing.set(emoji.name);
    name.set(emoji.name);
    category.set(emoji.category);
    aliasesInput.set(emoji.aliases.join(", "));
    clearEmojiImage();
    formError.set(null);
    actionError.set(null);
  };

  const parsedAliases = () => {
    const result: string[] = [];
    const seen = new Set<string>();
    for (const part of aliasesInput().split(",")) {
      const value = part.trim();
      if (!value || seen.has(value)) continue;
      seen.add(value);
      result.push(value);
    }
    return result;
  };
  const emojiNameError = () => {
    const value = name().trim();
    if (!/^[a-z0-9_-]{1,64}$/.test(value)) {
      return t("customEmoji.nameInvalid");
    }
    return null;
  };
  const emojiCategoryError = () => {
    const value = category().trim();
    if (
      Array.from(value).length > 100 ||
      /[\u0000-\u001F\u007F-\u009F]/.test(value)
    ) {
      return t("customEmoji.categoryInvalid");
    }
    return null;
  };
  const emojiAliasesError = () => {
    const aliases = parsedAliases();
    if (aliases.length > 32) return t("customEmoji.aliasesInvalid");
    for (const alias of aliases) {
      if (
        Array.from(alias).length > 100 ||
        alias.includes(":") ||
        /[\u0000-\u001F\u007F-\u009F]/.test(alias)
      ) {
        return t("customEmoji.aliasesInvalid");
      }
    }
    return null;
  };

  const chooseEmojiImage = async () => {
    if (busy()) return;
    imageError.set(null);
    let picked;
    try {
      picked = await Picker.pickFiles({
        multiple: false,
        limit: 1,
        maxSize: MAX_EMOJI_IMAGE_BYTES,
        filters: [
          {
            name: t("customEmoji.image"),
            extensions: ["png", "jpg", "jpeg", "gif", "webp"],
          },
        ],
      });
    } catch (error) {
      imageError.set(
        error instanceof Error && error.message
          ? error.message
          : t("customEmoji.imageInvalid"),
      );
      return;
    }
    if (picked.length === 0) return;
    const entry = picked[0];
    if (
      entry.status !== "read" ||
      !entry.file ||
      entry.size <= 0 ||
      entry.size > MAX_EMOJI_IMAGE_BYTES
    ) {
      imageError.set(
        entry.status === "tooLarge" || entry.size > MAX_EMOJI_IMAGE_BYTES
          ? t("customEmoji.imageTooLarge")
          : t("customEmoji.imageInvalid"),
      );
      return;
    }
    const bytes = new Uint8Array(await entry.file.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_EMOJI_IMAGE_BYTES) {
      imageError.set(t("customEmoji.imageTooLarge"));
      return;
    }
    const detected = sniffEmojiImageFormat(bytes);
    if (!detected) {
      imageError.set(t("customEmoji.imageInvalid"));
      return;
    }
    const declared = (entry.file.type || entry.type || "").trim().toLowerCase();
    if (
      declared !== "" &&
      declared !== "application/octet-stream" &&
      !EMOJI_IMAGE_TYPES.includes(declared)
    ) {
      imageError.set(t("customEmoji.imageInvalid"));
      return;
    }
    if (
      declared !== "" &&
      declared !== "application/octet-stream" &&
      declared !== detected
    ) {
      imageError.set(t("customEmoji.imageFormatMismatch"));
      return;
    }
    if (activePreviewUrl) URL.revokeObjectURL(activePreviewUrl);
    activePreviewUrl = URL.createObjectURL(entry.file);
    imagePreviewUrl.set(activePreviewUrl);
    imageData.set({
      contentType: detected,
      data: bytesToBase64(bytes),
      fileName: entry.name,
    });
    imageError.set(null);
  };

  const formImageSrc = () => {
    const preview = imagePreviewUrl();
    if (preview) return preview;
    const current = editing();
    if (!current) return null;
    const item = emojis().find((emoji) => emoji.name === current);
    return item ? session.resolveUrl(item.url) : null;
  };

  const saveEmoji = async () => {
    if (busy()) return;
    if (
      emojiNameError() !== null ||
      emojiCategoryError() !== null ||
      emojiAliasesError() !== null
    ) {
      return;
    }
    const image = imageData();
    const previous = editing();
    if (!previous && !image) {
      imageError.set(t("customEmoji.imageRequired"));
      return;
    }
    if (imageError() !== null) return;
    const base = {
      name: name().trim(),
      previousName: previous,
      category: category().trim(),
      aliases: parsedAliases(),
    };
    busy.set(true);
    formError.set(null);
    actionError.set(null);
    let result;
    if (image) {
      result = await session.uploadManagedEmoji({
        ...base,
        contentType: image.contentType,
        data: image.data,
      });
    } else {
      const existing = emojis().find((emoji) => emoji.name === previous);
      if (!existing) {
        busy.set(false);
        formError.set(t("customEmoji.saveError"));
        return;
      }
      result = await session.saveManagedEmoji({ ...base, url: existing.url });
    }
    if (!alive) return;
    busy.set(false);
    if (!result.ok) {
      formError.set(
        emojiOperationMessage(result.status, t("customEmoji.saveError")),
      );
      return;
    }
    resetForm();
    await loadEmojis();
  };

  const deleteEmoji = async (emoji: WorkspaceEmoji) => {
    if (busy()) return;
    const confirmed = await showConfirm({
      title: t("customEmoji.deleteConfirmTitle", { name: emoji.name }),
      description: t("customEmoji.deleteConfirmDescription"),
      actions: [
        { id: "delete", label: t("customEmoji.deleteConfirm"), role: "destructive" },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (confirmed.action !== "delete") return;
    busy.set(true);
    actionError.set(null);
    const result = await session.deleteManagedEmoji(emoji.name);
    if (!alive) return;
    busy.set(false);
    if (!result.ok) {
      actionError.set(
        emojiOperationMessage(result.status, t("customEmoji.deleteError")),
      );
      return;
    }
    if (editing() === emoji.name) resetForm();
    await loadEmojis();
  };

  const syncEmojis = async () => {
    if (syncing()) return;
    syncing.set(true);
    syncError.set(null);
    const result = await session.syncManagedEmojis();
    if (!alive) return;
    if (!result.ok) {
      syncing.set(false);
      syncError.set(
        emojiOperationMessage(result.status, t("customEmoji.syncError")),
      );
      return;
    }
    const reloaded = await session.listManagedEmojis();
    if (!alive) return;
    syncing.set(false);
    if (reloaded.ok && reloaded.emojis) {
      emojis.set(reloaded.emojis);
      return;
    }
    syncError.set(t("customEmoji.syncError"));
  };

  const openService = () => {
    const url = serviceUrl();
    if (!url || !/^https?:\/\//.test(url)) return;
    void openUrl(url).catch((error) => {
      session.notice.set(error instanceof Error ? error.message : String(error));
    });
  };

  return (
    <View class="gap-3">
      <View class="flex-row items-center justify-between gap-2">
        <View class="min-w-0 flex-1 flex-row items-center gap-1">
          <UiButton
            variant="ghost"
            size="icon"
            testID="emoji-settings-back"
            onPress={props.onBack}
            accessibilityLabel={t("chat.back")}
          >
            <Text class="text-2xl text-foreground">‹</Text>
          </UiButton>
          <Text class="min-w-0 flex-1 text-xl font-bold text-card-foreground line-clamp-1">
            {t("customEmoji.title")}
          </Text>
        </View>
        <UiButton
          variant="ghost"
          size="sm"
          testID="emoji-settings-close"
          onPress={props.onClose}
        >
          <Text class="text-sm text-muted-foreground">{t("common.close")}</Text>
        </UiButton>
      </View>
      <Scroll style={{ maxHeight: sheetScrollMaxHeight(470) }} contentClass="gap-3 pb-2">
        <If when={serviceLoading() && !serviceReady()}>
          <Text class="text-sm text-muted-foreground">{t("customEmoji.loading")}</Text>
        </If>
        <If when={serviceError() !== null}>
          <View class="gap-2">
            <Text testID="emoji-service-error" class="text-sm text-destructive">
              {serviceError() ?? ""}
            </Text>
            <UiButton
              variant="secondary"
              size="sm"
              class="self-start"
              testID="emoji-service-retry"
              onPress={() => void loadService()}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {t("common.retry")}
              </Text>
            </UiButton>
          </View>
        </If>
        <If when={serviceReady() && serviceUrl() !== null}>
          <View testID="emoji-service-mode" class="gap-3 rounded-xl border border-border p-3">
            <Text class="text-sm text-muted-foreground">
              {t("customEmoji.serviceHint")}
            </Text>
            <If when={/^https?:\/\//.test(serviceUrl() ?? "")}>
              <UiButton
                variant="primary"
                size="md"
                class="self-start"
                testID="emoji-service-open"
                onPress={openService}
              >
                <Text class="text-sm font-semibold text-primary-foreground">
                  {t("customEmoji.manageService")}
                </Text>
              </UiButton>
            </If>
            <View class="flex-row flex-wrap items-center gap-2">
              <UiButton
                variant="secondary"
                size="md"
                testID="emoji-sync"
                disabled={syncing()}
                onPress={() => void syncEmojis()}
              >
                <Text class="text-sm font-medium text-secondary-foreground">
                  {syncing() ? t("customEmoji.syncing") : t("customEmoji.sync")}
                </Text>
              </UiButton>
              <If when={syncing()}>
                <Text class="text-xs text-muted-foreground">{t("chat.loading")}</Text>
              </If>
            </View>
            <If when={syncError() !== null}>
              <Text testID="emoji-sync-error" class="text-xs text-destructive">
                {syncError() ?? ""}
              </Text>
            </If>
          </View>
        </If>
        <If when={serviceReady() && serviceUrl() === null}>
          <View class="gap-3">
            <View class="flex-row items-start justify-between gap-2">
              <Text class="min-w-0 flex-1 text-sm text-muted-foreground">
                {t("customEmoji.hint")}
              </Text>
              <UiButton
                variant="ghost"
                size="sm"
                testID="emoji-list-reload"
                onPress={() => void loadEmojis()}
                disabled={loading() || busy()}
              >
                <Text class="text-xs font-medium text-muted-foreground">
                  {loading() ? t("chat.loading") : t("customEmoji.reload")}
                </Text>
              </UiButton>
            </View>
            <If when={loadError() !== null}>
              <View class="gap-2">
                <Text testID="emoji-load-error" class="text-sm text-destructive">
                  {loadError() ?? ""}
                </Text>
                <UiButton
                  variant="secondary"
                  size="sm"
                  class="self-start"
                  testID="emoji-load-retry"
                  onPress={() => void loadEmojis()}
                >
                  <Text class="text-xs font-medium text-secondary-foreground">
                    {t("common.retry")}
                  </Text>
                </UiButton>
              </View>
            </If>
            <View testID="emoji-form" class="gap-2 rounded-xl border border-border bg-background p-3">
              <Text class="text-sm font-semibold text-foreground">
                {editing() !== null
                  ? t("customEmoji.editTitle", { name: editing() ?? "" })
                  : t("customEmoji.newTitle")}
              </Text>
              <View class="flex-row items-center gap-3">
                <If when={formImageSrc() !== null}>
                  <Image
                    testID="emoji-image-preview"
                    src={formImageSrc() ?? ""}
                    accessibilityLabel={t("customEmoji.image")}
                    style={{ width: 48, height: 48 }}
                  />
                </If>
                <View class="min-w-0 flex-1 gap-1">
                  <UiButton
                    variant="secondary"
                    size="sm"
                    class="self-start"
                    testID="emoji-choose-image"
                    onPress={() => void chooseEmojiImage()}
                    disabled={busy()}
                  >
                    <Text class="text-xs font-medium text-secondary-foreground">
                      {editing() !== null
                        ? t("customEmoji.changeImage")
                        : t("customEmoji.chooseImage")}
                    </Text>
                  </UiButton>
                  <If when={imageData() !== null}>
                    <Text
                      testID="emoji-selected-image"
                      class="text-xs text-muted-foreground line-clamp-1"
                    >
                      {t("customEmoji.selectedImage", {
                        name: imageData()?.fileName ?? "",
                      })}
                    </Text>
                  </If>
                </View>
              </View>
              <If when={imageError() !== null}>
                <Text testID="emoji-image-error" class="text-xs text-destructive">
                  {imageError() ?? ""}
                </Text>
              </If>
              <Text class="text-xs font-medium text-foreground">
                {t("customEmoji.name")}
              </Text>
              <TextField
                testID="emoji-form-name"
                value={name()}
                disabled={busy()}
                autoCapitalize="none"
                autoCorrect={false}
                onChange={(event) => {
                  name.set(event.value);
                  formError.set(null);
                }}
              />
              <If when={emojiNameError() !== null}>
                <Text testID="emoji-name-error" class="text-xs text-destructive">
                  {emojiNameError() ?? ""}
                </Text>
              </If>
              <Text class="text-xs font-medium text-foreground">
                {t("customEmoji.category")}
              </Text>
              <TextField
                testID="emoji-form-category"
                value={category()}
                disabled={busy()}
                onChange={(event) => {
                  category.set(event.value);
                  formError.set(null);
                }}
              />
              <If when={emojiCategoryError() !== null}>
                <Text testID="emoji-category-error" class="text-xs text-destructive">
                  {emojiCategoryError() ?? ""}
                </Text>
              </If>
              <Text class="text-xs font-medium text-foreground">
                {t("customEmoji.aliases")}
              </Text>
              <TextField
                testID="emoji-form-aliases"
                value={aliasesInput()}
                disabled={busy()}
                autoCapitalize="none"
                autoCorrect={false}
                onChange={(event) => {
                  aliasesInput.set(event.value);
                  formError.set(null);
                }}
              />
              <If when={emojiAliasesError() !== null}>
                <Text testID="emoji-aliases-error" class="text-xs text-destructive">
                  {emojiAliasesError() ?? ""}
                </Text>
              </If>
              <If when={formError() !== null}>
                <Text testID="emoji-form-error" class="text-xs text-destructive">
                  {formError() ?? ""}
                </Text>
              </If>
              <View class="flex-row flex-wrap items-center gap-2">
                <UiButton
                  variant="primary"
                  size="md"
                  testID="emoji-form-save"
                  disabled={
                    busy() ||
                    emojiNameError() !== null ||
                    emojiCategoryError() !== null ||
                    emojiAliasesError() !== null ||
                    imageError() !== null ||
                    (editing() === null && imageData() === null)
                  }
                  onPress={() => void saveEmoji()}
                >
                  <Text class="text-sm font-semibold text-primary-foreground">
                    {busy() ? t("customEmoji.saving") : t("customEmoji.save")}
                  </Text>
                </UiButton>
                <If when={editing() !== null || imageData() !== null}>
                  <UiButton
                    variant="ghost"
                    size="md"
                    testID="emoji-form-cancel"
                    disabled={busy()}
                    onPress={resetForm}
                  >
                    <Text class="text-xs font-medium text-muted-foreground">
                      {t("customEmoji.cancel")}
                    </Text>
                  </UiButton>
                </If>
              </View>
            </View>
            <If when={actionError() !== null}>
              <Text testID="emoji-action-error" class="text-sm text-destructive">
                {actionError() ?? ""}
              </Text>
            </If>
            <If when={loading() && emojis().length === 0}>
              <Text testID="emoji-list-loading" class="text-sm text-muted-foreground">
                {t("customEmoji.loading")}
              </Text>
            </If>
            <If when={!loading() && loadError() === null && emojis().length === 0}>
              <Text testID="emoji-list-empty" class="text-sm text-muted-foreground">
                {t("customEmoji.noEmojis")}
              </Text>
            </If>
            <View testID="emoji-list" class="gap-0">
              <Each of={emojis()} key={(emoji) => emoji.name}>
                {(emoji) => (
                  <View
                    testID={`emoji-row-${emoji().name}`}
                    class="flex-row flex-wrap items-center gap-3 border-b border-border py-2.5"
                  >
                    <Image
                      testID={`emoji-list-image-${emoji().name}`}
                      src={session.resolveUrl(emoji().url)}
                      accessibilityLabel={`:${emoji().name}:`}
                      style={{ width: 32, height: 32 }}
                    />
                    <View class="min-w-0 flex-1 gap-0.5">
                      <Text class="text-sm font-medium text-foreground">
                        {`:${emoji().name}:`}
                      </Text>
                      <Text class="text-xs text-muted-foreground">
                        {(emoji().category || t("customEmoji.uncategorized")) +
                          (emoji().aliases.length > 0
                            ? ` · ${emoji().aliases.join(", ")}`
                            : "")}
                      </Text>
                    </View>
                    <View class="flex-row gap-1.5">
                      <UiButton
                        variant="outline"
                        size="sm"
                        testID={`emoji-edit-${emoji().name}`}
                        disabled={busy()}
                        onPress={() => startEdit(emoji())}
                      >
                        <Text class="text-xs font-medium text-foreground">
                          {t("customEmoji.edit")}
                        </Text>
                      </UiButton>
                      <UiButton
                        variant="outline"
                        size="sm"
                        testID={`emoji-delete-${emoji().name}`}
                        disabled={busy()}
                        onPress={() => void deleteEmoji(emoji())}
                      >
                        <Text class="text-xs font-medium text-destructive">
                          {t("customEmoji.remove")}
                        </Text>
                      </UiButton>
                    </View>
                  </View>
                )}
              </Each>
            </View>
          </View>
        </If>
      </Scroll>
    </View>
  );
}

export function WebPushSettings(props: { session: Session; active: () => boolean }) {
  const supported = signal(true);
  const permission = signal<NotificationPermission>("default");
  const subscription = signal<WebPushSubscription | null>(null);
  const publicKey = signal<string | null>(null);
  const loaded = signal(false);
  const checking = signal(true);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const refresh = async () => {
    checking.set(true);
    error.set(null);
    try {
      const status = await props.session.webPushStatus();
      supported.set(status.supported);
      permission.set(status.permission);
      subscription.set(status.subscription);
      if (!status.supported) {
        publicKey.set(null);
        loaded.set(true);
        return;
      }
      const config = await props.session.fetchWebPushConfig();
      if (!config.ok) {
        error.set(t("notifications.webPush.error"));
        loaded.set(true);
        return;
      }
      publicKey.set(config.publicKey);
      if (status.subscription && config.publicKey) {
        const saved = await props.session.registerWebPushSubscription(status.subscription);
        if (!saved.ok && saved.status === 409) {
          await props.session.unsubscribeWebPush();
          subscription.set(null);
        }
      }
      loaded.set(true);
    } finally {
      checking.set(false);
    }
  };
  effect(() => {
    if (!props.active()) return;
    untracked(() => {
      void refresh();
    });
  });
  const toggle = async (enabled: boolean) => {
    if (busy()) return;
    busy.set(true);
    error.set(null);
    try {
      if (enabled) {
        if (!supported()) {
          error.set(t("notifications.webPush.unsupported"));
          return;
        }
        if (publicKey() === null) {
          error.set(t("notifications.webPush.unconfigured"));
          return;
        }
        let nextPermission = permission();
        if (nextPermission !== "granted") {
          nextPermission = await props.session.requestNotificationPermission();
          permission.set(nextPermission);
        }
        if (nextPermission !== "granted") {
          error.set(
            t(
              nextPermission === "unavailable"
                ? "notifications.webPush.unsupported"
                : "notifications.webPush.blocked",
            ),
          );
          return;
        }
        const key = publicKey();
        if (!key) {
          error.set(t("notifications.webPush.unconfigured"));
          return;
        }
        const subscribed = await props.session.subscribeWebPush(key);
        if (!subscribed.ok) {
          error.set(t("notifications.webPush.error"));
          return;
        }
        const saved = await props.session.registerWebPushSubscription(subscribed.subscription);
        if (!saved.ok) {
          await props.session.unsubscribeWebPush();
          error.set(
            t(
              saved.status === 409
                ? "notifications.webPush.conflict"
                : "notifications.webPush.error",
            ),
          );
          return;
        }
        subscription.set(subscribed.subscription);
      } else {
        const current = subscription();
        const local = await props.session.unsubscribeWebPush();
        if (!local.ok) {
          error.set(t("notifications.webPush.error"));
          return;
        }
        subscription.set(null);
        if (current) {
          const removed = await props.session.unregisterWebPushSubscription(current.endpoint);
          if (!removed.ok) {
            error.set(t("notifications.webPush.error"));
            return;
          }
        }
      }
    } finally {
      busy.set(false);
    }
  };
  const description = () => {
    if (checking() && !loaded()) return "";
    if (!supported()) return t("notifications.webPush.unsupported");
    if (publicKey() === null) return t("notifications.webPush.unconfigured");
    if (permission() === "denied") return t("notifications.webPush.blocked");
    return subscription() !== null
      ? t("notifications.webPush.onDescription")
      : t("notifications.webPush.offDescription");
  };
  const toggleDisabled = () =>
    busy() ||
    checking() ||
    !supported() ||
    publicKey() === null ||
    (permission() === "denied" && subscription() === null);
  return (
    <View testID="web-push-settings" class="gap-1.5 rounded-xl bg-secondary/50 p-3">
      <View class="flex-row items-start justify-between gap-3">
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class="text-sm font-medium text-foreground">
            {t("notifications.webPush.title")}
          </Text>
          <Text class="text-xs text-muted-foreground">{description()}</Text>
        </View>
        <UiSwitch
          testID="web-push-toggle"
          checked={subscription() !== null}
          disabled={toggleDisabled()}
          onChange={(checked) => {
            void toggle(checked);
          }}
          class="flex-row items-center"
          accessibilityLabel={t("notifications.webPush.title")}
        />
      </View>
      <If when={error() !== null}>
        <Text testID="web-push-error" class="text-xs text-destructive">
          {error() ?? ""}
        </Text>
      </If>
    </View>
  );
}

export function NativePushSettings(props: { session: Session; active: () => boolean }) {
  const state = () => props.session.nativePushState();
  const loaded = signal(false);
  effect(() => {
    if (!props.active()) return;
    untracked(() => {
      if (loaded()) return;
      loaded.set(true);
      void props.session.refreshNativePush();
    });
  });
  const description = () => {
    const current = state();
    if (!current.supported) return t("notifications.nativePush.unsupported");
    if (current.error === "permission" || current.permission === "denied") {
      return t("notifications.nativePush.blocked");
    }
    if (current.error === "unconfigured" || (current.enabled && !current.configured && !current.busy && current.error === null && !current.registered)) {
      return t("notifications.nativePush.unconfigured");
    }
    if (current.busy) return t("notifications.nativePush.working");
    if (current.enabled && current.registered) {
      return t("notifications.nativePush.onDescription");
    }
    if (current.enabled) return t("notifications.nativePush.registering");
    return t("notifications.nativePush.offDescription");
  };
  const errorText = () => {
    const current = state();
    if (current.error === "permission") return t("notifications.nativePush.blocked");
    if (current.error === "unconfigured") return t("notifications.nativePush.unconfigured");
    if (current.error === "failed") return t("notifications.nativePush.error");
    return null;
  };
  const testText = () => {
    switch (state().test) {
      case "sending":
        return t("notifications.nativePush.testSending");
      case "sent":
        return t("notifications.nativePush.testSent");
      case "received":
        return t("notifications.nativePush.testReceived");
      case "failed":
        return t("notifications.nativePush.testFailed");
      default:
        return null;
    }
  };
  return (
    <View testID="native-push-settings" class="gap-1.5 rounded-xl bg-secondary/50 p-3">
      <View class="flex-row items-start justify-between gap-3">
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class="text-sm font-medium text-foreground">
            {t("notifications.nativePush.title")}
          </Text>
          <Text testID="native-push-description" class="text-xs text-muted-foreground">
            {description()}
          </Text>
        </View>
        <UiSwitch
          testID="native-push-toggle"
          checked={state().enabled}
          disabled={!state().supported || state().busy}
          onChange={(checked) => {
            void props.session.setNativePushEnabled(checked);
          }}
          class="flex-row items-center"
          accessibilityLabel={t("notifications.nativePush.title")}
        />
      </View>
      <If when={errorText() !== null}>
        <Text testID="native-push-error" class="text-xs text-destructive">
          {errorText() ?? ""}
        </Text>
      </If>
      <If when={state().enabled && state().registered}>
        <View class="flex-row flex-wrap items-center gap-2">
          <UiButton
            variant="outline"
            size="sm"
            testID="native-push-test"
            disabled={state().test === "sending"}
            onPress={() => void props.session.sendNativePushTest()}
          >
            <Text class="text-xs font-medium text-foreground">
              {t("notifications.nativePush.sendTest")}
            </Text>
          </UiButton>
          <If when={testText() !== null}>
            <Text testID="native-push-test-status" class="text-xs text-muted-foreground">
              {testText() ?? ""}
            </Text>
          </If>
        </View>
      </If>
    </View>
  );
}
