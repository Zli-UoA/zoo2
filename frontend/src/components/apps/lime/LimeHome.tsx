import { SmartphoneIcon } from "lucide-react";
import qrcode from "qrcode-generator";
import { useTranslation } from "react-i18next";
import { buttonVariants } from "../../ui/button";

export function LimeHome({
  appId,
  previewVersion,
  page,
}: {
  appId: string;
  previewVersion?: string;
  page?: string;
}) {
  const { t } = useTranslation();
  const url = new URL(`/lime/${encodeURIComponent(appId)}`, window.location.origin);
  if (previewVersion) url.searchParams.set("preview", previewVersion);
  if (page) url.searchParams.set("page", page);
  const launch = `zoo2-lime://open?url=${encodeURIComponent(url.href)}`;
  const qr = qrcode(0, "M");
  qr.addData(url.href);
  qr.make();

  return (
    <section className="space-y-4">
      <a href={launch} className={buttonVariants({ size: "lg" })}>
        <SmartphoneIcon />
        {t("lime.openMobile")}
      </a>
      <img
        src={qr.createDataURL(4, 16)}
        alt={t("lime.launchQr")}
        width={(qr.getModuleCount() + 8) * 4}
        height={(qr.getModuleCount() + 8) * 4}
      />
    </section>
  );
}
