import { useTranslation } from "react-i18next";
import { BookOpenCheckIcon } from "lucide-react";

import { useUnread } from "../../hooks/useUnread";
import { RailLink } from "../layout/RailNavigation";

/** 左レールのキャッチアップ入口。未読のある会話数をバッジに出す。 */
export function CatchUpButton() {
  const { unreadConversationCount } = useUnread();
  return <CatchUpRailLink unreadCount={unreadConversationCount} />;
}

export function CatchUpRailLink({ unreadCount }: { unreadCount?: number }) {
  const { t } = useTranslation();
  const title = t("catchUp.title");
  return (
    <RailLink
      to="/catch-up"
      icon={BookOpenCheckIcon}
      label={
        unreadCount !== undefined && unreadCount > 0
          ? t("catchUp.navUnread", { count: unreadCount })
          : title
      }
      title={title}
      disabled={unreadCount === undefined}
      unreadCount={unreadCount}
    />
  );
}
