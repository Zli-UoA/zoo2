import { effect, signal, Text, View, Scroll } from "nsh";
import { Avatar } from "nsh/base";
import { SegmentedTabs, sheetScrollMaxHeight, TextField, UiButton, UiSwitch } from "../ui/controls";
import { showConfirm } from "../ui/confirm";
import { t } from "nsh/i18n";
import { type Session } from "../src/session";
import { APP_SCOPES, appAccess, appDraftIsDirty, appSaveBody, approvalWarnings, draftFromDetail, eventsNeedingScope, settingScopes, toggleEvent as toggleAppEvent, updateDraftList, withSettingScopes, type AppAction, type AppDetail, type AppDraft, type AppListFieldKey, type EventCatalog, type EventCatalogEntry } from "../src/apps";
import { displayNameOf } from "../src/types";
import { AppCollaboratorsPanel, AppEndpointVerification, AppHistoryPanel } from "./AppCollaboratorsHistory";
import { AppCredentialsPanel, AppDeliveriesPanel } from "./AppCredentialsDeliveries";
import { AppWebhooksPanel } from "./AppWebhooksPanel";
import { AdminAppMetaRow, appActionFailureText, appStatusText, appSubtitle, appTestIdPart, approvalWarningText } from "./AppsPanel";

export function AppDetailPanel(props: {
  session: Session;
  appId: string;
  onBack: () => void;
  onChanged: () => void;
  onDeleted: () => void;
}) {
  const session = props.session;
  const detail = signal<AppDetail | null>(null);
  const loading = signal(true);
  const loadError = signal<"failed" | "accessLost" | null>(null);
  const busy = signal(false);
  const actionError = signal<string | null>(null);
  const showManifest = signal(false);
  const consentBusy = signal(false);
  const consentError = signal<string | null>(null);
  const consentRevoked = signal(false);
  const tab = signal<
    | "overview"
    | "edit"
    | "credentials"
    | "deliveries"
    | "collaborators"
    | "webhooks"
    | "history"
  >("overview");
  const savedDraft = signal<AppDraft | null>(null);
  const draft = signal<AppDraft | null>(null);
  const expectedUpdatedAt = signal("");
  const saving = signal(false);
  const editError = signal<string | null>(null);
  const editSaved = signal(false);
  const editConflict = signal(false);
  const eventCatalog = signal<EventCatalog | null>(null);
  const catalogLoading = signal(false);
  const catalogError = signal(false);
  const eventFilter = signal("");
  const isAdmin = () => session.me()?.is_admin === true;
  const access = () =>
    detail()
      ? appAccess(detail()!, session.me()?.id ?? null, isAdmin())
      : { canManage: false, canAdminister: false };
  let catalogRequested = false;
  let alive = true;
  effect(() => () => {
    alive = false;
  });
  const loadDetail = async (mode: "initial" | "refresh" | "reset") => {
    if (!detail()) loading.set(true);
    loadError.set(null);
    const result = await session.getAppDetail(props.appId);
    if (!alive) return;
    loading.set(false);
    if (!result.ok || !result.app) {
      if (result.status === 403) {
        detail.set(null);
        loadError.set("accessLost");
      } else if (!detail()) {
        loadError.set("failed");
      } else {
        actionError.set(t("admin.apps.actions.error"));
      }
      return;
    }
    const app = result.app;
    const fresh = draftFromDetail(app);
    const previousSaved = savedDraft();
    const previousDraft = draft();
    const dirty =
      previousSaved !== null &&
      previousDraft !== null &&
      appDraftIsDirty(previousSaved, previousDraft);
    detail.set(app);
    if (mode === "refresh" && dirty) {
      if (app.updated_at !== expectedUpdatedAt()) {
        editConflict.set(true);
      }
    } else {
      savedDraft.set(fresh);
      draft.set(fresh);
      expectedUpdatedAt.set(app.updated_at);
      editConflict.set(false);
      if (mode === "reset") {
        editError.set(null);
        editSaved.set(false);
      }
    }
  };
  let initialLoadStarted = false;
  effect(() => {
    if (initialLoadStarted) return;
    initialLoadStarted = true;
    void Promise.resolve().then(() => loadDetail("initial"));
  });
  const loadCatalog = async () => {
    if (catalogLoading()) return;
    catalogLoading.set(true);
    catalogError.set(false);
    const result = await session.fetchAppEventCatalog();
    if (!alive) return;
    catalogLoading.set(false);
    if (!result.ok || !result.catalog) {
      catalogError.set(true);
      return;
    }
    eventCatalog.set(result.catalog);
  };
  effect(() => {
    if (catalogRequested) return;
    if (
      tab() !== "edit" ||
      !detail() ||
      detail()!.system_key !== null ||
      !access().canManage
    ) {
      return;
    }
    catalogRequested = true;
    void Promise.resolve().then(() => loadCatalog());
  });
  const canEdit = () =>
    detail() !== null &&
    detail()!.system_key === null &&
    access().canManage;
  const canCollaborators = () =>
    detail() !== null &&
    detail()!.system_key === null &&
    access().canManage;
  const canWebhooks = () =>
    detail() !== null &&
    detail()!.manifest.notification_only &&
    access().canManage;
  const visibleTab = () => {
    const current = tab();
    if (current === "edit" && !canEdit()) return "overview";
    if (current === "collaborators" && !canCollaborators()) return "overview";
    if (current === "webhooks" && !canWebhooks()) return "overview";
    if (
      (current === "credentials" ||
        current === "deliveries" ||
        current === "history") &&
      !access().canManage
    ) {
      return "overview";
    }
    return current;
  };
  const draftDirty = () => {
    const saved = savedDraft();
    const current = draft();
    return saved !== null && current !== null && appDraftIsDirty(saved, current);
  };
  const updateDraft = (update: (current: AppDraft) => AppDraft) => {
    const current = draft();
    if (!current) return;
    draft.set(update(current));
    editSaved.set(false);
    editError.set(null);
  };
  const scopeRequiredBy = (scope: string): string[] => {
    const current = draft();
    if (!current) return [];
    const settings = settingScopes(current.manifest);
    return [
      ...eventsNeedingScope(current.manifest, eventCatalog(), scope),
      ...(settings[scope] ?? []),
    ];
  };
  const filteredEvents = (): EventCatalogEntry[] => {
    const catalog = eventCatalog();
    if (!catalog) return [];
    const needle = eventFilter().trim().toLowerCase();
    const selected = draft()?.manifest.events ?? [];
    return catalog.native_events
      .filter((entry) => !needle || entry.name.toLowerCase().includes(needle))
      .slice()
      .sort((a, b) => {
        const aSelected = selected.includes(a.name) ? 0 : 1;
        const bSelected = selected.includes(b.name) ? 0 : 1;
        return aSelected - bSelected || a.name.localeCompare(b.name);
      });
  };
  const toggleScope = (scope: string, checked: boolean) => {
    updateDraft((current) => ({
      ...current,
      manifest: {
        ...current.manifest,
        scopes: checked
          ? current.manifest.scopes.includes(scope)
            ? current.manifest.scopes
            : [...current.manifest.scopes, scope]
          : current.manifest.scopes.filter((item) => item !== scope),
      },
    }));
  };
  const setListField = (key: AppListFieldKey, text: string) => {
    updateDraft((current) => updateDraftList(current, key, text));
  };
  const saveApp = async () => {
    const current = draft();
    const saved = savedDraft();
    if (!current || !saved || saving() || editConflict()) return;
    if (current.name.trim() === "") {
      editError.set(t("admin.apps.edit.nameRequired"));
      return;
    }
    saving.set(true);
    editError.set(null);
    editSaved.set(false);
    const result = await session.updateApp(
      props.appId,
      appSaveBody(current, saved, expectedUpdatedAt()),
    );
    if (!alive) return;
    saving.set(false);
    if (!result.ok) {
      if (result.status === 409) {
        editConflict.set(true);
      } else {
        editError.set(
          appActionFailureText(result, t("admin.apps.edit.saveError")),
        );
      }
      return;
    }
    await loadDetail("reset");
    if (!alive) return;
    editSaved.set(true);
    props.onChanged();
  };
  const discardEdits = () => {
    const saved = savedDraft();
    if (!saved) return;
    draft.set(saved);
    editError.set(null);
    editConflict.set(false);
    editSaved.set(false);
  };
  const reloadEdits = () => {
    editError.set(null);
    editConflict.set(false);
    editSaved.set(false);
    void loadDetail("reset");
  };
  const ownerLabel = () => {
    const current = detail();
    if (!current) return "";
    const owner = session.users()[current.owner_id];
    return owner ? displayNameOf(owner) : t("admin.apps.unknownDeveloper");
  };
  const warnings = () =>
    detail() ? approvalWarnings(detail()!.manifest) : [];
  const stopped = () =>
    detail()?.status === "draft" && detail()?.installation?.active === true;
  const runAction = async (
    action: AppAction,
    body?: Record<string, unknown>,
  ) => {
    if (busy() || !detail()) return;
    busy.set(true);
    actionError.set(null);
    const result = await session.runAppAction(props.appId, action, body);
    if (!alive) return;
    busy.set(false);
    if (!result.ok) {
      if (result.status === 409) {
        actionError.set(t("admin.apps.actions.conflict"));
        await loadDetail("refresh");
      } else {
        actionError.set(
          appActionFailureText(result, t("admin.apps.actions.error")),
        );
      }
      return;
    }
    if (action === "delete") {
      props.onDeleted();
      return;
    }
    await loadDetail("refresh");
    props.onChanged();
  };
  const confirmDisable = async () => {
    if (busy() || !detail()) return;
    const standard = detail()!.system_key !== null;
    const confirmed = await showConfirm({
      title: t("admin.apps.disable.title", { name: detail()!.name }),
      description: standard
        ? t("admin.apps.disable.standardHelp")
        : t("admin.apps.disable.help"),
      actions: [
        {
          id: "confirm",
          label: t("admin.apps.disable.action"),
          role: "destructive",
        },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (confirmed.action !== "confirm") return;
    await runAction("disable");
  };
  const confirmDelete = async () => {
    if (busy() || !detail()) return;
    const confirmed = await showConfirm({
      title: t("admin.apps.delete.title", { name: detail()!.name }),
      description: t("admin.apps.delete.help"),
      actions: [
        {
          id: "confirm",
          label: t("admin.apps.delete.action"),
          role: "destructive",
        },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (confirmed.action !== "confirm") return;
    await runAction("delete");
  };
  const revokeConsent = async () => {
    if (consentBusy()) return;
    consentBusy.set(true);
    consentError.set(null);
    consentRevoked.set(false);
    const result = await session.revokeAppAuthorization(props.appId);
    if (!alive) return;
    consentBusy.set(false);
    if (!result.ok) {
      consentError.set(
        appActionFailureText(result, t("admin.apps.consent.error")),
      );
      return;
    }
    consentRevoked.set(true);
  };
  return (
    <View class="gap-2">
      <View class="flex-row items-center gap-2">
        <View class="min-w-0 flex-1 flex-row items-center gap-1">
          <UiButton
            variant="ghost"
            size="icon"
            testID="admin-app-back"
            onPress={props.onBack}
            accessibilityLabel={t("admin.apps.back")}
          >
            <Text class="text-2xl text-foreground">‹</Text>
          </UiButton>
          <Text class="min-w-0 flex-1 text-base font-semibold text-card-foreground line-clamp-1">
            {detail()?.name ?? t("admin.apps.title")}
          </Text>
        </View>
        <UiButton
          variant="secondary"
          size="sm"
          testID="admin-app-reload"
          disabled={loading() || busy() || saving()}
          onPress={() => void loadDetail("refresh")}
        >
          <Text class="text-xs font-medium text-secondary-foreground">
            {t("admin.apps.refresh")}
          </Text>
        </UiButton>
      </View>
      <If when={detail() !== null}>
        <View testID="apps-tabs">
          <SegmentedTabs
            value={visibleTab()}
            onChange={(value) => tab.set(value)}
            accessibilityLabel={t("admin.apps.title")}
            options={[
              {
                value: "overview" as const,
                testID: "apps-tab-overview",
                label: t("admin.apps.tab.overview"),
              },
              ...(canEdit()
                ? [
                    {
                      value: "edit" as const,
                      testID: "apps-tab-edit",
                      label: t("admin.apps.tab.edit"),
                    },
                  ]
                : []),
              ...(access().canManage
                ? [
                    {
                      value: "credentials" as const,
                      testID: "apps-tab-credentials",
                      label: t("admin.apps.tab.credentials"),
                    },
                    {
                      value: "deliveries" as const,
                      testID: "apps-tab-deliveries",
                      label: t("admin.apps.tab.deliveries"),
                    },
                  ]
                : []),
              ...(canCollaborators()
                ? [
                    {
                      value: "collaborators" as const,
                      testID: "apps-tab-collaborators",
                      label: t("admin.apps.tab.collaborators"),
                    },
                  ]
                : []),
              ...(canWebhooks()
                ? [
                    {
                      value: "webhooks" as const,
                      testID: "apps-tab-webhooks",
                      label: t("admin.apps.tab.webhooks"),
                    },
                  ]
                : []),
              ...(access().canManage
                ? [
                    {
                      value: "history" as const,
                      testID: "apps-tab-history",
                      label: t("admin.apps.tab.history"),
                    },
                  ]
                : []),
            ]}
          />
        </View>
      </If>
      <Scroll style={{ maxHeight: sheetScrollMaxHeight(400) }} contentClass="gap-3 pb-2">
        <If when={loading() && detail() === null}>
          <Text testID="admin-app-loading" class="text-sm text-muted-foreground">
            {t("admin.apps.loading")}
          </Text>
        </If>
        <If when={loadError() === "accessLost"}>
          <View role="alert">
            <Text testID="admin-app-access-lost" class="text-sm text-destructive">
              {t("admin.apps.accessLost")}
            </Text>
          </View>
        </If>
        <If when={loadError() === "failed"}>
          <View role="alert" class="gap-2">
            <Text testID="admin-app-load-error" class="text-sm text-destructive">
              {t("admin.apps.detailLoadError")}
            </Text>
            <UiButton
              variant="secondary"
              size="sm"
              class="self-start"
              testID="admin-app-retry"
              onPress={() => void loadDetail("initial")}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {t("common.retry")}
              </Text>
            </UiButton>
          </View>
        </If>
        <If when={detail() !== null}>
          <If when={visibleTab() === "overview"}>
          <View testID="admin-app-info" class="gap-2 rounded-xl border border-border p-3">
            <View class="flex-row items-center gap-3">
              <Avatar
                class="size-10 rounded-full"
                name={detail()!.name}
                src={
                  detail()!.icon_url
                    ? session.resolveUrl(detail()!.icon_url!)
                    : null
                }
                fallbackClass="items-center justify-center rounded-full bg-secondary text-sm font-semibold text-secondary-foreground"
              />
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="text-base font-semibold text-foreground">
                  {detail()!.name}
                </Text>
                <Text testID="admin-app-summary" class="text-xs text-muted-foreground">
                  {appSubtitle(detail()!)}
                </Text>
              </View>
            </View>
            <If when={detail()!.description.trim() !== ""}>
              <Text testID="admin-app-description" class="text-sm text-foreground">
                {detail()!.description}
              </Text>
            </If>
            <View class="gap-1">
              <AdminAppMetaRow
                label={t("admin.apps.developer")}
                value={ownerLabel()}
              />
              <If
                when={
                  detail()!.bot_username !== null ||
                  detail()!.bot_user_id !== ""
                }
              >
                <AdminAppMetaRow
                  label={t("admin.apps.botUsername")}
                  value={`@${detail()!.bot_username ?? detail()!.bot_user_id}`}
                />
              </If>
              <AdminAppMetaRow
                label={t("admin.apps.revisionLabel")}
                value={String(detail()!.revision)}
              />
            </View>
            <If when={detail()!.system_key !== null}>
              <Text class="text-xs text-muted-foreground">
                {t("admin.apps.standard")} · {detail()!.system_key ?? ""}
              </Text>
            </If>
            <If when={!access().canManage}>
              <Text testID="admin-app-read-only" class="text-xs text-muted-foreground">
                {t("admin.apps.readOnly")}
              </Text>
            </If>
          </View>
          <If when={access().canManage}>
            <View testID="admin-app-approval" class="gap-2 rounded-xl border border-border p-3">
              <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                {t("admin.apps.approval.title")}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {t("admin.apps.approval.scope")} · {t("admin.apps.approval.help")}
              </Text>
              <Text testID="admin-app-status" class="text-sm font-medium text-foreground">
                {appStatusText(detail()!.status)}
                {stopped() ? ` · ${t("admin.apps.approval.stopped")}` : ""}
              </Text>
              <If when={detail()!.installation?.active === true}>
                <Text
                  testID="admin-app-installed-revision"
                  class="text-xs text-muted-foreground"
                >
                  {t("admin.apps.installedRevision", {
                    revision: detail()!.installation?.revision ?? 0,
                  })}
                </Text>
              </If>
              <If
                when={
                  detail()!.installation?.active === true &&
                  detail()!.installation?.rate_limit_per_minute !== null
                }
              >
                <Text testID="admin-app-rate-limit" class="text-xs text-muted-foreground">
                  {t("admin.apps.approval.rateLimit", {
                    limit: detail()!.installation?.rate_limit_per_minute ?? 0,
                  })}
                </Text>
              </If>
              <If when={detail()!.system_key !== null}>
                <Text class="text-xs text-muted-foreground">
                  {t("admin.apps.approval.standardHelp")}
                </Text>
              </If>
              <If when={warnings().length > 0}>
                <View
                  testID="admin-app-approval-warnings"
                  class="gap-1 rounded-xl border border-border bg-secondary/50 p-3"
                >
                  <Text class="text-xs font-semibold text-foreground">
                    {t("admin.apps.approval.warnings")}
                  </Text>
                  <Each of={warnings()} key={(warning) => warning}>
                    {(warning) => (
                      <Text
                        testID={`admin-app-warning-${warning()}`}
                        class="text-xs text-muted-foreground"
                      >
                        {approvalWarningText(warning())}
                      </Text>
                    )}
                  </Each>
                </View>
              </If>
              <View class="flex-row flex-wrap gap-2">
                <If
                  when={
                    detail()!.status === "draft" ||
                    detail()!.status === "disabled"
                  }
                >
                  <UiButton
                    variant="secondary"
                    size="md"
                    testID="admin-app-submit"
                    disabled={busy()}
                    onPress={() => void runAction("submit")}
                  >
                    <Text class="text-xs font-medium text-secondary-foreground">
                      {t("admin.apps.approval.submit")}
                    </Text>
                  </UiButton>
                </If>
                <If when={isAdmin() && detail()!.status === "pending"}>
                  <UiButton
                    variant="primary"
                    size="md"
                    testID="admin-app-approve"
                    disabled={busy()}
                    onPress={() =>
                      void runAction("install", {
                        revision: detail()!.revision,
                      })
                    }
                  >
                    <Text class="text-sm font-semibold text-primary-foreground">
                      {busy()
                        ? t("admin.apps.actions.working")
                        : t("admin.apps.approval.approve", {
                            revision: detail()!.revision,
                          })}
                    </Text>
                  </UiButton>
                </If>
                <If when={detail()!.status !== "disabled"}>
                  <UiButton
                    variant="secondary"
                    size="md"
                    testID="admin-app-disable"
                    disabled={busy()}
                    onPress={() => void confirmDisable()}
                  >
                    <Text class="text-xs font-medium text-destructive">
                      {t("admin.apps.disable.action")}
                    </Text>
                  </UiButton>
                </If>
                <If
                  when={
                    detail()!.system_key === null &&
                    access().canAdminister
                  }
                >
                  <UiButton
                    variant="outline"
                    size="md"
                    testID="admin-app-delete"
                    disabled={busy()}
                    onPress={() => void confirmDelete()}
                  >
                    <Text class="text-xs font-medium text-destructive">
                      {t("admin.apps.delete.action")}
                    </Text>
                  </UiButton>
                </If>
              </View>
              <AppEndpointVerification
                session={session}
                appId={props.appId}
                detail={() => detail()!}
                draft={() => draft()}
                onVerified={() => loadDetail("refresh")}
              />
              <View
                testID="admin-app-consent"
                class="gap-2 rounded-xl border border-border bg-secondary/30 p-3"
              >
                <Text class="text-xs font-semibold text-foreground">
                  {t("admin.apps.consent.title")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("admin.apps.consent.help")}
                </Text>
                <UiButton
                  variant="outline"
                  size="md"
                  class="self-start"
                  testID="admin-app-revoke-consent"
                  disabled={consentBusy()}
                  onPress={() => void revokeConsent()}
                >
                  <Text class="text-xs font-medium text-destructive">
                    {t("admin.apps.consent.revoke")}
                  </Text>
                </UiButton>
                <If when={consentRevoked()}>
                  <Text testID="admin-app-consent-revoked" class="text-xs text-muted-foreground">
                    {t("admin.apps.consent.revoked")}
                  </Text>
                </If>
                <If when={consentError() !== null}>
                  <View role="alert">
                    <Text testID="admin-app-consent-error" class="text-xs text-destructive">
                      {consentError() ?? ""}
                    </Text>
                  </View>
                </If>
              </View>
              <If when={detail()!.status === "pending" && !isAdmin()}>
                <Text class="text-xs text-muted-foreground">
                  {t("admin.apps.approval.waiting")}
                </Text>
              </If>
            </View>
          </If>
          <If when={actionError() !== null}>
            <View role="alert">
              <Text testID="admin-app-action-error" class="text-sm text-destructive">
                {actionError() ?? ""}
              </Text>
            </View>
          </If>
          <View testID="admin-app-scopes" class="gap-2 rounded-xl border border-border p-3">
            <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              {t("admin.apps.config.scopes")}
            </Text>
            <If when={detail()!.manifest.scopes.length === 0}>
              <Text class="text-sm text-muted-foreground">
                {t("admin.apps.config.scopesEmpty")}
              </Text>
            </If>
            <View class="flex-row flex-wrap gap-1.5">
              <Each of={detail()!.manifest.scopes} key={(scope) => scope}>
                {(scope) => (
                  <Text class="rounded-md border border-border bg-secondary/50 px-2 py-1 text-xs text-secondary-foreground">
                    {scope()}
                  </Text>
                )}
              </Each>
            </View>
          </View>
          <View testID="admin-app-events" class="gap-2 rounded-xl border border-border p-3">
            <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              {t("admin.apps.config.events")}
            </Text>
            <If when={detail()!.manifest.events.length === 0}>
              <Text class="text-sm text-muted-foreground">
                {t("admin.apps.config.eventsEmpty")}
              </Text>
            </If>
            <View class="flex-row flex-wrap gap-1.5">
              <Each of={detail()!.manifest.events} key={(event) => event}>
                {(event) => (
                  <Text class="rounded-md border border-border bg-secondary/50 px-2 py-1 text-xs text-secondary-foreground">
                    {event()}
                  </Text>
                )}
              </Each>
            </View>
          </View>
          <View testID="admin-app-config" class="gap-2 rounded-xl border border-border p-3">
            <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              {t("admin.apps.config.title")}
            </Text>
            <AdminAppMetaRow
              label={t("admin.apps.config.connection")}
              value={
                detail()!.manifest.transport === "http"
                  ? t("admin.apps.config.http")
                  : t("admin.apps.config.websocket")
              }
            />
            <If when={detail()!.manifest.transport === "http"}>
              <AdminAppMetaRow
                label={t("admin.apps.config.requestUrl")}
                value={
                  detail()!.manifest.event_url ?? t("admin.apps.config.none")
                }
              />
            </If>
            <AdminAppMetaRow
              label={t("admin.apps.config.notificationOnly")}
              value={
                detail()!.manifest.notification_only
                  ? t("admin.apps.config.yes")
                  : t("admin.apps.config.no")
              }
            />
            <AdminAppMetaRow
              label={t("admin.apps.config.dm")}
              value={
                detail()!.manifest.dm_enabled
                  ? t("admin.apps.config.yes")
                  : t("admin.apps.config.no")
              }
            />
            <If when={detail()!.manifest.commands.length > 0}>
              <AdminAppMetaRow
                label={t("admin.apps.config.commands")}
                value={detail()!.manifest.commands.join(", ")}
              />
            </If>
            <If when={detail()!.manifest.shortcuts.length > 0}>
              <AdminAppMetaRow
                label={t("admin.apps.config.shortcuts")}
                value={detail()!.manifest.shortcuts.join(", ")}
              />
            </If>
            <If when={detail()!.manifest.message_shortcuts.length > 0}>
              <AdminAppMetaRow
                label={t("admin.apps.config.messageShortcuts")}
                value={detail()!.manifest.message_shortcuts.join(", ")}
              />
            </If>
            <If when={detail()!.manifest.link_domains.length > 0}>
              <AdminAppMetaRow
                label={t("admin.apps.config.linkDomains")}
                value={detail()!.manifest.link_domains.join(", ")}
              />
            </If>
            <If when={detail()!.manifest.functions.length > 0}>
              <AdminAppMetaRow
                label={t("admin.apps.config.functions")}
                value={detail()!.manifest.functions.join(", ")}
              />
            </If>
            <If
              when={
                detail()!.manifest.commands.length > 0 ||
                detail()!.manifest.shortcuts.length > 0 ||
                detail()!.manifest.message_shortcuts.length > 0
              }
            >
              <AdminAppMetaRow
                label={t("admin.apps.config.commandAvailability")}
                value={
                  detail()!.manifest.command_availability === "workspace"
                    ? t("admin.apps.config.availabilityWorkspace")
                    : t("admin.apps.config.availabilityJoined")
                }
              />
            </If>
          </View>
          <View class="gap-2 rounded-xl border border-border p-3">
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                {t("admin.apps.config.manifest")}
              </Text>
              <UiButton
                variant="ghost"
                size="sm"
                testID="admin-app-toggle-manifest"
                onPress={() => showManifest.update((value) => !value)}
              >
                <Text class="text-xs font-medium text-primary">
                  {showManifest()
                    ? t("admin.apps.config.hideManifest")
                    : t("admin.apps.config.showManifest")}
                </Text>
              </UiButton>
            </View>
            <If when={showManifest()}>
              <Text
                testID="admin-app-manifest-json"
                class="text-xs text-foreground"
                style={{ fontFamily: "monospace", lineHeight: 18 }}
              >
                {JSON.stringify(detail()!.manifest, null, 2)}
              </Text>
            </If>
          </View>
          </If>
          <If when={visibleTab() === "edit"}>
            <View testID="app-edit-panel" class="gap-3">
              <View class="gap-2 rounded-xl border border-border p-3">
                <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  {t("admin.apps.edit.title")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("admin.apps.edit.help")}
                </Text>
                <If when={editConflict()}>
                  <View role="alert" class="gap-2">
                    <Text testID="app-edit-conflict" class="text-sm text-destructive">
                      {t("admin.apps.edit.conflict")}
                    </Text>
                    <UiButton
                      variant="secondary"
                      size="sm"
                      class="self-start"
                      testID="app-edit-reload"
                      onPress={reloadEdits}
                    >
                      <Text class="text-xs font-medium text-secondary-foreground">
                        {t("admin.apps.edit.reload")}
                      </Text>
                    </UiButton>
                  </View>
                </If>
                <If when={editError() !== null}>
                  <View role="alert">
                    <Text testID="app-edit-error" class="text-sm text-destructive">
                      {editError() ?? ""}
                    </Text>
                  </View>
                </If>
                <If when={editSaved()}>
                  <Text testID="app-edit-saved" class="text-sm text-muted-foreground">
                    {t("admin.apps.edit.saved")}
                  </Text>
                </If>
              </View>
              <View testID="app-edit-basic" class="gap-2 rounded-xl border border-border p-3">
                <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  {t("admin.apps.edit.basic")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("admin.apps.edit.profileHelp")}
                </Text>
                <Text class="text-xs font-medium text-foreground">
                  {t("admin.apps.edit.name")}
                </Text>
                <TextField
                  testID="app-edit-name"
                  accessibilityLabel={t("admin.apps.edit.name")}
                  value={draft()?.name ?? ""}
                  maxLength={80}
                  disabled={saving() || editConflict()}
                  onChange={(event) =>
                    updateDraft((current) => ({
                      ...current,
                      name: event.value,
                    }))
                  }
                />
                <Text class="text-xs font-medium text-foreground">
                  {t("admin.apps.edit.botUsername")}
                </Text>
                <TextField
                  testID="app-edit-bot-username"
                  accessibilityLabel={t("admin.apps.edit.botUsername")}
                  value={draft()?.bot_username ?? ""}
                  maxLength={80}
                  disabled={saving() || editConflict()}
                  onChange={(event) =>
                    updateDraft((current) => ({
                      ...current,
                      bot_username: event.value,
                    }))
                  }
                />
                <Text class="text-xs font-medium text-foreground">
                  {t("admin.apps.edit.description")}
                </Text>
                <TextField
                  testID="app-edit-description"
                  accessibilityLabel={t("admin.apps.edit.description")}
                  value={draft()?.description ?? ""}
                  multiline
                  maxLength={4000}
                  disabled={saving() || editConflict()}
                  onChange={(event) =>
                    updateDraft((current) => ({
                      ...current,
                      description: event.value,
                    }))
                  }
                  style={{ minHeight: 72, maxHeight: 160 }}
                />
                <Text class="text-xs font-medium text-foreground">
                  {t("admin.apps.edit.iconUrl")}
                </Text>
                <TextField
                  testID="app-edit-icon-url"
                  accessibilityLabel={t("admin.apps.edit.iconUrl")}
                  value={draft()?.icon_url ?? ""}
                  placeholder="https://"
                  disabled={saving() || editConflict()}
                  onChange={(event) =>
                    updateDraft((current) => ({
                      ...current,
                      icon_url: event.value,
                    }))
                  }
                />
              </View>
              <View testID="app-edit-permissions" class="gap-2 rounded-xl border border-border p-3">
                <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  {t("admin.apps.edit.permissions")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("admin.apps.edit.permissionsHelp")}
                </Text>
                <Each of={APP_SCOPES} key={(scope) => scope}>
                  {(scope) => (
                    <View class="flex-row items-center justify-between gap-2">
                      <View class="min-w-0 flex-1 gap-0.5">
                        <Text class="text-xs font-medium text-foreground">
                          {scope()}
                        </Text>
                        <If when={scopeRequiredBy(scope()).length > 0}>
                          <Text class="text-xs text-muted-foreground">
                            {t("admin.apps.edit.requiredBy", {
                              names: scopeRequiredBy(scope()).join(", "),
                            })}
                          </Text>
                        </If>
                      </View>
                      <UiSwitch
                        testID={`app-edit-scope-${appTestIdPart(scope())}`}
                        accessibilityLabel={scope()}
                        checked={draft()?.manifest.scopes.includes(scope()) ?? false}
                        disabled={
                          saving() ||
                          editConflict() ||
                          scopeRequiredBy(scope()).length > 0
                        }
                        onChange={(checked) => toggleScope(scope(), checked)}
                        class="flex-row items-center"
                      />
                    </View>
                  )}
                </Each>
                <Text class="text-xs font-medium text-foreground">
                  {t("admin.apps.edit.redirectUris")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("admin.apps.edit.redirectUrisHelp")}
                </Text>
                <TextField
                  testID="app-edit-redirect-uris"
                  accessibilityLabel={t("admin.apps.edit.redirectUris")}
                  value={draft()?.listText.redirect_uris ?? ""}
                  multiline
                  disabled={saving() || editConflict()}
                  onChange={(event) =>
                    setListField("redirect_uris", event.value)
                  }
                  style={{ minHeight: 64, maxHeight: 140 }}
                />
                <View class="flex-row items-center justify-between gap-2">
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="text-xs font-medium text-foreground">
                      {t("admin.apps.edit.userConnections")}
                    </Text>
                    <Text class="text-xs text-muted-foreground">
                      {t("admin.apps.edit.userConnectionsHelp")}
                    </Text>
                  </View>
                  <UiSwitch
                    testID="app-edit-user-connections"
                    accessibilityLabel={t("admin.apps.edit.userConnections")}
                    checked={draft()?.manifest.user_connections ?? false}
                    disabled={saving() || editConflict()}
                    onChange={(checked) =>
                      updateDraft((current) => ({
                        ...current,
                        manifest: withSettingScopes({
                          ...current.manifest,
                          user_connections: checked,
                        }),
                      }))
                    }
                  />
                </View>
              </View>
              <View testID="app-edit-events" class="gap-2 rounded-xl border border-border p-3">
                <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  {t("admin.apps.edit.events")}
                </Text>
                <Text class="text-xs font-medium text-foreground">
                  {t("admin.apps.edit.transport")}
                </Text>
                <SegmentedTabs
                  value={draft()?.manifest.transport ?? "websocket"}
                  disabled={saving() || editConflict()}
                  accessibilityLabel={t("admin.apps.edit.transport")}
                  onChange={(value) =>
                    updateDraft((current) => ({
                      ...current,
                      manifest: { ...current.manifest, transport: value },
                    }))
                  }
                  options={[
                    {
                      value: "websocket" as const,
                      testID: "app-edit-transport-websocket",
                      label: t("admin.apps.edit.websocket"),
                    },
                    {
                      value: "http" as const,
                      testID: "app-edit-transport-http",
                      label: t("admin.apps.edit.http"),
                    },
                  ]}
                />
                <If when={draft()?.manifest.transport === "http"}>
                  <Text class="text-xs font-medium text-foreground">
                    {t("admin.apps.edit.requestUrl")}
                  </Text>
                  <TextField
                    testID="app-edit-event-url"
                    accessibilityLabel={t("admin.apps.edit.requestUrl")}
                    value={draft()?.manifest.event_url ?? ""}
                    placeholder="https://"
                    disabled={saving() || editConflict()}
                    onChange={(event) =>
                      updateDraft((current) => ({
                        ...current,
                        manifest: {
                          ...current.manifest,
                          event_url: event.value,
                        },
                      }))
                    }
                  />
                </If>
                <View class="flex-row items-center justify-between gap-2">
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="text-xs font-medium text-foreground">
                      {t("admin.apps.edit.includeBotEvents")}
                    </Text>
                    <Text class="text-xs text-muted-foreground">
                      {t("admin.apps.edit.includeBotEventsHelp")}
                    </Text>
                  </View>
                  <UiSwitch
                    testID="app-edit-include-bot-events"
                    accessibilityLabel={t("admin.apps.edit.includeBotEvents")}
                    checked={draft()?.manifest.include_bot_events ?? false}
                    disabled={saving() || editConflict()}
                    onChange={(checked) =>
                      updateDraft((current) => ({
                        ...current,
                        manifest: {
                          ...current.manifest,
                          include_bot_events: checked,
                        },
                      }))
                    }
                  />
                </View>
                <Text class="text-xs font-medium text-foreground">
                  {t("admin.apps.edit.eventSubscriptions", {
                    count: draft()?.manifest.events.length ?? 0,
                  })}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("admin.apps.edit.eventSubscriptionsHelp")}
                </Text>
                <TextField
                  testID="app-edit-event-filter"
                  accessibilityLabel={t("admin.apps.edit.eventFilter")}
                  value={eventFilter()}
                  placeholder={t("admin.apps.edit.eventFilter")}
                  onChange={(event) => eventFilter.set(event.value)}
                />
                <If when={catalogLoading()}>
                  <Text class="text-sm text-muted-foreground">
                    {t("admin.apps.loading")}
                  </Text>
                </If>
                <If when={catalogError()}>
                  <View role="alert" class="gap-2">
                    <Text testID="app-edit-events-error" class="text-sm text-destructive">
                      {t("admin.apps.edit.eventsLoadError")}
                    </Text>
                    <UiButton
                      variant="secondary"
                      size="sm"
                      class="self-start"
                      testID="app-edit-events-retry"
                      onPress={() => void loadCatalog()}
                    >
                      <Text class="text-xs font-medium text-secondary-foreground">
                        {t("common.retry")}
                      </Text>
                    </UiButton>
                  </View>
                </If>
                <Each of={filteredEvents()} key={(event) => event.name}>
                  {(event) => (
                    <View class="flex-row items-center justify-between gap-2">
                      <View class="min-w-0 flex-1 gap-0.5">
                        <Text class="text-xs font-medium text-foreground">
                          {event().name}
                        </Text>
                        <If when={event().scope !== null}>
                          <Text class="text-xs text-muted-foreground">
                            {t("admin.apps.edit.needsScope", {
                              scope: event().scope ?? "",
                            })}
                          </Text>
                        </If>
                      </View>
                      <UiSwitch
                        testID={`app-edit-event-${appTestIdPart(event().name)}`}
                        accessibilityLabel={event().name}
                        checked={
                          draft()?.manifest.events.includes(event().name) ?? false
                        }
                        disabled={saving() || editConflict()}
                        onChange={(checked) =>
                          updateDraft((current) => ({
                            ...current,
                            manifest: toggleAppEvent(
                              current.manifest,
                              eventCatalog(),
                              event().name,
                              checked,
                            ),
                          }))
                        }
                        class="flex-row items-center"
                      />
                    </View>
                  )}
                </Each>
              </View>
              <View testID="app-edit-interactivity" class="gap-2 rounded-xl border border-border p-3">
                <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  {t("admin.apps.edit.homeAndInteractivity")}
                </Text>
                <View class="flex-row items-center justify-between gap-2">
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="text-xs font-medium text-foreground">
                      {t("admin.apps.edit.notificationOnly")}
                    </Text>
                    <Text class="text-xs text-muted-foreground">
                      {t("admin.apps.edit.notificationOnlyHelp")}
                    </Text>
                  </View>
                  <UiSwitch
                    testID="app-edit-notification-only"
                    accessibilityLabel={t("admin.apps.edit.notificationOnly")}
                    checked={draft()?.manifest.notification_only ?? false}
                    disabled={
                      saving() ||
                      editConflict() ||
                      (!(draft()?.manifest.notification_only ?? false) &&
                        (draft()?.manifest.dm_enabled ?? false))
                    }
                    onChange={(checked) =>
                      updateDraft((current) => ({
                        ...current,
                        manifest: {
                          ...current.manifest,
                          notification_only: checked,
                        },
                      }))
                    }
                  />
                </View>
                <View class="flex-row items-center justify-between gap-2">
                  <View class="min-w-0 flex-1 gap-0.5">
                    <Text class="text-xs font-medium text-foreground">
                      {t("admin.apps.edit.dm")}
                    </Text>
                    <Text class="text-xs text-muted-foreground">
                      {draft()?.manifest.notification_only &&
                      !draft()?.manifest.dm_enabled
                        ? t("admin.apps.edit.dmNotificationOnly")
                        : t("admin.apps.edit.dmHelp")}
                    </Text>
                  </View>
                  <UiSwitch
                    testID="app-edit-dm"
                    accessibilityLabel={t("admin.apps.edit.dm")}
                    checked={draft()?.manifest.dm_enabled ?? false}
                    disabled={
                      saving() ||
                      editConflict() ||
                      ((draft()?.manifest.notification_only ?? false) &&
                        !(draft()?.manifest.dm_enabled ?? false))
                    }
                    onChange={(checked) =>
                      updateDraft((current) => ({
                        ...current,
                        manifest: withSettingScopes({
                          ...current.manifest,
                          dm_enabled: checked,
                        }),
                      }))
                    }
                  />
                </View>
                <Text class="text-xs font-medium text-foreground">
                  {t("admin.apps.edit.commands")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("admin.apps.edit.commandsHelp")}
                </Text>
                <TextField
                  testID="app-edit-commands"
                  accessibilityLabel={t("admin.apps.edit.commands")}
                  value={draft()?.listText.commands ?? ""}
                  multiline
                  disabled={saving() || editConflict()}
                  onChange={(event) => setListField("commands", event.value)}
                  style={{ minHeight: 52, maxHeight: 120 }}
                />
                <Text class="text-xs font-medium text-foreground">
                  {t("admin.apps.edit.shortcuts")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("admin.apps.edit.shortcutsHelp")}
                </Text>
                <TextField
                  testID="app-edit-shortcuts"
                  accessibilityLabel={t("admin.apps.edit.shortcuts")}
                  value={draft()?.listText.shortcuts ?? ""}
                  multiline
                  disabled={saving() || editConflict()}
                  onChange={(event) => setListField("shortcuts", event.value)}
                  style={{ minHeight: 52, maxHeight: 120 }}
                />
                <Text class="text-xs font-medium text-foreground">
                  {t("admin.apps.edit.messageShortcuts")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("admin.apps.edit.messageShortcutsHelp")}
                </Text>
                <TextField
                  testID="app-edit-message-shortcuts"
                  accessibilityLabel={t("admin.apps.edit.messageShortcuts")}
                  value={draft()?.listText.message_shortcuts ?? ""}
                  multiline
                  disabled={saving() || editConflict()}
                  onChange={(event) =>
                    setListField("message_shortcuts", event.value)
                  }
                  style={{ minHeight: 52, maxHeight: 120 }}
                />
                <Text class="text-xs font-medium text-foreground">
                  {t("admin.apps.edit.linkDomains")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("admin.apps.edit.linkDomainsHelp")}
                </Text>
                <TextField
                  testID="app-edit-link-domains"
                  accessibilityLabel={t("admin.apps.edit.linkDomains")}
                  value={draft()?.listText.link_domains ?? ""}
                  multiline
                  disabled={saving() || editConflict()}
                  onChange={(event) => setListField("link_domains", event.value)}
                  style={{ minHeight: 52, maxHeight: 120 }}
                />
                <Text class="text-xs font-medium text-foreground">
                  {t("admin.apps.edit.functions")}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("admin.apps.edit.functionsHelp")}
                </Text>
                <TextField
                  testID="app-edit-functions"
                  accessibilityLabel={t("admin.apps.edit.functions")}
                  value={draft()?.listText.functions ?? ""}
                  multiline
                  disabled={saving() || editConflict()}
                  onChange={(event) => setListField("functions", event.value)}
                  style={{ minHeight: 52, maxHeight: 120 }}
                />
                <Text class="text-xs font-medium text-foreground">
                  {t("admin.apps.edit.availability")}
                </Text>
                <SegmentedTabs
                  value={draft()?.manifest.command_availability ?? "joined"}
                  disabled={saving() || editConflict()}
                  accessibilityLabel={t("admin.apps.edit.availability")}
                  onChange={(value) =>
                    updateDraft((current) => ({
                      ...current,
                      manifest: withSettingScopes({
                        ...current.manifest,
                        command_availability: value,
                      }),
                    }))
                  }
                  options={[
                    {
                      value: "joined" as const,
                      testID: "app-edit-availability-joined",
                      label: t("admin.apps.edit.availabilityJoined"),
                    },
                    {
                      value: "workspace" as const,
                      testID: "app-edit-availability-workspace",
                      label: t("admin.apps.edit.availabilityWorkspace"),
                    },
                  ]}
                />
                <Text class="text-xs text-muted-foreground">
                  {draft()?.manifest.command_availability === "workspace"
                    ? t("admin.apps.edit.availabilityWorkspaceHelp")
                    : t("admin.apps.edit.availabilityJoinedHelp")}
                </Text>
              </View>
            </View>
          </If>
          <If when={visibleTab() === "credentials"}>
            <AppCredentialsPanel
              session={session}
              appId={props.appId}
              detail={() => detail()!}
            />
          </If>
          <If when={visibleTab() === "deliveries"}>
            <AppDeliveriesPanel session={session} appId={props.appId} />
          </If>
          <If when={visibleTab() === "collaborators"}>
            <AppCollaboratorsPanel
              session={session}
              appId={props.appId}
              detail={() => detail()!}
              canAdminister={() => access().canAdminister}
              onChanged={props.onChanged}
              onLeft={props.onBack}
            />
          </If>
          <If when={visibleTab() === "webhooks"}>
            <AppWebhooksPanel
              session={session}
              appId={props.appId}
              detail={() => detail()!}
              onChanged={props.onChanged}
              onRefreshDetail={() => loadDetail("refresh")}
            />
          </If>
          <If when={visibleTab() === "history"}>
            <AppHistoryPanel
              session={session}
              appId={props.appId}
              detail={() => detail()!}
            />
          </If>
        </If>
      </Scroll>
      <If when={detail() !== null && visibleTab() === "edit"}>
        <View class="flex-row flex-wrap items-center gap-2">
          <UiButton
            variant="primary"
            size="md"
            testID="app-edit-save"
            disabled={
              saving() ||
              editConflict() ||
              !draftDirty() ||
              (draft()?.name.trim() ?? "") === ""
            }
            onPress={() => void saveApp()}
          >
            <Text class="text-sm font-semibold text-primary-foreground">
              {saving()
                ? t("admin.apps.edit.saving")
                : t("admin.apps.edit.save")}
            </Text>
          </UiButton>
          <UiButton
            variant="secondary"
            size="md"
            testID="app-edit-discard"
            disabled={saving() || !draftDirty()}
            onPress={discardEdits}
          >
            <Text class="text-sm font-medium text-secondary-foreground">
              {t("admin.apps.edit.discard")}
            </Text>
          </UiButton>
        </View>
      </If>
    </View>
  );
}
