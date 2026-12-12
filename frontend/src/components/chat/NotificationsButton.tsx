import { useTranslation } from "react-i18next";
import { BellIcon } from "lucide-react";

import { useUnifiedNotifications } from "../../hooks/useUnifiedNotifications";
import { RailLink } from "../layout/RailNavigation";

/** 左レールの通知タブ。未読件数を表示し、通知画面に切り替える。 */
export function NotificationsButton() {
  const { unreadCount } = useUnifiedNotifications();
  return <NotificationsRailLink unreadCount={unreadCount} />;
}

export function NotificationsRailLink({ unreadCount }: { unreadCount?: number }) {
  const { t } = useTranslation();
  const title = t("notifications.title");
  return (
    <RailLink
      to="/notifications"
      icon={BellIcon}
      label={unreadCount === undefined ? title : t("notifications.unread", { count: unreadCount })}
      title={title}
      disabled={unreadCount === undefined}
      unreadCount={unreadCount}
    />
  );
}
