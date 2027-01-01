import { createContext, useContext } from "react";

/** おみくじのダイアログが開いているか。背後の画面の自動既読などを止めるために使う。 */
export const OmikujiOpenContext = createContext(false);

export function useOmikujiOpen(): boolean {
  return useContext(OmikujiOpenContext);
}
