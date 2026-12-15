-- 1 つのリマインダーの未投稿の発火（state = 'pending'）を引く索引。完了・あきらめた発火・ブロックで、リマインダーの
-- 未投稿の発火を取り消す文が、発火の履歴（主キー (reminder_id, fire_at) の範囲。終わった記録は 30 日残り、スヌーズで
-- 増える）を読まず、そのリマインダーの未投稿の発火だけを読むようにする。
-- 条件は `(state = 'pending') IS TRUE`（state は NOT NULL なので意味は state = 'pending' と同じ）にし、文も同じ形で
-- 書く。`state = 'pending'` と書くと、条件の同じ reminder_fires_pending（next_attempt_at）も使えてしまい、履歴の長い
-- リマインダーでは推定が大きくなって、pending の滞留の全部を読む計画を選ぶため（EXPLAIN で確かめた）。
-- 後方互換: 索引の追加だけ。zoobot は起動時に 1 台（Recreate）でマイグレーションを適用するので、作成中に書き込む
-- ほかのプロセスはない。
CREATE INDEX reminder_fires_pending_reminder ON reminder_fires (reminder_id) WHERE (state = 'pending') IS TRUE;
