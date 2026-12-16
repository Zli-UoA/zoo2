import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { SectionProps } from "../console/AppConsole";
import type { LimeScope } from "../../../../../sdk/src/lime";

import { ApiError } from "../../../lib/api/client";
import { apiPath } from "../../../lib/api/path";
import { Button } from "../../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../../ui/dialog";
import { Input } from "../../ui/input";
import { Textarea } from "../../ui/textarea";
import { SettingsSection } from "../../ui/control-panel";
import { LimeHome } from "./LimeHome";

type Version = {
  id: string;
  label: string;
  status: "draft" | "pending" | "approved" | "rejected";
  published: boolean;
};

type ReviewManifest = {
  scopes: LimeScope[];
  origins: string[];
  sha256: string;
  bytes: number;
};

export function LimeVersions({
  detail,
  client,
  isAdmin,
  readOnly,
}: Pick<SectionProps, "detail" | "client" | "isAdmin" | "readOnly">) {
  const { t } = useTranslation();
  const appId = detail.id;
  const [versions, setVersions] = useState<Version[]>([]);
  const [after, setAfter] = useState<string>();
  const [next, setNext] = useState<string>();
  const [label, setLabel] = useState("");
  const [source, setSource] = useState("");
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [preview, setPreview] = useState<Version>();
  const [review, setReview] = useState<{
    version: string;
    manifest?: ReviewManifest;
    failed?: boolean;
  }>();
  const base = apiPath`/api/lime/${appId}/versions`;

  useEffect(() => {
    const controller = new AbortController();
    const query = after ? `?after=${encodeURIComponent(after)}` : "";
    void client
      .get<{ items: Version[]; next?: string }>(base + query, { signal: controller.signal })
      .then(
        (page) => {
          if (controller.signal.aborted) return;
          setVersions((rows) => (after ? [...rows, ...page.items] : page.items));
          setNext(page.next);
        },
        () => {
          if (!controller.signal.aborted) setError(true);
        },
      );
    return () => controller.abort();
  }, [base, client, after, revision]);

  useEffect(() => {
    if (!preview) return;
    const controller = new AbortController();
    const version = preview.id;
    void client
      .get<ReviewManifest>(apiPath`/api/lime/${appId}/versions/${version}/manifest`, {
        signal: controller.signal,
      })
      .then(
        (manifest) => {
          if (!controller.signal.aborted) setReview({ version, manifest });
        },
        () => {
          if (!controller.signal.aborted) setReview({ version, failed: true });
        },
      );
    return () => controller.abort();
  }, [appId, client, preview]);

  async function perform(action: () => Promise<void>) {
    setBusy(true);
    setError(false);
    try {
      await action();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  function refresh() {
    setAfter(undefined);
    setRevision((value) => value + 1);
  }

  function change(version: string, operation: string) {
    void perform(async () => {
      await client.request(apiPath`/api/lime/${appId}/versions/${version}/${operation}`, {
        method: "POST",
      });
      setPreview(undefined);
      refresh();
    });
  }

  const activeReview = review?.version === preview?.id ? review : undefined;

  return (
    <SettingsSection title="LIME">
      {error && <p role="alert">{t("apps.actionError")}</p>}
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          void perform(async () => {
            await client.request(base, {
              method: "POST",
              body: { label, definition: JSON.parse(source) as unknown },
            });
            setLabel("");
            setSource("");
            refresh();
          });
        }}
      >
        <label className="block space-y-1">
          <span>{t("lime.label")}</span>
          <Input
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            required
            maxLength={80}
          />
        </label>
        <label className="block space-y-1">
          <span>{t("lime.definition")}</span>
          <Textarea
            value={source}
            onChange={(event) => setSource(event.target.value)}
            required
            rows={10}
          />
        </label>
        <Button type="submit" disabled={busy || readOnly}>
          {t("lime.register")}
        </Button>
      </form>
      <ul className="space-y-3">
        {versions.map((version) => (
          <li key={version.id} className="space-y-2 border-b py-3">
            <p className="break-words font-medium">
              {version.label} ·{" "}
              {version.published ? t("lime.published") : t(`lime.status.${version.status}`)}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => {
                  setReview(undefined);
                  setPreview(version);
                }}
              >
                {t("lime.preview")}
              </Button>
              {version.status === "draft" && (
                <Button
                  variant="outline"
                  disabled={busy || readOnly}
                  onClick={() => change(version.id, "submit")}
                >
                  {t("apps.requestApproval")}
                </Button>
              )}
              {isAdmin && version.status === "pending" && (
                <>
                  <Button
                    variant="outline"
                    disabled={busy || readOnly}
                    onClick={() => change(version.id, "reject")}
                  >
                    {t("lime.reject")}
                  </Button>
                </>
              )}
              {isAdmin &&
                version.status === "approved" &&
                (version.published ? (
                  <Button
                    variant="outline"
                    disabled={busy || readOnly}
                    onClick={() =>
                      void perform(async () => {
                        try {
                          await client.request(apiPath`/api/lime/${appId}/stop`, {
                            method: "POST",
                            body: { version_id: version.id },
                          });
                        } catch (failure) {
                          if (failure instanceof ApiError && failure.status === 409) refresh();
                          throw failure;
                        }
                        refresh();
                      })
                    }
                  >
                    {t("lime.stop")}
                  </Button>
                ) : (
                  <Button disabled={busy || readOnly} onClick={() => change(version.id, "publish")}>
                    {t("lime.publish")}
                  </Button>
                ))}
            </div>
          </li>
        ))}
      </ul>
      {next && (
        <Button variant="outline" onClick={() => setAfter(next)}>
          {t("lime.more")}
        </Button>
      )}
      {preview && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setPreview(undefined);
          }}
        >
          <DialogContent className="max-h-[85dvh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>{preview.label}</DialogTitle>
              <DialogDescription>{t("lime.preview")}</DialogDescription>
            </DialogHeader>
            {activeReview?.manifest ? (
              <dl className="space-y-2 break-words">
                <div>
                  <dt className="font-medium">{t("apps.permissions")}</dt>
                  <dd>
                    {activeReview.manifest.scopes.length ? (
                      <ul className="list-inside list-disc">
                        {activeReview.manifest.scopes.map((scope) => (
                          <li key={scope}>{t(`lime.scopes.${scope}`)}</li>
                        ))}
                      </ul>
                    ) : (
                      t("lime.none")
                    )}
                  </dd>
                </div>
                <div>
                  <dt className="font-medium">{t("lime.origins")}</dt>
                  <dd>
                    {activeReview.manifest.origins.length ? (
                      <ul className="list-inside list-disc">
                        {activeReview.manifest.origins.map((origin) => (
                          <li key={origin}>{origin}</li>
                        ))}
                      </ul>
                    ) : (
                      t("lime.none")
                    )}
                  </dd>
                </div>
                <div>
                  <dt className="font-medium">SHA-256</dt>
                  <dd>
                    <code>{activeReview.manifest.sha256}</code>
                  </dd>
                </div>
                <div>
                  <dt className="font-medium">{t("lime.bytes")}</dt>
                  <dd>{activeReview.manifest.bytes.toLocaleString()} B</dd>
                </div>
              </dl>
            ) : activeReview?.failed ? (
              <p role="alert">{t("apps.actionError")}</p>
            ) : (
              <p role="status">{t("apps.loading")}</p>
            )}
            <LimeHome appId={appId} previewVersion={preview.id} />
            {isAdmin && preview.status === "pending" && (
              <Button
                disabled={busy || readOnly || !activeReview?.manifest}
                onClick={() => change(preview.id, "approve")}
              >
                {t("lime.approve")}
              </Button>
            )}
          </DialogContent>
        </Dialog>
      )}
    </SettingsSection>
  );
}
