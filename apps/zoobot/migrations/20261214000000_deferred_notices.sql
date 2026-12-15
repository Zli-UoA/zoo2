-- App の再承認待ち（403 APP_PENDING_APPROVAL）で続けられなかった操作の知らせ（docs/reminders.md の「App の再承認待ち」）。
-- 再承認は未 ACK の配信を期限切れにする（Zoo は再送しない）ので、zoobot はそのイベントを ACK し、操作した人への
-- 知らせを失敗の通知と同じ表に残して、承認の後に Bot DM へ送る。この知らせはリマインダーに結び付かないので
-- reminder_id を NULL にできるようにする。
-- 後方互換: NOT NULL を外すだけ。前の版は常に reminder_id を入れ、取り出し（claim_notices）は reminder_id を読まない。
ALTER TABLE reminder_notices ALTER COLUMN reminder_id DROP NOT NULL;
-- 退会した人の知らせの削除（creator_id = $1 AND reminder_id IS NULL）。リマインダーの知らせは CASCADE で消える。
CREATE INDEX reminder_notices_deferred ON reminder_notices (creator_id) WHERE reminder_id IS NULL;
