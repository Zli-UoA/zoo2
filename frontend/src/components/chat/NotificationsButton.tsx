import { useUnifiedNotifications } from "../../hooks/useUnifiedNotifications";
import { NotificationsRailLink } from "../layout/RailNavigation";

/** 左レールの通知タブ。未読件数を表示し、通知画面に切り替える。 */
export function NotificationsButton() {
  const { unreadCount } = useUnifiedNotifications();
  return <NotificationsRailLink unreadCount={unreadCount} />;
}
