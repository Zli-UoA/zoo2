import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useDesktopSave } from "../../../hooks/useDesktopSave";
import { AttachmentDownloadError } from "../../../lib/api/attachments";
import { DownloadProgressButton } from "../../desktop/DownloadProgressButton";
import { Button } from "../../ui/button";

/**
 * アプリのファイルの保存。デスクトップ版では、ほかの添付と同じ保存の経路（保存先の選択・進捗・通知）を使い、
 * Web と古いアプリでは今までどおり別タブで開く。
 */
export function AppFileLink({
  file,
  resolveUrl,
  open,
}: {
  file: { id: string; name: string; size?: number | null };
  resolveUrl: (id: string) => Promise<string>;
  open: (id: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  // 配信元が CORS で GET を許可していないと、アプリ内の保存は本文を取得できない。その後は、
  // 今までどおり署名付き URL を別タブで開く操作に切り替える。
  const [useLink, setUseLink] = useState(false);
  const {
    state,
    pending,
    download: save,
    cancel,
  } = useDesktopSave({
    id: `app-file:${file.id}`,
    fileName: file.name,
    source: { kind: "url", resolveUrl: () => resolveUrl(file.id), size: file.size },
    fallback: () => open(file.id),
    describeError: (error) =>
      error instanceof AttachmentDownloadError && error.reason === "network"
        ? { message: t("attachments.previewSaveUnsupported") }
        : undefined,
    onFailure: (error) => {
      if (error instanceof AttachmentDownloadError && error.reason === "network") setUseLink(true);
    },
  });
  const busy = pending || state !== undefined;
  return (
    <span className="inline-flex items-center gap-1">
      <Button
        type="button"
        variant="link"
        className="h-auto justify-start"
        disabled={busy && !useLink}
        onClick={() => (useLink ? void open(file.id) : void save())}
      >
        {file.name}
      </Button>
      {busy && !useLink ? (
        <DownloadProgressButton
          state={state}
          pending={pending}
          downloadLabel={t("attachments.download", { name: file.name })}
          downloadShortLabel={t("attachments.downloadShort")}
          cancelLabel={t("attachments.cancelDownload", { name: file.name })}
          cancelShortLabel={t("attachments.cancelDownloadShort")}
          finishingLabel={t("attachments.saving")}
          progressLabel={t("attachments.downloading")}
          onDownload={() => {}}
          onCancel={cancel}
        />
      ) : null}
    </span>
  );
}
