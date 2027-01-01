import { effect, signal, Text, View, Scroll, locale } from "nsh";
import { Avatar } from "nsh/base";
import { sheetScrollMaxHeight, TextField, UiButton } from "../ui/controls";
import { t } from "nsh/i18n";
import { type Session } from "../src/session";
import { groupApps, type AppGroupKey, type AppSummary, type ApprovalWarning } from "../src/apps";
import { parseTimestamp } from "../src/types";
import { AppDetailPanel } from "./AppDetailPanel";

export function appTestIdPart(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_");
}

export function formatAppTime(value: string | null | undefined): string {
  if (!value) return "";
  const date = parseTimestamp(value);
  return date ? date.toLocaleString(locale() || undefined) : value;
}

export function appUserLabel(session: Session, userId: string): string {
  const user = session.users()[userId];
  if (!user) return userId;
  const name = user.display_name.trim() || user.user_name || userId;
  return user.user_name ? `${name} (@${user.user_name})` : name;
}

export function appActionFailureText(
  result: { status?: number; error?: string },
  fallback: string,
): string {
  if (result.status === 403) return t("admin.apps.actions.forbidden");
  if (result.status === 404) return t("admin.apps.actions.notFound");
  if (result.status === 409) return t("admin.apps.actions.conflict");
  return result.error && result.error.trim() !== "" ? result.error : fallback;
}

export function appGroupTitle(key: AppGroupKey): string {
  switch (key) {
    case "pending":
      return t("admin.apps.pending");
    case "mine":
      return t("admin.apps.mine");
    case "installed":
      return t("admin.apps.installed");
    case "other":
      return t("admin.apps.other");
  }
}

export function appStatusText(status: AppSummary["status"]): string {
  return t(`admin.apps.statuses.${status}`);
}

export function appSubtitle(app: AppSummary): string {
  return [
    appStatusText(app.status),
    app.system_key ? t("admin.apps.standard") : "",
    app.manifest.notification_only ? t("admin.apps.notificationOnly") : "",
    app.can_manage ? "" : t("admin.apps.viewOnly"),
  ]
    .filter((part) => part !== "")
    .join(" · ");
}

export function approvalWarningText(warning: ApprovalWarning): string {
  switch (warning) {
    case "addressed":
      return t("admin.apps.approval.warning_addressed");
    case "workspaceCommands":
      return t("admin.apps.approval.warning_workspaceCommands");
    case "unjoined":
      return t("admin.apps.approval.warning_unjoined");
  }
}

export function AdminAppMetaRow(props: { label: string; value: string; testID?: string }) {
  return (
    <View class="flex-row items-start justify-between gap-2">
      <Text class="text-xs text-muted-foreground">{props.label}</Text>
      <Text
        testID={props.testID}
        class="min-w-0 flex-1 text-right text-xs text-foreground"
      >
        {props.value}
      </Text>
    </View>
  );
}

export function AppsSettingsScreen(props: {
  session: Session;
  onBack: () => void;
  onClose: () => void;
}) {
  return (
    <View class="gap-3">
      <View class="flex-row items-center justify-between gap-2">
        <View class="min-w-0 flex-1 flex-row items-center gap-1">
          <UiButton
            variant="ghost"
            size="icon"
            testID="apps-settings-back"
            onPress={props.onBack}
            accessibilityLabel={t("chat.back")}
          >
            <Text class="text-2xl text-foreground">‹</Text>
          </UiButton>
          <Text class="min-w-0 flex-1 text-xl font-bold text-card-foreground line-clamp-1">
            {t("admin.apps.title")}
          </Text>
        </View>
        <UiButton
          variant="ghost"
          size="sm"
          testID="apps-settings-close"
          onPress={props.onClose}
        >
          <Text class="text-sm text-muted-foreground">{t("common.close")}</Text>
        </UiButton>
      </View>
      <AppsPanel session={props.session} />
    </View>
  );
}

export function AppsPanel(props: { session: Session }) {
  const session = props.session;
  const apps = signal<AppSummary[] | null>(null);
  const loading = signal(true);
  const loadError = signal(false);
  const selectedAppId = signal<string | null>(null);
  const creating = signal(false);
  const createName = signal("");
  const createDescription = signal("");
  const createBusy = signal(false);
  const createError = signal<string | null>(null);
  let alive = true;
  let loadSeq = 0;
  effect(() => () => {
    alive = false;
  });
  const load = async () => {
    loading.set(true);
    loadError.set(false);
    const seq = ++loadSeq;
    const result = await session.listApps();
    if (!alive || seq !== loadSeq) return;
    loading.set(false);
    if (!result.ok || !result.apps) {
      loadError.set(true);
      return;
    }
    apps.set(result.apps);
  };
  let initialLoadStarted = false;
  effect(() => {
    if (initialLoadStarted) return;
    initialLoadStarted = true;
    void Promise.resolve().then(() => load());
  });
  const groups = () => {
    const current = session.me();
    return groupApps(
      apps() ?? [],
      current?.id ?? null,
      current?.is_admin === true,
    ).map((group) => ({ ...group, title: appGroupTitle(group.key) }));
  };
  const openCreate = () => {
    createName.set("");
    createDescription.set("");
    createError.set(null);
    creating.set(true);
  };
  const submitCreate = async () => {
    if (createBusy()) return;
    const name = createName().trim();
    if (name === "") {
      createError.set(t("admin.apps.create.nameRequired"));
      return;
    }
    createBusy.set(true);
    createError.set(null);
    const result = await session.createApp(name, createDescription());
    if (!alive) return;
    createBusy.set(false);
    if (!result.ok || !result.id) {
      createError.set(
        result.error && result.error.trim() !== ""
          ? result.error
          : t("admin.apps.create.error"),
      );
      return;
    }
    const id = result.id;
    creating.set(false);
    createName.set("");
    createDescription.set("");
    selectedAppId.set(id);
    void load();
  };
  return (
    <View class="gap-2">
      <If when={selectedAppId() !== null}>
        <AppDetailPanel
          session={session}
          appId={selectedAppId() ?? ""}
          onBack={() => {
            selectedAppId.set(null);
            void load();
          }}
          onChanged={() => void load()}
          onDeleted={() => {
            selectedAppId.set(null);
            void load();
          }}
        />
      </If>
      <If when={selectedAppId() === null && creating()}>
        <Scroll style={{ maxHeight: sheetScrollMaxHeight(470) }} contentClass="gap-3 pb-2">
          <View class="gap-1">
            <Text class="text-base font-semibold text-card-foreground">
              {t("admin.apps.create.title")}
            </Text>
            <Text class="text-xs text-muted-foreground">
              {t("admin.apps.create.help")}
            </Text>
          </View>
          <View testID="apps-create-form" class="gap-2 rounded-xl border border-border p-3">
            <Text class="text-xs font-medium text-foreground">
              {t("admin.apps.create.name")}
            </Text>
            <TextField
              testID="apps-create-name"
              accessibilityLabel={t("admin.apps.create.name")}
              value={createName()}
              maxLength={80}
              disabled={createBusy()}
              onChange={(event) => {
                createName.set(event.value);
                createError.set(null);
              }}
            />
            <Text class="text-xs font-medium text-foreground">
              {t("admin.apps.create.description")}
            </Text>
            <TextField
              testID="apps-create-description"
              accessibilityLabel={t("admin.apps.create.description")}
              value={createDescription()}
              multiline
              maxLength={4000}
              disabled={createBusy()}
              onChange={(event) => createDescription.set(event.value)}
              style={{ minHeight: 80, maxHeight: 180 }}
            />
            <If when={createError() !== null}>
              <View role="alert">
                <Text testID="apps-create-error" class="text-sm text-destructive">
                  {createError() ?? ""}
                </Text>
              </View>
            </If>
            <View class="flex-row flex-wrap gap-2">
              <UiButton
                variant="primary"
                size="md"
                testID="apps-create-submit"
                disabled={createBusy() || createName().trim() === ""}
                onPress={() => void submitCreate()}
              >
                <Text class="text-sm font-semibold text-primary-foreground">
                  {createBusy()
                    ? t("admin.apps.create.creating")
                    : t("admin.apps.create.submit")}
                </Text>
              </UiButton>
              <UiButton
                variant="secondary"
                size="md"
                testID="apps-create-cancel"
                disabled={createBusy()}
                onPress={() => {
                  creating.set(false);
                  createError.set(null);
                }}
              >
                <Text class="text-sm font-medium text-secondary-foreground">
                  {t("admin.apps.create.cancel")}
                </Text>
              </UiButton>
            </View>
          </View>
        </Scroll>
      </If>
      <If when={selectedAppId() === null && !creating()}>
        <Scroll style={{ maxHeight: sheetScrollMaxHeight(470) }} contentClass="gap-3 pb-2">
          <View class="flex-row items-start justify-between gap-2">
            <Text class="min-w-0 flex-1 text-sm text-muted-foreground">
              {t("admin.apps.description")}
            </Text>
            <View class="flex-row items-center gap-2">
              <UiButton
                variant="primary"
                size="sm"
                testID="apps-create-open"
                onPress={openCreate}
              >
                <Text class="text-xs font-semibold text-primary-foreground">
                  {t("admin.apps.create.action")}
                </Text>
              </UiButton>
              <UiButton
                variant="secondary"
                size="sm"
                testID="admin-apps-refresh"
                disabled={loading()}
                onPress={() => void load()}
              >
                <Text class="text-xs font-medium text-secondary-foreground">
                  {t("admin.apps.refresh")}
                </Text>
              </UiButton>
            </View>
          </View>
          <If when={loadError()}>
            <View role="alert" class="gap-2">
              <Text testID="admin-apps-load-error" class="text-sm text-destructive">
                {t("admin.apps.loadError")}
              </Text>
              <UiButton
                variant="secondary"
                size="sm"
                class="self-start"
                testID="admin-apps-retry"
                onPress={() => void load()}
              >
                <Text class="text-xs font-medium text-secondary-foreground">
                  {t("common.retry")}
                </Text>
              </UiButton>
            </View>
          </If>
          <If when={loading() && apps() === null}>
            <Text testID="admin-apps-loading" class="text-sm text-muted-foreground">
              {t("admin.apps.loading")}
            </Text>
          </If>
          <If when={apps() !== null}>
            <Each of={groups()} key={(group) => group.key}>
              {(group) => (
                <View testID={`admin-apps-group-${group().key}`} class="gap-2">
                  <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                    {group().title}
                  </Text>
                  <If when={group().apps.length === 0}>
                    <Text class="text-sm text-muted-foreground">
                      {t("admin.apps.empty")}
                    </Text>
                  </If>
                  <View class="gap-2">
                    <Each of={group().apps} key={(app) => app.id}>
                      {(app) => (
                        <UiButton
                          variant="outline"
                          size="md"
                          class="gap-3"
                          testID={`admin-app-row-${app().id}`}
                          onPress={() => selectedAppId.set(app().id)}
                        >
                          <Avatar
                            class="size-9 rounded-full"
                            name={app().name}
                            src={
                              app().icon_url
                                ? session.resolveUrl(app().icon_url!)
                                : null
                            }
                            fallbackClass="items-center justify-center rounded-full bg-secondary text-xs font-semibold text-secondary-foreground"
                          />
                          <View class="min-w-0 flex-1 gap-0.5">
                            <Text class="text-sm font-medium text-foreground">
                              {app().name}
                            </Text>
                            <Text class="text-xs text-muted-foreground">
                              {appSubtitle(app())}
                            </Text>
                          </View>
                          <Text class="text-sm text-muted-foreground">›</Text>
                        </UiButton>
                      )}
                    </Each>
                  </View>
                </View>
              )}
            </Each>
          </If>
        </Scroll>
      </If>
    </View>
  );
}
