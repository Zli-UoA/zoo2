import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ShieldAlertIcon } from "lucide-react";
import { useNavigate } from "@tanstack/react-router";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Select } from "../../ui/select";
import { ConfirmActionDialog } from "../../ui/confirm-action-dialog";
import { SettingsSection } from "../../ui/control-panel";
import { describeApiError } from "../../../hooks/useChannelAdmin";
import { useCurrentUser } from "../../../hooks/useCurrentUser";
import { useActiveChannels, useAllUsers } from "../../../hooks/useRealtime";
import { AppCredentials } from "../../chat/AppSettingsSections";
import { type ChannelWebhook, WebhookItem } from "../../chat/ChannelWebhooksDialog";
import type { SectionProps } from "./AppConsole";
import { type AppManifest, type ApprovalWarning, approvalWarnings, revisionChanges } from "./model";

function useAppResource<T>(props: SectionProps, path: string, initial: T) {
  const { client } = props;
  const [value, setValue] = useState<T>(initial);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setFailed(false);
    client
      .get<T>(path, { signal: controller.signal })
      .then((next) => {
        if (!controller.signal.aborted) setValue(next);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [client, path, version]);
  const reload = useCallback(() => setVersion((current) => current + 1), []);
  return { value, setValue, loading, failed, reload };
}

function LoadState({
  loading,
  failed,
  onRetry,
}: {
  loading: boolean;
  failed: boolean;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  if (loading)
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {t("apps.loading")}
      </p>
    );
  if (!failed) return null;
  return (
    <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
      <span className="text-destructive">{t("appConsole.loadError")}</span>
      <Button variant="outline" size="sm" onClick={onRetry}>
        {t("offline.retry")}
      </Button>
    </div>
  );
}

function useAction() {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = useCallback(
    async (action: () => Promise<void>) => {
      if (busy) return;
      setBusy(true);
      setError("");
      try {
        await action();
      } catch (cause) {
        setError(describeApiError(cause, t));
      } finally {
        setBusy(false);
      }
    },
    [busy, t],
  );
  return { busy, error, setError, run };
}

function ErrorText({ error }: { error: string }) {
  return error ? (
    <p role="alert" className="text-sm text-destructive">
      {error}
    </p>
  ) : null;
}

function formatTime(value: string | null | undefined, locale: string) {
  return value ? new Date(value).toLocaleString(locale) : "";
}

type CredentialRecord = {
  id: string;
  user_id: string | null;
  scopes: string[];
  expires_at: string | null;
  /** Until then the refresh token can mint new access tokens, even after `expires_at`. */
  refresh_expires_at?: string | null;
  revoked_at: string | null;
};

/** `refreshable`: the access token expired, but the refresh token still works until revoked. */
export function credentialState(record: CredentialRecord, now = new Date()) {
  if (record.revoked_at) return "revoked" as const;
  const past = (time: string | null | undefined) => Boolean(time && new Date(time) <= now);
  if (!past(record.expires_at)) return "active" as const;
  return record.refresh_expires_at && !past(record.refresh_expires_at)
    ? ("refreshable" as const)
    : ("expired" as const);
}

export function CredentialsSection(props: SectionProps) {
  const { t, i18n } = useTranslation();
  const { detail, client } = props;
  const base = `/api/apps/${encodeURIComponent(detail.id)}`;
  const { busy, error, run } = useAction();
  const [token, setToken] = useState("");
  const [secret, setSecret] = useState("");
  const [confirmRotate, setConfirmRotate] = useState(false);
  const records = useAppResource<CredentialRecord[]>(props, `${base}/records/credentials`, []);
  const installed = detail.status === "installed" && Boolean(detail.installation?.active);
  const http = detail.installation?.transport === "http";
  return (
    <>
      <SettingsSection
        title={t("appConsole.credentials.botToken")}
        description={t("appConsole.credentials.botTokenHelp")}
      >
        {installed && !detail.manifest.notification_only ? (
          <Button
            variant="outline"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const result = await client.request<Record<string, unknown>>(
                  `${base}/actions/token`,
                  { method: "POST" },
                );
                setToken(JSON.stringify(result, null, 2));
                records.reload();
              })
            }
          >
            {t("apps.issueToken")}
          </Button>
        ) : (
          <p className="text-sm text-muted-foreground">
            {t("appConsole.credentials.needsInstall")}
          </p>
        )}
        {token ? (
          <>
            <AppCredentials value={token} onError={() => undefined} />
            <p className="text-xs text-muted-foreground">{t("appConsole.credentials.tokenOnce")}</p>
          </>
        ) : null}
      </SettingsSection>
      <SettingsSection
        title={t("appConsole.credentials.signingSecret")}
        description={t("appConsole.credentials.signingSecretHelp")}
      >
        {installed && http ? (
          <>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const result = await client.request<{ signing_secret: string }>(
                      `${base}/actions/connection`,
                      { method: "POST" },
                    );
                    setSecret(result.signing_secret);
                  })
                }
              >
                {t("appConsole.credentials.showSecret")}
              </Button>
              <Button variant="outline" disabled={busy} onClick={() => setConfirmRotate(true)}>
                {t("appConsole.credentials.rotateSecret")}
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              {t("appConsole.credentials.secretAudited")}
            </p>
            {secret ? <AppCredentials value={secret} onError={() => undefined} /> : null}
            <ConfirmActionDialog
              open={confirmRotate}
              onOpenChange={setConfirmRotate}
              title={t("appConsole.credentials.rotateSecret")}
              description={t("appConsole.credentials.rotateHelp")}
              confirmLabel={t("appConsole.credentials.rotateSecret")}
              pending={busy}
              error={error}
              onConfirm={() =>
                run(async () => {
                  const result = await client.request<{ signing_secret: string }>(
                    `${base}/actions/rotate-signing-secret`,
                    { method: "POST" },
                  );
                  setSecret(result.signing_secret);
                  setConfirmRotate(false);
                  props.refresh();
                })
              }
            />
          </>
        ) : (
          <p className="text-sm text-muted-foreground">
            {t("appConsole.credentials.secretHttpOnly")}
          </p>
        )}
      </SettingsSection>
      <ErrorText error={confirmRotate ? "" : error} />
      <SettingsSection title={t("appConsole.credentials.issued")}>
        <LoadState loading={records.loading} failed={records.failed} onRetry={records.reload} />
        {!records.loading && !records.failed && records.value.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("appConsole.credentials.none")}</p>
        ) : null}
        <ul className="divide-y rounded-lg border empty:hidden">
          {records.value.map((record) => {
            const state = credentialState(record);
            return (
              <li key={record.id} className="flex flex-wrap items-center gap-2 p-3 text-xs">
                <span className="min-w-0 flex-1 space-y-0.5">
                  <span className="block font-mono">{record.id.slice(0, 8)}</span>
                  <span className="block break-all text-muted-foreground">
                    {record.user_id
                      ? t("appConsole.credentials.userToken")
                      : t("appConsole.credentials.botToken")}{" "}
                    · {record.scopes.join(", ")}
                  </span>
                  <span className="block text-muted-foreground">
                    {state === "refreshable"
                      ? t("appConsole.credentials.state.refreshable", {
                          time: formatTime(record.refresh_expires_at!, i18n.language),
                        })
                      : t(`appConsole.credentials.state.${state}`)}
                    {state === "active" && record.expires_at
                      ? ` · ${t("appConsole.credentials.expires", { time: formatTime(record.expires_at, i18n.language) })}`
                      : ""}
                  </span>
                </span>
                {state === "active" || state === "refreshable" ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await client.request(
                          `${base}/credentials/${encodeURIComponent(record.id)}`,
                          { method: "DELETE" },
                        );
                        records.reload();
                      })
                    }
                  >
                    {t("appConsole.credentials.revoke")}
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      </SettingsSection>
    </>
  );
}

// 辞書のキーは `appConsole.install.warning_` + 接尾辞。x18n が前方一致で追えるようにする。
const APPROVAL_WARNING_KEYS = {
  addressed: "warning_addressed",
  workspaceCommands: "warning_workspaceCommands",
  unjoined: "warning_unjoined",
} as const satisfies Record<ApprovalWarning, string>;

/**
 * The configuration under review lets the app work in channels its bot has not joined (`messages:read.addressed`,
 * `command_availability: "workspace"`, `messages:write.unjoined`); say so before an administrator approves.
 */
function ApprovalWarnings({ manifest }: { manifest: Partial<AppManifest> }) {
  const { t } = useTranslation();
  const warnings = approvalWarnings(manifest);
  if (warnings.length === 0) return null;
  return (
    <div className="flex flex-col gap-1 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-strong">
      <p className="flex items-center gap-1.5 font-medium">
        <ShieldAlertIcon className="size-4 shrink-0" aria-hidden="true" />
        {t("appConsole.install.warnings")}
      </p>
      <ul className="ml-6 list-disc text-xs">
        {warnings.map((warning) => (
          <li key={warning}>{t(`appConsole.install.${APPROVAL_WARNING_KEYS[warning]}`)}</li>
        ))}
      </ul>
    </div>
  );
}

export function InstallSection(props: SectionProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { detail, client, isAdmin, canAdminister, refresh } = props;
  const base = `/api/apps/${encodeURIComponent(detail.id)}`;
  const { busy, error, setError, run } = useAction();
  const [confirm, setConfirm] = useState<"disable" | "delete" | null>(null);
  const act = (kind: string, body?: unknown) =>
    run(async () => {
      await client.request(`${base}/actions/${kind}`, { method: "POST", body });
      refresh();
    });
  const stopped = detail.status === "draft" && detail.installation?.active;
  const standard = Boolean(detail.system_key);
  const rateLimit = detail.installation?.active
    ? detail.installation.rate_limit_per_minute
    : undefined;
  return (
    <>
      <SettingsSection
        title={t("appConsole.install.approval")}
        description={`${t("settings.scopeWorkspace")} · ${t("appConsole.install.approvalHelp")}`}
      >
        <p className="text-sm">
          {t(`apps.status.${detail.status}`)}
          {stopped ? ` · ${t("appConsole.install.stopped")}` : ""}
        </p>
        {rateLimit ? (
          <p className="text-xs text-muted-foreground">
            {t("appConsole.install.rateLimit", { limit: rateLimit })}
          </p>
        ) : null}
        {standard ? (
          <p className="text-xs text-muted-foreground">{t("appConsole.standard.approvalHelp")}</p>
        ) : null}
        <ApprovalWarnings manifest={detail.manifest} />
        <div className="flex flex-wrap gap-2">
          {detail.status === "draft" || detail.status === "disabled" ? (
            <Button variant="outline" disabled={busy} onClick={() => void act("submit")}>
              {t("apps.requestApproval")}
            </Button>
          ) : null}
          {isAdmin && detail.status === "pending" ? (
            <Button
              disabled={busy}
              onClick={() => void act("install", { revision: detail.revision })}
            >
              {t("appConsole.install.approve", { revision: detail.revision })}
            </Button>
          ) : null}
          {detail.status !== "disabled" ? (
            <Button
              variant="destructive"
              disabled={busy}
              onClick={() => {
                setError("");
                setConfirm("disable");
              }}
            >
              {t("apps.disable")}
            </Button>
          ) : null}
        </div>
        {detail.status === "pending" && !isAdmin ? (
          <p className="text-xs text-muted-foreground">{t("appConsole.install.waiting")}</p>
        ) : null}
        <ErrorText error={confirm ? "" : error} />
      </SettingsSection>
      <SettingsSection
        title={t("appConsole.install.consent")}
        description={t("appConsole.install.consentHelp")}
      >
        <div>
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await client.request(`${base}/authorization`, { method: "DELETE" });
              })
            }
          >
            {t("apps.revokeConsent")}
          </Button>
        </div>
      </SettingsSection>
      {standard || !canAdminister ? null : (
        <SettingsSection
          title={t("apps.ui.delete")}
          description={t("apps.ui.deleteHelp")}
          className="border-destructive/30"
        >
          <div>
            <Button
              variant="destructive"
              disabled={busy}
              onClick={() => {
                setError("");
                setConfirm("delete");
              }}
            >
              {t("apps.ui.delete")}
            </Button>
          </div>
        </SettingsSection>
      )}
      <ConfirmActionDialog
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
        title={
          confirm === "delete" ? t("apps.ui.deleteTitle", { name: detail.name }) : t("apps.disable")
        }
        description={
          confirm === "delete"
            ? t("apps.ui.deleteHelp")
            : standard
              ? t("appConsole.standard.disableHelp")
              : t("apps.ui.disableHelp")
        }
        confirmLabel={confirm === "delete" ? t("apps.ui.delete") : t("apps.disable")}
        pending={busy}
        error={error}
        onConfirm={() =>
          run(async () => {
            await client.request(`${base}/actions/${confirm}`, { method: "POST" });
            if (confirm === "delete") {
              await navigate({ to: "/apps" });
              return;
            }
            setConfirm(null);
            refresh();
          })
        }
      />
    </>
  );
}

type Delivery = {
  id: string;
  event_id: string;
  type: string;
  attempts: number;
  acked_at: string | null;
  last_error: string | null;
  created_at: string;
};

export function DeliveriesSection(props: SectionProps) {
  const { t, i18n } = useTranslation();
  const base = `/api/apps/${encodeURIComponent(props.detail.id)}`;
  const deliveries = useAppResource<Delivery[]>(props, `${base}/deliveries`, []);
  const { busy, error, run } = useAction();
  return (
    <SettingsSection title={t("apps.deliveries")} description={t("appConsole.deliveries.help")}>
      <div>
        <Button
          variant="outline"
          size="sm"
          disabled={deliveries.loading}
          onClick={deliveries.reload}
        >
          {t("appConsole.reload")}
        </Button>
      </div>
      <LoadState
        loading={deliveries.loading}
        failed={deliveries.failed}
        onRetry={deliveries.reload}
      />
      <ErrorText error={error} />
      {!deliveries.loading && !deliveries.failed && deliveries.value.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("appConsole.deliveries.none")}</p>
      ) : null}
      <ul className="divide-y rounded-lg border empty:hidden">
        {deliveries.value.map((delivery) => (
          <li key={delivery.id} className="flex flex-wrap items-center gap-2 p-3 text-xs">
            <span className="min-w-0 flex-1 space-y-0.5">
              <span className="block font-mono">{delivery.type}</span>
              <span className="block text-muted-foreground">
                {formatTime(delivery.created_at, i18n.language)} ·{" "}
                {t("appConsole.deliveries.attempts", { count: delivery.attempts })} ·{" "}
                {delivery.acked_at ? t("apps.delivered") : t("apps.pending")}
              </span>
              {!delivery.acked_at && delivery.last_error ? (
                <span className="block break-all text-destructive">{delivery.last_error}</span>
              ) : null}
            </span>
            {!delivery.acked_at ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await props.client.request(
                      `${base}/deliveries/${encodeURIComponent(delivery.id)}/retry`,
                      { method: "POST" },
                    );
                    deliveries.reload();
                  })
                }
              >
                {t("apps.retry")}
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
    </SettingsSection>
  );
}

type Version = { revision: number; manifest: Partial<AppManifest>; created_at: string };
type AuditEntry = {
  id: string;
  actor_id: string;
  action: string;
  /** The user a collaborator action is about. */
  target_user_id?: string | null;
  created_at: string;
};

/** Page size of `records/audit` (the server returns at most this many entries, newest first). */
const AUDIT_PAGE = 100;

function AuditList({ entries }: { entries: AuditEntry[] }) {
  const { i18n } = useTranslation();
  const people = useAllUsers().data;
  // Each row looks its author up by ID (the post records grow page by page).
  const names = useMemo(
    () =>
      new Map((people ?? []).map((user) => [user.id, `${user.display_name} (@${user.user_name})`])),
    [people],
  );
  return (
    <ul className="divide-y rounded-lg border empty:hidden">
      {entries.map((entry) => (
        <li key={entry.id} className="flex flex-wrap gap-x-2 p-3 text-xs">
          <span className="font-mono">{entry.action}</span>
          <span className="text-muted-foreground">
            {names.get(entry.actor_id) ?? entry.actor_id}
          </span>
          {entry.target_user_id ? (
            <span className="text-muted-foreground">
              → {names.get(entry.target_user_id) ?? entry.target_user_id}
            </span>
          ) : null}
          <span className="text-muted-foreground">
            {formatTime(entry.created_at, i18n.language)}
          </span>
        </li>
      ))}
    </ul>
  );
}

/**
 * Records of posts to channels the bot has not joined (`messages:write.unjoined`, kept for 90 days).
 * They are listed apart from the administrative audit log so that many posts never push administrative
 * actions out of it; older pages load on demand with the server's keyset (`before_at`, `before_id`).
 */
function PostAuditSection(props: SectionProps & { base: string }) {
  const { t } = useTranslation();
  const latest = useAppResource<AuditEntry[]>(
    props,
    `${props.base}/records/audit?category=posts`,
    [],
  );
  const [older, setOlder] = useState<{ entries: AuditEntry[]; done: boolean }>({
    entries: [],
    done: false,
  });
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreFailed, setMoreFailed] = useState(false);
  useEffect(() => {
    setOlder({ entries: [], done: false });
    setMoreFailed(false);
  }, [latest.value]);
  const entries = [...latest.value, ...older.entries];
  const last = entries.at(-1);
  const canLoadMore =
    !latest.loading && !older.done && last !== undefined && entries.length % AUDIT_PAGE === 0;
  const loadMore = () => {
    if (!last) return;
    setLoadingMore(true);
    setMoreFailed(false);
    const query = new URLSearchParams({
      category: "posts",
      before_at: last.created_at,
      before_id: last.id,
    });
    props.client
      .get<AuditEntry[]>(`${props.base}/records/audit?${query}`)
      .then((next) =>
        setOlder((current) => ({
          entries: [...current.entries, ...next],
          done: next.length < AUDIT_PAGE,
        })),
      )
      .catch(() => setMoreFailed(true))
      .finally(() => setLoadingMore(false));
  };
  if (!latest.loading && !latest.failed && entries.length === 0) return null;
  return (
    <SettingsSection
      title={t("appConsole.history.posts")}
      description={t("appConsole.history.postsHelp")}
    >
      <LoadState loading={latest.loading} failed={latest.failed} onRetry={latest.reload} />
      <AuditList entries={entries} />
      {canLoadMore || moreFailed ? (
        <Button variant="outline" size="sm" disabled={loadingMore} onClick={loadMore}>
          {moreFailed ? t("apps.retry") : t("appConsole.history.loadMore")}
        </Button>
      ) : null}
    </SettingsSection>
  );
}

export function HistorySection(props: SectionProps) {
  const { t, i18n } = useTranslation();
  const base = `/api/apps/${encodeURIComponent(props.detail.id)}`;
  const versions = useAppResource<Version[]>(props, `${base}/records/versions`, []);
  const audit = useAppResource<AuditEntry[]>(props, `${base}/records/audit`, []);
  return (
    <>
      <SettingsSection
        title={t("appConsole.history.versions")}
        description={t("appConsole.history.versionsHelp")}
      >
        <LoadState loading={versions.loading} failed={versions.failed} onRetry={versions.reload} />
        <ul className="divide-y rounded-lg border empty:hidden">
          {versions.value.map((version, index) => {
            const changes = revisionChanges(versions.value[index + 1]?.manifest, version.manifest);
            return (
              <li key={version.revision} className="space-y-0.5 p-3 text-xs">
                <span className="block font-medium">
                  {t("appConsole.revision", { revision: version.revision })}
                  {props.detail.installation?.revision === version.revision
                    ? ` · ${t("appConsole.history.approved")}`
                    : ""}
                </span>
                <span className="block text-muted-foreground">
                  {formatTime(version.created_at, i18n.language)}
                </span>
                {changes.length ? (
                  <span className="block break-all font-mono text-muted-foreground">
                    {changes.join(", ")}
                  </span>
                ) : null}
              </li>
            );
          })}
        </ul>
      </SettingsSection>
      <SettingsSection title={t("appConsole.history.audit")}>
        <LoadState loading={audit.loading} failed={audit.failed} onRetry={audit.reload} />
        <AuditList entries={audit.value} />
      </SettingsSection>
      <PostAuditSection {...props} base={base} />
    </>
  );
}

type Collaborator = { user_id: string; added_by: string; created_at: string };

/** Members who can manage the app besides its developer and the administrators. */
export function CollaboratorsSection(props: SectionProps) {
  const { t, i18n } = useTranslation();
  const { currentUserId } = useCurrentUser();
  const navigate = useNavigate();
  const { detail, client, canAdminister } = props;
  const base = `/api/apps/${encodeURIComponent(detail.id)}/collaborators`;
  const list = useAppResource<Collaborator[]>(props, base, []);
  const people = useAllUsers().data;
  // The display name is not unique; the user name is, so both are shown to tell people apart.
  const names = useMemo(
    () =>
      new Map(
        (people ?? []).map((user) => [
          user.id,
          `${user.display_name || user.user_name} (@${user.user_name})`,
        ]),
      ),
    [people],
  );
  const [query, setQuery] = useState("");
  const [removing, setRemoving] = useState<string | null>(null);
  const { busy, error, setError, run } = useAction();
  const taken = new Set([detail.owner_id, ...list.value.map((entry) => entry.user_id)]);
  const needle = query.trim().toLowerCase();
  // Exact user names first, then prefixes, so that the person typed in full is never cut off by the limit.
  const rank = (user: { user_name: string; display_name: string }) =>
    user.user_name.toLowerCase() === needle
      ? 0
      : user.user_name.toLowerCase().startsWith(needle)
        ? 1
        : 2;
  const candidates = needle
    ? (people ?? [])
        .filter(
          (user) =>
            !user.is_bot &&
            !user.is_deactivated &&
            !taken.has(user.id) &&
            `${user.display_name} ${user.user_name}`.toLowerCase().includes(needle),
        )
        .sort((a, b) => rank(a) - rank(b))
        .slice(0, 8)
    : [];
  return (
    <>
      <SettingsSection
        title={t("appConsole.collaborators.title")}
        description={t("appConsole.collaborators.help")}
      >
        <LoadState loading={list.loading} failed={list.failed} onRetry={list.reload} />
        <ErrorText error={removing ? "" : error} />
        <p className="text-sm">
          <span className="font-medium">{t("appConsole.collaborators.developer")}</span>{" "}
          {names.get(detail.owner_id) ?? detail.owner_id}
        </p>
        {!list.loading && !list.failed && list.value.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("appConsole.collaborators.empty")}</p>
        ) : null}
        <ul className="divide-y rounded-lg border empty:hidden">
          {list.value.map((entry) => {
            const self = entry.user_id === currentUserId;
            return (
              <li key={entry.user_id} className="flex items-center gap-3 p-3 text-sm">
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">
                    {names.get(entry.user_id) ?? entry.user_id}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {t("appConsole.collaborators.addedBy", {
                      name: names.get(entry.added_by) ?? entry.added_by,
                      time: formatTime(entry.created_at, i18n.language),
                    })}
                  </span>
                </span>
                {canAdminister || self ? (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      setError("");
                      setRemoving(entry.user_id);
                    }}
                  >
                    {self && !canAdminister
                      ? t("appConsole.collaborators.leave")
                      : t("appConsole.collaborators.remove")}
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      </SettingsSection>
      {canAdminister ? (
        <SettingsSection
          title={t("appConsole.collaborators.add")}
          description={t("appConsole.collaborators.addHelp")}
        >
          <label className="flex flex-col gap-1 text-sm">
            {t("appConsole.collaborators.search")}
            <Input value={query} onChange={(event) => setQuery(event.target.value)} />
          </label>
          <ul className="divide-y rounded-lg border empty:hidden">
            {candidates.map((user) => (
              <li key={user.id} className="flex items-center gap-3 p-3 text-sm">
                <span className="min-w-0 flex-1 truncate">
                  {user.display_name}{" "}
                  <span className="text-xs text-muted-foreground">@{user.user_name}</span>
                </span>
                <Button
                  size="sm"
                  disabled={busy}
                  aria-label={t("appConsole.collaborators.addNamed", { name: user.display_name })}
                  onClick={() =>
                    void run(async () => {
                      await client.request(`${base}/${encodeURIComponent(user.id)}`, {
                        method: "PUT",
                      });
                      setQuery("");
                      list.reload();
                      props.refresh();
                    })
                  }
                >
                  {t("appConsole.collaborators.add")}
                </Button>
              </li>
            ))}
          </ul>
          {needle && candidates.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t("appConsole.collaborators.noMatch")}</p>
          ) : null}
        </SettingsSection>
      ) : null}
      <ConfirmActionDialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open) setRemoving(null);
        }}
        title={t("appConsole.collaborators.removeTitle", {
          name: removing ? (names.get(removing) ?? removing) : "",
        })}
        description={t("appConsole.collaborators.removeHelp")}
        confirmLabel={t("appConsole.collaborators.remove")}
        pending={busy}
        error={error}
        onConfirm={() =>
          void run(async () => {
            if (!removing) return;
            await client.request(`${base}/${encodeURIComponent(removing)}`, { method: "DELETE" });
            setRemoving(null);
            if (removing === currentUserId && !canAdminister) {
              // A collaborator who leaves can no longer open this app (a draft is hidden from them).
              await navigate({ to: "/apps" });
              return;
            }
            list.reload();
            props.refresh();
          })
        }
      />
    </>
  );
}

type AppWebhook = ChannelWebhook & { channel_id: string; channel_name: string };

export function WebhooksSection(props: SectionProps) {
  const { t } = useTranslation();
  const { currentUserId, isAdmin } = useCurrentUser();
  const { detail, client } = props;
  const list = useAppResource<{ webhooks: AppWebhook[]; hidden_count: number }>(
    props,
    `/api/apps/${encodeURIComponent(detail.id)}/webhooks`,
    { webhooks: [], hidden_count: 0 },
  );
  // Matches the server's channel-manager rule; the server still checks it on every request.
  const channels = (useActiveChannels().data ?? []).filter(
    (channel) =>
      !channel.is_dm &&
      !channel.archive_at &&
      (isAdmin || channel.created_user_id === currentUserId),
  );
  const [name, setName] = useState("Webhook");
  const [channelId, setChannelId] = useState("");
  const [confirmation, setConfirmation] = useState<{
    id: string;
    action: "delete" | "rotate";
  } | null>(null);
  const { busy, error, run } = useAction();
  const installed = detail.status === "installed";
  return (
    <>
      <SettingsSection
        title={t("appConsole.webhooks.create")}
        description={t("appConsole.webhooks.createHelp")}
      >
        {installed ? (
          <form
            autoComplete="off"
            className="flex flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (!name.trim() || !channelId) return;
              void run(async () => {
                await client.post(`/api/channels/${encodeURIComponent(channelId)}/webhooks`, {
                  name: name.trim(),
                  app_id: detail.id,
                });
                setName("Webhook");
                list.reload();
              });
            }}
          >
            <label className="flex min-w-40 flex-1 flex-col gap-1 text-sm">
              {t("webhooks.name")}
              <Input
                value={name}
                maxLength={80}
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <label className="flex min-w-40 flex-1 flex-col gap-1 text-sm">
              {t("appConsole.webhooks.channel")}
              <Select value={channelId} onChange={(event) => setChannelId(event.target.value)}>
                <option value="">{t("apps.ui.chooseChannel")}</option>
                {channels.map((channel) => (
                  <option key={channel.id} value={channel.id}>
                    #{channel.channel_name}
                  </option>
                ))}
              </Select>
            </label>
            <Button type="submit" disabled={busy || !name.trim() || !channelId}>
              {t("webhooks.create")}
            </Button>
          </form>
        ) : (
          <p className="text-sm text-muted-foreground">
            {t("appConsole.credentials.needsInstall")}
          </p>
        )}
        {installed && channels.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t("appConsole.webhooks.noChannels")}</p>
        ) : null}
      </SettingsSection>
      <SettingsSection title={t("appConsole.webhooks.list")}>
        <LoadState loading={list.loading} failed={list.failed} onRetry={list.reload} />
        <ErrorText error={error} />
        {!list.loading && !list.failed && list.value.webhooks.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("webhooks.empty")}</p>
        ) : null}
        <ul className="flex flex-col gap-3">
          {list.value.webhooks.map((hook) => (
            <WebhookItem
              key={hook.id}
              hook={hook}
              basePath={`/api/channels/${encodeURIComponent(hook.channel_id)}/webhooks`}
              busy={busy}
              run={(action) =>
                run(async () => {
                  await action();
                  setConfirmation(null);
                })
              }
              confirmation={confirmation?.id === hook.id ? confirmation.action : null}
              onConfirm={(action) => setConfirmation(action ? { id: hook.id, action } : null)}
              onReplaced={(next) =>
                list.setValue((current) => ({
                  ...current,
                  webhooks: current.webhooks.map((item) =>
                    item.id === hook.id ? { ...hook, ...next } : item,
                  ),
                }))
              }
              onRemoved={() => {
                list.setValue((current) => ({
                  ...current,
                  webhooks: current.webhooks.filter((item) => item.id !== hook.id),
                }));
                // Removing the last webhook disables the app on the server, so reload its status.
                props.refresh();
              }}
            >
              <p className="text-xs text-muted-foreground">#{hook.channel_name}</p>
            </WebhookItem>
          ))}
        </ul>
        {list.value.hidden_count > 0 ? (
          <p className="text-xs text-muted-foreground">
            {t("appConsole.webhooks.hidden", { count: list.value.hidden_count })}
          </p>
        ) : null}
      </SettingsSection>
    </>
  );
}
