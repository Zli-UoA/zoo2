import { Tabs } from "@base-ui/react/tabs";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { createConfiguredApiClient } from "../../lib/api/client";
import { useCollections } from "../../lib/electric/collections-context";
import { Button } from "../ui/button";
import { panelTabClassName, SettingsSection } from "../ui/control-panel";

type IntegrationStatus = {
  id: string;
  name: string;
  enabled: boolean;
  configured: boolean;
  worker_mode: "embedded" | "dedicated" | "off";
  queue?: { due: number; capped: boolean } | null;
};

type StatusResult = { kind: "loaded"; integrations: IntegrationStatus[] } | { kind: "error" };

export function IntegrationSettings() {
  const { t } = useTranslation();
  const { config } = useCollections();
  const client = useMemo(() => createConfiguredApiClient(config), [config]);
  const [result, setResult] = useState<{
    client: typeof client;
    revision: number;
    value: StatusResult;
  }>();
  const [revision, setRevision] = useState(0);
  const status = result?.client === client && result.revision === revision ? result.value : null;

  useEffect(() => {
    let request: AbortController | undefined;
    function loadWhenVisible() {
      request?.abort();
      if (document.visibilityState === "hidden") return;
      const controller = new AbortController();
      request = controller;
      void client
        .get<IntegrationStatus[]>("/api/integrations/status", { signal: controller.signal })
        .then((integrations) => {
          if (!controller.signal.aborted) {
            setResult({ client, revision, value: { kind: "loaded", integrations } });
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setResult({ client, revision, value: { kind: "error" } });
          }
        });
    }
    loadWhenVisible();
    document.addEventListener("visibilitychange", loadWhenVisible);
    return () => {
      request?.abort();
      document.removeEventListener("visibilitychange", loadWhenVisible);
    };
  }, [client, revision]);

  if (!status) return <p role="status">{t("common.loading")}</p>;
  if (status.kind === "error") {
    return (
      <div className="space-y-2">
        <p role="alert">{t("integrationStatus.loadError")}</p>
        <Button variant="outline" onClick={() => setRevision((value) => value + 1)}>
          {t("attachments.retry")}
        </Button>
      </div>
    );
  }
  if (status.integrations.length === 0) return <p>{t("integrationStatus.empty")}</p>;

  return (
    <Tabs.Root defaultValue={status.integrations[0].id} className="space-y-4">
      <Tabs.List
        aria-label={t("integrationStatus.title")}
        className="flex flex-wrap gap-1 rounded-lg bg-muted p-1"
      >
        {status.integrations.map(({ id, name }) => (
          <Tabs.Tab key={id} value={id} className={panelTabClassName}>
            {name}
          </Tabs.Tab>
        ))}
      </Tabs.List>
      {status.integrations.map((integration) => (
        <Tabs.Panel key={integration.id} value={integration.id}>
          <SettingsSection
            title={integration.name}
            description={
              integration.id === "slack" ? t("integrationStatus.slackQueueDescription") : undefined
            }
          >
            <dl className="space-y-2 text-sm">
              <div className="flex flex-wrap justify-between gap-2">
                <dt>{t("integrationStatus.service")}</dt>
                <dd>
                  {t(
                    integration.enabled
                      ? "integrationStatus.enabled"
                      : "integrationStatus.disabled",
                  )}
                </dd>
              </div>
              <div className="flex flex-wrap justify-between gap-2">
                <dt>
                  {t(
                    integration.id === "slack"
                      ? "integrationStatus.oauth"
                      : "integrationStatus.configuration",
                  )}
                </dt>
                <dd>
                  {t(
                    integration.configured
                      ? "integrationStatus.configured"
                      : "integrationStatus.unconfigured",
                  )}
                </dd>
              </div>
              <div className="flex flex-wrap justify-between gap-2">
                <dt>{t("integrationStatus.worker")}</dt>
                <dd>{t(`integrationStatus.${integration.worker_mode}`)}</dd>
              </div>
              <div className="flex flex-wrap justify-between gap-2">
                <dt>{t("integrationStatus.queueDue")}</dt>
                <dd>
                  {integration.queue == null
                    ? t("integrationStatus.queueUnavailable")
                    : integration.queue.capped
                      ? t("integrationStatus.queueMore", { limit: integration.queue.due })
                      : integration.queue.due}
                </dd>
              </div>
            </dl>
          </SettingsSection>
        </Tabs.Panel>
      ))}
    </Tabs.Root>
  );
}
