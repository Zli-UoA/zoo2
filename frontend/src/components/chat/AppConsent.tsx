import { Link } from "@tanstack/react-router";
import { Input } from "../ui/input";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { createConfiguredApiClient } from "../../lib/api/client";
import { useCollections } from "../../lib/electric/collections-context";
import { useAllUsers } from "../../hooks/useRealtime";
import { Button, buttonVariants } from "../ui/button";
import { AppAvatar } from "./AppIdentity";

const MCP_WRITE_SCOPE = "messages:write";

export function AppConsent() {
  const { t } = useTranslation();
  const { config } = useCollections();
  const client = useMemo(() => createConfiguredApiClient(config), [config]);
  const params = useMemo(() => new URLSearchParams(window.location.search), []);
  const id = params.get("app_id");
  const isMcp = params.get("mcp") === "1";
  const people = useAllUsers(!isMcp).data ?? [];
  const mcpRoute = "/api/mcp/oauth/consent";
  const requested = useMemo(() => (params.get("scope") ?? "").split(" ").filter(Boolean), [params]);
  const [app, setApp] = useState<{
    name: string;
    description: string;
    icon_url: string | null;
    owner_id: string;
    manifest: { scopes?: string[]; redirect_uris?: string[] };
  }>();
  const [mcp, setMcp] = useState<{
    name: string;
    self_reported_name?: string | null;
    scopes: string[];
    redirect_uri: string;
  }>();
  const [selected, setSelected] = useState(() =>
    isMcp ? requested.filter((scope) => scope !== MCP_WRITE_SCOPE) : requested,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const authorization = useRef<AbortController | null>(null);
  useEffect(() => () => authorization.current?.abort(), []);
  useEffect(() => {
    const controller = new AbortController();
    if (isMcp) {
      client
        .get<typeof mcp>(`${mcpRoute}?${params}`, { signal: controller.signal })
        .then(setMcp)
        .catch(() => {
          if (!controller.signal.aborted) setError(t("apps.loadError"));
        });
      return () => controller.abort();
    }
    if (!id) {
      setError(t("apps.actionError"));
      return;
    }
    client
      .get<typeof app>(`/api/apps/${encodeURIComponent(id)}`, { signal: controller.signal })
      .then(setApp)
      .catch(() => {
        if (!controller.signal.aborted) setError(t("apps.loadError"));
      });
    return () => controller.abort();
  }, [client, id, isMcp, params, t]);
  const valid = isMcp
    ? !!mcp
    : app &&
      params.get("code_challenge_method") === "S256" &&
      !!params.get("state") &&
      !!params.get("code_challenge") &&
      app.manifest.redirect_uris?.includes(params.get("redirect_uri") ?? "") &&
      requested.every((scope) => app.manifest.scopes?.includes(scope));
  const scopes = isMcp ? (mcp?.scopes ?? []) : requested;
  const scopeLabels = new Map([
    ["channels:read", t("apps.mcpScopeChannels")],
    ["messages:read", t("apps.mcpScopeRead")],
    [MCP_WRITE_SCOPE, t("apps.mcpScopeWrite")],
  ]);

  async function consent(approved = true) {
    if (!valid || busy || (isMcp && approved && selected.length === 0)) return;
    const controller = new AbortController();
    authorization.current = controller;
    setBusy(true);
    try {
      const result = await client.request<{ redirect_uri: string }>(
        isMcp ? mcpRoute : "/api/apps/oauth/authorize",
        {
          method: "POST",
          signal: controller.signal,
          body: isMcp
            ? {
                client_id: params.get("client_id"),
                redirect_uri: params.get("redirect_uri"),
                response_type: params.get("response_type"),
                resource: params.get("resource"),
                scope: params.get("scope"),
                code_challenge: params.get("code_challenge"),
                code_challenge_method: params.get("code_challenge_method"),
                state: params.get("state"),
                scopes: selected,
                approved,
                confirm_write: approved && selected.includes(MCP_WRITE_SCOPE),
                confirm_client_name: mcp?.self_reported_name ?? undefined,
              }
            : {
                app_id: id,
                redirect_uri: params.get("redirect_uri"),
                code_challenge: params.get("code_challenge"),
                state: params.get("state"),
                scopes: selected,
              },
        },
      );
      if (!controller.signal.aborted) window.location.assign(result.redirect_uri);
    } catch {
      if (controller.signal.aborted) return;
      setError(t("apps.actionError"));
      setBusy(false);
    }
  }
  return (
    <div className="mx-auto w-full max-w-lg space-y-4 overflow-y-auto p-6">
      <h1 className="text-xl font-semibold">{t("apps.consentTitle")}</h1>
      {app || mcp ? (
        <>
          <div className="flex items-center gap-3">
            <AppAvatar label={mcp?.name ?? app?.name ?? ""} isBot={!isMcp} src={app?.icon_url} />
            <h2>{mcp?.name ?? app?.name}</h2>
          </div>
          {mcp?.self_reported_name ? (
            <div className="space-y-1 text-sm">
              <p>
                {t("apps.mcpSelfReportedName")}{" "}
                <bdi className="break-all font-medium">{mcp.self_reported_name}</bdi>
              </p>
              <p>{t("apps.mcpSelfReportedNameDescription")}</p>
            </div>
          ) : null}
          {app ? (
            <>
              <p>{app.description}</p>
              <p className="break-all text-xs">
                {t("apps.developer")}:{" "}
                {people.find((user) => user.id === app.owner_id)?.display_name ||
                  t("apps.unknownDeveloper")}
              </p>
            </>
          ) : null}
          <p className="text-sm">{t("apps.consentDescription")}</p>
          <ul className="space-y-2">
            {scopes.map((scope) => (
              <li key={scope}>
                <label className="flex items-center gap-2 text-sm">
                  <Input
                    type="checkbox"
                    checked={selected.includes(scope)}
                    onChange={(event) =>
                      setSelected(
                        event.target.checked
                          ? [...selected, scope]
                          : selected.filter((s) => s !== scope),
                      )
                    }
                  />
                  {isMcp ? (scopeLabels.get(scope) ?? scope) : scope}
                </label>
              </li>
            ))}
          </ul>
          <p className="break-all text-xs">
            {isMcp ? mcp?.redirect_uri : params.get("redirect_uri")}
          </p>
        </>
      ) : null}
      {error || (app && !valid) ? (
        <p role="alert" className="text-destructive">
          {error || t("apps.actionError")}
        </p>
      ) : null}
      <div className="flex gap-2">
        <Button
          disabled={!valid || busy || (isMcp && selected.length === 0)}
          onClick={() => void consent()}
        >
          {t("apps.allow")}
        </Button>
        {isMcp && valid ? (
          <Button variant="outline" disabled={busy} onClick={() => void consent(false)}>
            {t("apps.cancel")}
          </Button>
        ) : (
          <Link
            to="/"
            onClick={() => authorization.current?.abort()}
            className={buttonVariants({ variant: "outline" })}
          >
            {t("apps.cancel")}
          </Link>
        )}
      </div>
    </div>
  );
}
