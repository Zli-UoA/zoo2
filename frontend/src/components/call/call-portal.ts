import { createContext, useContext } from "react";

/**
 * 通話の画面のポップオーバー・選択肢・ツールチップを出す先。別のウィンドウに通話の画面を
 * 出している間は、そのウィンドウの `body`。既定（null）はメインのウィンドウの `body`。
 * 入れ子のポップオーバー（機器の選択肢など）は、親のポップオーバーの出し先を引き継ぐ。
 */
export const CallPortalContainerContext = createContext<HTMLElement | null>(null);

export function useCallPortalContainer(): HTMLElement | undefined {
  return useContext(CallPortalContainerContext) ?? undefined;
}
