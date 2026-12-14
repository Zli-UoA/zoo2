import { Switch } from "@base-ui/react/switch";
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
            return (
              <SettingRow
                key={feature.key}
                icon={<FlaskConicalIcon />}
                label={label}
                description={t(`labs.features.${feature.key as LabFeatureKey}.description`)}
              >
                <Switch.Root
                  checked={enabled.has(feature.key)}
                  aria-label={label}
                  disabled={!setEnabled}
                  onCheckedChange={(checked) => setEnabled?.(feature.key as LabFeatureKey, checked)}
                  className="relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full bg-input outline-none transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 data-[checked]:bg-primary data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50"
                >
                  <Switch.Thumb className="block size-5 translate-x-0.5 rounded-full bg-background shadow transition-transform data-[checked]:translate-x-[22px]" />
                </Switch.Root>
              </SettingRow>
            );
          })}
        </div>
      )}
    </div>
  );
}
