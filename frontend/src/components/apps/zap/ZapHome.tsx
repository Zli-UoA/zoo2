import { SmartphoneIcon } from "lucide-react";
import qrcode from "qrcode-generator";
import { useTranslation } from "react-i18next";
import { useCollections } from "../../../lib/electric/collections-context";
import { buttonVariants } from "../../ui/button";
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
}: {
  appId: string;
  previewVersion?: string;
  page?: string;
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

  return (
    <section className="space-y-4">
      <a href={launch} className={buttonVariants({ size: "lg" })}>
        <SmartphoneIcon />
        {t("zap.openMobile")}
      </a>
      {qr ? (
        <img src={qr.src} alt={t("zap.launchQr")} width={qr.size} height={qr.size} />
      ) : (
        <p className="text-sm text-muted-foreground">{t("zap.launchQrUnavailable")}</p>
      )}
    </section>
  );
}
