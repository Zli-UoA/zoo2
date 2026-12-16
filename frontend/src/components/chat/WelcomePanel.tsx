import { PanelLeftOpenIcon } from "lucide-react";
import { useContext } from "react";
import { useTranslation } from "react-i18next";

import { PaneHeader } from "../layout/PaneHeader";
import { sidebarShortcutLabel } from "../layout/paneResize";
import { ShellContext } from "../layout/shell-context";
import { Button } from "../ui/button";

/** チャンネル未選択のときのメイン面。 */
export function WelcomePanel() {
  const { t } = useTranslation();
  const shell = useContext(ShellContext);
  const showExpandSidebar = Boolean(shell?.sidebarCollapsed && shell.toggleSidebar);

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      {showExpandSidebar ? (
        <PaneHeader className="hidden md:flex">
          <Button
            variant="ghost"
            size="sm"
            aria-expanded={false}
            aria-controls={shell?.sidebarId}
            title={t("layout.expandSidebarShortcut", { shortcut: sidebarShortcutLabel() })}
            onClick={shell?.toggleSidebar}
          >
            <PanelLeftOpenIcon />
            {t("layout.expandSidebar")}
          </Button>
        </PaneHeader>
      ) : null}
      <div className="flex flex-1 items-center justify-center p-6">
        <div className="flex max-w-md flex-col items-center gap-3 text-center">
          <img src="/icons/zoo.svg" alt="" width={48} height={48} className="size-12 rounded-2xl" />
          <h1 className="font-heading text-xl font-semibold tracking-tight">
            {t("welcome.title")}
          </h1>
          <p className="text-sm text-muted-foreground">{t("welcome.description")}</p>
        </div>
      </div>
    </div>
  );
}
