import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useThemeTopics, type ThemeTopic } from "../../hooks/useThemeTopics";
import { ApiError } from "../../lib/api/client";
import { channelNameLength, validateChannelName } from "../chat/channelName";
import { Button } from "../ui/button";
import { SettingsSection } from "../ui/control-panel";
import { Input } from "../ui/input";

type Draft = ThemeTopic & { key: string };
const MAX_TOPICS = 100;

export function ThemeTopicsSettings() {
  const { t } = useTranslation();
  const registry = useThemeTopics();
  const [draft, setDraft] = useState<Draft[] | null>(null);
  const [status, setStatus] = useState<"idle" | "saving" | "saved" | "invalid" | "failed">("idle");
  const nextKey = useRef(0);
  if (!registry) return null;

  const rows =
    draft ?? registry.topics?.map((topic) => ({ ...topic, key: `prefix:${topic.prefix}` }));
  const edit = (next: Draft[]) => {
    setStatus("idle");
    setDraft(next);
  };

  return (
    <SettingsSection title={t("themeTopics.title")} description={t("themeTopics.description")}>
      {rows ? (
        <form
          className="space-y-3"
          onSubmit={async (event) => {
            event.preventDefault();
            if (!draft || status === "saving") return;
            const topics = rows.map(({ prefix, name }) => ({
              prefix: prefix.trim(),
              name: name.trim(),
            }));
            const unique = new Set(topics.map((topic) => topic.prefix));
            if (
              unique.size !== topics.length ||
              topics.some(
                ({ prefix, name }) =>
                  !prefix ||
                  validateChannelName(`${prefix}-x`) ||
                  !name ||
                  channelNameLength(name) > 80 ||
                  /\p{Cc}/u.test(name),
              )
            ) {
              setStatus("invalid");
              return;
            }
            setStatus("saving");
            try {
              await registry.save(topics);
              setDraft(null);
              setStatus("saved");
            } catch (error) {
              setStatus(error instanceof ApiError && error.status === 400 ? "invalid" : "failed");
            }
          }}
        >
          <fieldset disabled={status === "saving"} className="space-y-3">
            {rows.map((row) => (
              <div key={row.key} className="flex flex-wrap items-end gap-2">
                <label className="grid min-w-32 flex-1 gap-1 text-sm">
                  {t("themeTopics.prefix")}
                  <Input
                    value={row.prefix}
                    required
                    onChange={(event) =>
                      edit(
                        rows.map((item) =>
                          item === row ? { ...row, prefix: event.target.value } : item,
                        ),
                      )
                    }
                  />
                </label>
                <label className="grid min-w-32 flex-1 gap-1 text-sm">
                  {t("themeTopics.displayName")}
                  <Input
                    value={row.name}
                    required
                    onChange={(event) =>
                      edit(
                        rows.map((item) =>
                          item === row ? { ...row, name: event.target.value } : item,
                        ),
                      )
                    }
                  />
                </label>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => edit(rows.filter((item) => item !== row))}
                >
                  {t("themeTopics.remove")}
                </Button>
              </div>
            ))}
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="outline"
                disabled={rows.length >= MAX_TOPICS}
                onClick={() =>
                  edit([...rows, { key: `new:${nextKey.current++}`, prefix: "", name: "" }])
                }
              >
                {t("themeTopics.add")}
              </Button>
              <Button type="submit" disabled={!draft}>
                {t(status === "saving" ? "notes.saving" : "common.save")}
              </Button>
            </div>
          </fieldset>
          {status === "invalid" ? <p role="alert">{t("themeTopics.invalid")}</p> : null}
          {status === "failed" ? <p role="alert">{t("common.writeError")}</p> : null}
          {status === "saved" ? <p role="status">{t("themeTopics.saved")}</p> : null}
        </form>
      ) : registry.loadFailed ? (
        <div className="space-y-2">
          <p role="alert">{t("common.errors.network")}</p>
          <Button onClick={registry.reload}>{t("attachments.retry")}</Button>
        </div>
      ) : (
        <p role="status">{t("common.loading")}</p>
      )}
    </SettingsSection>
  );
}
