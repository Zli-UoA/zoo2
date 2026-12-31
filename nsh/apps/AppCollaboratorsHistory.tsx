import { effect, signal, Text, View } from "nsh";
import { TextField, UiButton } from "../ui/controls";
import { showConfirm } from "../ui/confirm";
import { t } from "nsh/i18n";
import { type Session } from "../src/session";
import { APP_AUDIT_PAGE, collaboratorCandidates, endpointCheck, revisionChanges, type AppAuditEntry, type AppCollaborator, type AppDetail, type AppDraft, type AppVersion } from "../src/apps";
import { displayNameOf } from "../src/types";
import { AdminAppMetaRow, appActionFailureText, appUserLabel, formatAppTime } from "./AppsPanel";

export function AppEndpointVerification(props: {
  session: Session;
  appId: string;
  detail: () => AppDetail;
  draft: () => AppDraft | null;
  onVerified: () => Promise<void>;
}) {
  const busy = signal(false);
  const failed = signal(false);
  let alive = true;
  effect(() => () => {
    alive = false;
  });
  const check = () => endpointCheck(props.detail(), props.draft());
  const approvedUrl = () => {
    const current = check();
    return current.state === "ready" ? current.url : "";
  };
  const pendingUrl = () => {
    const current = check();
    return current.state === "ready" ? current.pendingUrl : null;
  };
  const verifiedAt = () =>
    props.detail().installation?.endpoint_verified_at ?? null;
  const verify = async () => {
    if (busy()) return;
    busy.set(true);
    failed.set(false);
    const result = await props.session.verifyAppEndpoint(props.appId);
    if (!alive) return;
    busy.set(false);
    if (!result.ok) {
      failed.set(true);
      return;
    }
    await props.onVerified();
  };
  return (
    <View
      testID="admin-app-verify"
      class="gap-2 rounded-xl border border-border bg-secondary/30 p-3"
    >
      <Text class="text-xs font-semibold text-foreground">
        {t("admin.apps.verify.title")}
      </Text>
      <Text class="text-xs text-muted-foreground">
        {t("admin.apps.verify.help")}
      </Text>
      <If when={check().state === "unapproved"}>
        <Text testID="admin-app-verify-unapproved" class="text-xs text-muted-foreground">
          {t("admin.apps.verify.afterApproval")}
        </Text>
      </If>
      <If when={check().state === "not-http"}>
        <Text testID="admin-app-verify-not-http" class="text-xs text-muted-foreground">
          {t("admin.apps.verify.httpOnly")}
        </Text>
      </If>
      <If when={check().state === "ready"}>
        <AdminAppMetaRow
          label={t("admin.apps.verify.approvedUrl")}
          value={approvedUrl()}
          testID="admin-app-verify-url"
        />
        <AdminAppMetaRow
          label={t("admin.apps.verify.verifiedAt")}
          value={
            verifiedAt()
              ? formatAppTime(verifiedAt())
              : t("admin.apps.verify.notVerified")
          }
          testID="admin-app-verify-verified-at"
        />
        <If when={pendingUrl() !== null}>
          <Text testID="admin-app-verify-pending" class="text-xs text-muted-foreground">
            {t("admin.apps.verify.pendingUrl", { url: pendingUrl() ?? "" })}
          </Text>
        </If>
        <UiButton
          variant="secondary"
          size="md"
          class="self-start"
          testID="admin-app-verify-button"
          disabled={busy()}
          onPress={() => void verify()}
        >
          <Text class="text-xs font-medium text-secondary-foreground">
            {busy()
              ? t("admin.apps.verify.working")
              : t("admin.apps.verify.action")}
          </Text>
        </UiButton>
      </If>
      <If when={failed()}>
        <View role="alert">
          <Text testID="admin-app-verify-error" class="text-xs text-destructive">
            {t("admin.apps.verify.error")}
          </Text>
        </View>
      </If>
    </View>
  );
}

export function AppCollaboratorsPanel(props: {
  session: Session;
  appId: string;
  detail: () => AppDetail;
  canAdminister: () => boolean;
  onChanged: () => void;
  onLeft: () => void;
}) {
  const session = props.session;
  const collaborators = signal<AppCollaborator[] | null>(null);
  const loading = signal(true);
  const loadError = signal(false);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const query = signal("");
  let alive = true;
  let loadSeq = 0;
  effect(() => () => {
    alive = false;
  });
  const load = async () => {
    loading.set(true);
    loadError.set(false);
    const seq = ++loadSeq;
    const result = await session.listAppCollaborators(props.appId);
    if (!alive || seq !== loadSeq) return;
    loading.set(false);
    if (!result.ok || !result.collaborators) {
      loadError.set(true);
      return;
    }
    collaborators.set(result.collaborators);
  };
  let initialLoadStarted = false;
  effect(() => {
    if (initialLoadStarted) return;
    initialLoadStarted = true;
    void Promise.resolve().then(() => load());
  });
  const person = (userId: string) => appUserLabel(session, userId);
  const taken = () =>
    new Set([
      props.detail().owner_id,
      ...(collaborators() ?? []).map((entry) => entry.user_id),
    ]);
  const candidates = () =>
    collaboratorCandidates(Object.values(session.users()), taken(), query());
  const add = async (userId: string) => {
    if (busy()) return;
    busy.set(true);
    error.set(null);
    const result = await session.addAppCollaborator(props.appId, userId);
    if (!alive) return;
    busy.set(false);
    if (!result.ok) {
      error.set(
        appActionFailureText(result, t("admin.apps.collaborators.error")),
      );
      return;
    }
    query.set("");
    await load();
    if (!alive) return;
    props.onChanged();
  };
  const remove = async (entry: AppCollaborator) => {
    if (busy()) return;
    const self = entry.user_id === session.me()?.id;
    const leave = self && !props.canAdminister();
    const name = person(entry.user_id);
    const confirmed = await showConfirm({
      title: leave
        ? t("admin.apps.collaborators.leaveTitle")
        : t("admin.apps.collaborators.removeTitle", { name }),
      description: leave
        ? t("admin.apps.collaborators.leaveHelp")
        : t("admin.apps.collaborators.removeHelp"),
      actions: [
        {
          id: "confirm",
          label: leave
            ? t("admin.apps.collaborators.leave")
            : t("admin.apps.collaborators.remove"),
          role: "destructive",
        },
        { id: "cancel", label: t("common.cancel"), role: "cancel" },
      ],
    });
    if (confirmed.action !== "confirm" || busy()) return;
    busy.set(true);
    error.set(null);
    const result = await session.removeAppCollaborator(
      props.appId,
      entry.user_id,
    );
    if (!alive) return;
    busy.set(false);
    if (!result.ok) {
      error.set(
        appActionFailureText(result, t("admin.apps.collaborators.error")),
      );
      return;
    }
    if (leave) {
      props.onLeft();
      return;
    }
    await load();
    if (!alive) return;
    props.onChanged();
  };
  return (
    <View testID="app-collaborators" class="gap-3">
      <View class="gap-2 rounded-xl border border-border p-3">
        <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {t("admin.apps.collaborators.title")}
        </Text>
        <Text class="text-xs text-muted-foreground">
          {t("admin.apps.collaborators.help")}
        </Text>
        <If when={loading() && collaborators() === null}>
          <Text testID="app-collaborators-loading" class="text-sm text-muted-foreground">
            {t("chat.loading")}
          </Text>
        </If>
        <If when={loadError()}>
          <View role="alert" class="gap-2">
            <Text testID="app-collaborators-load-error" class="text-sm text-destructive">
              {t("admin.apps.collaborators.loadError")}
            </Text>
            <UiButton
              variant="secondary"
              size="sm"
              class="self-start"
              testID="app-collaborators-retry"
              onPress={() => void load()}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {t("common.retry")}
              </Text>
            </UiButton>
          </View>
        </If>
        <If when={error() !== null}>
          <View role="alert">
            <Text testID="app-collaborators-error" class="text-sm text-destructive">
              {error() ?? ""}
            </Text>
          </View>
        </If>
        <Text testID="app-collaborator-developer" class="text-sm text-foreground">
          {`${t("admin.apps.collaborators.developer")} ${person(props.detail().owner_id)}`}
        </Text>
        <If
          when={
            !loading() &&
            !loadError() &&
            collaborators() !== null &&
            collaborators()!.length === 0
          }
        >
          <Text testID="app-collaborators-empty" class="text-sm text-muted-foreground">
            {t("admin.apps.collaborators.empty")}
          </Text>
        </If>
        <Each of={collaborators() ?? []} key={(entry) => entry.user_id}>
          {(entry) => (
            <View
              testID={`app-collaborator-${entry().user_id}`}
              class="flex-row items-center gap-2 rounded-xl border border-border p-2"
            >
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="text-sm font-medium text-foreground">
                  {person(entry().user_id)}
                </Text>
                <Text class="text-xs text-muted-foreground">
                  {t("admin.apps.collaborators.addedBy", {
                    name: person(entry().added_by),
                    time: formatAppTime(entry().created_at),
                  })}
                </Text>
              </View>
              <If
                when={
                  props.canAdminister() ||
                  entry().user_id === session.me()?.id
                }
              >
                <UiButton
                  variant="outline"
                  size="sm"
                  testID={`app-collaborator-action-${entry().user_id}`}
                  disabled={busy()}
                  onPress={() => void remove(entry())}
                >
                  <Text class="text-xs font-medium text-foreground">
                    {entry().user_id === session.me()?.id &&
                    !props.canAdminister()
                      ? t("admin.apps.collaborators.leave")
                      : t("admin.apps.collaborators.remove")}
                  </Text>
                </UiButton>
              </If>
            </View>
          )}
        </Each>
      </View>
      <If when={props.canAdminister()}>
        <View testID="app-collaborators-add" class="gap-2 rounded-xl border border-border p-3">
          <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t("admin.apps.collaborators.add")}
          </Text>
          <Text class="text-xs text-muted-foreground">
            {t("admin.apps.collaborators.addHelp")}
          </Text>
          <Text class="text-xs font-medium text-foreground">
            {t("admin.apps.collaborators.search")}
          </Text>
          <TextField
            testID="app-collaborator-search"
            accessibilityLabel={t("admin.apps.collaborators.search")}
            value={query()}
            disabled={busy()}
            onChange={(event) => query.set(event.value)}
          />
          <Each of={candidates()} key={(user) => user.id}>
            {(user) => (
              <View
                testID={`app-collaborator-candidate-${user().id}`}
                class="flex-row items-center gap-2 rounded-xl border border-border p-2"
              >
                <Text class="min-w-0 flex-1 text-sm text-foreground">
                  {`${displayNameOf(user())} (@${user().user_name})`}
                </Text>
                <UiButton
                  variant="primary"
                  size="sm"
                  testID={`app-collaborator-add-${user().id}`}
                  accessibilityLabel={t("admin.apps.collaborators.addNamed", {
                    name: displayNameOf(user()),
                  })}
                  disabled={busy()}
                  onPress={() => void add(user().id)}
                >
                  <Text class="text-xs font-semibold text-primary-foreground">
                    {t("admin.apps.collaborators.add")}
                  </Text>
                </UiButton>
              </View>
            )}
          </Each>
          <If when={query().trim() !== "" && candidates().length === 0}>
            <Text testID="app-collaborator-no-match" class="text-xs text-muted-foreground">
              {t("admin.apps.collaborators.noMatch")}
            </Text>
          </If>
        </View>
      </If>
    </View>
  );
}

export function AppAuditList(props: {
  session: Session;
  entries: () => AppAuditEntry[];
  testIDPrefix: string;
}) {
  return (
    <View testID={`${props.testIDPrefix}-list`} class="gap-1.5">
      <Each of={props.entries()} key={(entry) => entry.id}>
        {(entry) => (
          <View
            testID={`${props.testIDPrefix}-${entry().id}`}
            class="flex-row flex-wrap items-center gap-x-2 rounded-xl border border-border p-2"
          >
            <Text
              class="text-xs font-medium text-foreground"
              style={{ fontFamily: "monospace" }}
            >
              {entry().action}
            </Text>
            <Text class="text-xs text-muted-foreground">
              {appUserLabel(props.session, entry().actor_id)}
            </Text>
            <If when={entry().target_user_id !== null}>
              <Text class="text-xs text-muted-foreground">
                {`→ ${appUserLabel(props.session, entry().target_user_id ?? "")}`}
              </Text>
            </If>
            <Text class="text-xs text-muted-foreground">
              {formatAppTime(entry().created_at)}
            </Text>
          </View>
        )}
      </Each>
    </View>
  );
}

export function AppHistoryPanel(props: {
  session: Session;
  appId: string;
  detail: () => AppDetail;
}) {
  const session = props.session;
  const versions = signal<AppVersion[] | null>(null);
  const versionsLoading = signal(true);
  const versionsError = signal(false);
  const audit = signal<AppAuditEntry[] | null>(null);
  const auditLoading = signal(true);
  const auditError = signal(false);
  const posts = signal<AppAuditEntry[] | null>(null);
  const postsLoading = signal(true);
  const postsError = signal(false);
  const older = signal<AppAuditEntry[]>([]);
  const olderDone = signal(false);
  const moreLoading = signal(false);
  const moreError = signal(false);
  let alive = true;
  let versionsSeq = 0;
  let auditSeq = 0;
  let postsSeq = 0;
  effect(() => () => {
    alive = false;
  });
  const loadVersions = async () => {
    versionsLoading.set(true);
    versionsError.set(false);
    const seq = ++versionsSeq;
    const result = await session.listAppVersions(props.appId);
    if (!alive || seq !== versionsSeq) return;
    versionsLoading.set(false);
    if (!result.ok || !result.versions) {
      versionsError.set(true);
      return;
    }
    versions.set(result.versions);
  };
  const loadAudit = async () => {
    auditLoading.set(true);
    auditError.set(false);
    const seq = ++auditSeq;
    const result = await session.listAppAudit(props.appId);
    if (!alive || seq !== auditSeq) return;
    auditLoading.set(false);
    if (!result.ok || !result.entries) {
      auditError.set(true);
      return;
    }
    audit.set(result.entries);
  };
  const loadPosts = async () => {
    postsLoading.set(true);
    postsError.set(false);
    older.set([]);
    olderDone.set(false);
    moreError.set(false);
    const seq = ++postsSeq;
    const result = await session.listAppPostAudit(props.appId);
    if (!alive || seq !== postsSeq) return;
    postsLoading.set(false);
    if (!result.ok || !result.entries) {
      postsError.set(true);
      return;
    }
    posts.set(result.entries);
    if (result.entries.length < APP_AUDIT_PAGE) olderDone.set(true);
  };
  let initialLoadStarted = false;
  effect(() => {
    if (initialLoadStarted) return;
    initialLoadStarted = true;
    void Promise.resolve().then(() => {
      void loadVersions();
      void loadAudit();
      void loadPosts();
    });
  });
  const versionRows = () => {
    const list = versions() ?? [];
    return list.map((version, index) => ({
      version,
      approved: props.detail().installation?.revision === version.revision,
      changes: revisionChanges(list[index + 1]?.manifest, version.manifest),
    }));
  };
  const postEntries = () => [...(posts() ?? []), ...older()];
  const canLoadMore = () =>
    !postsLoading() &&
    !olderDone() &&
    postEntries().length > 0 &&
    postEntries().length % APP_AUDIT_PAGE === 0;
  const loadMore = async () => {
    if (moreLoading()) return;
    const entries = postEntries();
    const last = entries[entries.length - 1];
    if (!last) return;
    const seq = postsSeq;
    moreLoading.set(true);
    moreError.set(false);
    const result = await session.listAppPostAudit(props.appId, {
      beforeAt: last.created_at,
      beforeId: last.id,
    });
    if (!alive || seq !== postsSeq) return;
    moreLoading.set(false);
    if (!result.ok || !result.entries) {
      moreError.set(true);
      return;
    }
    older.set([...older(), ...result.entries]);
    if (result.entries.length < APP_AUDIT_PAGE) olderDone.set(true);
  };
  return (
    <View testID="app-history" class="gap-3">
      <View testID="app-versions" class="gap-2 rounded-xl border border-border p-3">
        <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {t("admin.apps.history.versions")}
        </Text>
        <Text class="text-xs text-muted-foreground">
          {t("admin.apps.history.versionsHelp")}
        </Text>
        <If when={versionsLoading() && versions() === null}>
          <Text testID="app-versions-loading" class="text-sm text-muted-foreground">
            {t("chat.loading")}
          </Text>
        </If>
        <If when={versionsError()}>
          <View role="alert" class="gap-2">
            <Text testID="app-versions-load-error" class="text-sm text-destructive">
              {t("admin.apps.history.loadError")}
            </Text>
            <UiButton
              variant="secondary"
              size="sm"
              class="self-start"
              testID="app-versions-retry"
              onPress={() => void loadVersions()}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {t("common.retry")}
              </Text>
            </UiButton>
          </View>
        </If>
        <If when={versions() !== null && versions()!.length === 0}>
          <Text testID="app-versions-empty" class="text-sm text-muted-foreground">
            {t("admin.apps.history.versionsEmpty")}
          </Text>
        </If>
        <Each of={versionRows()} key={(row) => row.version.revision}>
          {(row) => (
            <View
              testID={`app-version-${row().version.revision}`}
              class="gap-0.5 rounded-xl border border-border p-2"
            >
              <Text class="text-xs font-medium text-foreground">
                {t("admin.apps.history.revision", {
                  revision: row().version.revision,
                })}
                {row().approved ? ` · ${t("admin.apps.history.approved")}` : ""}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {formatAppTime(row().version.created_at)}
              </Text>
              <If when={row().changes.length > 0}>
                <Text
                  class="text-xs text-muted-foreground"
                  style={{ fontFamily: "monospace" }}
                >
                  {row().changes.join(", ")}
                </Text>
              </If>
            </View>
          )}
        </Each>
      </View>
      <View testID="app-audit" class="gap-2 rounded-xl border border-border p-3">
        <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {t("admin.apps.history.audit")}
        </Text>
        <If when={auditLoading() && audit() === null}>
          <Text testID="app-audit-loading" class="text-sm text-muted-foreground">
            {t("chat.loading")}
          </Text>
        </If>
        <If when={auditError()}>
          <View role="alert" class="gap-2">
            <Text testID="app-audit-load-error" class="text-sm text-destructive">
              {t("admin.apps.history.loadError")}
            </Text>
            <UiButton
              variant="secondary"
              size="sm"
              class="self-start"
              testID="app-audit-retry"
              onPress={() => void loadAudit()}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {t("common.retry")}
              </Text>
            </UiButton>
          </View>
        </If>
        <If when={audit() !== null && audit()!.length === 0}>
          <Text testID="app-audit-empty" class="text-sm text-muted-foreground">
            {t("admin.apps.history.auditEmpty")}
          </Text>
        </If>
        <AppAuditList
          session={session}
          entries={() => audit() ?? []}
          testIDPrefix="app-audit-entry"
        />
      </View>
      <If when={postsLoading() || postsError() || postEntries().length > 0}>
        <View testID="app-post-audit" class="gap-2 rounded-xl border border-border p-3">
          <Text class="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {t("admin.apps.history.posts")}
          </Text>
          <Text class="text-xs text-muted-foreground">
            {t("admin.apps.history.postsHelp")}
          </Text>
          <If when={postsLoading() && posts() === null}>
            <Text testID="app-post-audit-loading" class="text-sm text-muted-foreground">
              {t("chat.loading")}
            </Text>
          </If>
          <If when={postsError()}>
            <View role="alert" class="gap-2">
              <Text testID="app-post-audit-load-error" class="text-sm text-destructive">
                {t("admin.apps.history.loadError")}
              </Text>
              <UiButton
                variant="secondary"
                size="sm"
                class="self-start"
                testID="app-post-audit-retry"
                onPress={() => void loadPosts()}
              >
                <Text class="text-xs font-medium text-secondary-foreground">
                  {t("common.retry")}
                </Text>
              </UiButton>
            </View>
          </If>
          <AppAuditList
            session={session}
            entries={postEntries}
            testIDPrefix="app-post-audit-entry"
          />
          <If when={canLoadMore() || moreError()}>
            <UiButton
              variant="secondary"
              size="sm"
              class="self-start"
              testID="app-post-audit-more"
              disabled={moreLoading()}
              onPress={() => void loadMore()}
            >
              <Text class="text-xs font-medium text-secondary-foreground">
                {moreError()
                  ? t("admin.apps.history.retry")
                  : t("admin.apps.history.loadMore")}
              </Text>
            </UiButton>
          </If>
        </View>
      </If>
    </View>
  );
}
