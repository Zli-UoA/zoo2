import { Switch } from "../ui/switch";
import { FlaskConicalIcon } from "lucide-react";
import { useTranslation } from "react-i18next";

import { LAB_FEATURES, type LabFeature, type LabFeatureKey, useLabFeatures } from "../../lib/labs";
import { SettingRow } from "../ui/control-panel";

/**
 * 設定の「Labs」タブ（#618）。定義にあるフラグごとに、名前・説明・スイッチを並べる。
 * `features` は Storybook で空の状態を見るためのもの。
 */
export function LabsPanel({ features = LAB_FEATURES }: { features?: readonly LabFeature[] }) {
  const { t } = useTranslation();
  const { enabled, setEnabled } = useLabFeatures();
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">{t("labs.description")}</p>
      {features.length === 0 ? (
        <p className="rounded-lg border p-4 text-sm text-muted-foreground">{t("labs.empty")}</p>
      ) : (
        <div className="divide-y rounded-lg border">
          {features.map((feature) => {
            const label = t(`labs.features.${feature.key as LabFeatureKey}.name`);
            const description = t(`labs.features.${feature.key as LabFeatureKey}.description`);
            return (
              <SettingRow
                key={feature.key}
                icon={<FlaskConicalIcon />}
                label={label}
                description={description}
              >
                <Switch
                  checked={enabled.has(feature.key)}
                  aria-label={label}
                  aria-description={description}
                  disabled={!setEnabled}
                  onCheckedChange={(checked) => setEnabled?.(feature.key as LabFeatureKey, checked)}
                />
              </SettingRow>
            );
          })}
        </div>
      )}
    </div>
  );
}
