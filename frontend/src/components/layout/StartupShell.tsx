import { useLayoutEffect } from "react";

import { markStartup } from "../../lib/pwa/startup-marks";
import { ShellSkeleton } from "./ShellSkeleton";

/** 認証後、アカウントデータの準備中はナビゲーションを先に使えるようにする。 */
export function StartupShell() {
  useLayoutEffect(() => {
    markStartup("shell");
  }, []);

  return <ShellSkeleton startup />;
}
