-- 投稿許可の取り消しと、同じ許可の採用（作成で reminder_grants に入れる）を順序付ける。
--
-- 取り消しを始める前に、許可ごとの advisory lock の下で「どの作成者×チャンネルにも採用されていない」ことを
-- 確かめ、行に started_at を書いてから Zoo に DELETE を送る。作成は、同じ lock の下でこの表を見て、
-- 取り消しを始めた（started_at）・取り消した（revoked_at）許可は採用しない。まだ始めていない行（started_at が
-- NULL。作れなかった作成の許可の片付けで入る）は、採用するときに消す（取り消しを取りやめる）。
-- 取り消した行は、採用を断るための印として 1 日残す（同じ許可を取り直せるのはイベントの最初の配信から 15 分）。
--
-- 後方互換: NULL 許容の列と索引の追加だけ。前の版は列を読まず、取り消せた行を消す（印が残らないだけ）。
ALTER TABLE reminder_grant_revocations
    ADD COLUMN started_at timestamptz,
    ADD COLUMN revoked_at timestamptz;
-- 取り消し直す行の取り出し（取り消し済みを除いて ORDER BY created_at LIMIT n）。
CREATE INDEX reminder_grant_revocations_pending ON reminder_grant_revocations (created_at)
    WHERE revoked_at IS NULL;
-- 1 日を過ぎた取り消し済みの行の削除。
CREATE INDEX reminder_grant_revocations_revoked ON reminder_grant_revocations (revoked_at)
    WHERE revoked_at IS NOT NULL;
-- 取り消す前の「採用されていないか」の確認（grant_id の 1 行）。
CREATE INDEX reminder_grants_grant ON reminder_grants (grant_id);
