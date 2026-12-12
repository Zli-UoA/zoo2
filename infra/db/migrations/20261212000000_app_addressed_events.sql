-- 自分宛てのイベント（scope messages:read.addressed）とコマンドの可用性（manifest の command_availability）。
-- docs/apps.md の「参加していないチャンネルでのコマンド」。旧 backend が動いたままでも壊れないよう、
-- 列は NULL 許容で足し、関数は引数を後ろに足して既定値を付ける（旧 backend は関数を直接呼ばない）。
-- app_deliveries は配信の claim が頻繁に読むので、列の追加でロックを待ちすぎないよう lock_timeout を付ける。
SET lock_timeout = '10s';
-- 利用者の操作・投稿で起きたイベントの操作者（payload の actor_id と同じ）。参加していない Bot への
-- 自分宛ての配信（app_addressed_access）は、claim 時にこの利用者が今もチャンネルを見られるかを確かめる。
-- access_user_id と同じく、ユーザー行のロックで書き込みが詰まらないよう外部キーは付けない。
ALTER TABLE app_deliveries ADD COLUMN actor_id text;

-- 参加していない Bot に、自分宛てのイベントを渡してよいか（schema.sql の説明を参照）。
CREATE FUNCTION app_addressed_access(installation text,channel text,actor text,event_name text) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT EXISTS(SELECT 1 FROM app_installations i JOIN channels c ON c.id=channel
  WHERE i.id=installation AND i.scopes::jsonb ? 'messages:read.addressed'
  AND c.deleted_at IS NULL AND c.archive_at IS NULL AND NOT c.encrypted AND NOT c.is_dm AND NOT c.is_private
  AND (event_name='app.mentioned'
   OR event_name IN('command.invoked','shortcut.invoked','action.invoked','view.submitted','options.requested')
    AND i.manifest::jsonb->>'command_availability'='workspace'
    AND EXISTS(SELECT 1 FROM users u WHERE u.id=actor AND NOT u.is_bot AND NOT u.is_deactivated
     AND (NOT u.is_guest
      OR EXISTS(SELECT 1 FROM channel_user cu WHERE cu.channel_id=c.id AND cu.user_id=u.id)))))
$$;

-- 引数（event_name, actor）を足すので、作り直す。SQL 関数の本文は依存関係を持たないので、
-- 呼び出し元（app_delivery_allowed・app_emit）は下で作り直すまでの間も、同じトランザクションの中で閉じる。
DROP FUNCTION app_event_access(text,text,text,text,text,boolean);
CREATE FUNCTION app_event_access(installation text,scope_name text,channel text,subject text,departed text DEFAULT NULL,terminal boolean DEFAULT false,event_name text DEFAULT NULL,actor text DEFAULT NULL) RETURNS text LANGUAGE sql STABLE AS $$
 SELECT identity.user_id FROM app_installations i JOIN apps a ON a.id=i.app_id
 CROSS JOIN LATERAL (
  SELECT a.bot_user_id AS user_id,true AS bot
  UNION ALL
  SELECT t.user_id,false FROM app_credentials t JOIN users u ON u.id=t.user_id
   WHERE t.installation_id=i.id AND t.revoked_at IS NULL AND t.expires_at>now() AND NOT u.is_deactivated
   AND t.scopes::jsonb <@ i.scopes::jsonb AND (scope_name IS NULL OR t.scopes::jsonb ? scope_name)
 ) identity
 WHERE i.id=installation AND ((i.active AND a.status='installed' AND a.deleted_at IS NULL) OR terminal AND scope_name IS NULL)
 AND (scope_name IS NULL OR i.scopes::jsonb ? scope_name)
 AND (subject IS NULL OR identity.user_id=subject)
 AND (channel IS NULL OR EXISTS(SELECT 1 FROM channels c WHERE c.id=channel
  AND (c.deleted_at IS NULL OR terminal)
  AND (EXISTS(SELECT 1 FROM channel_user bot WHERE bot.channel_id=c.id AND bot.user_id=a.bot_user_id)
   OR departed=a.bot_user_id
   OR scope_name='channels:read' AND NOT c.is_private AND NOT c.is_dm AND subject IS NULL)
  AND (identity.user_id=departed OR scope_name='channels:read' AND NOT c.is_private AND NOT c.is_dm AND NOT EXISTS(SELECT 1 FROM users WHERE id=identity.user_id AND is_guest) OR EXISTS(SELECT 1 FROM channel_user cu WHERE cu.channel_id=c.id AND cu.user_id=identity.user_id)))
  OR identity.bot AND subject IS NULL AND NOT terminal
   AND event_name IN('app.mentioned','command.invoked','shortcut.invoked','action.invoked','view.submitted','options.requested')
   AND app_addressed_access(i.id,channel,actor,event_name))
 ORDER BY identity.bot DESC LIMIT 1
$$;

-- チャンネル内の利用者の操作（対話イベント）は、invoke と同じく、暗号化チャンネルでは Bot が参加していても渡さない
-- （コマンドの文字などが平文で App に届くため）。actor_id のある行は、Bot に加えて操作者も確かめる
-- （Bot が参加していても、操作者が今もメンバーか、app_addressed_access で見られる公開チャンネルであること）。
CREATE OR REPLACE FUNCTION app_delivery_allowed(delivery app_deliveries) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT app_event_access(delivery.installation_id,
 COALESCE(delivery.required_scope,(SELECT required_scope FROM app_event_types WHERE name=delivery.event_type)),
 delivery.channel_id,delivery.subject_user_id,
 CASE WHEN delivery.allow_departed THEN delivery.access_user_id END,
 delivery.event_type IN('app.uninstalled','app.deleted','tokens.revoked','channel.deleted'),
 delivery.event_type,delivery.actor_id) IS NOT NULL
 AND (delivery.channel_id IS NULL
  OR delivery.event_type NOT IN('command.invoked','shortcut.invoked','action.invoked','view.submitted','options.requested')
  OR NOT EXISTS(SELECT 1 FROM channels c WHERE c.id=delivery.channel_id AND c.encrypted)
   AND (delivery.actor_id IS NULL
    OR EXISTS(SELECT 1 FROM channel_user me JOIN channels c ON c.id=me.channel_id WHERE me.channel_id=delivery.channel_id AND me.user_id=delivery.actor_id AND c.deleted_at IS NULL AND c.archive_at IS NULL)
    OR app_addressed_access(delivery.installation_id,delivery.channel_id,delivery.actor_id,delivery.event_type)))
$$;

CREATE OR REPLACE FUNCTION app_emit(event_name text,event_data jsonb,actor text,channel text DEFAULT NULL,subject text DEFAULT NULL,target_installation text DEFAULT NULL,departed text DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
DECLARE definition app_event_types; installation record; identity text; effective_subject text; event_uuid text:=md5(CASE WHEN event_name='app.rate_limited' THEN date_trunc('hour',now())::text||COALESCE(target_installation,'') ELSE pg_current_xact_id()::text||event_data::text||COALESCE(actor,'')||COALESCE(channel,'')||COALESCE(subject,'') END||event_name)::uuid::text; count_now bigint; terminal boolean; envelope jsonb;
BEGIN
 IF COALESCE(current_setting('zoo.suppress_app_events',true),'')='on' THEN RETURN; END IF;
 SELECT * INTO STRICT definition FROM app_event_types WHERE name=event_name;
 terminal:=event_name IN('app.uninstalled','app.deleted','tokens.revoked','channel.deleted');
 FOR installation IN SELECT i.*,a.bot_user_id FROM app_installations i JOIN apps a ON a.id=i.app_id
 WHERE (target_installation IS NULL OR i.id=target_installation)
 AND (definition.audience NOT IN('app','control') OR target_installation IS NOT NULL)
 AND (app_event_matches(i.manifest,event_name,channel,actor,app_event_access(i.id,definition.required_scope,channel,subject,departed,terminal,event_name,actor))
 OR event_name IN('member.joined','member.left') AND app_event_access(i.id,definition.required_scope,channel,actor,departed,terminal,event_name,actor)=actor AND app_event_matches(i.manifest,event_name,channel,actor,actor))
 LOOP
  identity:=app_event_access(installation.id,definition.required_scope,channel,subject,departed,terminal,event_name,actor);
  effective_subject:=subject;
  IF NOT app_event_matches(installation.manifest,event_name,channel,actor,identity) THEN
   effective_subject:=actor;
   identity:=app_event_access(installation.id,definition.required_scope,channel,effective_subject,departed,terminal,event_name,actor);
  END IF;
  IF identity IS NULL THEN CONTINUE; END IF;
  -- Suppression applies only to bot-authored message/typing loops, never channel or bot lifecycle changes.
  IF (event_name LIKE 'message.%' OR event_name IN('app.mentioned','user.typing'))
   AND EXISTS(SELECT 1 FROM users WHERE id=actor AND is_bot)
   AND NOT COALESCE((installation.manifest::jsonb->>'include_bot_events')::boolean,false)
   AND NOT COALESCE(installation.manifest::jsonb->'events' ? 'message.bot_message',false) THEN CONTINUE; END IF;
  IF EXISTS(SELECT 1 FROM app_deliveries WHERE installation_id=installation.id AND event_id=event_uuid) THEN CONTINUE; END IF;
  IF NOT app_event_quota_exempt(event_name) THEN
   -- Append-only accounting avoids taking installation locks in source transactions.
   SELECT COALESCE((SELECT events FROM app_event_limits WHERE installation_id=installation.id AND window_start=date_trunc('hour',now())),0)+count(*)+1 INTO count_now
    FROM app_deliveries WHERE installation_id=installation.id AND created_at>=date_trunc('hour',now()) AND event_type<>'app.rate_limited' AND NOT app_event_quota_exempt(event_type);
   IF count_now>30000 THEN
    IF app_event_matches(installation.manifest,'app.rate_limited',NULL,NULL) THEN
     PERFORM app_emit('app.rate_limited',jsonb_build_object('installation_id',installation.id,'window_start',date_trunc('hour',now()),'limit',30000),NULL,NULL,NULL,installation.id);
    END IF;
    CONTINUE;
   END IF;
  END IF;
  envelope:=jsonb_build_object('id',event_uuid,'version',1,'type',event_name,'occurred_at',now(),'actor_id',actor,'channel_id',channel,'subject_user_id',effective_subject,'data',event_data);
  envelope:=app_filter_payload(envelope,installation.manifest,installation.scopes);
  INSERT INTO app_deliveries(id,event_id,installation_id,channel_id,event_type,payload,required_scope,subject_user_id,access_user_id,allow_departed,actor_id)
   VALUES(gen_random_uuid()::text,event_uuid,installation.id,channel,event_name,envelope::text,definition.required_scope,effective_subject,identity,COALESCE(identity=departed,false),actor) ON CONFLICT(installation_id,event_id) DO NOTHING;
 END LOOP;
END $$;

-- `:@username:`（アカウント絵文字）と `@username@host`（リモートアカウント宛て）をメンションとみなさない
-- （schema.sql の説明を参照）。この判定で、
-- 参加していないチャンネルの App にも本文が届くようになるため、ここで合わせて直す。
CREATE OR REPLACE FUNCTION is_mention(content text, username text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
 SELECT content ~ ('(^|[^[:alnum:]_.@:-])@' || replace(username,'.','[.]') || '[.@]*($|[^[:alnum:]_.@-])')
$$;

RESET lock_timeout;
