import { useTranslation } from "react-i18next";
import { cn } from "cn";
import { Button } from "../../ui/button";

export function EncryptionCheckAlert({
  onRetry,
  compact = false,
}: {
  onRetry: () => void;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div
      role="alert"
      className={cn(
        "flex flex-wrap items-center justify-between gap-2 text-xs",
        compact
          ? "text-destructive"
          : "border-b border-border bg-muted/40 px-4 py-2 text-muted-foreground",
      )}
    >
      <span>{t("e2ee.errors.loadFailed")}</span>
      <Button type="button" variant="secondary" size="sm" onClick={onRetry}>
        {t("offline.retry")}
      </Button>
    </div>
  );
}
