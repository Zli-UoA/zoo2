import { useUnread } from "../../hooks/useUnread";
import { CatchUpRailLink } from "../layout/RailNavigation";

/** 左レールのキャッチアップ入口。未読のある会話数をバッジに出す。 */
export function CatchUpButton() {
  const { unreadConversationCount } = useUnread();
  return <CatchUpRailLink unreadCount={unreadConversationCount} />;
}
