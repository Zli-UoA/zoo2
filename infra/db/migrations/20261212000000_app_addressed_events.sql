-- 自分宛てのイベント（scope messages:read.addressed）とコマンドの可用性（manifest の command_availability）。
-- docs/apps.md の「参加していないチャンネルでのコマンド」。旧 backend が動いたままでも壊れないよう、
-- 列は NULL 許容で足し、関数は引数を後ろに足して既定値を付ける（旧 backend は関数を直接呼ばない）。
-- app_deliveries は配信の claim が頻繁に読むので、列の追加でロックを待ちすぎないよう lock_timeout を付ける。
SET lock_timeout = '10s';
-- 利用者の操作・投稿で起きたイベントの操作者（payload の actor_id と同じ）。参加していない Bot への
-- 自分宛ての配信（app_addressed_access）は、claim 時にこの利用者が今もチャンネルを見られるかを確かめる。
-- access_user_id と同じく、ユーザー行のロックで書き込みが詰まらないよう外部キーは付けない。
ALTER TABLE app_deliveries ADD COLUMN actor_id text;
-- app.mentioned を積んだとき、本文が明確にその Bot 宛て（is_addressed_mention）だったか。ほかのイベントは NULL。
-- Bot が参加していないときの配信（app_delivery_allowed）は、true の行だけを渡す。
ALTER TABLE app_deliveries ADD COLUMN mention_addressed boolean;

-- zoo_dispatcher の権限（20261212000001 と同じ。何度流しても同じ結果）を、下の関数より先に付ける。ファイルごとに
-- 適用されるので、権限より先に新しい判定（channels.encrypted・archive_at を読む）が有効になり、旧 dispatcher の
-- claim が権限エラーになる間ができないように。ロールが無い環境では飛ばし、20261212000001 を後から流して付ける。
DO $$
BEGIN
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='zoo_dispatcher') THEN
  GRANT SELECT (encrypted, archive_at) ON channels TO zoo_dispatcher;
 END IF;
END $$;

-- 参加していない Bot に、自分宛てのイベントを渡してよいか（schema.sql の説明を参照）。
CREATE FUNCTION app_addressed_access(installation text,channel text,actor text,event_name text) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT EXISTS(SELECT 1 FROM app_installations i JOIN channels c ON c.id=channel
  WHERE i.id=installation AND i.scopes::jsonb ? 'messages:read.addressed'
  AND c.deleted_at IS NULL AND c.archive_at IS NULL AND NOT c.encrypted AND NOT c.is_dm AND NOT c.is_private
  AND (event_name='app.mentioned'
    AND EXISTS(SELECT 1 FROM users u WHERE u.id=actor AND NOT u.is_deactivated)
    AND NOT EXISTS(SELECT 1 FROM users u WHERE u.id=actor AND u.is_guest
     AND NOT EXISTS(SELECT 1 FROM channel_user cu WHERE cu.channel_id=c.id AND cu.user_id=u.id))
   OR event_name IN('command.invoked','shortcut.invoked','action.invoked','view.submitted','options.requested')
    AND i.manifest::jsonb->>'command_availability'='workspace'
    AND EXISTS(SELECT 1 FROM users u WHERE u.id=actor AND NOT u.is_bot AND NOT u.is_deactivated
     AND (NOT u.is_guest
      OR EXISTS(SELECT 1 FROM channel_user cu WHERE cu.channel_id=c.id AND cu.user_id=u.id)))))
$$;

-- 参加していないチャンネルの App に本文を渡す app.mentioned だけに使う、保守的なメンションの判定。
-- 表示（Web の mfm-js、client-types/src/mfm.rs）が `@name` をメンションとして描画しない文脈（コード、URL、
-- リンクの文字、`<plain>` などのタグ、`$[...]` の関数、引用、数式、検索、ハッシュタグ、絵文字、斜体など）を
-- 個別に除くのではなく、本文から自分の `@name` を除いた残りに、MFM の記法を始めうる ASCII の記号
-- （`` ` ``・`<`・`>`・`[`・`]`・`\`・`$`・`*`・`~`・`#`・`:`・`/`・`|`・`{`・`}`・`^`・`=`・`+`・`&`・`%`・`;`・`_`）が
-- 1 つでもある投稿と、行末が「検索」「Search」の投稿（検索の記法）は一致させない。残るのは文字・数字・空白と
-- 句読点・括弧だけなので、そのうえで、直前が先頭・空白・明確な区切り（`(`・`（`・`「`・`『`・`、`・`。`）の `@` から
-- 表示と同じくメンションのトークン（英数字と `._-@` の続く限り）を取り出し、末尾の `.` と `@` を句読点として
-- 除いたものが登録名全体と一致するときだけ一致とする（`@name@host` はリモート宛て、末尾が `.` の登録名は表示で
-- メンションにならないので、どちらも一致しない）。Web の mfm-js は名前の末尾の `-` も除き、先頭が `-`・`.` の名前を
-- メンションにしない（`@a-` は `a` 宛て、`@-a`・`@.a` は文字のまま）。client-types/src/mfm.rs は末尾の `-` を名前に
-- 含めるので、2 つの表示が食い違う、末尾が `-` の登録名と先頭が `-`・`.` の登録名は一致させない（`@name-` も、
-- mfm.rs では `name-` 宛てなので一致しない）。
-- 表示でメンションにならないものは一致させず（apps_test の表示との突き合わせで確かめる）、表示でメンションに
-- なるものを見落とすのは許す。Bot が参加しているチャンネルの判定（is_mention）は変えない。走査は本文の長さに比例する。
CREATE FUNCTION is_addressed_mention(content text, username text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
 SELECT regexp_replace(content,'@' || replace(username,'.','[.]'),' ','g') !~ '[][`<>\\$*~#:/|{}^=+&%;_]'
  AND content !~* '(?n)[ 　]\[?(search|検索)\]?[[:space:]]*$'
  AND EXISTS(SELECT 1 FROM regexp_matches(content,'(^|[[:space:]　(（「『、。])@([A-Za-z0-9._@-]+)','g') token
   WHERE regexp_replace(token[2],'[.@]+$','')=username)
  AND username !~ '^[-.]|-$'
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

-- app.mentioned は、Bot が参加している間は is_mention（寛容な判定）で積まれる。配信のときに Bot が参加していなければ、
-- 積んだときに本文が is_addressed_mention（明確にその Bot 宛て）を満たした行（mention_addressed）だけを渡す。
-- 参加中に積まれ、オフラインの間に Bot が抜けた行も、判定の結果を持たない既存の行（NULL）も渡さない。
-- 配信のロール（zoo_dispatcher）はユーザー名を読めないので、判定は積むとき（app_emit）に行う。
-- チャンネル内の利用者の操作（対話イベントと、チャンネルを指定した home.opened）は、invoke と同じく、暗号化
-- チャンネルでは Bot が参加していても渡さない（コマンドの文字などが平文で App に届くため）。対話イベントで
-- actor_id のある行は、Bot に加えて操作者も確かめる（Bot が参加していても、操作者が無効化されておらず今もメンバーか、
-- app_addressed_access で見られる公開チャンネルであること）。
-- 対話イベントは、invoke が受け付けたときに求めた scope（コマンドは commands:read、ホーム・操作・送信・選択肢は
-- ui:write、メッセージのショートカットは messages:read）を配信行の required_scope に保存し、再送のときも今の承認の
-- scope と照らし合わせる。保存していない行（この変更より前のバックエンドが積んだ行）は、種別から同じ scope を求める
-- （旧バックエンドのメッセージのショートカットは data.message を持たず data.message_id だけを持つので、どちらかで判別する）。
CREATE OR REPLACE FUNCTION app_delivery_allowed(delivery app_deliveries) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT app_event_access(delivery.installation_id,
 COALESCE(delivery.required_scope,
  CASE WHEN delivery.event_type='command.invoked' THEN 'commands:read'
   WHEN delivery.event_type IN('home.opened','action.invoked','view.submitted','options.requested') THEN 'ui:write'
   WHEN delivery.event_type='shortcut.invoked' AND (jsonb_typeof(delivery.payload::jsonb #> '{data,message_id}')='string'
    OR jsonb_typeof(delivery.payload::jsonb #> '{data,message}')='object') THEN 'messages:read' END,
  (SELECT required_scope FROM app_event_types WHERE name=delivery.event_type)),
 delivery.channel_id,delivery.subject_user_id,
 CASE WHEN delivery.allow_departed THEN delivery.access_user_id END,
 delivery.event_type IN('app.uninstalled','app.deleted','tokens.revoked','channel.deleted'),
 delivery.event_type,delivery.actor_id) IS NOT NULL
 AND (delivery.event_type<>'app.mentioned' OR delivery.channel_id IS NULL
  OR EXISTS(SELECT 1 FROM app_installations i JOIN apps a ON a.id=i.app_id JOIN channel_user bot ON bot.user_id=a.bot_user_id
   WHERE i.id=delivery.installation_id AND bot.channel_id=delivery.channel_id)
  OR COALESCE(delivery.mention_addressed,false))
 AND (delivery.channel_id IS NULL
  OR delivery.event_type NOT IN('command.invoked','shortcut.invoked','action.invoked','view.submitted','options.requested','home.opened')
  OR NOT EXISTS(SELECT 1 FROM channels c WHERE c.id=delivery.channel_id AND c.encrypted)
   AND (delivery.event_type='home.opened' OR delivery.actor_id IS NULL
    OR EXISTS(SELECT 1 FROM channel_user me JOIN channels c ON c.id=me.channel_id JOIN users u ON u.id=me.user_id WHERE me.channel_id=delivery.channel_id AND me.user_id=delivery.actor_id AND c.deleted_at IS NULL AND c.archive_at IS NULL AND NOT u.is_deactivated)
    OR app_addressed_access(delivery.installation_id,delivery.channel_id,delivery.actor_id,delivery.event_type)))
$$;

CREATE OR REPLACE FUNCTION app_emit(event_name text,event_data jsonb,actor text,channel text DEFAULT NULL,subject text DEFAULT NULL,target_installation text DEFAULT NULL,departed text DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
DECLARE definition app_event_types; installation record; identity text; effective_subject text; addressed_mention boolean; event_uuid text:=md5(CASE WHEN event_name='app.rate_limited' THEN date_trunc('hour',now())::text||COALESCE(target_installation,'') ELSE pg_current_xact_id()::text||event_data::text||COALESCE(actor,'')||COALESCE(channel,'')||COALESCE(subject,'') END||event_name)::uuid::text; count_now bigint; terminal boolean; envelope jsonb;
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
  -- app.mentioned だけ、本文が明確にその Bot 宛てかを判定する。ユーザー名は配信のロール（zoo_dispatcher）が
  -- 読めない列なので、共通の INSERT には入れず（汎用の実行計画に残ると app.rate_limited などの登録で権限エラーになる）、
  -- この分岐の中の独立した SQL で読む。
  addressed_mention:=NULL;
  IF event_name='app.mentioned' THEN
   SELECT is_addressed_mention(event_data->>'content',u.user_name) INTO addressed_mention FROM users u WHERE u.id=installation.bot_user_id;
   addressed_mention:=COALESCE(addressed_mention,false);
  END IF;
  INSERT INTO app_deliveries(id,event_id,installation_id,channel_id,event_type,payload,required_scope,subject_user_id,access_user_id,allow_departed,actor_id,mention_addressed)
   VALUES(gen_random_uuid()::text,event_uuid,installation.id,channel,event_name,envelope::text,definition.required_scope,effective_subject,identity,COALESCE(identity=departed,false),actor,addressed_mention) ON CONFLICT(installation_id,event_id) DO NOTHING;
 END LOOP;
END $$;

-- `:@username:`（アカウント絵文字）と `@username@host`（リモートアカウント宛て）をメンションとみなさない
-- （schema.sql の説明を参照）。この判定で、
-- 参加していないチャンネルの App にも本文が届くようになるため、ここで合わせて直す。
CREATE OR REPLACE FUNCTION is_mention(content text, username text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
 SELECT content ~ ('(^|[^[:alnum:]_.@:-])@' || replace(username,'.','[.]') || '[.@]*($|[^[:alnum:]_.@-])')
$$;

-- 参加していないチャンネルの Bot へのメンションは is_addressed_mention でも確かめる（本文は schema.sql の最後の定義と同じ）。
CREATE OR REPLACE FUNCTION app_message_events_v2() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE data jsonb; row_data jsonb; old_data jsonb; installation record; channel_ref text; encrypted_event text;
BEGIN
  IF current_setting('zoo.thread_migration',true)='on' THEN RETURN NULL; END IF;
 channel_ref:=(CASE WHEN TG_OP='DELETE' THEN OLD.channel_id ELSE NEW.channel_id END);
 IF EXISTS(SELECT 1 FROM channels WHERE id=channel_ref AND encrypted) THEN
  row_data:=(CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END);
  old_data:=(CASE WHEN TG_OP='INSERT' THEN NULL ELSE to_jsonb(OLD) END);
  encrypted_event:=(CASE
   WHEN TG_OP='INSERT' THEN 'message.created'
   WHEN TG_OP='DELETE' OR row_data->>'deleted_at' IS NOT NULL AND old_data->>'deleted_at' IS NULL THEN 'message.deleted'
   WHEN (row_data->'ciphertext',row_data->'revision',row_data->'epoch') IS DISTINCT FROM (old_data->'ciphertext',old_data->'revision',old_data->'epoch') THEN 'message.updated'
   ELSE NULL END);
  IF encrypted_event IS NULL THEN RETURN NULL; END IF;
  data:=jsonb_build_object('id',row_data->'id','channel_id',row_data->'channel_id','parent_id',row_data->'parent_id',
   'user_id',row_data->'user_id','message_kind',row_data->'message_kind','epoch',row_data->'epoch','revision',row_data->'revision',
   'ciphertext',CASE WHEN encrypted_event='message.deleted' THEN 'null'::jsonb ELSE row_data->'ciphertext' END,'encrypted',true,
   'created_at',row_data->'created_at','updated_at',row_data->'updated_at','deleted_at',row_data->'deleted_at');
  FOR installation IN SELECT i.id FROM e2ee_bot_grants g JOIN apps a ON a.bot_user_id=g.bot_user_id JOIN app_installations i ON i.app_id=a.id
   WHERE g.channel_id=channel_ref AND i.active AND a.status='installed' AND i.scopes::jsonb ? 'e2ee:device'
  LOOP
   PERFORM app_emit(encrypted_event,data,row_data->>'user_id',channel_ref,NULL,installation.id);
  END LOOP;
  RETURN NULL;
 END IF;
 row_data:=(CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END)-'display_data';
 old_data:=(CASE WHEN TG_OP='INSERT' THEN NULL ELSE to_jsonb(OLD) END)-'display_data';
 data:=row_data||jsonb_build_object('previous',old_data);
 IF TG_OP='INSERT' THEN
  PERFORM app_emit('message.created',data,NEW.user_id,NEW.channel_id);
  IF NEW.parent_id IS NOT NULL THEN PERFORM app_emit('message.replied',jsonb_build_object('parent_id',NEW.parent_id,'reply',row_data),NEW.user_id,NEW.channel_id);END IF;
  IF NEW.broadcast THEN PERFORM app_emit('message.thread_broadcast',data,NEW.user_id,NEW.channel_id);END IF;
  IF NEW.message_kind='emote' THEN PERFORM app_emit('message.emote',data,NEW.user_id,NEW.channel_id);END IF;
  IF NEW.metadata IS NOT NULL THEN PERFORM app_emit('message.metadata_posted',jsonb_build_object('id',NEW.id,'metadata',NEW.metadata::jsonb),NEW.user_id,NEW.channel_id);END IF;
  FOR installation IN SELECT i.*,a.bot_user_id,u.user_name FROM app_installations i JOIN apps a ON a.id=i.app_id JOIN users u ON u.id=a.bot_user_id WHERE i.active AND a.status='installed'
  LOOP
   -- Bot が参加していないチャンネル（messages:read.addressed）では、本文を渡すので is_addressed_mention で保守的に判定する。
   IF is_mention(NEW.content,installation.user_name)
    AND (EXISTS(SELECT 1 FROM channel_user WHERE channel_id=NEW.channel_id AND user_id=installation.bot_user_id) OR is_addressed_mention(NEW.content,installation.user_name))
   THEN PERFORM app_emit('app.mentioned',data,NEW.user_id,NEW.channel_id,NULL,installation.id);END IF;
   IF EXISTS(SELECT 1 FROM jsonb_array_elements_text(COALESCE(installation.manifest::jsonb->'link_domains','[]')) domain WHERE NEW.content ~ ('https://' || replace(domain.value,'.','[.]') || '([/:?#[:space:]]|$)')) THEN
    PERFORM app_emit('link.shared',data,NEW.user_id,NEW.channel_id,NULL,installation.id);
   END IF;
  END LOOP;
 ELSIF TG_OP='DELETE' OR row_data->>'deleted_at' IS NOT NULL AND old_data->>'deleted_at' IS NULL THEN
  PERFORM app_emit('message.deleted',data,row_data->>'user_id',row_data->>'channel_id');
  IF old_data->>'metadata' IS NOT NULL THEN PERFORM app_emit('message.metadata_deleted',jsonb_build_object('id',OLD.id,'previous_metadata',OLD.metadata::jsonb),OLD.user_id,OLD.channel_id);END IF;
 ELSIF (row_data-'thread_archive_at'-'thread_activity_at') IS DISTINCT FROM (old_data-'thread_archive_at'-'thread_activity_at') THEN
  PERFORM app_emit('message.updated',data,NEW.user_id,NEW.channel_id);
  IF NEW.metadata IS DISTINCT FROM OLD.metadata THEN
   PERFORM app_emit(CASE WHEN NEW.metadata IS NULL THEN 'message.metadata_deleted' WHEN OLD.metadata IS NULL THEN 'message.metadata_posted' ELSE 'message.metadata_updated' END,
    jsonb_build_object('id',NEW.id,'metadata',NEW.metadata::jsonb,'previous_metadata',OLD.metadata::jsonb),NEW.user_id,NEW.channel_id);
  END IF;
 END IF;
 RETURN NULL;
END $$;

RESET lock_timeout;
