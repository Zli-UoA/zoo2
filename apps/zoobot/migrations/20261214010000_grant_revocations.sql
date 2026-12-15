-- 取り消せなかった投稿許可（POST /api/apps/v1/post-grants の許可）。Zoo の許可はインストールごとに 1,000 件までで、
-- 期限は 400 日なので、取り消しが一時的な失敗（通信・5xx・App の再承認待ちの 403）で終わった許可を放っておくと、
-- 枠を使い切って新しいチャンネル宛てを作れなくなる。ここに残し、保守（10 分ごと）が取り消し直す（成功・404 で消す）。
-- 行はどれも zoobot の DB では使われなくなった許可（差し替え・削除・退会・上限で断った作成・保持期間切れ）。
-- 後方互換: 表の追加だけ（前の版は読まない）。
CREATE TABLE reminder_grant_revocations (
    grant_id text PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT now()
);
-- 取り出し（ORDER BY created_at LIMIT n）と、許可の期限（400 日）を過ぎた行の削除。
CREATE INDEX reminder_grant_revocations_created ON reminder_grant_revocations (created_at);
