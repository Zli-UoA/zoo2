import { CopyIcon, SmartphoneIcon } from "lucide-react";
import qrcode from "qrcode-generator";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { isDesktopSession } from "../../../lib/desktop";
import { useCollections } from "../../../lib/electric/collections-context";
import { Button, buttonVariants } from "../../ui/button";
import { Input } from "../../ui/input";
import { zapLaunchLinks } from "./zapLaunchLinks";

function launchQr(url: string) {
  try {
    const qr = qrcode(0, "M");
    qr.addData(url);
    qr.make();
    return { src: qr.createDataURL(4, 16), size: (qr.getModuleCount() + 8) * 4 };
  } catch {
    return undefined;
  }
}

export function ZapHome({
  appId,
  previewVersion,
  page,
  desktop = isDesktopSession(),
}: {
  appId: string;
  previewVersion?: string;
  page?: string;
  desktop?: boolean;
}) {
  const { t } = useTranslation();
  const { config } = useCollections();
  const { launch, publicUrl } = zapLaunchLinks(
    window.location.origin,
    config.apiBaseUrl,
    appId,
    previewVersion,
    page,
  );
  const qr = launchQr(publicUrl);

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(publicUrl);
      toast.success(t("zap.linkCopied"));
    } catch {
      toast.error(t("zap.copyError"));
    }
  }

  return (
    <section className="space-y-4">
      {desktop ? (
        <div className="flex flex-wrap gap-2">
          <Input
            aria-label={t("zap.launchLink")}
            readOnly
            value={publicUrl}
            onFocus={(event) => event.currentTarget.select()}
            className="min-w-32 flex-1"
          />
          <Button type="button" onClick={copyLink}>
            <CopyIcon />
            {t("zap.copyLink")}
          </Button>
        </div>
      ) : (
        <a href={launch} className={buttonVariants({ size: "lg" })}>
          <SmartphoneIcon />
          {t("zap.openMobile")}
        </a>
      )}
      {qr ? (
        <img src={qr.src} alt={t("zap.launchQr")} width={qr.size} height={qr.size} />
      ) : (
        <p className="text-sm text-muted-foreground">{t("zap.launchQrUnavailable")}</p>
      )}
    </section>
  );
}
