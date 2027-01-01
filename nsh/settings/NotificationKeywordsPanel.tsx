import { effect, signal, Text, View, Scroll } from "nsh";
import { sheetScrollMaxHeight, TextField, UiButton, UiSwitch } from "../ui/controls";
import { t } from "nsh/i18n";
import { type Session } from "../src/session";
import { type NotificationKeyword } from "../src/types";

export function keywordHasControl(value: string): boolean {
  for (const char of value) {
    const cp = char.codePointAt(0) ?? 0;
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) return true;
  }
  return false;
}

export function keywordDraftError(
  draft: string,
  keywords: NotificationKeyword[],
): string | null {
  const keyword = draft.trim();
  if (draft !== "" && keyword === "") return t("notifications.keywordInvalid");
  if (keyword === "") return null;
  if (Array.from(keyword).length > 64 || keywordHasControl(keyword)) {
    return t("notifications.keywordInvalid");
  }
  if (keywords.length >= 10) return t("notifications.keywordLimit");
  if (keywords.some((item) => item.keyword === keyword)) {
    return t("notifications.keywordDuplicate");
  }
  return null;
}

export function NotificationKeywordsPanel(props: {
  session: Session;
  onBack: () => void;
  onClose: () => void;
}) {
  const session = props.session;
  const loading = signal(false);
  const busy = signal(false);
  const loaded = signal(false);
  const loadError = signal<string | null>(null);
  const actionError = signal<string | null>(null);
  const draft = signal("");
  const draftDevice = signal(true);

  const load = async () => {
    loading.set(true);
    loadError.set(null);
    const result = await session.loadNotificationKeywords();
    loading.set(false);
    if (result.ok) loaded.set(true);
    else
      loadError.set(
        result.error
          ? `${t("notifications.keywordError")} ${result.error}`
          : t("notifications.keywordError"),
      );
  };

  let initialLoadStarted = false;
  effect(() => {
    if (initialLoadStarted) return;
    initialLoadStarted = true;
    void Promise.resolve().then(() => load());
  });

  const addError = () => keywordDraftError(draft(), session.notificationKeywords());
  const update = async (
    task: () => Promise<{ ok: boolean; error?: string }>,
    clearDraft: boolean,
  ) => {
    if (busy() || !loaded()) return;
    busy.set(true);
    actionError.set(null);
    const result = await task();
    busy.set(false);
    if (!result.ok) {
      actionError.set(
        result.error
          ? `${t("notifications.keywordActionError")} ${result.error}`
          : t("notifications.keywordActionError"),
      );
      return;
    }
    if (clearDraft) draft.set("");
  };
  const add = () => {
    const keyword = draft().trim();
    if (keyword === "" || addError() !== null) return;
    void update(
      () => session.addNotificationKeyword(keyword, !draftDevice()),
      true,
    );
  };

  return (
    <View class="gap-3">
      <View class="flex-row items-center justify-between gap-2">
        <View class="min-w-0 flex-1 flex-row items-center gap-1">
          <UiButton
            variant="ghost"
            size="icon"
            onPress={props.onBack}
            accessibilityLabel={t("chat.back")}
          >
            <Text class="text-2xl text-foreground">‹</Text>
          </UiButton>
          <Text class="min-w-0 flex-1 text-xl font-bold text-card-foreground line-clamp-1">
            {t("notifications.keywordsTitle")}
          </Text>
        </View>
        <UiButton
          variant="ghost"
          size="sm"
          onPress={props.onClose}
        >
          <Text class="text-sm text-muted-foreground">{t("common.close")}</Text>
        </UiButton>
      </View>
      <Scroll style={{ maxHeight: sheetScrollMaxHeight(460) }} contentClass="gap-3">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-xs font-medium text-muted-foreground">
            {t("notifications.channelScope")}
            {loaded()
              ? ` · ${session.notificationKeywords().length}/10`
              : ""}
          </Text>
          <UiButton
            variant="ghost"
            size="sm"
            onPress={() => void load()}
            disabled={loading() || busy()}
            testID="keyword-reload"
          >
            <Text class="text-xs font-medium text-muted-foreground">
              {loading() ? t("chat.loading") : t("notifications.keywordReload")}
            </Text>
          </UiButton>
        </View>
        <Text class="text-sm text-muted-foreground">
          {t("notifications.keywordsHint")}
        </Text>
        <If when={loadError() !== null}>
          <Text class="text-sm text-destructive">{loadError() ?? ""}</Text>
        </If>
        <If when={!loaded() && loading()}>
          <Text class="text-sm text-muted-foreground">{t("chat.loading")}</Text>
        </If>
        <If when={loaded()}>
          <View class="gap-2">
            <View class="flex-row items-end gap-2">
              <View class="min-w-0 flex-1 gap-1">
                <Text class="text-xs font-medium text-muted-foreground">
                  {t("notifications.keywordInput")}
                </Text>
                <TextField
                  testID="keyword-input"
                  value={draft()}
                  onChange={(event) => draft.set(event.value)}
                  placeholder={t("notifications.keywordInput")}
                />
              </View>
              <UiButton
                variant="primary"
                size="md"
                onPress={add}
                disabled={busy() || draft().trim() === "" || addError() !== null}
                testID="keyword-add"
              >
                <Text class="text-sm font-semibold text-primary-foreground">
                  {t("notifications.keywordAdd")}
                </Text>
              </UiButton>
            </View>
            <UiSwitch
              checked={draftDevice()}
              disabled={busy()}
              onChange={(checked) => draftDevice.set(checked)}
              testID="keyword-device-new"
              accessibilityLabel={t("notifications.keywordDeviceNew")}
              class="flex-row items-center gap-2"
            >
              <Text class="text-sm text-foreground">
                {t("notifications.keywordDevice")}
              </Text>
            </UiSwitch>
            <If when={addError() !== null}>
              <Text class="text-xs text-muted-foreground">{addError() ?? ""}</Text>
            </If>
            <If when={actionError() !== null}>
              <Text class="text-xs text-destructive">{actionError() ?? ""}</Text>
            </If>
            <View class="gap-1">
              <Each
                of={session.notificationKeywords()}
                key={(item) => item.keyword}
              >
                {(item) => (
                  <View class="flex-row items-center gap-2 rounded-xl border border-border p-3">
                    <Text class="min-w-0 flex-1 text-sm font-medium text-foreground">
                      {item().keyword}
                    </Text>
                    <UiSwitch
                      checked={!item().in_app_only}
                      disabled={busy()}
                      onChange={(checked) =>
                        void update(
                          () =>
                            session.setNotificationKeywordDelivery(
                              item().keyword,
                              !checked,
                            ),
                          false,
                        )
                      }
                      testID={`keyword-device-${item().keyword}`}
                      accessibilityLabel={t("notifications.keywordDeviceRow", {
                        keyword: item().keyword,
                      })}
                      class="flex-row items-center"
                    />
                    <UiButton
                      variant="outline"
                      size="sm"
                      onPress={() =>
                        void update(
                          () => session.removeNotificationKeyword(item().keyword),
                          false,
                        )
                      }
                      disabled={busy()}
                      testID={`keyword-remove-${item().keyword}`}
                      accessibilityLabel={t("notifications.keywordRemoveRow", {
                        keyword: item().keyword,
                      })}
                    >
                      <Text class="text-xs font-medium text-foreground">
                        {t("notifications.keywordRemove")}
                      </Text>
                    </UiButton>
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
