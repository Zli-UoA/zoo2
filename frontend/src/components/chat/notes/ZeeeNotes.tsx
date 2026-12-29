import { CheckIcon, ExternalLinkIcon, RefreshCwIcon } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { NoteDetail, ChannelNotesApi, ZeeeCatalogue } from "../../../lib/api/channelNotes";
import { ApiError } from "../../../lib/api/client";
import { Spinner } from "../../ui/spinner";
import { apiErrorCode } from "../../../lib/i18n/apiError";
import { Button } from "../../ui/button";
import { ConfirmActionDialog } from "../../ui/confirm-action-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../../ui/dialog";
import { ExternalLink } from "../../ui/external-link";
import { Input } from "../../ui/input";

const ZEEE = "https://zeee.zli.works";

function OpenZeee({ page }: { page?: string }) {
  const { t } = useTranslation();
  return (
    <ExternalLink href={page ? ZEEE + "/pages/" + encodeURIComponent(page) : ZEEE}>
      <span className="inline-flex items-center gap-1">
        {t("notes.zeeeOpen")} <ExternalLinkIcon className="size-3" aria-hidden="true" />
      </span>
    </ExternalLink>
  );
}

type PickerProps = {
  api: ChannelNotesApi;
  channelId: string;
  channelName?: string;
  disabled: boolean;
  onImport: (pageId: string, signal: AbortSignal) => Promise<void>;
};

export function ZeeeImportButton(props: PickerProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!saving) setOpen(next);
      }}
    >
      <DialogTrigger render={<Button variant="outline" disabled={props.disabled} />}>
        <RefreshCwIcon aria-hidden="true" />
        {t("notes.zeeeImport")}
      </DialogTrigger>
      {open ? (
        <DialogContent showCloseButton={!saving} className="sm:max-w-lg">
          <DialogHeader className="min-w-0">
            <DialogTitle className="pe-8 [overflow-wrap:anywhere]">
              {t("notes.zeeeImport")}
              {props.channelName ? " · #" + props.channelName : ""}
            </DialogTitle>
            <DialogDescription>{t("notes.zeeeHelp")}</DialogDescription>
          </DialogHeader>
          <Picker {...props} saving={saving} setSaving={setSaving} close={() => setOpen(false)} />
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

function accountPrompt(cause: unknown) {
  const body = cause instanceof ApiError ? cause.body : null;
  return body && typeof body === "object" && "connected" in body && body.connected === true
    ? "reconnect"
    : "connect";
}

function Picker({
  api,
  channelId,
  disabled,
  onImport,
  saving,
  setSaving,
  close,
}: PickerProps & {
  saving: boolean;
  setSaving: (value: boolean) => void;
  close: () => void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<ZeeeCatalogue | null>(null);
  const [selected, select] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [revocationUnknown, setRevocationUnknown] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [account, setAccount] = useState<"connect" | "reconnect" | "unknown" | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const connectButton = useRef<HTMLButtonElement>(null);
  const [appendedFrom, setAppendedFrom] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (loading || appendedFrom === null) return;
    // Keep the trigger mounted until focus has moved off it, even on the last page.
    if (account) {
      connectButton.current?.focus();
    } else if (document.activeElement === more.current) {
      const pages = list.current?.querySelectorAll<HTMLButtonElement>("button[aria-pressed]");
      const first = Array.from(pages ?? [])
        .slice(appendedFrom)
        .find((page) => !page.disabled);
      (first ?? (result?.cursor ? more.current : search.current))?.focus();
    }
    setAppendedFrom(null);
  }, [account, loading, result, appendedFrom]);
  // Scheduled loads must see the latest status without scheduling another load after Retry.
  const retryRequired = useRef(false);
  useLayoutEffect(() => {
    retryRequired.current = account === "unknown";
  }, [account]);
  const request = useRef<AbortController | null>(null);
  const write = useRef<AbortController | null>(null);
  useLayoutEffect(
    () => () => {
      write.current?.abort();
      request.current?.abort();
    },
    [],
  );
  const load = useCallback(
    async (cursor?: string) => {
      if (write.current) return;
      if (!cursor) {
        setAppendedFrom(null);
        select("");
      }
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      setLoading(true);
      setError(null);
      try {
        const data = await api.listZeee(channelId, query.trim(), cursor, controller.signal);
        if (controller.signal.aborted) return;
        setAccount(null);
        setRevocationUnknown(false);
        setResult((prev) => {
          if (!cursor || !prev) return data;
          const seen = new Set(prev.pages.map((p) => p.id));
          return { ...data, pages: [...prev.pages, ...data.pages.filter((p) => !seen.has(p.id))] };
        });
      } catch (cause) {
        if (controller.signal.aborted) return;
        const transient =
          !(cause instanceof ApiError) || cause.status >= 500 || cause.status === 429;
        if (cursor && transient) {
          setError(t("notes.zeeeUnavailable"));
          return;
        }
        setResult(null);
        select("");
        if (cause instanceof ApiError && apiErrorCode(cause) === "ZEEE_ACCOUNT_REQUIRED")
          setAccount(accountPrompt(cause));
        else {
          setAccount(null);
          setError(t("notes.zeeeUnavailable"));
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    },
    [api, channelId, query, t],
  );
  useEffect(() => {
    if (write.current) return;
    const timer = window.setTimeout(
      () => {
        if (!retryRequired.current) void load();
      },
      query ? 300 : 0,
    );
    return () => {
      window.clearTimeout(timer);
      request.current?.abort();
    };
  }, [load, query]);
  useEffect(() => {
    function refresh() {
      if (document.visibilityState === "visible" && !write.current && !retryRequired.current) {
        select("");
        setResult(null);
        void load();
      }
    }
    document.addEventListener("visibilitychange", refresh);
    return () => document.removeEventListener("visibilitychange", refresh);
  }, [load]);
  async function changeConnection(connect: boolean) {
    if (write.current) return;
    const controller = new AbortController();
    write.current = controller;
    request.current?.abort();
    setLoading(false);
    setSaving(true);
    setError(null);
    let reconnected = false;
    try {
      if (connect) {
        const { authorize_url } = await api.startZeeeOAuth(channelId, controller.signal);
        if (!controller.signal.aborted) window.location.assign(authorize_url);
      } else {
        const result = await api.disconnectZeee();
        request.current?.abort();
        setRevocationUnknown(result.showRevocationWarning ?? !result.revocation_confirmed);
        select("");
        setResult(null);
        reconnected = result.reconnected === true;
        setAccount(result.statusUnknown ? "unknown" : reconnected ? null : "connect");
      }
    } catch {
      setError(t("notes.zeeeUnavailable"));
    } finally {
      write.current = null;
      setConfirmDisconnect(false);
      setSaving(false);
    }
    if (reconnected && !controller.signal.aborted) void load();
  }
  const canImport = result?.pages.some((page) => page.id === selected && !page.linked);
  async function submit() {
    if (disabled || write.current || loading || !canImport) return;
    const controller = new AbortController();
    write.current = controller;
    setSaving(true);
    setError(null);
    try {
      await onImport(selected, controller.signal);
      close();
    } catch (cause) {
      const status = cause instanceof ApiError ? cause.status : 0;
      const code = cause instanceof ApiError ? apiErrorCode(cause) : null;
      if (code === "ZEEE_ACCOUNT_REQUIRED") {
        setAccount(accountPrompt(cause));
        setResult(null);
        select("");
      } else if (code === "ZEEE_ALREADY_LINKED") {
        setResult(
          (prev) =>
            prev && {
              ...prev,
              pages: prev.pages.map((page) =>
                page.id === selected ? { ...page, linked: true } : page,
              ),
            },
        );
        select("");
        setError(t("notes.zeeeDuplicate"));
      } else if (status === 404) {
        setResult((prev) =>
          prev ? { ...prev, pages: prev.pages.filter((page) => page.id !== selected) } : null,
        );
        select("");
        setError(t("notes.zeeeMissing"));
      } else if (status === 409) setError(t("notes.errorCapacityExceeded"));
      else if (status === 403) setError(t("notes.errorForbidden"));
      else if (status === 400) setError(t("notes.zeeeLimit"));
      else setError(t("notes.zeeeUnavailable"));
    } finally {
      write.current = null;
      setSaving(false);
    }
  }
  return (
    <>
      <p role="status" className={account ? undefined : "sr-only"}>
        {account === "unknown"
          ? t("notes.zeeeStatusUnknown")
          : account
            ? t("notes.zeeeAccount")
            : saving && !confirmDisconnect
              ? t("notes.saving")
              : null}
      </p>
      {account ? (
        <OpenZeee />
      ) : (
        <>
          <Input
            ref={search}
            type="search"
            maxLength={120}
            disabled={saving}
            value={query}
            placeholder={t("notes.zeeeSearch")}
            aria-label={t("notes.zeeeSearch")}
            onChange={(event) => {
              request.current?.abort();
              setQuery(event.target.value);
              setResult(null);
              setLoading(true);
              select("");
              setError(null);
            }}
          />
          <div ref={list} className="max-h-72 overflow-y-auto" aria-busy={loading}>
            {result?.pages.map((page) => (
              <button
                type="button"
                key={page.id}
                disabled={saving || page.linked}
                aria-pressed={selected === page.id}
                className="flex w-full items-center gap-3 rounded-md px-3 py-2 text-left hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-60 aria-pressed:bg-brand-muted aria-pressed:text-brand-muted-foreground"
                onClick={() => {
                  select(page.id);
                  setError(null);
                }}
              >
                <span className="min-w-0 flex-1 break-words">
                  <span className="block font-medium">{page.title}</span>
                  <span className="text-xs">{t("notes.zeeeAuthor", { author: page.author })}</span>
                </span>
                {page.linked ? (
                  t("notes.zeeeAlready")
                ) : selected === page.id ? (
                  <CheckIcon aria-hidden="true" className="size-4" />
                ) : null}
              </button>
            ))}
            {result && (result.cursor || appendedFrom !== null) ? (
              <Button
                ref={more}
                variant="ghost"
                size="sm"
                disabled={saving}
                aria-disabled={loading}
                onClick={() => {
                  if (loading || !result.cursor) return;
                  setAppendedFrom(result.pages.length);
                  void load(result.cursor);
                }}
              >
                {t("notes.loadMore")}
              </Button>
            ) : null}
            <p role="status" className={result?.pages.length ? "sr-only" : undefined}>
              {!loading && result && result.pages.length > 0
                ? t("notes.zeeeShown", { count: result.pages.length })
                : !loading && !result?.cursor && result?.pages.length === 0
                  ? t("notes.zeeeEmpty")
                  : null}
            </p>
          </div>
        </>
      )}
      {loading || (account && saving && !confirmDisconnect) ? (
        <Spinner label={t("notes.zeeeLoading")} />
      ) : null}
      {revocationUnknown ? (
        <p role="alert" className="text-destructive">
          {t("notes.zeeeRevocationUnknown")}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      ) : null}
      <DialogFooter className="sm:flex-wrap">
        {account && account !== "unknown" ? (
          <Button
            ref={connectButton}
            disabled={saving || loading || disabled}
            onClick={() => void changeConnection(true)}
          >
            {t("notes.zeeeManage")}
          </Button>
        ) : null}
        {account === "reconnect" || (!account && (result || error)) ? (
          <Button
            variant="ghost"
            size="sm-wrap"
            disabled={saving}
            onClick={() => setConfirmDisconnect(true)}
          >
            {t("notes.zeeeDisconnect")}
          </Button>
        ) : null}
        {account || (!result && error) ? (
          <Button variant="outline" disabled={loading || saving} onClick={() => void load()}>
            {t("notes.retry")}
          </Button>
        ) : (
          <Button
            disabled={!canImport || saving || disabled || loading}
            onClick={() => void submit()}
          >
            {saving ? t("notes.saving") : t("notes.zeeeStart")}
          </Button>
        )}
      </DialogFooter>
      <ConfirmActionDialog
        open={confirmDisconnect}
        onOpenChange={setConfirmDisconnect}
        title={t("notes.zeeeDisconnect")}
        description={t("notes.zeeeDisconnectHelp")}
        confirmLabel={t("notes.zeeeDisconnect")}
        pending={saving}
        onConfirm={() => changeConnection(false)}
      />
    </>
  );
}

export function ZeeeLink({
  note,
  paused,
  canWrite,
  disabled,
  onUnlink,
}: {
  note: NoteDetail;
  paused: boolean;
  canWrite: boolean;
  disabled: boolean;
  onUnlink: (version: number) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [version, setVersion] = useState<number | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  if (!note.zeee) return null;
  const { failed, page_id } = note.zeee;
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border p-3 text-sm">
      <p role="status" className="min-w-0 flex-1 basis-56">
        {paused ? t("notes.zeeePrivate") : failed ? t("notes.zeeeFailed") : t("notes.zeeeLinked")}
      </p>
      {paused ? null : <OpenZeee page={page_id} />}
      {canWrite ? (
        <Button
          size="sm"
          variant="outline"
          disabled={disabled}
          onClick={() => {
            setError(false);
            setVersion(note.version);
          }}
        >
          {t("notes.zeeeUnlink")}
        </Button>
      ) : null}
      <ConfirmActionDialog
        open={canWrite && version !== null}
        onOpenChange={(next) => {
          if (!next) setVersion(null);
        }}
        title={t("notes.zeeeUnlink")}
        description={t("notes.zeeeUnlinkHelp")}
        confirmLabel={t("notes.zeeeUnlink")}
        pending={pending}
        confirmDisabled={disabled || version !== note.version}
        error={
          version !== note.version
            ? t("notes.errorConflict")
            : error
              ? t("notes.zeeeUnavailable")
              : undefined
        }
        onConfirm={async () => {
          if (pending || disabled || !canWrite || version !== note.version) return;
          setPending(true);
          try {
            await onUnlink(version);
            setVersion(null);
          } catch {
            setError(true);
          } finally {
            setPending(false);
          }
        }}
      />
    </div>
  );
}
