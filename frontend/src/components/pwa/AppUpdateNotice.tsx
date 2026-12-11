import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUpCircleIcon } from "lucide-react";

import { isDesktopSession } from "../../lib/desktop";
import { isShellOutdated } from "../../lib/pwa/shell-update";
import { setAppUpdateAvailable, useAppUpdateAvailable } from "../../lib/pwa/update-available";
import { Button } from "../ui/button";

/** 新しい版を確かめる間隔。 */
export const UPDATE_CHECK_INTERVAL_MS = 15 * 60 * 1000;
/** ウィンドウを前に出したときに確かめる、最短の間隔。 */
export const UPDATE_CHECK_MIN_GAP_MS = 60 * 1000;
/**
 * 開いてから最初に確かめるまでの時間。再読み込みしても、ブラウザーによっては Service Worker が
 * 保存済みの画面を返し、裏で新しい画面を保存する。そのときも、すぐに知らせられるように。
 */
export const UPDATE_CHECK_FIRST_DELAY_MS = 10 * 1000;

/**
 * 新しい版があるときだけ、レールの「ツアー」の上に出すアイコン。押すと読み込み直す。
 * 読み込み直すかは利用者が決める (入力の途中や通話中に画面を変えない)。トーストは出さない。
 */
export function AppUpdateButton({
  reload = () => window.location.reload(),
}: {
  reload?: () => void;
}) {
  const { t } = useTranslation();
  const available = useAppUpdateAvailable();
  if (!available) return null;
  const label = `${t("appUpdate.title")} - ${t("appUpdate.reload")}`;
  return (
    <Button
      variant="ghost"
      size="icon"
      className="size-10"
      onClick={reload}
      aria-label={label}
      title={`${label}\n${t("appUpdate.description")}`}
    >
      <ArrowUpCircleIcon aria-hidden="true" className="size-5 text-brand-muted-foreground" />
    </Button>
  );
}

/** デスクトップ版の F5 と Ctrl+R (⌘R) で読み込み直す。WebView には、ブラウザーのような再読み込みのキーがない。 */
export function isReloadShortcut(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey">,
): boolean {
  if (event.key === "F5") return true;
  return (event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "r";
}

/**
 * デプロイされた画面が新しくなったら、共有の状態に記録する (表示は `AppUpdateButton`)。開いたままのタブやデスクトップ版は、起動したときの
 * 確認 (`reloadIfShellUpdated`) のあと、新しい版に気づく手段がないため。
 * 開いた少し後、一定の間隔、ウィンドウを前に出したときに確かめる。
 */
export function AppUpdateNotice() {
  useEffect(() => {
    let stopped = false;
    let found = false;
    let checking = false;
    // 開いてから最初の確認までは `UPDATE_CHECK_FIRST_DELAY_MS`。その時点でオフラインや裏に回っていて
    // 確かめられなくても、オンラインや表示に戻ったときにすぐ確かめられるように、起点をずらしておく。
    let lastCheck = Date.now() - UPDATE_CHECK_MIN_GAP_MS + UPDATE_CHECK_FIRST_DELAY_MS;

    const check = async () => {
      if (stopped || found || checking || !navigator.onLine) return;
      checking = true;
      lastCheck = Date.now();
      try {
        if ((await isShellOutdated()) && !stopped && !found) {
          found = true;
          setAppUpdateAvailable(true);
        }
      } finally {
        checking = false;
      }
    };
    const checkIfDue = () => {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - lastCheck >= UPDATE_CHECK_MIN_GAP_MS) void check();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isDesktopSession() || !isReloadShortcut(event)) return;
      event.preventDefault();
      window.location.reload();
    };

    // 裏に回ったタブでは取得しない。表示に戻ったときに `visibilitychange` で確かめる。
    const checkIfVisible = () => {
      if (document.visibilityState === "visible") void check();
    };
    const first = setTimeout(checkIfVisible, UPDATE_CHECK_FIRST_DELAY_MS);
    // 直前にウィンドウを前に出して確かめていれば、最短の間隔を空ける。
    const timer = setInterval(checkIfDue, UPDATE_CHECK_INTERVAL_MS);
    document.addEventListener("visibilitychange", checkIfDue);
    window.addEventListener("focus", checkIfDue);
    window.addEventListener("online", checkIfDue);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      stopped = true;
      clearTimeout(first);
      clearInterval(timer);
      document.removeEventListener("visibilitychange", checkIfDue);
      window.removeEventListener("focus", checkIfDue);
      window.removeEventListener("online", checkIfDue);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  return null;
}
