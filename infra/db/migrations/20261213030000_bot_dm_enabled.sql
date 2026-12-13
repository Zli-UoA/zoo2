-- 利用者から DM を始められる Bot か（users.bot_dm_enabled）。新規 DM の宛先候補に、承認済みで dm_enabled の Bot を
-- 出すために、users の Shape で配る（bot_mentionable と同じく、apps の更新でトリガー sync_app_profile が入れる）。
-- 条件は POST /api/dms の bot_can_chat と同じ（承認済み・dm_enabled・通知専用でない）。暗号化 DM の候補には、
-- クライアントがこの値によらず Bot を出さない。
-- 後方互換: 既定値付きの列の追加（メタデータだけの変更）と関数の置き換えだけ。旧 backend はこの列を読まず、
-- apps を更新すれば新しい関数が列を保つ。users は書き込みが多いので、ロック待ちが長引かないよう lock_timeout を付ける。
SET lock_timeout = '10s';
ALTER TABLE users ADD COLUMN bot_dm_enabled boolean NOT NULL DEFAULT false;
CREATE OR REPLACE FUNCTION sync_app_profile() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 UPDATE users SET display_name=NEW.name,avatar_url=NEW.icon_url,
 bot_mentionable=(NEW.status='installed' AND NOT COALESCE((NEW.manifest::jsonb->>'notification_only')::boolean,false) AND COALESCE(NEW.manifest::jsonb->'scopes','[]'::jsonb) ? 'messages:read'),
 bot_dm_enabled=(NEW.status='installed' AND NOT COALESCE((NEW.manifest::jsonb->>'notification_only')::boolean,false) AND COALESCE((NEW.manifest::jsonb->>'dm_enabled')::boolean,false)),
 updated_at=CURRENT_TIMESTAMP WHERE id=NEW.bot_user_id;
 RETURN NULL;
END $$;
-- 既存の承認済み App の Bot を埋める。apps の行数（App の数）だけ主キーで引く。
-- users の更新はトリガー app_user_events が bot.changed として App に配る（updated_at 以外の列の変化を見る）。この列は
-- 配るデータに含まれず、App から見て何も変わらないので、このトランザクションでは配らない（users の排他ロック中に、Bot ごとに
-- 購読先を調べる app_emit を動かさない）。SET LOCAL なのでトランザクションの終わりで戻る。
SET LOCAL zoo.suppress_app_events = 'on';
UPDATE users u SET bot_dm_enabled=true,updated_at=CURRENT_TIMESTAMP FROM apps a
 WHERE a.bot_user_id=u.id AND a.status='installed'
  AND NOT COALESCE((a.manifest::jsonb->>'notification_only')::boolean,false)
  AND COALESCE((a.manifest::jsonb->>'dm_enabled')::boolean,false);
