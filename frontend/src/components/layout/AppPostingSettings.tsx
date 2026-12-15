import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { createConfiguredApiClient } from "../../lib/api/client";
import { useCollections } from "../../lib/electric/collections-context";
import { Button } from "../ui/button";
import { SettingsSection } from "../ui/control-panel";
import { Switch } from "../ui/switch";

type Settings = { unjoined_posts_enabled: boolean };

/**
 * 管理者向け: Bot が参加していないチャンネルへの App の投稿（scope `messages:write.unjoined`）を、
 * すべての App についてまとめて止める・再開する（docs/apps.md の「参加していないチャンネルへの投稿」）。
 * 判定はサーバーが投稿のたびに行う。ここは設定を読み書きするだけ。
 */
export function AppPostingSettings() {
  const { t } = useTranslation();
  const { config } = useCollections();
  const client = useMemo(() => createConfiguredApiClient(config), [config]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [revision, setRevision] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setLoadFailed(false);
    setSettings(null);
    void client
      .get<Settings>("/api/workspace/app-settings", { signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted) setSettings(value);
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoadFailed(true);
      });
    return () => controller.abort();
  }, [client, revision]);
  const update = async (enabled: boolean) => {
    if (pending) return;
    setPending(true);
    setSaveFailed(false);
    setSaved(false);
    try {
      setSettings(
        await client.request<Settings>("/api/workspace/app-settings", {
          method: "PATCH",
          body: { unjoined_posts_enabled: enabled },
        }),
      );
      setSaved(true);
    } catch {
      setSaveFailed(true);
    } finally {
      setPending(false);
    }
  };
  return (
    <SettingsSection
      title={t("appPostingSettings.title")}
      description={t("appPostingSettings.description")}
    >
      {loadFailed || saveFailed ? <p role="alert">{t("common.writeError")}</p> : null}
      {!settings ? (
        loadFailed ? (
          <Button onClick={() => setRevision((value) => value + 1)}>
            {t("attachments.retry")}
          </Button>
        ) : (
          <p role="status">{t("common.loading")}</p>
        )
      ) : (
        <div className="flex items-center justify-between gap-4">
          <span className="text-sm">{t("appPostingSettings.toggle")}</span>
          <Switch
            checked={settings.unjoined_posts_enabled}
            disabled={pending}
            aria-label={t("appPostingSettings.toggle")}
            onCheckedChange={(enabled) => void update(enabled)}
          />
        </div>
      )}
      {saved ? <p role="status">{t("appPostingSettings.saved")}</p> : null}
    </SettingsSection>
  );
}
