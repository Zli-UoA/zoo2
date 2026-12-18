-- 切り替え時だけ、信頼済みの移行担当者のセッションで読む。slack-grants.sql には含めない。
-- 入力は停止前に保存した取り込み記録と Slack 原本を突き合わせたものに限る。
-- ワーカーが書ける対応表を証明に使わない。詳細は docs/slack-core.md。
CREATE OR REPLACE FUNCTION pg_temp.restore_slack_versions(receipts jsonb)
RETURNS SETOF text
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, public, pg_temp
SET zoo.suppress_app_events = 'on'
AS $restore$
DECLARE
  r record;
  version numeric;
  restore_post boolean;
BEGIN
  IF receipts IS NULL OR jsonb_array_length(receipts) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'Expected 1 to 500 verified Slack receipts';
  END IF;
  IF EXISTS (SELECT FROM jsonb_array_elements(receipts) e GROUP BY e->>'message_id' HAVING count(*)>1) THEN
    RAISE EXCEPTION 'Duplicate message in Slack receipts';
  END IF;
  FOR r IN SELECT * FROM jsonb_to_recordset(receipts) AS x(
      team_id text, slack_channel_id text, ts text, edited_ts text, slack_user_id text,
      channel_id text, message_id text, user_id text, revision integer, payload_sha256 text)
      ORDER BY message_id
  LOOP
    -- edited_ts の空文字は原本で未編集と確認済み。欠落、推定値、逆順は採用しない。
    IF r.ts IS NULL OR r.ts !~ '^[0-9]{1,12}([.][0-9]{1,9})?$'
       OR r.edited_ts IS NULL OR (r.edited_ts<>'' AND r.edited_ts !~ '^[0-9]{1,12}([.][0-9]{1,9})?$')
       OR coalesce(r.slack_user_id,'')='' OR coalesce(r.team_id,'')='' OR coalesce(r.slack_channel_id,'')='' THEN
      CONTINUE;
    END IF;
    version := coalesce(nullif(r.edited_ts,''),r.ts)::numeric;
    IF version<r.ts::numeric OR (r.edited_ts='' AND r.revision<>0) THEN CONTINUE; END IF;

    -- 投稿だけを復元した旧手順の再実行でも、同じ証跡と現在の対応先を照合する。
    SELECT m.import_version IS NULL INTO restore_post FROM messages m
    WHERE m.id=r.message_id AND m.channel_id=r.channel_id AND m.user_id=r.user_id
      AND ((m.import_version IS NULL AND m.import_team_id IS NULL AND m.import_channel_id IS NULL)
        OR (m.import_version=version AND m.import_team_id=r.team_id AND m.import_channel_id=r.slack_channel_id))
      AND m.import_local_edited_at IS NULL AND m.deleted_at IS NULL AND m.app_origin_id IS NULL
      AND m.id=substr(encode(sha256(convert_to('slack-message:'||r.team_id||':'||r.slack_channel_id||':'||r.ts,'UTF8')),'hex'),1,32)::uuid::text
      AND m.created_at=(to_timestamp(r.ts::numeric) AT TIME ZONE 'UTC')::timestamp(3)
      AND m.updated_at IS NOT DISTINCT FROM (to_timestamp(nullif(r.edited_ts,'')::numeric) AT TIME ZONE 'UTC')::timestamp(3)
      AND m.revision=r.revision
      AND encode(sha256(convert_to(jsonb_build_array(m.content,m.components,m.card,m.forwarded_message_ids)::text,'UTF8')),'hex')=r.payload_sha256
      AND EXISTS(SELECT FROM slack_channels s JOIN channels c ON c.id=s.channel_id
        WHERE s.team_id=r.team_id AND s.slack_channel_id=r.slack_channel_id AND s.channel_id=r.channel_id
          AND NOT c.encrypted AND NOT c.is_dm AND c.deleted_at IS NULL FOR SHARE OF s,c)
      AND EXISTS(SELECT FROM users u WHERE u.id=r.user_id AND (
        (u.guest_kind='deactivated' AND u.id=substr(encode(sha256(convert_to(
          'slack-user:'||r.team_id||':'||r.slack_user_id,'UTF8')),'hex'),1,32)::uuid::text)
        OR (NOT u.is_deactivated AND EXISTS(SELECT FROM slack_user_links l
          WHERE l.user_id=u.id AND l.team_id=r.team_id AND l.slack_user_id=r.slack_user_id))))
      AND NOT EXISTS(SELECT FROM slack_message_map z WHERE z.message_id=r.message_id
        AND (z.origin<>'slack' OR (z.team_id,z.slack_channel_id,z.ts)<>(r.team_id,r.slack_channel_id,r.ts)))
      AND NOT EXISTS(SELECT FROM slack_message_map z
        WHERE z.team_id=r.team_id AND z.slack_channel_id=r.slack_channel_id AND z.ts=r.ts
          AND (z.origin<>'slack' OR z.message_id<>r.message_id))
    FOR UPDATE OF m;
    IF NOT FOUND THEN CONTINUE; END IF;
    IF restore_post THEN
      UPDATE messages SET import_version=version,import_team_id=r.team_id,import_channel_id=r.slack_channel_id
      WHERE id=r.message_id;
    END IF;

    -- 112 より前に取得した添付だけを補う。別の会話、未取得、清掃中の行には触れない。
    UPDATE slack_files f SET slack_channel_id=r.slack_channel_id
    WHERE f.team_id=r.team_id AND f.message_id=r.message_id AND f.channel_id=r.channel_id
      AND f.slack_channel_id IS NULL AND f.status='done' AND f.slack_file_id<>''
      AND f.lease_token IS NULL AND f.upload_key IS NULL AND NOT f.cleanup_started
      AND f.attachment_id=substr(encode(sha256(convert_to(
        'slack-file:'||r.team_id||':'||f.slack_file_id||':'||r.message_id,'UTF8')),'hex'),1,32)::uuid::text
      AND EXISTS(SELECT FROM attachments a WHERE a.id=f.attachment_id
        AND a.message_id IS NOT DISTINCT FROM f.message_id AND a.channel_id=f.channel_id
        AND a.storage_key='attachments/'||f.channel_id||'/'||f.attachment_id FOR SHARE OF a);
    IF restore_post OR FOUND THEN RETURN NEXT r.message_id; END IF;
  END LOOP;
END
$restore$;
