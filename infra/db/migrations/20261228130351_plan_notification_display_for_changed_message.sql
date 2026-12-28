-- 同じ投稿に通知が集中した場合も、新規投稿の表示更新で履歴全体を探索しない。
ALTER FUNCTION sync_message_notifications_display() SET plan_cache_mode = force_custom_plan;
