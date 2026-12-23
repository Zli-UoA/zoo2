import { actionRow, button, textDisplay, type Component } from "../../sdk/src/components.ts";
import type { AppEvent } from "../../sdk/src/index.ts";

const entry = "checklist";

function screenFor(event: AppEvent) {
  if (event.type === "home.opened") return entry;
  if (event.type !== "action.invoked" || typeof event.data.surface_id !== "string") return;
  switch (event.data.custom_id) {
    case "open_guide":
      return "guide";
    case "return_to_checklist":
      return entry;
    case "complete_check":
      return "complete";
  }
}

const screens = {
  checklist: [
    textDisplay("作業前チェック"),
    textDisplay("作業に使う資料と作業先を確認してください。"),
    actionRow([
      button("確認済みにする", "complete_check", { style: 1 }),
      button("確認手順を見る", "open_guide"),
    ]),
  ],
  guide: [
    textDisplay("確認手順"),
    textDisplay("1. 作業に使う資料が最新版か確かめる。\n2. 作業先の環境名とアカウントを確かめる。"),
    actionRow([button("チェックに戻る", "return_to_checklist")]),
  ],
  complete: [textDisplay("作業前チェック"), textDisplay("作業前の確認が完了しました。")],
} satisfies Record<string, Component[]>;

export function checklistHome(event: AppEvent) {
  if (!event.actor_id || event.channel_id != null) return;
  const screen = screenFor(event);
  if (!screen) return;
  return {
    kind: "home" as const,
    user_id: event.actor_id,
    components: screens[screen],
  };
}
