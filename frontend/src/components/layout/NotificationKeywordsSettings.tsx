import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  createConfiguredApiClient,
  type KeywordChange,
  type NotificationKeyword,
} from "../../lib/api/client";
import { useCollections } from "../../lib/electric/collections-context";
import { Button } from "../ui/button";
import { SettingsSection } from "../ui/control-panel";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";

function DeviceNotificationSwitch({
  keyword,
  inAppOnly,
  disabled,
  onChange,
}: {
  keyword?: string;
  inAppOnly: boolean;
  disabled: boolean;
  onChange: (inAppOnly: boolean) => void;
}) {
  const { t } = useTranslation();
  const label = t("notifications.keywordDevice");
  return (
    <label className="inline-flex min-w-0 items-center gap-2 text-sm">
      {label}
      <Switch
        aria-label={[keyword, label].filter(Boolean).join(" · ")}
        checked={!inAppOnly}
        disabled={disabled}
        onCheckedChange={(enabled) => onChange(!enabled)}
      />
    </label>
  );
}

export function NotificationKeywordsSettings() {
  const { t } = useTranslation();
  const { config } = useCollections();
  const api = useMemo(() => createConfiguredApiClient(config), [config]);
  const [rows, setRows] = useState<NotificationKeyword[]>();
  const [draft, setDraft] = useState("");
  const [inAppOnly, setInAppOnly] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const pending = useRef<{ controller: AbortController; refresh: boolean } | null>(null);

  // A foreground transition may come after another device saved a change. Finish the
  // active RPC, then fetch once for all such transitions without repeating a mutation.
  const run = useCallback(
    async (change?: KeywordChange) => {
      if (pending.current) {
        if (!change) pending.current.refresh = true;
        return;
      }
      const request = { controller: new AbortController(), refresh: false };
      const { signal } = request.controller;
      pending.current = request;
      setBusy(true);
      setFailed(false);
      let mutation = change;
      do {
        request.refresh = false;
        try {
          const snapshot = mutation
            ? await api.updateNotificationKeyword(mutation, signal)
            : await api.getNotificationKeywords(signal);
          if (signal.aborted) return;
          if (mutation?.case === "add") setDraft("");
          if (!request.refresh || document.hidden) setRows(snapshot);
        } catch {
          if (signal.aborted) return;
          if (!request.refresh || document.hidden) setFailed(true);
        }
        mutation = undefined;
      } while (request.refresh && !document.hidden);
      pending.current = null;
      setBusy(false);
    },
    [api],
  );

  useEffect(() => {
    const refresh = () => {
      if (!document.hidden) void run();
    };
    refresh();
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("online", refresh);
    return () => {
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("online", refresh);
      pending.current?.controller.abort();
      pending.current = null;
    };
  }, [run]);

  const keyword = draft.trim();
  const invalid = (draft && !keyword) || Array.from(keyword).length > 64 || /\p{Cc}/u.test(keyword);
  const error =
    rows && rows.length >= 10
      ? t("notifications.keywordLimit")
      : invalid
        ? t("notifications.keywordInvalid")
        : rows?.some((row) => row.keyword === keyword)
          ? t("notifications.keywordDuplicate")
          : null;

  return (
    <SettingsSection
      className="mt-4"
      title={t("notifications.keywordsTitle")}
      description={t("notifications.keywordsHint")}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>
          {t("settings.scopeAccount")}
          {rows ? ` · ${rows.length}/10` : null}
        </span>
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => void run()}>
          {busy ? t("common.loading") : t("notifications.keywordReload")}
        </Button>
      </div>
      {failed ? (
        <p role="alert" className="text-sm text-destructive">
          {t("notifications.keywordError")}
        </p>
      ) : null}
      {rows ? (
        <fieldset disabled={busy || failed} className="min-w-0 space-y-3" aria-busy={busy}>
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (keyword && !error && !failed)
                void run({ case: "add", value: { keyword, inAppOnly } });
            }}
          >
            <Input
              aria-label={t("notifications.keywordInput")}
              placeholder={t("notifications.keywordInput")}
              className="min-w-0 basis-40 grow"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
            />
            <DeviceNotificationSwitch
              inAppOnly={inAppOnly}
              disabled={busy || failed}
              onChange={setInAppOnly}
            />
            <Button type="submit" disabled={!keyword || Boolean(error)}>
              {t("notifications.keywordAdd")}
            </Button>
          </form>
          {error ? (
            <p role="status" className="text-sm text-muted-foreground">
              {error}
            </p>
          ) : null}
          {rows.length ? (
            <ul className="divide-y">
              {rows.map((row) => (
                <li key={row.keyword} className="flex flex-wrap items-center gap-2 py-2">
                  <bdi className="min-w-0 basis-40 grow text-sm font-medium [overflow-wrap:anywhere]">
                    {row.keyword}
                  </bdi>
                  <DeviceNotificationSwitch
                    {...row}
                    disabled={busy || failed}
                    onChange={(next) =>
                      void run({ case: "setDelivery", value: { ...row, inAppOnly: next } })
                    }
                  />
                  <Button
                    variant="outline"
                    aria-label={`${row.keyword} · ${t("notifications.keywordRemove")}`}
                    onClick={() => void run({ case: "remove", value: row.keyword })}
                  >
                    {t("notifications.keywordRemove")}
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
        </fieldset>
      ) : null}
    </SettingsSection>
  );
}
