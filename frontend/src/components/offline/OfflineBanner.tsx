import { useTranslation } from "react-i18next";
import { CloudOffIcon, LoaderCircleIcon } from "lucide-react";

import { useOfflineStatus } from "../../lib/offline/offline-context";
import { Button } from "../ui/button";

/**
 * オフライン、同期中、保存失敗の通知を、レイアウトをずらさず上部に表示する。
 */
export function OfflineBanner({ syncing = false }: { syncing?: boolean }) {
  const { t } = useTranslation();
  const {
    isOnline,
    persistenceStatus,
    persistenceError,
    retryPersistence,
    sessionSync,
    retrySession,
  } = useOfflineStatus();

  const offline = !isOnline;
  const sessionError = sessionSync === "error";
  const savingError = persistenceStatus === "error";
  const isSyncing =
    !offline && !sessionError && !savingError && (sessionSync === "checking" || syncing);
  if (!offline && !sessionError && !savingError && !isSyncing) return null;

  const title = offline
    ? t("offline.bannerTitle")
    : sessionError
      ? t("offline.syncError")
      : savingError
        ? t("offline.persistenceErrorTitle")
        : t("offline.syncing");
  const description = offline
    ? t("offline.bannerDescription")
    : sessionError
      ? t("offline.cached")
      : savingError
        ? (persistenceError ?? t("offline.persistenceErrorDescription"))
        : null;
  const retry = offline
    ? () => window.location.reload()
    : sessionError
      ? retrySession
      : retryPersistence;

  return (
    <div
      role="status"
      className="pointer-events-none fixed inset-x-0 top-2 z-50 flex justify-center px-3"
    >
      <div className="flex max-w-xl items-start gap-2 rounded-lg border bg-popover px-3 py-2 text-popover-foreground shadow-md">
        {isSyncing ? (
          <LoaderCircleIcon
            className="mt-0.5 size-4 shrink-0 animate-spin motion-reduce:animate-none"
            aria-hidden="true"
          />
        ) : (
          <CloudOffIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        )}
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium">{title}</p>
          {description && (
            <p className="text-xs break-words text-muted-foreground">{description}</p>
          )}
        </div>
        {!isSyncing && (
          <Button className="pointer-events-auto" variant="outline" size="sm" onClick={retry}>
            {t("offline.retry")}
          </Button>
        )}
      </div>
    </div>
  );
}
