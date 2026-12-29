CREATE TABLE users (
  id text NOT NULL,
  user_name text NOT NULL,
  display_name varchar(255) NOT NULL,
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamp(3),
  CONSTRAINT "User_pkey" PRIMARY KEY (id),
  CONSTRAINT users_user_name_key UNIQUE (user_name)
);

CREATE TABLE channels (
  id text NOT NULL,
  channel_name varchar(255) NOT NULL,
  description varchar(255),
  created_user_id text NOT NULL,
  is_private boolean NOT NULL,
  is_dm boolean NOT NULL DEFAULT false,
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamp(3),
  archive_at timestamp(3),
  deleted_at timestamp(3),
  imported_from_slack boolean NOT NULL DEFAULT false,
  slack_import_kind text,
  slack_creation_job_id text,
  slack_imported_at timestamp(3),
  CONSTRAINT "Channel_pkey" PRIMARY KEY (id),
  CONSTRAINT channels_channel_name_key UNIQUE (channel_name),
  CONSTRAINT channels_slack_import_kind_check
    CHECK (slack_import_kind IS NULL OR slack_import_kind IN ('created', 'existing')),
  CONSTRAINT channels_created_user_id_fkey
    FOREIGN KEY (created_user_id) REFERENCES users (id)
    ON UPDATE CASCADE ON DELETE RESTRICT
);

CREATE INDEX idx_channels_is_dm ON channels (is_dm);
-- Slack の連携でプレースホルダが持つチャンネルの所有者を本人へ移すときに、所有者で引く
CREATE INDEX idx_channels_created_user_id ON channels (created_user_id);


CREATE TABLE messages (
  import_team_id text,
  import_channel_id text,
  import_version numeric,
  import_local_edited_at timestamp,
  display_data jsonb NOT NULL DEFAULT '{}',
  id text NOT NULL,
  user_id text NOT NULL,
  channel_id text NOT NULL,
  content text NOT NULL,
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamp(3),
  deleted_at timestamp(3),
  parent_id text,
  thread_archive_at timestamp(3),
  thread_activity_at timestamp(3),
  CONSTRAINT "Message_pkey" PRIMARY KEY (id),
  CONSTRAINT messages_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT messages_channel_id_fkey
    FOREIGN KEY (channel_id) REFERENCES channels (id)
    ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT messages_parent_id_fkey
    FOREIGN KEY (parent_id) REFERENCES messages (id)
    ON UPDATE CASCADE ON DELETE RESTRICT
);

CREATE TABLE channel_user (
  import_team_id text,
  import_channel_id text,
  user_id text NOT NULL,
  channel_id text NOT NULL,
  joined_at timestamp(3) NOT NULL,
  notification_level text NOT NULL DEFAULT 'mentions',
  CONSTRAINT channel_user_notification_level_check CHECK (notification_level IN ('all', 'mentions', 'mute')),
  CONSTRAINT "ChannelUser_pkey" PRIMARY KEY (user_id, channel_id),
  CONSTRAINT channel_user_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT channel_user_channel_id_fkey
    FOREIGN KEY (channel_id) REFERENCES channels (id)
    ON UPDATE CASCADE ON DELETE RESTRICT
);

-- チャンネルごとの通知設定の正本 (#620)。channel_user.notification_level は旧アプリとの
-- 互換用に残すだけで、実際の設定はここにだけ持つ。本人用の Shape / REST からのみ読み書きし、
-- メンバー一覧から他人の設定が漏れないようにする。
CREATE TABLE user_channel_notification_settings (
  user_id text NOT NULL,
  channel_id text NOT NULL,
  notification_level text NOT NULL DEFAULT 'mentions',
  CONSTRAINT user_channel_notification_settings_check CHECK (notification_level IN ('all', 'mentions', 'mute')),
  CONSTRAINT user_channel_notification_settings_pkey PRIMARY KEY (user_id, channel_id),
  CONSTRAINT user_channel_notification_settings_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT user_channel_notification_settings_channel_id_fkey
    FOREIGN KEY (channel_id) REFERENCES channels (id)
    ON UPDATE CASCADE ON DELETE CASCADE
);
-- 投稿時の通知先選択とスレッド参加者の JOIN は channel_id で引く。主キーは (user_id, channel_id) なので、
-- チャンネル単位の走査を M 行に抑えるための索引。
CREATE INDEX idx_user_channel_notification_settings_channel_id
  ON user_channel_notification_settings (channel_id, user_id);

-- アカウント本人だけが読み書きする。メンバーや通知設定の Shape には配らない。
CREATE TABLE user_notification_keywords (
  user_id text PRIMARY KEY REFERENCES users (id) ON UPDATE CASCADE ON DELETE CASCADE,
  keywords jsonb NOT NULL CHECK (jsonb_array_length(keywords) BETWEEN 1 AND 10)
);

-- メンバーシップの追加・削除に設定行を追随させる。旧アプリが channel_user に書いた通知レベルは
-- 新しいテーブルへ写し、古い列は既定値へ戻す（ローリング更新中もメンバー一覧から実際の設定を読めない）。
CREATE FUNCTION user_channel_notification_settings_sync() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM user_channel_notification_settings
     WHERE user_id = OLD.user_id AND channel_id = OLD.channel_id;
    RETURN OLD;
  END IF;
  INSERT INTO user_channel_notification_settings (user_id, channel_id, notification_level)
  VALUES (NEW.user_id, NEW.channel_id, 'mentions')
  ON CONFLICT (user_id, channel_id) DO NOTHING;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER channel_user_notification_settings_sync
  AFTER INSERT OR DELETE ON channel_user
  FOR EACH ROW EXECUTE FUNCTION user_channel_notification_settings_sync();

CREATE FUNCTION channel_user_notification_level_legacy() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.notification_level IS DISTINCT FROM 'mentions' THEN
      INSERT INTO user_channel_notification_settings (user_id, channel_id, notification_level)
      VALUES (NEW.user_id, NEW.channel_id, NEW.notification_level)
      ON CONFLICT (user_id, channel_id) DO UPDATE SET notification_level = EXCLUDED.notification_level
       WHERE user_channel_notification_settings.notification_level <> EXCLUDED.notification_level;
    END IF;
    -- 旧アプリが読む列には実際の設定を残さない。
    NEW.notification_level := 'mentions';
    RETURN NEW;
  END IF;
  -- UPDATE OF notification_level で発火したときは、旧列が既定値の mentions に戻されているため
  -- OLD と NEW が同じでも指定値を正本へ反映する。旧値との比較で判定すると、旧アプリが
  -- 現在の mentions をそのまま書いたときに正本の all/mute が更新されない。
  -- 同値更新の抑止は正本側の ON CONFLICT ... WHERE で行う。
  INSERT INTO user_channel_notification_settings (user_id, channel_id, notification_level)
  VALUES (NEW.user_id, NEW.channel_id, NEW.notification_level)
  ON CONFLICT (user_id, channel_id) DO UPDATE SET notification_level = EXCLUDED.notification_level
   WHERE user_channel_notification_settings.notification_level <> EXCLUDED.notification_level;
  -- 旧アプリが読む列には実際の設定を残さない。
  NEW.notification_level := OLD.notification_level;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER channel_user_notification_level_legacy
  BEFORE INSERT OR UPDATE OF notification_level ON channel_user
  FOR EACH ROW EXECUTE FUNCTION channel_user_notification_level_legacy();

-- ユーザーが自分でチャンネルを退出した日時（退出日での並び替え用）。退出のたびに上書きし、
-- 本人の Shape にだけ配る。チャンネルへの再参加では消さない。
CREATE TABLE channel_leave (
  user_id text NOT NULL,
  channel_id text NOT NULL,
  left_at timestamp(3) NOT NULL,
  CONSTRAINT channel_leave_pkey PRIMARY KEY (user_id, channel_id),
  CONSTRAINT channel_leave_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT channel_leave_channel_id_fkey
    FOREIGN KEY (channel_id) REFERENCES channels (id)
    ON UPDATE CASCADE ON DELETE CASCADE
);

CREATE TABLE role (
  id text NOT NULL,
  role_name varchar(255) NOT NULL,
  CONSTRAINT "Role_pkey" PRIMARY KEY (id),
  CONSTRAINT role_role_name_key UNIQUE (role_name)
);

CREATE TABLE user_role (
  user_id text NOT NULL,
  role_id text NOT NULL,
  CONSTRAINT "UserRole_pkey" PRIMARY KEY (user_id, role_id),
  CONSTRAINT user_role_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT user_role_role_id_fkey
    FOREIGN KEY (role_id) REFERENCES role (id)
    ON UPDATE CASCADE ON DELETE RESTRICT
);

CREATE TABLE user_identities (
  id text NOT NULL,
  user_id text NOT NULL,
  iss text NOT NULL,
  sub text NOT NULL,
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamp(3),
  PRIMARY KEY (id),
  CONSTRAINT user_identities_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT user_identities_iss_sub_key UNIQUE (iss, sub)
);

CREATE TABLE message_reactions (
  id text NOT NULL,
  message_id text NOT NULL,
  user_id text NOT NULL,
  emoji text NOT NULL,
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  CONSTRAINT message_reactions_unique UNIQUE (message_id, user_id, emoji),
  CONSTRAINT message_reactions_message_id_fkey
    FOREIGN KEY (message_id) REFERENCES messages (id)
    ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT message_reactions_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON UPDATE CASCADE ON DELETE RESTRICT
);

CREATE INDEX idx_messages_channel_id ON messages (channel_id);
CREATE INDEX idx_messages_parent_id ON messages (parent_id);
CREATE INDEX idx_messages_thread_channel_active ON messages (channel_id, thread_activity_at DESC, id DESC)
  WHERE deleted_at IS NULL AND thread_archive_at IS NULL AND thread_activity_at IS NOT NULL;
CREATE INDEX idx_messages_thread_channel_archived ON messages (channel_id, thread_activity_at DESC, id DESC)
  WHERE deleted_at IS NULL AND thread_archive_at IS NOT NULL AND thread_activity_at IS NOT NULL;
CREATE INDEX idx_messages_thread_idle ON messages (thread_activity_at, id)
  WHERE deleted_at IS NULL AND thread_archive_at IS NULL AND thread_activity_at IS NOT NULL;
CREATE INDEX idx_message_reactions_message_id ON message_reactions (message_id);
-- display_scope_batch が user_id 単位で message_id>cursor を引くための複合索引（user_id 単独の検索・外部キーの参照もこの索引で足りる）。
CREATE INDEX message_reactions_user_message ON message_reactions (user_id, message_id);

CREATE TABLE notifications (
  id text NOT NULL,
  user_id text NOT NULL,
  actor_id text NOT NULL,
  channel_id text NOT NULL,
  message_id text NOT NULL,
  notification_type text NOT NULL,
  is_read boolean NOT NULL DEFAULT false,
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  CONSTRAINT notifications_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT notifications_actor_id_fkey
    FOREIGN KEY (actor_id) REFERENCES users (id)
    ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT notifications_channel_id_fkey
    FOREIGN KEY (channel_id) REFERENCES channels (id)
    ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT notifications_message_id_fkey
    FOREIGN KEY (message_id) REFERENCES messages (id)
    ON UPDATE CASCADE ON DELETE CASCADE
);

CREATE INDEX idx_notifications_user_id ON notifications (user_id);
CREATE INDEX idx_notifications_user_id_is_read ON notifications (user_id, is_read);
CREATE INDEX idx_notifications_channel_id ON notifications (channel_id);
CREATE INDEX idx_notifications_message_id ON notifications (message_id);



-- Shared ephemeral typing state; the database clock is authoritative for expiry.
CREATE TABLE typing_presence (
  channel_id text NOT NULL,
  parent_id text,
  user_id text NOT NULL,
  session_id text NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (channel_id, user_id, session_id),
  CONSTRAINT typing_presence_channel_id_fkey
    FOREIGN KEY (channel_id) REFERENCES channels (id)
    ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT typing_presence_parent_id_fkey
    FOREIGN KEY (parent_id) REFERENCES messages (id)
    ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT typing_presence_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON UPDATE CASCADE ON DELETE CASCADE
);

CREATE INDEX idx_typing_presence_scope ON typing_presence (channel_id, parent_id, expires_at);
CREATE INDEX idx_typing_presence_expires_at ON typing_presence (expires_at);

CREATE TABLE channel_webhooks (
  id text NOT NULL PRIMARY KEY,
  channel_id text NOT NULL REFERENCES channels (id) ON DELETE CASCADE,
  name varchar(80) NOT NULL,
  secret text NOT NULL,
  user_id text NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_channel_webhooks_channel_id ON channel_webhooks (channel_id);
CREATE INDEX idx_channel_webhooks_user_id ON channel_webhooks (user_id);

CREATE TABLE channel_notes_cleanup_cursor (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  last_channel_id text
);
INSERT INTO channel_notes_cleanup_cursor (id, last_channel_id) VALUES (true, NULL);

CREATE TABLE channel_notes (
  id text NOT NULL PRIMARY KEY,
  channel_id text NOT NULL REFERENCES channels (id) ON UPDATE CASCADE ON DELETE CASCADE,
  title varchar(200) NOT NULL,
  content text NOT NULL,
  position integer NOT NULL DEFAULT 0,
  deleted_at timestamp(3),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_user_id text NOT NULL REFERENCES users (id) ON UPDATE CASCADE ON DELETE RESTRICT,
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_channel_notes_channel_updated ON channel_notes (channel_id, updated_at DESC, id);
CREATE INDEX idx_channel_notes_channel_position ON channel_notes (channel_id, position) WHERE deleted_at IS NULL;
CREATE INDEX idx_channel_notes_deleted_at ON channel_notes (channel_id, deleted_at) WHERE deleted_at IS NOT NULL;
CREATE INDEX idx_channel_notes_expired ON channel_notes (channel_id, deleted_at, id) WHERE deleted_at IS NOT NULL;

-- AuthZ アカウントと外部ページを分け、ノート本文に同期用の識別子を埋め込まない。
CREATE INDEX idx_user_identities_user_issuer ON user_identities (user_id, iss);
CREATE TABLE zeee_oauth_accounts (
  identity_id text PRIMARY KEY REFERENCES user_identities (id) ON DELETE CASCADE,
  state_hash text UNIQUE,
  pending text,
  pending_until timestamptz,
  revision uuid NOT NULL,
  credentials text,
  expires_at timestamptz,
  refreshing_until timestamptz
);
CREATE TABLE channel_note_zeee_links (
  note_id text PRIMARY KEY REFERENCES channel_notes (id) ON DELETE CASCADE,
  channel_id text NOT NULL,
  page_id uuid NOT NULL,
  identity_id text NOT NULL REFERENCES user_identities (id) ON DELETE CASCADE,
  synced_version integer NOT NULL CHECK (synced_version > 0),
  next_sync_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  attempt uuid,
  failed boolean NOT NULL DEFAULT false,
  UNIQUE (channel_id, page_id)
);
CREATE INDEX idx_channel_note_zeee_due ON channel_note_zeee_links (next_sync_at, note_id);
CREATE INDEX idx_channel_note_zeee_identity ON channel_note_zeee_links (identity_id);
-- Structured integration cards are separate from user-controlled message content.
ALTER TABLE messages ADD COLUMN card text;
ALTER TABLE users ADD COLUMN is_bot boolean NOT NULL DEFAULT false;

CREATE TABLE channel_read_states (
  user_id text NOT NULL REFERENCES users (id) ON UPDATE CASCADE ON DELETE CASCADE,
  channel_id text NOT NULL REFERENCES channels (id) ON UPDATE CASCADE ON DELETE CASCADE,
  last_read_at timestamp(3) NOT NULL,
  PRIMARY KEY (user_id, channel_id)
);

CREATE INDEX idx_messages_channel_unread ON messages (channel_id, created_at)
  WHERE parent_id IS NULL AND deleted_at IS NULL;

-- 通常チャンネルの履歴は、返信と削除済み投稿を除いて複合カーソルで読む。
CREATE INDEX idx_messages_root_history ON messages (channel_id, created_at DESC, id DESC)
  WHERE parent_id IS NULL AND deleted_at IS NULL;

-- 既読位置は、通常投稿や削除済み行を走査せず、保存済みの取り込み投稿から決める。
CREATE INDEX idx_messages_import_latest ON messages (channel_id, import_team_id, import_channel_id, created_at DESC)
  WHERE import_version IS NOT NULL AND deleted_at IS NULL;

-- App API の MCP 履歴は通常投稿と返信をまとめて新しい順に読む。
CREATE INDEX idx_messages_channel_history ON messages (channel_id, created_at DESC, id DESC)
  WHERE deleted_at IS NULL;

CREATE TABLE push_subscriptions (
  id text NOT NULL PRIMARY KEY,
  user_id text NOT NULL REFERENCES users (id) ON UPDATE CASCADE ON DELETE CASCADE,
  endpoint text NOT NULL UNIQUE,
  created_at timestamp(3) NOT NULL
);
CREATE INDEX idx_push_subscriptions_user_id ON push_subscriptions (user_id);

ALTER TABLE push_subscriptions ADD COLUMN p256dh text;
ALTER TABLE push_subscriptions ADD COLUMN auth_secret text;

CREATE TABLE apns_subscriptions (
  id text NOT NULL PRIMARY KEY,
  user_id text NOT NULL REFERENCES users (id) ON UPDATE CASCADE ON DELETE CASCADE,
  device_token text NOT NULL,
  environment text NOT NULL CHECK (environment IN ('sandbox', 'production')),
  revocation_hash text NOT NULL,
  created_at timestamp(3) NOT NULL,
  last_test_at timestamptz
);
CREATE INDEX idx_apns_subscriptions_user_id ON apns_subscriptions (user_id);
-- 既存のIDから用途を判定し、旧サーバーの書き込みや解除情報も維持する。
CREATE UNIQUE INDEX apns_subscriptions_token_environment_kind_key ON apns_subscriptions (
  device_token, environment,
  (id = encode(sha256(('voip:' || environment || ':' || device_token)::bytea), 'hex'))
);

-- 遅れて届いた登録要求で、ログアウト済みの端末に通知が再開されるのを防ぐ。
CREATE TABLE apns_revocations (
  id text NOT NULL PRIMARY KEY,
  revoked_at timestamp(3) NOT NULL,
  invalidated_at timestamp(3)
);
CREATE INDEX idx_apns_revocations_revoked_at ON apns_revocations (revoked_at);

-- 未登録端末の解除を受け付けるときに、保持中の全記録を数え直さずに済むようにする。
CREATE TABLE apns_revocation_capacity (
  id boolean PRIMARY KEY CHECK (id),
  records bigint NOT NULL CHECK (records >= 0)
);
INSERT INTO apns_revocation_capacity (id, records) VALUES (true, 0);

CREATE FUNCTION update_apns_revocation_capacity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE changed bigint;
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    UPDATE apns_revocation_capacity SET records = 0 WHERE id;
  ELSE
    SELECT count(*) INTO changed FROM affected_revocations;
    IF changed > 0 THEN
      UPDATE apns_revocation_capacity
      SET records = records + CASE WHEN TG_OP = 'INSERT' THEN changed ELSE -changed END
      WHERE id;
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER apns_revocations_after_insert AFTER INSERT ON apns_revocations
  REFERENCING NEW TABLE AS affected_revocations
  FOR EACH STATEMENT EXECUTE FUNCTION update_apns_revocation_capacity();
CREATE TRIGGER apns_revocations_after_delete AFTER DELETE ON apns_revocations
  REFERENCING OLD TABLE AS affected_revocations
  FOR EACH STATEMENT EXECUTE FUNCTION update_apns_revocation_capacity();
CREATE TRIGGER apns_revocations_after_truncate AFTER TRUNCATE ON apns_revocations
  FOR EACH STATEMENT EXECUTE FUNCTION update_apns_revocation_capacity();

-- App profiles are public; all other platform tables are server-only.
CREATE TABLE apps (
 id text PRIMARY KEY,
 owner_id text NOT NULL REFERENCES users(id),
 bot_user_id text NOT NULL UNIQUE REFERENCES users(id),
 name varchar(80) NOT NULL,
 description text NOT NULL DEFAULT '',
 icon_url text,
 status text NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','pending','installed','disabled')),
 manifest text NOT NULL DEFAULT '{}',
 revision integer NOT NULL DEFAULT 1,
 created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 updated_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE users ADD COLUMN app_id text REFERENCES apps(id);
ALTER TABLE users ADD COLUMN avatar_url text;
CREATE TABLE app_installations (
 id text PRIMARY KEY,
 app_id text NOT NULL UNIQUE REFERENCES apps(id),
 approved_by text REFERENCES users(id),
 scopes text NOT NULL DEFAULT '[]',
 manifest text NOT NULL DEFAULT '{}',
 revision integer NOT NULL,
 active boolean NOT NULL DEFAULT true,
 installed_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE app_credentials (
 id text PRIMARY KEY,
 installation_id text NOT NULL REFERENCES app_installations(id),
 user_id text REFERENCES users(id),
 token_hash text NOT NULL UNIQUE,
 refresh_hash text UNIQUE,
 scopes text NOT NULL,
 expires_at timestamptz NOT NULL,
 revoked_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE app_oauth_codes (
 code_hash text PRIMARY KEY,
 installation_id text NOT NULL REFERENCES app_installations(id),
 user_id text NOT NULL REFERENCES users(id),
 redirect_uri text NOT NULL,
 code_challenge text NOT NULL,
 scopes text NOT NULL,
 expires_at timestamptz NOT NULL,
 used_at timestamptz
);
CREATE TABLE app_deliveries (
 id text PRIMARY KEY,
 event_id text NOT NULL,
 installation_id text NOT NULL REFERENCES app_installations(id),
 channel_id text REFERENCES channels(id),
 event_type text NOT NULL,
 payload text NOT NULL,
 attempts integer NOT NULL DEFAULT 0,
 available_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
 expires_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP + interval '24 hours',
 lease_until timestamptz,
 lease_token text,
 acked_at timestamptz,
 last_error text,
 created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
 UNIQUE(installation_id,event_id)
);
CREATE INDEX app_deliveries_pending ON app_deliveries(available_at) WHERE acked_at IS NULL;
CREATE TABLE app_audit_log (
 id text PRIMARY KEY,
 app_id text NOT NULL REFERENCES apps(id),
 actor_id text NOT NULL REFERENCES users(id),
 action text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
 target_user_id text REFERENCES users(id)
);
-- 開発者・管理者に加えて App を管理できる利用者（docs/apps.md の「コラボレーター」）。
CREATE TABLE app_collaborators (
 app_id text NOT NULL REFERENCES apps(id),
 user_id text NOT NULL REFERENCES users(id),
 added_by text NOT NULL REFERENCES users(id),
 created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY(app_id,user_id)
);
CREATE INDEX app_collaborators_user ON app_collaborators(user_id);
CREATE TABLE app_ui (
 id text PRIMARY KEY,
 installation_id text NOT NULL REFERENCES app_installations(id),
 user_id text NOT NULL REFERENCES users(id),
 channel_id text REFERENCES channels(id),
 kind text NOT NULL CHECK(kind IN ('home','modal','ephemeral','trigger')),
 document text NOT NULL DEFAULT '{}',
 expires_at timestamptz,
 updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX app_home_user ON app_ui(installation_id,user_id) WHERE kind='home';
CREATE TABLE app_files (
 id text PRIMARY KEY,
 installation_id text NOT NULL REFERENCES app_installations(id),
 user_id text NOT NULL REFERENCES users(id),
 channel_id text NOT NULL REFERENCES channels(id),
 object_key text NOT NULL UNIQUE,
 name text NOT NULL,
 content_type text NOT NULL,
 size_bytes bigint NOT NULL CHECK(size_bytes BETWEEN 1 AND 26214400),
 completed boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE app_rate_limits (
 installation_id text NOT NULL REFERENCES app_installations(id),
 window_start timestamptz NOT NULL,
 requests integer NOT NULL,
 PRIMARY KEY(installation_id,window_start)
);
ALTER TABLE messages ADD COLUMN app_blocks text;

-- Business writes and their events commit atomically, including legacy webhook writes.
CREATE FUNCTION enqueue_app_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
 row_data jsonb; old_data jsonb; channel text; actor text; event_name text;
 event_uuid text := gen_random_uuid()::text; envelope jsonb; installation record;
 is_bot_actor boolean; membership_change boolean;
BEGIN
 row_data := CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
 old_data := CASE WHEN TG_OP='UPDATE' THEN to_jsonb(OLD) ELSE NULL END;
 IF TG_TABLE_NAME='messages' THEN
   channel := row_data->>'channel_id'; actor := row_data->>'user_id';
   event_name := CASE WHEN TG_OP='INSERT' THEN 'message.created' WHEN TG_OP='DELETE' OR (row_data->>'deleted_at') IS NOT NULL THEN 'message.deleted' ELSE 'message.updated' END;
 ELSIF TG_TABLE_NAME='message_reactions' THEN
   SELECT channel_id INTO channel FROM messages WHERE id=row_data->>'message_id';
   actor := row_data->>'user_id'; event_name := CASE WHEN TG_OP='DELETE' THEN 'reaction.removed' ELSE 'reaction.added' END;
 ELSIF TG_TABLE_NAME='channel_user' THEN
   channel := row_data->>'channel_id'; actor := row_data->>'user_id';
   event_name := CASE WHEN TG_OP='DELETE' THEN 'member.left' ELSE 'member.joined' END;
 ELSIF TG_TABLE_NAME='channels' THEN
   channel := row_data->>'id'; actor := row_data->>'created_user_id';
   event_name := CASE WHEN TG_OP='INSERT' THEN 'channel.created' WHEN TG_OP='DELETE' OR (row_data->>'deleted_at') IS NOT NULL THEN 'channel.deleted' ELSE 'channel.updated' END;
 ELSE RETURN NULL;
 END IF;
 SELECT is_bot INTO is_bot_actor FROM users WHERE id=actor;
 envelope := jsonb_build_object('id',event_uuid,'version',1,'type',event_name,'occurred_at',CURRENT_TIMESTAMP,'actor_id',actor,'channel_id',channel,'data',row_data,'previous',old_data);
 FOR installation IN
 SELECT i.*,a.bot_user_id FROM app_installations i JOIN apps a ON a.id=i.app_id
 WHERE i.active AND a.status='installed'
 AND EXISTS(SELECT 1 FROM channel_user cu WHERE cu.channel_id=channel AND cu.user_id=a.bot_user_id)
 AND (CASE WHEN TG_TABLE_NAME IN('messages','message_reactions') THEN i.scopes::jsonb ? 'messages:read' ELSE i.scopes::jsonb ? 'channels:read' END)
 AND (i.manifest::jsonb->'events' ? event_name)
 AND (NOT COALESCE(is_bot_actor,false) OR COALESCE((i.manifest::jsonb->>'include_bot_events')::boolean,false))
 LOOP
 INSERT INTO app_deliveries(id,event_id,installation_id,channel_id,event_type,payload)
 VALUES(gen_random_uuid()::text,event_uuid,installation.id,channel,event_name,envelope::text);
 END LOOP;
 RETURN NULL;
END $$;
CREATE TRIGGER app_message_events AFTER INSERT OR UPDATE OR DELETE ON messages FOR EACH ROW EXECUTE FUNCTION enqueue_app_event();
CREATE TRIGGER app_reaction_events AFTER INSERT OR DELETE ON message_reactions FOR EACH ROW EXECUTE FUNCTION enqueue_app_event();
CREATE TRIGGER app_member_events AFTER INSERT OR DELETE ON channel_user FOR EACH ROW EXECUTE FUNCTION enqueue_app_event();
CREATE TRIGGER app_channel_events AFTER INSERT OR UPDATE OR DELETE ON channels FOR EACH ROW EXECUTE FUNCTION enqueue_app_event();
ALTER TABLE app_installations ADD COLUMN signing_secret text NOT NULL DEFAULT (gen_random_uuid()::text || gen_random_uuid()::text);
CREATE TABLE app_socket_tickets (
 ticket_hash text PRIMARY KEY,
 credential_id text NOT NULL REFERENCES app_credentials(id),
 expires_at timestamptz NOT NULL,
 used_at timestamptz
);

ALTER TABLE messages ADD COLUMN app_attachments text;
ALTER TABLE users ADD COLUMN bot_mentionable boolean NOT NULL DEFAULT false;
-- bot_dm_enabled: 利用者から DM を始められる Bot か（承認済み・dm_enabled・通知専用でない。POST /api/dms の
-- bot_can_chat と同じ条件）。新規 DM の宛先候補に出すかをクライアントが判断する（暗号化 DM には Bot を入れない）。
ALTER TABLE users ADD COLUMN bot_dm_enabled boolean NOT NULL DEFAULT false;
CREATE FUNCTION sync_app_profile() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 UPDATE users SET display_name=NEW.name,avatar_url=NEW.icon_url,
 bot_mentionable=(NEW.status='installed' AND NOT COALESCE((NEW.manifest::jsonb->>'notification_only')::boolean,false) AND COALESCE(NEW.manifest::jsonb->'scopes','[]'::jsonb) ? 'messages:read'),
 bot_dm_enabled=(NEW.status='installed' AND NOT COALESCE((NEW.manifest::jsonb->>'notification_only')::boolean,false) AND COALESCE((NEW.manifest::jsonb->>'dm_enabled')::boolean,false)),
 updated_at=CURRENT_TIMESTAMP WHERE id=NEW.bot_user_id;
 RETURN NULL;
END $$;
CREATE TRIGGER app_profile_updated AFTER UPDATE ON apps FOR EACH ROW EXECUTE FUNCTION sync_app_profile();
-- Mention and link events are selective; the complete message stream is optional.
CREATE FUNCTION enqueue_app_special_message() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE installation record; kind text; event_uuid text; envelope jsonb; kinds text[];
BEGIN
 FOR installation IN
 SELECT i.*,a.bot_user_id,u.user_name FROM app_installations i JOIN apps a ON a.id=i.app_id JOIN users u ON u.id=a.bot_user_id
 WHERE i.active AND a.status='installed' AND i.scopes::jsonb ? 'messages:read'
 AND EXISTS(SELECT 1 FROM channel_user cu WHERE cu.channel_id=NEW.channel_id AND cu.user_id=a.bot_user_id)
 AND (NOT (SELECT is_bot FROM users WHERE id=NEW.user_id) OR COALESCE((i.manifest::jsonb->>'include_bot_events')::boolean,false))
 LOOP
 kinds:=ARRAY[]::text[];
 IF iS_mention(NEW.content,installation.user_name) AND installation.manifest::jsonb->'events' ? 'app.mentioned' THEN kinds:=array_append(kinds,'app.mentioned'); END IF;
 IF installation.scopes::jsonb ? 'links:write' AND installation.manifest::jsonb->'events' ? 'link.shared' AND EXISTS(
 SELECT 1 FROM jsonb_array_elements_text(COALESCE(installation.manifest::jsonb->'link_domains','[]'::jsonb)) domain
 WHERE NEW.content ~ ('https://' || replace(domain.value,'.','[.]') || '([/:?#[:space:]]|$)')
 ) THEN kinds:=array_append(kinds,'link.shared'); END IF;
 FOREACH kind IN ARRAY kinds LOOP
 event_uuid:=gen_random_uuid()::text;
 envelope:=jsonb_build_object('id',event_uuid,'version',1,'type',kind,'occurred_at',CURRENT_TIMESTAMP,'actor_id',NEW.user_id,'channel_id',NEW.channel_id,'data',to_jsonb(NEW)-'display_data');
 INSERT INTO app_deliveries(id,event_id,installation_id,channel_id,event_type,payload) VALUES(gen_random_uuid()::text,event_uuid,installation.id,NEW.channel_id,kind,envelope::text);
 END LOOP;
 END LOOP; RETURN NULL;
END $$;
-- `:@username:` はアカウント絵文字（docs/account-emojis.md）で、メンションではない。通知の extract_mentions と同じく、
-- `@` の直前のコロンを区切りと認めない。宛先は表示（client-types/src/mfm.rs の mention、translate.rs の mention_len）と
-- 同じく、英数字と `._-@` の続く限りを 1 つとし、末尾の `.` と `@` を除いたものがユーザー名と一致するときだけ
-- メンションとみなす（`@name@host` はリモートアカウント宛てで、ローカルの `name` には当たらない）。
CREATE FUNCTION is_mention(content text, username text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
 SELECT content ~ ('(^|[^[:alnum:]_.@:-])@' || replace(username,'.','[.]') || '[.@]*($|[^[:alnum:]_.@-])')
$$;
CREATE FUNCTION mask_mention_urls(content text) RETURNS text LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $$
DECLARE
  chars text[] := string_to_array(content, NULL);
  n integer := cardinality(chars);
  closing text[] := '{}';
  depth integer;
  url_end integer := 0;
  ch text;
BEGIN
  -- 検索用。通知の mention_url_len と同じ範囲の @ を隠す。本文や Bot の is_mention は変更しない。
  FOR i IN 1..n LOOP
    IF i <= url_end THEN
      IF chars[i] = '@' THEN chars[i] := '/'; END IF;
    -- 可変長配列のスライスは先頭から位置を探し直す。展開済みの各要素を直接読む。
    ELSIF chars[i] IN ('h','H') AND chars[i+1] IN ('t','T')
        AND chars[i+2] IN ('t','T') AND chars[i+3] IN ('p','P')
        AND ((chars[i+4] = ':' AND chars[i+5] = '/' AND chars[i+6] = '/')
          OR (chars[i+4] IN ('s','S') AND chars[i+5] = ':' AND chars[i+6] = '/' AND chars[i+7] = '/')) THEN
      depth := 0;
      url_end := i - 1;
      FOR j IN i..n LOOP
        -- url_end は最後に括弧が釣り合った位置。最初の開き括弧から 1,024 文字を越えて探さない。
        EXIT WHEN j - (url_end + 1) > 1024;
        ch := chars[j];
        IF ch IN ('(', '[') THEN
          depth := depth + 1;
          closing[depth] := CASE ch WHEN '(' THEN ')' ELSE ']' END;
        ELSIF ch IN (')', ']') THEN
          EXIT WHEN depth = 0 OR closing[depth] <> ch;
          depth := depth - 1;
        ELSE
          EXIT WHEN ch COLLATE "C" !~ '^[a-zA-Z0-9._,/:%#@$&?!~=+-]$';
        END IF;
        IF depth = 0 THEN url_end := j; END IF;
      END LOOP;
    END IF;
  END LOOP;
  RETURN array_to_string(chars, '');
END;
$$;
CREATE TRIGGER app_special_message_events AFTER INSERT ON messages FOR EACH ROW EXECUTE FUNCTION enqueue_app_special_message();
CREATE FUNCTION enqueue_app_file() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE installation record; event_uuid text:=gen_random_uuid()::text;
BEGIN
 IF NEW.completed AND NOT OLD.completed THEN
 FOR installation IN SELECT i.* FROM app_installations i JOIN apps a ON a.id=i.app_id WHERE i.active AND a.status='installed' AND i.scopes::jsonb ? 'files:read' AND i.manifest::jsonb->'events' ? 'file.created' AND EXISTS(SELECT 1 FROM channel_user cu WHERE cu.channel_id=NEW.channel_id AND cu.user_id=a.bot_user_id)
 LOOP
 INSERT INTO app_deliveries(id,event_id,installation_id,channel_id,event_type,payload) VALUES(gen_random_uuid()::text,event_uuid,installation.id,NEW.channel_id,'file.created',jsonb_build_object('id',event_uuid,'version',1,'type','file.created','occurred_at',CURRENT_TIMESTAMP,'actor_id',NEW.user_id,'channel_id',NEW.channel_id,'data',jsonb_build_object('id',NEW.id,'name',NEW.name,'size_bytes',NEW.size_bytes,'content_type',NEW.content_type))::text);
 END LOOP;
 END IF; RETURN NULL;
END $$;
CREATE TRIGGER app_file_created AFTER UPDATE ON app_files FOR EACH ROW EXECUTE FUNCTION enqueue_app_file();
CREATE TABLE app_link_unfurls (
 message_id text NOT NULL REFERENCES messages(id),
 installation_id text NOT NULL REFERENCES app_installations(id),
 url text NOT NULL,
 card text NOT NULL,
 PRIMARY KEY(message_id,installation_id,url)
);
ALTER TABLE messages ADD COLUMN app_unfurls text;
CREATE TABLE app_responses (
 token_hash text PRIMARY KEY,
 installation_id text NOT NULL REFERENCES app_installations(id),
 user_id text NOT NULL REFERENCES users(id),
 channel_id text REFERENCES channels(id),
 expires_at timestamptz NOT NULL,
 used_at timestamptz
);
CREATE TABLE app_versions (
 app_id text NOT NULL REFERENCES apps(id),
 revision integer NOT NULL,
 manifest text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY(app_id,revision)
);
CREATE FUNCTION save_app_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO app_versions(app_id,revision,manifest) VALUES(NEW.id,NEW.revision,NEW.manifest) ON CONFLICT DO NOTHING;
 RETURN NULL;
END $$;
CREATE TRIGGER app_version_saved AFTER INSERT OR UPDATE ON apps FOR EACH ROW EXECUTE FUNCTION save_app_version();
CREATE FUNCTION enqueue_app_lifecycle() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE installation record; kind text; event_uuid text:=gen_random_uuid()::text;
BEGIN
 IF NEW.status=OLD.status OR NEW.status NOT IN('installed','disabled') THEN RETURN NULL; END IF;
 kind:=CASE WHEN NEW.status='installed' THEN 'app.installed' ELSE 'app.uninstalled' END;
 SELECT * INTO installation FROM app_installations WHERE app_id=NEW.id;
 IF installation.id IS NOT NULL AND installation.manifest::jsonb->'events' ? kind THEN
 INSERT INTO app_deliveries(id,event_id,installation_id,event_type,payload) VALUES(gen_random_uuid()::text,event_uuid,installation.id,kind,jsonb_build_object('id',event_uuid,'version',1,'type',kind,'occurred_at',CURRENT_TIMESTAMP,'actor_id',NEW.owner_id,'data',jsonb_build_object('app_id',NEW.id,'revision',NEW.revision))::text);
 END IF; RETURN NULL;
END $$;
CREATE TRIGGER app_lifecycle AFTER UPDATE ON apps FOR EACH ROW EXECUTE FUNCTION enqueue_app_lifecycle();

ALTER TABLE messages ADD COLUMN app_origin_id text REFERENCES apps(id);
ALTER TABLE messages ADD COLUMN mcp_app_name varchar(80);

-- Extended event sources, resource state and delivery authorization.
CREATE TABLE app_event_types(name text PRIMARY KEY, required_scope text, audience text NOT NULL);
INSERT INTO app_event_types VALUES('message.created','messages:read','channel');
INSERT INTO app_event_types VALUES('message.updated','messages:read','channel');
INSERT INTO app_event_types VALUES('message.deleted','messages:read','channel');
INSERT INTO app_event_types VALUES('message.replied','messages:read','channel');
INSERT INTO app_event_types VALUES('message.thread_broadcast','messages:read','channel');
INSERT INTO app_event_types VALUES('message.emote','messages:read','channel');
INSERT INTO app_event_types VALUES('channel.history_changed','messages:read','channel');
INSERT INTO app_event_types VALUES('user.typing','messages:read','channel');
INSERT INTO app_event_types VALUES('member.joined','channels:read','channel');
INSERT INTO app_event_types VALUES('member.left','channels:read','channel');
INSERT INTO app_event_types VALUES('channel.created','channels:read','channel');
INSERT INTO app_event_types VALUES('channel.updated','channels:read','channel');
INSERT INTO app_event_types VALUES('channel.deleted','channels:read','channel');
INSERT INTO app_event_types VALUES('channel.archived','channels:read','channel');
INSERT INTO app_event_types VALUES('channel.unarchived','channels:read','channel');
INSERT INTO app_event_types VALUES('channel.renamed','channels:read','channel');
INSERT INTO app_event_types VALUES('channel.purpose_changed','channels:read','channel');
INSERT INTO app_event_types VALUES('channel.topic_changed','channels:read','channel');
INSERT INTO app_event_types VALUES('channel.privacy_changed','channels:read','channel');
INSERT INTO app_event_types VALUES('channel.posting_permissions_changed','channels:read','channel');
INSERT INTO app_event_types VALUES('conversation.created','channels:read','channel');
INSERT INTO app_event_types VALUES('conversation.opened','channels:read','self');
INSERT INTO app_event_types VALUES('conversation.closed','channels:read','self');
INSERT INTO app_event_types VALUES('conversation.marked','channels:read','self');
INSERT INTO app_event_types VALUES('user.joined','users:read','workspace');
INSERT INTO app_event_types VALUES('user.changed','users:read','workspace');
INSERT INTO app_event_types VALUES('user.profile_changed','users:read','workspace');
INSERT INTO app_event_types VALUES('user.status_changed','users:read','workspace');
INSERT INTO app_event_types VALUES('user.presence_changed','users:read','workspace');
INSERT INTO app_event_types VALUES('user.guest_status_changed','users:read','workspace');
INSERT INTO app_event_types VALUES('bot.added','users:read','workspace');
INSERT INTO app_event_types VALUES('bot.changed','users:read','workspace');
INSERT INTO app_event_types VALUES('user.preferences_changed','preferences:read','self');
INSERT INTO app_event_types VALUES('user.manual_presence_changed','preferences:read','self');
INSERT INTO app_event_types VALUES('user.dnd_changed','preferences:read','self');
INSERT INTO app_event_types VALUES('user.dnd_changed_public','users:read','workspace');
INSERT INTO app_event_types VALUES('pin.added','pins:read','channel');
INSERT INTO app_event_types VALUES('pin.removed','pins:read','channel');
INSERT INTO app_event_types VALUES('star.added','stars:read','self');
INSERT INTO app_event_types VALUES('star.removed','stars:read','self');
INSERT INTO app_event_types VALUES('emoji.changed','emoji:read','workspace');
INSERT INTO app_event_types VALUES('usergroup.created','usergroups:read','workspace');
INSERT INTO app_event_types VALUES('usergroup.updated','usergroups:read','workspace');
INSERT INTO app_event_types VALUES('usergroup.members_changed','usergroups:read','workspace');
INSERT INTO app_event_types VALUES('usergroup.self_added','usergroups:read','self');
INSERT INTO app_event_types VALUES('usergroup.self_removed','usergroups:read','self');
INSERT INTO app_event_types VALUES('workspace.renamed','workspace:read','workspace');
INSERT INTO app_event_types VALUES('workspace.preferences_changed','workspace:read','workspace');
INSERT INTO app_event_types VALUES('workspace.profile_changed','workspace:read','workspace');
INSERT INTO app_event_types VALUES('workspace.profile_deleted','workspace:read','workspace');
INSERT INTO app_event_types VALUES('workspace.profile_reordered','workspace:read','workspace');
INSERT INTO app_event_types VALUES('app.requested','apps:read','workspace');
INSERT INTO app_event_types VALUES('app.deleted','apps:read','workspace');
INSERT INTO app_event_types VALUES('app.installed_workspace','apps:read','workspace');
INSERT INTO app_event_types VALUES('app.uninstalled_workspace','apps:read','workspace');
INSERT INTO app_event_types VALUES('commands.changed','apps:read','workspace');
INSERT INTO app_event_types VALUES('file.created','files:read','channel');
INSERT INTO app_event_types VALUES('file.changed','files:read','channel');
INSERT INTO app_event_types VALUES('file.deleted','files:read','channel');
INSERT INTO app_event_types VALUES('file.public','files:read','channel');
INSERT INTO app_event_types VALUES('file.shared','files:read','channel');
INSERT INTO app_event_types VALUES('file.unshared','files:read','channel');
INSERT INTO app_event_types VALUES('message.metadata_posted','metadata:read','channel');
INSERT INTO app_event_types VALUES('message.metadata_updated','metadata:read','channel');
INSERT INTO app_event_types VALUES('message.metadata_deleted','metadata:read','channel');
INSERT INTO app_event_types VALUES('invite.requested','invites:read','workspace');
INSERT INTO app_event_types VALUES('reminder.created','reminders:read','self');
INSERT INTO app_event_types VALUES('reminder.fired','reminders:read','self');
INSERT INTO app_event_types VALUES('app.installed',NULL,'app');
INSERT INTO app_event_types VALUES('app.uninstalled',NULL,'app');
INSERT INTO app_event_types VALUES('tokens.revoked',NULL,'app');
INSERT INTO app_event_types VALUES('assistant.started',NULL,'app');
INSERT INTO app_event_types VALUES('assistant.context_changed',NULL,'app');
INSERT INTO app_event_types VALUES('assistant.stopped',NULL,'app');
INSERT INTO app_event_types VALUES('assistant.title_changed',NULL,'app');
INSERT INTO app_event_types VALUES('app.context_changed',NULL,'app');
INSERT INTO app_event_types VALUES('user.connection_requested',NULL,'app');
INSERT INTO app_event_types VALUES('function.executed',NULL,'app');
INSERT INTO app_event_types VALUES('entity.details_requested',NULL,'app');
INSERT INTO app_event_types VALUES('entity.comments_requested',NULL,'app');
INSERT INTO app_event_types VALUES('app.rate_limited',NULL,'control');
INSERT INTO app_event_types VALUES('app.mentioned','messages:read','channel');
INSERT INTO app_event_types VALUES('reaction.added','messages:read','channel');
INSERT INTO app_event_types VALUES('reaction.removed','messages:read','channel');
INSERT INTO app_event_types VALUES('command.invoked',NULL,'app');
INSERT INTO app_event_types VALUES('action.invoked',NULL,'app');
INSERT INTO app_event_types VALUES('view.submitted',NULL,'app');
INSERT INTO app_event_types VALUES('shortcut.invoked',NULL,'app');
INSERT INTO app_event_types VALUES('link.shared','links:write','channel');
INSERT INTO app_event_types VALUES('home.opened',NULL,'app');
CREATE TABLE app_event_aliases(alias text NOT NULL,event text NOT NULL REFERENCES app_event_types(name),conversation_kind text NOT NULL,PRIMARY KEY(alias,event,conversation_kind));
INSERT INTO app_event_aliases VALUES('agent_session_stopped','assistant.stopped','any');
INSERT INTO app_event_aliases VALUES('agent_session_title_changed','assistant.title_changed','any');
INSERT INTO app_event_aliases VALUES('app_context_changed','app.context_changed','any');
INSERT INTO app_event_aliases VALUES('app_deleted','app.deleted','any');
INSERT INTO app_event_aliases VALUES('app_home_opened','home.opened','any');
INSERT INTO app_event_aliases VALUES('app_installed','app.installed_workspace','any');
INSERT INTO app_event_aliases VALUES('app_mention','app.mentioned','any');
INSERT INTO app_event_aliases VALUES('app_rate_limited','app.rate_limited','any');
INSERT INTO app_event_aliases VALUES('app_requested','app.requested','any');
INSERT INTO app_event_aliases VALUES('app_uninstalled','app.uninstalled','any');
INSERT INTO app_event_aliases VALUES('assistant_thread_context_changed','assistant.context_changed','any');
INSERT INTO app_event_aliases VALUES('assistant_thread_started','assistant.started','any');
INSERT INTO app_event_aliases VALUES('bot_added','bot.added','any');
INSERT INTO app_event_aliases VALUES('bot_changed','bot.changed','any');
INSERT INTO app_event_aliases VALUES('channel_archive','channel.archived','public');
INSERT INTO app_event_aliases VALUES('channel_created','channel.created','public');
INSERT INTO app_event_aliases VALUES('channel_deleted','channel.deleted','public');
INSERT INTO app_event_aliases VALUES('channel_history_changed','channel.history_changed','public');
INSERT INTO app_event_aliases VALUES('channel_joined','member.joined','public');
INSERT INTO app_event_aliases VALUES('channel_left','member.left','public');
INSERT INTO app_event_aliases VALUES('channel_marked','conversation.marked','public');
INSERT INTO app_event_aliases VALUES('channel_rename','channel.renamed','public');
INSERT INTO app_event_aliases VALUES('channel_unarchive','channel.unarchived','public');
INSERT INTO app_event_aliases VALUES('commands_changed','commands.changed','any');
INSERT INTO app_event_aliases VALUES('dnd_updated','user.dnd_changed','any');
INSERT INTO app_event_aliases VALUES('dnd_updated_user','user.dnd_changed_public','any');
INSERT INTO app_event_aliases VALUES('emoji_changed','emoji.changed','any');
INSERT INTO app_event_aliases VALUES('entity_comments_requested','entity.comments_requested','any');
INSERT INTO app_event_aliases VALUES('entity_details_requested','entity.details_requested','any');
INSERT INTO app_event_aliases VALUES('file_change','file.changed','any');
INSERT INTO app_event_aliases VALUES('file_created','file.created','any');
INSERT INTO app_event_aliases VALUES('file_deleted','file.deleted','any');
INSERT INTO app_event_aliases VALUES('file_public','file.public','any');
INSERT INTO app_event_aliases VALUES('file_shared','file.shared','any');
INSERT INTO app_event_aliases VALUES('file_unshared','file.unshared','any');
INSERT INTO app_event_aliases VALUES('function_executed','function.executed','any');
INSERT INTO app_event_aliases VALUES('group_archive','channel.archived','private');
INSERT INTO app_event_aliases VALUES('group_close','conversation.closed','private');
INSERT INTO app_event_aliases VALUES('group_deleted','channel.deleted','private');
INSERT INTO app_event_aliases VALUES('group_history_changed','channel.history_changed','private');
INSERT INTO app_event_aliases VALUES('group_joined','member.joined','private');
INSERT INTO app_event_aliases VALUES('group_left','member.left','private');
INSERT INTO app_event_aliases VALUES('group_marked','conversation.marked','private');
INSERT INTO app_event_aliases VALUES('group_open','conversation.opened','private');
INSERT INTO app_event_aliases VALUES('group_rename','channel.renamed','private');
INSERT INTO app_event_aliases VALUES('group_unarchive','channel.unarchived','private');
INSERT INTO app_event_aliases VALUES('im_close','conversation.closed','im');
INSERT INTO app_event_aliases VALUES('im_created','conversation.created','im');
INSERT INTO app_event_aliases VALUES('im_history_changed','channel.history_changed','im');
INSERT INTO app_event_aliases VALUES('im_marked','conversation.marked','im');
INSERT INTO app_event_aliases VALUES('im_open','conversation.opened','im');
INSERT INTO app_event_aliases VALUES('invite_requested','invite.requested','any');
INSERT INTO app_event_aliases VALUES('link_shared','link.shared','any');
INSERT INTO app_event_aliases VALUES('manual_presence_change','user.manual_presence_changed','any');
INSERT INTO app_event_aliases VALUES('member_joined_channel','member.joined','any');
INSERT INTO app_event_aliases VALUES('member_left_channel','member.left','any');
INSERT INTO app_event_aliases VALUES('message','message.created','any');
INSERT INTO app_event_aliases VALUES('message','message.updated','any');
INSERT INTO app_event_aliases VALUES('message','message.deleted','any');
INSERT INTO app_event_aliases VALUES('message','message.replied','any');
INSERT INTO app_event_aliases VALUES('message','message.thread_broadcast','any');
INSERT INTO app_event_aliases VALUES('message','message.emote','any');
INSERT INTO app_event_aliases VALUES('message.app_home','message.created','app_dm');
INSERT INTO app_event_aliases VALUES('message.app_home','message.updated','app_dm');
INSERT INTO app_event_aliases VALUES('message.app_home','message.deleted','app_dm');
INSERT INTO app_event_aliases VALUES('message.app_home','message.replied','app_dm');
INSERT INTO app_event_aliases VALUES('message.app_home','message.thread_broadcast','app_dm');
INSERT INTO app_event_aliases VALUES('message.app_home','message.emote','app_dm');
INSERT INTO app_event_aliases VALUES('message.channels','message.created','public');
INSERT INTO app_event_aliases VALUES('message.channels','message.updated','public');
INSERT INTO app_event_aliases VALUES('message.channels','message.deleted','public');
INSERT INTO app_event_aliases VALUES('message.channels','message.replied','public');
INSERT INTO app_event_aliases VALUES('message.channels','message.thread_broadcast','public');
INSERT INTO app_event_aliases VALUES('message.channels','message.emote','public');
INSERT INTO app_event_aliases VALUES('message.groups','message.created','private');
INSERT INTO app_event_aliases VALUES('message.groups','message.updated','private');
INSERT INTO app_event_aliases VALUES('message.groups','message.deleted','private');
INSERT INTO app_event_aliases VALUES('message.groups','message.replied','private');
INSERT INTO app_event_aliases VALUES('message.groups','message.thread_broadcast','private');
INSERT INTO app_event_aliases VALUES('message.groups','message.emote','private');
INSERT INTO app_event_aliases VALUES('message.im','message.created','im');
INSERT INTO app_event_aliases VALUES('message.im','message.updated','im');
INSERT INTO app_event_aliases VALUES('message.im','message.deleted','im');
INSERT INTO app_event_aliases VALUES('message.im','message.replied','im');
INSERT INTO app_event_aliases VALUES('message.im','message.thread_broadcast','im');
INSERT INTO app_event_aliases VALUES('message.im','message.emote','im');
INSERT INTO app_event_aliases VALUES('message.mpim','message.created','mpim');
INSERT INTO app_event_aliases VALUES('message.mpim','message.updated','mpim');
INSERT INTO app_event_aliases VALUES('message.mpim','message.deleted','mpim');
INSERT INTO app_event_aliases VALUES('message.mpim','message.replied','mpim');
INSERT INTO app_event_aliases VALUES('message.mpim','message.thread_broadcast','mpim');
INSERT INTO app_event_aliases VALUES('message.mpim','message.emote','mpim');
INSERT INTO app_event_aliases VALUES('message_metadata_deleted','message.metadata_deleted','any');
INSERT INTO app_event_aliases VALUES('message_metadata_posted','message.metadata_posted','any');
INSERT INTO app_event_aliases VALUES('message_metadata_updated','message.metadata_updated','any');
INSERT INTO app_event_aliases VALUES('pin_added','pin.added','any');
INSERT INTO app_event_aliases VALUES('pin_removed','pin.removed','any');
INSERT INTO app_event_aliases VALUES('pref_change','user.preferences_changed','any');
INSERT INTO app_event_aliases VALUES('presence_change','user.presence_changed','any');
INSERT INTO app_event_aliases VALUES('reaction_added','reaction.added','any');
INSERT INTO app_event_aliases VALUES('reaction_removed','reaction.removed','any');
INSERT INTO app_event_aliases VALUES('star_added','star.added','any');
INSERT INTO app_event_aliases VALUES('star_removed','star.removed','any');
INSERT INTO app_event_aliases VALUES('subteam_created','usergroup.created','any');
INSERT INTO app_event_aliases VALUES('subteam_members_changed','usergroup.members_changed','any');
INSERT INTO app_event_aliases VALUES('subteam_self_added','usergroup.self_added','any');
INSERT INTO app_event_aliases VALUES('subteam_self_removed','usergroup.self_removed','any');
INSERT INTO app_event_aliases VALUES('subteam_updated','usergroup.updated','any');
INSERT INTO app_event_aliases VALUES('team_join','user.joined','any');
INSERT INTO app_event_aliases VALUES('team_pref_change','workspace.preferences_changed','any');
INSERT INTO app_event_aliases VALUES('team_profile_change','workspace.profile_changed','any');
INSERT INTO app_event_aliases VALUES('team_profile_delete','workspace.profile_deleted','any');
INSERT INTO app_event_aliases VALUES('team_profile_reorder','workspace.profile_reordered','any');
INSERT INTO app_event_aliases VALUES('team_rename','workspace.renamed','any');
INSERT INTO app_event_aliases VALUES('tokens_revoked','tokens.revoked','any');
INSERT INTO app_event_aliases VALUES('user_change','user.changed','any');
INSERT INTO app_event_aliases VALUES('user_connection','user.connection_requested','any');
INSERT INTO app_event_aliases VALUES('user_guest_status_changed','user.guest_status_changed','any');
INSERT INTO app_event_aliases VALUES('user_profile_changed','user.profile_changed','any');
INSERT INTO app_event_aliases VALUES('user_status_changed','user.status_changed','any');
INSERT INTO app_event_aliases VALUES('user_typing','user.typing','any');
INSERT INTO app_event_aliases VALUES('message.assistant_app_thread','assistant.started','any');
INSERT INTO app_event_aliases VALUES('message.bot_message','message.created','bot');
INSERT INTO app_event_aliases VALUES('message.channel_archive','channel.archived','public');
INSERT INTO app_event_aliases VALUES('message.channel_convert_to_private','channel.privacy_changed','private');
INSERT INTO app_event_aliases VALUES('message.channel_convert_to_public','channel.privacy_changed','public');
INSERT INTO app_event_aliases VALUES('message.channel_join','member.joined','public');
INSERT INTO app_event_aliases VALUES('message.channel_leave','member.left','public');
INSERT INTO app_event_aliases VALUES('message.channel_name','channel.renamed','public');
INSERT INTO app_event_aliases VALUES('message.channel_posting_permissions','channel.posting_permissions_changed','public');
INSERT INTO app_event_aliases VALUES('message.channel_purpose','channel.purpose_changed','public');
INSERT INTO app_event_aliases VALUES('message.channel_topic','channel.topic_changed','public');
INSERT INTO app_event_aliases VALUES('message.channel_unarchive','channel.unarchived','public');
INSERT INTO app_event_aliases VALUES('message.file_mention','file.shared','any');
INSERT INTO app_event_aliases VALUES('message.file_share','file.shared','any');
INSERT INTO app_event_aliases VALUES('message.group_archive','channel.archived','private');
INSERT INTO app_event_aliases VALUES('message.group_join','member.joined','private');
INSERT INTO app_event_aliases VALUES('message.group_leave','member.left','private');
INSERT INTO app_event_aliases VALUES('message.group_name','channel.renamed','private');
INSERT INTO app_event_aliases VALUES('message.group_purpose','channel.purpose_changed','private');
INSERT INTO app_event_aliases VALUES('message.group_topic','channel.topic_changed','private');
INSERT INTO app_event_aliases VALUES('message.group_unarchive','channel.unarchived','private');
INSERT INTO app_event_aliases VALUES('message.me_message','message.emote','any');
INSERT INTO app_event_aliases VALUES('message.message_changed','message.updated','any');
INSERT INTO app_event_aliases VALUES('message.message_deleted','message.deleted','any');
INSERT INTO app_event_aliases VALUES('message.message_replied','message.replied','any');
INSERT INTO app_event_aliases VALUES('message.pinned_item','pin.added','any');
INSERT INTO app_event_aliases VALUES('message.reminder_add','reminder.created','any');
INSERT INTO app_event_aliases VALUES('message.reply_broadcast','message.thread_broadcast','any');
INSERT INTO app_event_aliases VALUES('message.thread_broadcast','message.thread_broadcast','any');
INSERT INTO app_event_aliases VALUES('message.unpinned_item','pin.removed','any');

ALTER TABLE users ADD COLUMN is_guest boolean NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN guest_kind text NOT NULL DEFAULT 'none' CHECK(guest_kind IN('none','single','multi','deactivated'));
ALTER TABLE users ADD COLUMN is_deactivated boolean NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN status_text text NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN status_emoji text NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN status_expires_at timestamptz;
-- Own-profile revision: every own-profile PATCH bumps it; `base_rev` rejects stale saves (docs/user-status.md).
ALTER TABLE users ADD COLUMN profile_rev bigint NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN profile_fields text NOT NULL DEFAULT '{}';
CREATE TABLE user_oidc_names (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  display_name varchar(255) NOT NULL
);
ALTER TABLE channels ADD COLUMN topic text NOT NULL DEFAULT '';
ALTER TABLE channels ADD COLUMN posting_policy text NOT NULL DEFAULT 'members' CHECK(posting_policy IN('members','managers'));
ALTER TABLE messages ADD COLUMN message_kind text NOT NULL DEFAULT 'message' CHECK(message_kind IN('message','emote'));
ALTER TABLE messages ADD COLUMN broadcast boolean NOT NULL DEFAULT false;
ALTER TABLE messages ADD COLUMN metadata text;
ALTER TABLE apps ADD COLUMN deleted_at timestamptz;
ALTER TABLE app_installations ADD COLUMN endpoint_verified_at timestamptz;
ALTER TABLE app_deliveries ADD COLUMN required_scope text;
ALTER TABLE app_deliveries ADD COLUMN subject_user_id text REFERENCES users(id);
ALTER TABLE app_deliveries ADD COLUMN access_user_id text REFERENCES users(id);
ALTER TABLE app_deliveries ADD COLUMN allow_departed boolean NOT NULL DEFAULT false;
-- 利用者の操作・投稿で起きたイベントの操作者（payload の actor_id と同じ）。参加していない Bot への
-- 自分宛ての配信（app_addressed_access）は、claim 時にこの利用者が今もチャンネルを見られるかを確かめる。
-- access_user_id と同じく、ユーザー行のロックで書き込みが詰まらないよう外部キーは付けない。
ALTER TABLE app_deliveries ADD COLUMN actor_id text;
-- app.mentioned を積んだとき、本文が明確にその Bot 宛て（is_addressed_mention）だったか。ほかのイベントは NULL。
-- Bot が参加していないときの配信（app_delivery_allowed）は、true の行だけを渡す。
ALTER TABLE app_deliveries ADD COLUMN mention_addressed boolean;
CREATE TABLE app_event_limits(installation_id text NOT NULL REFERENCES app_installations(id),window_start timestamptz NOT NULL,events bigint NOT NULL DEFAULT 0,PRIMARY KEY(installation_id,window_start));
CREATE TABLE user_event_settings(
 user_id text PRIMARY KEY REFERENCES users(id),preferences text NOT NULL DEFAULT '{}',
 presence text NOT NULL DEFAULT 'away' CHECK(presence IN('active','away')),
 presence_override text NOT NULL DEFAULT 'auto' CHECK(presence_override IN('auto','away')),
 active_until timestamptz,dnd_until timestamptz,
 -- When the latest notification pause was ended early by a save (server time); null otherwise.
 dnd_resumed_at timestamptz
);
-- 利用者のタイムゾーン（IANA 名）。行がなければ端末からの自動設定とみなす。個人情報なので、users の行を消すときは一緒に消す。
CREATE TABLE user_time_zones(
 user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
 time_zone text NOT NULL CHECK(time_zone<>'' AND length(time_zone)<=64),
 automatic boolean NOT NULL DEFAULT true,updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE conversation_views(user_id text NOT NULL REFERENCES users(id),channel_id text NOT NULL REFERENCES channels(id),is_open boolean NOT NULL DEFAULT true,PRIMARY KEY(user_id,channel_id));
CREATE TABLE channel_pins(channel_id text NOT NULL REFERENCES channels(id),item_type text NOT NULL CHECK(item_type IN('message','file')),item_id text NOT NULL,created_by text NOT NULL REFERENCES users(id),created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(channel_id,item_type,item_id));
CREATE TABLE saved_items(user_id text NOT NULL REFERENCES users(id),item_type text NOT NULL CHECK(item_type IN('message','channel','file')),item_id text NOT NULL,channel_id text REFERENCES channels(id),created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(user_id,item_type,item_id));
CREATE TABLE workspace_emojis(width integer,height integer,image_id text,name text PRIMARY KEY,url text NOT NULL,created_by text NOT NULL REFERENCES users(id),updated_at timestamptz NOT NULL DEFAULT now(),category text NOT NULL DEFAULT '',aliases jsonb NOT NULL DEFAULT '[]'::jsonb);
CREATE TABLE workspace_settings(id text PRIMARY KEY CHECK(id='workspace'),name text NOT NULL DEFAULT 'Zoo',preferences text NOT NULL DEFAULT '{}',profile_fields text NOT NULL DEFAULT '[]',theme_topics jsonb NOT NULL DEFAULT '[]');
INSERT INTO workspace_settings(id) VALUES('workspace');
CREATE TABLE usergroups(id text PRIMARY KEY,name text NOT NULL,handle text NOT NULL UNIQUE,description text NOT NULL DEFAULT '',active boolean NOT NULL DEFAULT true,created_by text NOT NULL REFERENCES users(id),created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE usergroup_members(group_id text NOT NULL REFERENCES usergroups(id),user_id text NOT NULL REFERENCES users(id),PRIMARY KEY(group_id,user_id));
CREATE TABLE workspace_invite_requests(id text PRIMARY KEY,email text NOT NULL,requested_by text NOT NULL REFERENCES users(id),channel_id text REFERENCES channels(id),status text NOT NULL DEFAULT 'pending' CHECK(status IN('pending','approved','rejected')),resolved_by text REFERENCES users(id),created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE user_reminders(id text PRIMARY KEY,user_id text NOT NULL REFERENCES users(id),channel_id text REFERENCES channels(id),content text NOT NULL,due_at timestamptz NOT NULL,fired_at timestamptz,completed_at timestamptz);
CREATE INDEX reminders_due ON user_reminders(due_at) WHERE fired_at IS NULL AND completed_at IS NULL;
CREATE TABLE assistant_sessions(id text PRIMARY KEY,installation_id text NOT NULL REFERENCES app_installations(id),user_id text NOT NULL REFERENCES users(id),actor_id text NOT NULL REFERENCES users(id),channel_id text NOT NULL REFERENCES channels(id),parent_id text REFERENCES messages(id),title text NOT NULL DEFAULT '',context text NOT NULL DEFAULT '{}',state text NOT NULL DEFAULT 'running' CHECK(state IN('running','stopped')),created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE app_view_contexts(installation_id text NOT NULL REFERENCES app_installations(id),user_id text NOT NULL REFERENCES users(id),channel_id text REFERENCES channels(id),context text NOT NULL DEFAULT '{}',PRIMARY KEY(installation_id,user_id));
CREATE TABLE app_user_connections(installation_id text NOT NULL REFERENCES app_installations(id),user_id text NOT NULL REFERENCES users(id),state text NOT NULL CHECK(state IN('requested','connected','disconnected')),PRIMARY KEY(installation_id,user_id));
CREATE TABLE app_function_executions(id text PRIMARY KEY,installation_id text NOT NULL REFERENCES app_installations(id),actor_id text NOT NULL REFERENCES users(id),channel_id text REFERENCES channels(id),name text NOT NULL,inputs text NOT NULL DEFAULT '{}',outputs text,error text,state text NOT NULL DEFAULT 'pending' CHECK(state IN('pending','completed','failed')),created_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE app_files ADD COLUMN description text NOT NULL DEFAULT '';
ALTER TABLE app_files ADD COLUMN deleted_at timestamptz;
ALTER TABLE app_files ADD COLUMN public_token_hash text UNIQUE;
CREATE TABLE app_file_shares(file_id text NOT NULL REFERENCES app_files(id),channel_id text NOT NULL REFERENCES channels(id),created_by text NOT NULL REFERENCES users(id),PRIMARY KEY(file_id,channel_id));
INSERT INTO app_file_shares SELECT id,channel_id,user_id FROM app_files WHERE completed;

-- A subscription may use native names or documented Slack semantic aliases.
CREATE FUNCTION app_event_matches(manifest text,event_name text,channel text,actor text,identity text DEFAULT NULL) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT COALESCE(manifest::jsonb->'events' ? event_name,false) OR EXISTS(
  SELECT 1 FROM app_event_aliases x WHERE x.event=event_name AND manifest::jsonb->'events' ? x.alias AND (x.alias NOT IN('channel_joined','channel_left','group_joined','group_left') OR actor=identity) AND (
   x.conversation_kind='any' OR
   x.conversation_kind='bot' AND EXISTS(SELECT 1 FROM users WHERE id=actor AND is_bot) OR
   EXISTS(SELECT 1 FROM channels c WHERE c.id=channel AND (
    x.conversation_kind='public' AND NOT c.is_private AND NOT c.is_dm OR
    x.conversation_kind='private' AND c.is_private AND NOT c.is_dm OR
    (x.conversation_kind='im' OR x.conversation_kind='app_dm' AND EXISTS(SELECT 1 FROM channel_user cu JOIN users u ON u.id=cu.user_id WHERE cu.channel_id=c.id AND u.is_bot AND u.id=identity)) AND c.is_dm AND (SELECT count(*) FROM channel_user cu WHERE cu.channel_id=c.id)<=2 OR
    x.conversation_kind='mpim' AND c.is_dm AND (SELECT count(*) FROM channel_user cu WHERE cu.channel_id=c.id)>2
   ))
  )
 )
$$;

-- Find an identity that still grants access. Personal events require that exact user's consent.
CREATE FUNCTION app_event_access(installation text,scope_name text,channel text,subject text,departed text DEFAULT NULL,terminal boolean DEFAULT false,event_name text DEFAULT NULL,actor text DEFAULT NULL) RETURNS text LANGUAGE sql STABLE AS $$
 SELECT identity.user_id FROM app_installations i JOIN apps a ON a.id=i.app_id
 CROSS JOIN LATERAL (
  SELECT a.bot_user_id AS user_id,true AS bot
  UNION ALL
  SELECT t.user_id,false FROM app_credentials t JOIN users u ON u.id=t.user_id
   WHERE t.installation_id=i.id AND t.revoked_at IS NULL AND t.expires_at>now() AND NOT u.is_deactivated
   AND (scope_name IS NULL OR t.scopes::jsonb ? scope_name)
 ) identity
 WHERE i.id=installation AND ((i.active AND a.status='installed' AND a.deleted_at IS NULL) OR terminal AND scope_name IS NULL)
 AND (scope_name IS NULL OR i.scopes::jsonb ? scope_name)
 AND (subject IS NULL OR identity.user_id=subject)
 AND (channel IS NULL OR EXISTS(SELECT 1 FROM channels c WHERE c.id=channel
  AND (c.deleted_at IS NULL OR terminal)
  AND (identity.user_id=departed OR scope_name='channels:read' AND NOT c.is_private AND NOT c.is_dm AND NOT EXISTS(SELECT 1 FROM users WHERE id=identity.user_id AND is_guest) OR EXISTS(SELECT 1 FROM channel_user cu WHERE cu.channel_id=c.id AND cu.user_id=identity.user_id))))
 ORDER BY identity.bot DESC LIMIT 1
$$;

CREATE FUNCTION app_emit(event_name text,event_data jsonb,actor text,channel text DEFAULT NULL,subject text DEFAULT NULL,target_installation text DEFAULT NULL,departed text DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
DECLARE definition app_event_types; installation record; identity text; effective_subject text; event_uuid text:=md5(CASE WHEN event_name='app.rate_limited' THEN date_trunc('hour',now())::text||COALESCE(target_installation,'') ELSE pg_current_xact_id()::text||event_data::text||COALESCE(actor,'')||COALESCE(channel,'')||COALESCE(subject,'') END||event_name)::uuid::text; count_now bigint; terminal boolean; envelope jsonb;
BEGIN
 SELECT * INTO STRICT definition FROM app_event_types WHERE name=event_name;
 terminal:=event_name IN('app.uninstalled','app.deleted','tokens.revoked','channel.deleted');
 FOR installation IN SELECT i.*,a.bot_user_id FROM app_installations i JOIN apps a ON a.id=i.app_id
 WHERE (target_installation IS NULL OR i.id=target_installation)
 AND (definition.audience NOT IN('app','control') OR target_installation IS NOT NULL)
 AND (app_event_matches(i.manifest,event_name,channel,actor,app_event_access(i.id,definition.required_scope,channel,subject,departed,terminal))
 OR event_name IN('member.joined','member.left') AND app_event_access(i.id,definition.required_scope,channel,actor,departed,terminal)=actor AND app_event_matches(i.manifest,event_name,channel,actor,actor))
 LOOP
  identity:=app_event_access(installation.id,definition.required_scope,channel,subject,departed,terminal);
  effective_subject:=subject;
  IF NOT app_event_matches(installation.manifest,event_name,channel,actor,identity) THEN
   effective_subject:=actor;
   identity:=app_event_access(installation.id,definition.required_scope,channel,effective_subject,departed,terminal);
  END IF;
  IF identity IS NULL THEN CONTINUE; END IF;
  -- Suppression applies only to bot-authored message/typing loops, never channel or bot lifecycle changes.
  IF (event_name LIKE 'message.%' OR event_name IN('app.mentioned','user.typing'))
   AND EXISTS(SELECT 1 FROM users WHERE id=actor AND is_bot)
   AND NOT COALESCE((installation.manifest::jsonb->>'include_bot_events')::boolean,false)
   AND NOT COALESCE(installation.manifest::jsonb->'events' ? 'message.bot_message',false) THEN CONTINUE; END IF;
  IF EXISTS(SELECT 1 FROM app_deliveries WHERE installation_id=installation.id AND event_id=event_uuid) THEN CONTINUE; END IF;
  IF event_name<>'app.rate_limited' THEN
   -- Append-only accounting avoids taking installation locks in source transactions.
   SELECT COALESCE((SELECT events FROM app_event_limits WHERE installation_id=installation.id AND window_start=date_trunc('hour',now())),0)+count(*)+1 INTO count_now
    FROM app_deliveries WHERE installation_id=installation.id AND created_at>=date_trunc('hour',now()) AND event_type<>'app.rate_limited';
   IF count_now>30000 THEN
    IF app_event_matches(installation.manifest,'app.rate_limited',NULL,NULL) THEN
     PERFORM app_emit('app.rate_limited',jsonb_build_object('installation_id',installation.id,'window_start',date_trunc('hour',now()),'limit',30000),NULL,NULL,NULL,installation.id);
    END IF;
    CONTINUE;
   END IF;
  END IF;
  envelope:=jsonb_build_object('id',event_uuid,'version',1,'type',event_name,'occurred_at',now(),'actor_id',actor,'channel_id',channel,'subject_user_id',effective_subject,'data',event_data);
  INSERT INTO app_deliveries(id,event_id,installation_id,channel_id,event_type,payload,required_scope,subject_user_id,access_user_id,allow_departed)
   VALUES(gen_random_uuid()::text,event_uuid,installation.id,channel,event_name,envelope::text,definition.required_scope,effective_subject,identity,COALESCE(identity=departed,false)) ON CONFLICT(installation_id,event_id) DO NOTHING;
 END LOOP;
END $$;

CREATE FUNCTION app_delivery_allowed(delivery app_deliveries) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT app_event_access(delivery.installation_id,
 COALESCE(delivery.required_scope,(SELECT required_scope FROM app_event_types WHERE name=delivery.event_type)),
 delivery.channel_id,delivery.subject_user_id,
 CASE WHEN delivery.allow_departed THEN delivery.access_user_id END,
 delivery.event_type IN('app.uninstalled','app.deleted','tokens.revoked','channel.deleted'),
 delivery.event_type,delivery.actor_id) IS NOT NULL
$$;

-- Source events commit with their mutations; no endpoint can publish arbitrary events.
DROP TRIGGER app_message_events ON messages;
DROP TRIGGER app_reaction_events ON message_reactions;
DROP TRIGGER app_member_events ON channel_user;
DROP TRIGGER app_channel_events ON channels;
DROP TRIGGER app_special_message_events ON messages;
DROP TRIGGER app_file_created ON app_files;
DROP TRIGGER app_lifecycle ON apps;

CREATE FUNCTION app_message_options() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE options jsonb:=COALESCE(NULLIF(current_setting('zoo.message_options',true),''),'{}')::jsonb;
BEGIN
 NEW.message_kind:=COALESCE(options->>'kind','message');
 NEW.broadcast:=COALESCE((options->>'broadcast')::boolean,false);
 NEW.metadata:=CASE WHEN options ? 'metadata' AND options->'metadata'<>'null'::jsonb THEN (options->'metadata')::text END;
 RETURN NEW;
END $$;
CREATE TRIGGER app_message_options BEFORE INSERT ON messages FOR EACH ROW EXECUTE FUNCTION app_message_options();
CREATE FUNCTION app_message_events_v2() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE data jsonb; row_data jsonb; old_data jsonb; installation record;
BEGIN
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
   IF is_mention(NEW.content,installation.user_name) THEN PERFORM app_emit('app.mentioned',data,NEW.user_id,NEW.channel_id,NULL,installation.id);END IF;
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
CREATE TRIGGER app_message_events AFTER INSERT OR UPDATE OR DELETE ON messages FOR EACH ROW EXECUTE FUNCTION app_message_events_v2();
CREATE FUNCTION app_channel_events_v2() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE row_data jsonb:=CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;channel text:=row_data->>'id';actor text:=COALESCE(NULLIF(current_setting('zoo.actor_id',true),''),row_data->>'created_user_id');
BEGIN
 IF TG_OP='INSERT' AND NOT NEW.is_private AND NOT NEW.is_dm THEN
  PERFORM app_emit(CASE WHEN NEW.is_dm THEN 'conversation.created' ELSE 'channel.created' END,row_data,actor,channel);
 ELSIF TG_OP='INSERT' THEN NULL;
 ELSIF TG_OP='DELETE' OR row_data->>'deleted_at' IS NOT NULL AND to_jsonb(OLD)->>'deleted_at' IS NULL THEN
  PERFORM app_emit('channel.deleted',row_data,actor,channel);
 ELSE
  IF OLD.archive_at IS DISTINCT FROM NEW.archive_at THEN PERFORM app_emit(CASE WHEN NEW.archive_at IS NULL THEN 'channel.unarchived' ELSE 'channel.archived' END,row_data,actor,channel);END IF;
  IF OLD.channel_name<>NEW.channel_name THEN PERFORM app_emit('channel.renamed',row_data||jsonb_build_object('previous_name',OLD.channel_name),actor,channel);END IF;
  IF OLD.description IS DISTINCT FROM NEW.description THEN PERFORM app_emit('channel.purpose_changed',row_data,actor,channel);END IF;
  IF OLD.topic IS DISTINCT FROM NEW.topic THEN PERFORM app_emit('channel.topic_changed',row_data,actor,channel);END IF;
  IF OLD.is_private<>NEW.is_private THEN PERFORM app_emit('channel.privacy_changed',row_data||jsonb_build_object('previous_is_private',OLD.is_private),actor,channel);END IF;
  IF OLD.posting_policy<>NEW.posting_policy THEN PERFORM app_emit('channel.posting_permissions_changed',row_data,actor,channel);END IF;
  IF to_jsonb(OLD) IS DISTINCT FROM row_data THEN PERFORM app_emit('channel.updated',row_data,actor,channel);END IF;
 END IF;
 RETURN NULL;
END $$;
CREATE TRIGGER app_channel_events AFTER INSERT OR UPDATE OR DELETE ON channels FOR EACH ROW EXECUTE FUNCTION app_channel_events_v2();
CREATE FUNCTION app_member_events_v2() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE row_data jsonb:=CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
BEGIN
 PERFORM app_emit(CASE WHEN TG_OP='DELETE' THEN 'member.left' ELSE 'member.joined' END,row_data,row_data->>'user_id',row_data->>'channel_id',NULL,NULL,CASE WHEN TG_OP='DELETE' THEN row_data->>'user_id' END);
 IF TG_OP='INSERT' THEN
  PERFORM app_emit(CASE WHEN c.is_dm THEN 'conversation.created' ELSE 'channel.created' END,to_jsonb(c),c.created_user_id,c.id) FROM channels c WHERE c.id=NEW.channel_id AND (c.is_private OR c.is_dm) AND c.created_at >= date_trunc('millisecond',transaction_timestamp() AT TIME ZONE 'UTC');
 END IF;
 RETURN CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END;
END $$;
-- BEFORE DELETE captures the last member's access before it disappears.
CREATE TRIGGER app_member_deleted BEFORE DELETE ON channel_user FOR EACH ROW EXECUTE FUNCTION app_member_events_v2();
CREATE TRIGGER app_member_events AFTER INSERT ON channel_user FOR EACH ROW EXECUTE FUNCTION app_member_events_v2();

CREATE FUNCTION app_reaction_events_v2() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE data jsonb:=CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;channel text;
BEGIN
 SELECT channel_id INTO channel FROM messages WHERE id=data->>'message_id';
 PERFORM app_emit(CASE WHEN TG_OP='DELETE' THEN 'reaction.removed' ELSE 'reaction.added' END,data,data->>'user_id',channel);
 RETURN NULL;
END $$;
CREATE TRIGGER app_reaction_events AFTER INSERT OR DELETE ON message_reactions FOR EACH ROW EXECUTE FUNCTION app_reaction_events_v2();
CREATE FUNCTION app_typing_events() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' OR OLD.expires_at<=now() OR NEW.parent_id IS DISTINCT FROM OLD.parent_id THEN
  PERFORM app_emit('user.typing',jsonb_build_object('user_id',NEW.user_id,'parent_id',NEW.parent_id,'expires_at',NEW.expires_at),NEW.user_id,NEW.channel_id);
 END IF;RETURN NULL;
END $$;
CREATE TRIGGER app_typing_events AFTER INSERT OR UPDATE ON typing_presence FOR EACH ROW EXECUTE FUNCTION app_typing_events();
CREATE FUNCTION app_read_events() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' OR NEW.last_read_at IS DISTINCT FROM OLD.last_read_at THEN PERFORM app_emit('conversation.marked',jsonb_build_object('last_read_at',NEW.last_read_at),NEW.user_id,NEW.channel_id,NEW.user_id);END IF;RETURN NULL;
END $$;
CREATE TRIGGER app_read_events AFTER INSERT OR UPDATE ON channel_read_states FOR EACH ROW EXECUTE FUNCTION app_read_events();
CREATE FUNCTION app_view_events() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' OR NEW.is_open IS DISTINCT FROM OLD.is_open THEN PERFORM app_emit(CASE WHEN NEW.is_open THEN 'conversation.opened' ELSE 'conversation.closed' END,jsonb_build_object('user_id',NEW.user_id,'is_open',NEW.is_open),NEW.user_id,NEW.channel_id,NEW.user_id);END IF;RETURN NULL;
END $$;
CREATE TRIGGER app_view_events AFTER INSERT OR UPDATE ON conversation_views FOR EACH ROW EXECUTE FUNCTION app_view_events();
CREATE FUNCTION app_guest_rules() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 NEW.is_guest:=NEW.guest_kind<>'none';NEW.is_deactivated:=NEW.guest_kind='deactivated';
 IF NEW.guest_kind='single' AND (SELECT count(*) FROM channel_user cu JOIN channels c ON c.id=cu.channel_id WHERE cu.user_id=NEW.id AND NOT c.is_dm AND c.deleted_at IS NULL)>1 THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Single-channel guests can join only one channel';END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER app_guest_rules BEFORE INSERT OR UPDATE OF guest_kind ON users FOR EACH ROW EXECUTE FUNCTION app_guest_rules();
CREATE FUNCTION app_guest_membership_rules() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM users WHERE id=NEW.user_id AND guest_kind='single') THEN PERFORM 1 FROM users WHERE id=NEW.user_id FOR NO KEY UPDATE;END IF;
 IF EXISTS(SELECT 1 FROM users WHERE id=NEW.user_id AND guest_kind='single')
 AND EXISTS(SELECT 1 FROM channels WHERE id=NEW.channel_id AND NOT is_dm)
 AND EXISTS(SELECT 1 FROM channel_user cu JOIN channels c ON c.id=cu.channel_id WHERE cu.user_id=NEW.user_id AND cu.channel_id<>NEW.channel_id AND NOT c.is_dm AND c.deleted_at IS NULL) THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='Single-channel guests can join only one channel';END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER app_guest_membership_rules BEFORE INSERT ON channel_user FOR EACH ROW EXECUTE FUNCTION app_guest_membership_rules();
CREATE FUNCTION app_user_events() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE data jsonb:=jsonb_build_object('id',NEW.id,'user_name',NEW.user_name,'display_name',NEW.display_name,'is_bot',NEW.is_bot,'app_id',NEW.app_id,'avatar_url',NEW.avatar_url,'guest_kind',NEW.guest_kind,'status_text',NEW.status_text,'status_emoji',NEW.status_emoji,'status_expires_at',NEW.status_expires_at,'profile_fields',NEW.profile_fields::jsonb);
BEGIN
 IF TG_OP='INSERT' AND NOT NEW.is_bot THEN PERFORM app_emit('user.joined',data,NEW.id);
 ELSIF TG_OP='UPDATE' THEN
  IF NEW.is_bot AND OLD.app_id IS NULL AND NEW.app_id IS NOT NULL THEN PERFORM app_emit('bot.added',data,NEW.id);
  ELSIF (to_jsonb(NEW)-'updated_at'-'profile_rev') IS DISTINCT FROM (to_jsonb(OLD)-'updated_at'-'profile_rev') THEN
   PERFORM app_emit(CASE WHEN NEW.is_bot THEN 'bot.changed' ELSE 'user.changed' END,data,NEW.id);
  END IF;
  IF NOT NEW.is_bot AND (NEW.display_name,NEW.user_name,NEW.avatar_url,NEW.profile_fields) IS DISTINCT FROM (OLD.display_name,OLD.user_name,OLD.avatar_url,OLD.profile_fields) THEN PERFORM app_emit('user.profile_changed',data,NEW.id);END IF;
  IF (NEW.status_text,NEW.status_emoji,NEW.status_expires_at) IS DISTINCT FROM (OLD.status_text,OLD.status_emoji,OLD.status_expires_at) THEN PERFORM app_emit('user.status_changed',data,NEW.id);END IF;
  IF OLD.guest_kind<>NEW.guest_kind THEN PERFORM app_emit('user.guest_status_changed',data||jsonb_build_object('previous_guest_kind',OLD.guest_kind),NEW.id);END IF;
 END IF;RETURN NULL;
END $$;
CREATE TRIGGER app_user_events AFTER INSERT OR UPDATE ON users FOR EACH ROW EXECUTE FUNCTION app_user_events();
CREATE FUNCTION app_user_setting_events() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' OR NEW.preferences IS DISTINCT FROM OLD.preferences THEN PERFORM app_emit('user.preferences_changed',NEW.preferences::jsonb,NEW.user_id,NULL,NEW.user_id);END IF;
 IF TG_OP='INSERT' OR NEW.presence<>OLD.presence THEN PERFORM app_emit('user.presence_changed',jsonb_build_object('user_id',NEW.user_id,'presence',NEW.presence),NEW.user_id);END IF;
 IF TG_OP='INSERT' OR NEW.presence_override<>OLD.presence_override THEN PERFORM app_emit('user.manual_presence_changed',jsonb_build_object('presence',NEW.presence_override),NEW.user_id,NULL,NEW.user_id);END IF;
 IF TG_OP='INSERT' AND NEW.dnd_until IS NOT NULL OR TG_OP='UPDATE' AND NEW.dnd_until IS DISTINCT FROM OLD.dnd_until THEN
  PERFORM app_emit('user.dnd_changed',jsonb_build_object('user_id',NEW.user_id,'dnd_until',NEW.dnd_until,'enabled',COALESCE(NEW.dnd_until>now(),false)),NEW.user_id,NULL,NEW.user_id);
  PERFORM app_emit('user.dnd_changed_public',jsonb_build_object('user_id',NEW.user_id,'enabled',COALESCE(NEW.dnd_until>now(),false)),NEW.user_id);
 END IF;RETURN NULL;
END $$;
CREATE TRIGGER app_user_setting_events AFTER INSERT OR UPDATE ON user_event_settings FOR EACH ROW EXECUTE FUNCTION app_user_setting_events();
CREATE FUNCTION app_collection_events() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE data jsonb:=CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;kind text;actor text;subject text;channel text;
BEGIN
 IF TG_OP='UPDATE' AND to_jsonb(OLD)=data THEN RETURN NULL;END IF;
 IF TG_TABLE_NAME='channel_pins' THEN kind:=CASE WHEN TG_OP='DELETE' THEN 'pin.removed' ELSE 'pin.added' END;actor:=data->>'created_by';channel:=data->>'channel_id';
 ELSIF TG_TABLE_NAME='saved_items' THEN kind:=CASE WHEN TG_OP='DELETE' THEN 'star.removed' ELSE 'star.added' END;actor:=data->>'user_id';subject:=actor;channel:=data->>'channel_id';
 ELSIF TG_TABLE_NAME='workspace_emojis' THEN kind:='emoji.changed';actor:=data->>'created_by';data:=data||jsonb_build_object('subtype',CASE WHEN TG_OP='DELETE' THEN 'remove' WHEN TG_OP='INSERT' THEN 'add' ELSE 'change' END);
 ELSIF TG_TABLE_NAME='workspace_invite_requests' THEN IF TG_OP<>'INSERT' THEN RETURN NULL;END IF;kind:='invite.requested';actor:=data->>'requested_by';
 ELSIF TG_TABLE_NAME='usergroups' THEN kind:=CASE WHEN TG_OP='INSERT' THEN 'usergroup.created' ELSE 'usergroup.updated' END;actor:=data->>'created_by';
 END IF;
 PERFORM app_emit(kind,data,actor,channel,subject);RETURN NULL;
END $$;
CREATE TRIGGER app_pin_events AFTER INSERT OR DELETE ON channel_pins FOR EACH ROW EXECUTE FUNCTION app_collection_events();
CREATE TRIGGER app_star_events AFTER INSERT OR DELETE ON saved_items FOR EACH ROW EXECUTE FUNCTION app_collection_events();
CREATE TRIGGER app_emoji_events AFTER INSERT OR UPDATE OR DELETE ON workspace_emojis FOR EACH ROW EXECUTE FUNCTION app_collection_events();
CREATE TRIGGER app_invite_events AFTER INSERT ON workspace_invite_requests FOR EACH ROW EXECUTE FUNCTION app_collection_events();
CREATE TRIGGER app_usergroup_events AFTER INSERT OR UPDATE ON usergroups FOR EACH ROW EXECUTE FUNCTION app_collection_events();
CREATE FUNCTION app_group_member_events() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE data jsonb:=CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
BEGIN
 PERFORM app_emit('usergroup.members_changed',data||jsonb_build_object('added',CASE WHEN TG_OP='INSERT' THEN jsonb_build_array(data->>'user_id') ELSE '[]'::jsonb END,'removed',CASE WHEN TG_OP='DELETE' THEN jsonb_build_array(data->>'user_id') ELSE '[]'::jsonb END),data->>'user_id');
 PERFORM app_emit(CASE WHEN TG_OP='DELETE' THEN 'usergroup.self_removed' ELSE 'usergroup.self_added' END,data,data->>'user_id',NULL,data->>'user_id');RETURN NULL;
END $$;
CREATE TRIGGER app_group_member_events AFTER INSERT OR DELETE ON usergroup_members FOR EACH ROW EXECUTE FUNCTION app_group_member_events();
CREATE FUNCTION app_workspace_events() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.name<>NEW.name THEN PERFORM app_emit('workspace.renamed',jsonb_build_object('name',NEW.name,'previous_name',OLD.name),NULL);END IF;
 IF OLD.preferences<>NEW.preferences THEN PERFORM app_emit('workspace.preferences_changed',NEW.preferences::jsonb,NULL);END IF;
 IF OLD.profile_fields<>NEW.profile_fields THEN
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(OLD.profile_fields::jsonb) prior_field WHERE NOT EXISTS(SELECT 1 FROM jsonb_array_elements(NEW.profile_fields::jsonb) fresh WHERE fresh->>'id'=prior_field->>'id')) THEN PERFORM app_emit('workspace.profile_deleted',jsonb_build_object('fields',NEW.profile_fields::jsonb,'previous_fields',OLD.profile_fields::jsonb),NULL);END IF;
  IF (SELECT jsonb_agg(x->>'id' ORDER BY x->>'id') FROM jsonb_array_elements(OLD.profile_fields::jsonb) x) IS NOT DISTINCT FROM (SELECT jsonb_agg(x->>'id' ORDER BY x->>'id') FROM jsonb_array_elements(NEW.profile_fields::jsonb) x) AND (SELECT jsonb_agg(x->>'id') FROM jsonb_array_elements(OLD.profile_fields::jsonb) x) IS DISTINCT FROM (SELECT jsonb_agg(x->>'id') FROM jsonb_array_elements(NEW.profile_fields::jsonb) x) THEN PERFORM app_emit('workspace.profile_reordered',jsonb_build_object('fields',NEW.profile_fields::jsonb),NULL);END IF;
  PERFORM app_emit('workspace.profile_changed',jsonb_build_object('fields',NEW.profile_fields::jsonb),NULL);
 END IF;RETURN NULL;
END $$;
CREATE TRIGGER app_workspace_events AFTER UPDATE ON workspace_settings FOR EACH ROW EXECUTE FUNCTION app_workspace_events();
CREATE FUNCTION app_reminder_events() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' THEN PERFORM app_emit('reminder.created',to_jsonb(NEW),NEW.user_id,NEW.channel_id,NEW.user_id);
 ELSIF OLD.fired_at IS NULL AND NEW.fired_at IS NOT NULL THEN PERFORM app_emit('reminder.fired',to_jsonb(NEW),NEW.user_id,NEW.channel_id,NEW.user_id);END IF;RETURN NULL;
END $$;
CREATE TRIGGER app_reminder_events AFTER INSERT OR UPDATE ON user_reminders FOR EACH ROW EXECUTE FUNCTION app_reminder_events();
CREATE FUNCTION app_assistant_events() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE data jsonb:=to_jsonb(NEW)||jsonb_build_object('context',NEW.context::jsonb);
BEGIN
 IF TG_OP='INSERT' THEN PERFORM app_emit('assistant.started',data,NEW.actor_id,NEW.channel_id,NULL,NEW.installation_id);
 ELSE
  IF OLD.title<>NEW.title THEN PERFORM app_emit('assistant.title_changed',data||jsonb_build_object('previous_title',OLD.title),NEW.actor_id,NEW.channel_id,NULL,NEW.installation_id);END IF;
  IF OLD.context<>NEW.context THEN PERFORM app_emit('assistant.context_changed',data,NEW.actor_id,NEW.channel_id,NULL,NEW.installation_id);END IF;
  IF OLD.state<>NEW.state AND NEW.state='stopped' THEN PERFORM app_emit('assistant.stopped',data,NEW.actor_id,NEW.channel_id,NULL,NEW.installation_id);END IF;
 END IF;RETURN NULL;
END $$;
CREATE TRIGGER app_assistant_events AFTER INSERT OR UPDATE ON assistant_sessions FOR EACH ROW EXECUTE FUNCTION app_assistant_events();
CREATE FUNCTION app_context_events() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' OR NEW.context<>OLD.context OR NEW.channel_id IS DISTINCT FROM OLD.channel_id THEN PERFORM app_emit('app.context_changed',jsonb_build_object('user_id',NEW.user_id,'context',NEW.context::jsonb),NEW.user_id,NEW.channel_id,NULL,NEW.installation_id);END IF;RETURN NULL;
END $$;
CREATE TRIGGER app_context_events AFTER INSERT OR UPDATE ON app_view_contexts FOR EACH ROW EXECUTE FUNCTION app_context_events();
CREATE FUNCTION app_function_events() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 PERFORM app_emit('function.executed',to_jsonb(NEW)||jsonb_build_object('inputs',NEW.inputs::jsonb),NEW.actor_id,NEW.channel_id,NULL,NEW.installation_id);RETURN NULL;
END $$;
CREATE TRIGGER app_function_events AFTER INSERT ON app_function_executions FOR EACH ROW EXECUTE FUNCTION app_function_events();
CREATE FUNCTION app_lifecycle_v2() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE data jsonb:=jsonb_build_object('app_id',NEW.id,'name',NEW.name,'owner_id',NEW.owner_id,'revision',NEW.revision);installation text;
BEGIN
 SELECT id INTO installation FROM app_installations WHERE app_id=NEW.id;
 IF TG_OP='INSERT' OR OLD.status IS DISTINCT FROM NEW.status THEN
  IF NEW.status='pending' THEN PERFORM app_emit('app.requested',data||jsonb_build_object('scopes',NEW.manifest::jsonb->'scopes'),NEW.owner_id);END IF;
  IF NEW.status='installed' THEN
   PERFORM app_emit('app.installed_workspace',data,NEW.owner_id);
   IF installation IS NOT NULL THEN PERFORM app_emit('app.installed',data,NEW.owner_id,NULL,NULL,installation);END IF;
  ELSIF NEW.status='disabled' THEN
   PERFORM app_emit('app.uninstalled_workspace',data,NEW.owner_id);
   IF installation IS NOT NULL THEN PERFORM app_emit('app.uninstalled',data,NEW.owner_id,NULL,NULL,installation);END IF;
  END IF;
 END IF;
 IF OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL THEN PERFORM app_emit('app.deleted',data,NEW.owner_id);END IF;
 RETURN NULL;
END $$;
CREATE TRIGGER app_lifecycle AFTER INSERT OR UPDATE ON apps FOR EACH ROW EXECUTE FUNCTION app_lifecycle_v2();
CREATE FUNCTION app_commands_events() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF (OLD.manifest::jsonb->'commands',OLD.manifest::jsonb->'shortcuts',OLD.manifest::jsonb->'message_shortcuts',OLD.manifest::jsonb->'functions') IS DISTINCT FROM (NEW.manifest::jsonb->'commands',NEW.manifest::jsonb->'shortcuts',NEW.manifest::jsonb->'message_shortcuts',NEW.manifest::jsonb->'functions') THEN
  PERFORM app_emit('commands.changed',jsonb_build_object('app_id',NEW.app_id,'commands',NEW.manifest::jsonb->'commands','shortcuts',NEW.manifest::jsonb->'shortcuts','message_shortcuts',NEW.manifest::jsonb->'message_shortcuts','functions',NEW.manifest::jsonb->'functions'),NEW.approved_by);

 END IF;RETURN NEW;
END $$;
CREATE CONSTRAINT TRIGGER app_commands_events AFTER UPDATE ON app_installations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app_commands_events();
CREATE FUNCTION app_revocation_events() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL THEN PERFORM app_emit('tokens.revoked',jsonb_build_object('credential_id',NEW.id,'user_id',NEW.user_id,'app_id',(SELECT app_id FROM app_installations WHERE id=NEW.installation_id)),NEW.user_id,NULL,NULL,NEW.installation_id);END IF;RETURN NULL;
END $$;
CREATE TRIGGER app_revocation_events AFTER UPDATE ON app_credentials FOR EACH ROW EXECUTE FUNCTION app_revocation_events();
CREATE FUNCTION app_file_events_v2() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE data jsonb:=jsonb_build_object('id',NEW.id,'name',NEW.name,'description',NEW.description,'content_type',NEW.content_type,'size_bytes',NEW.size_bytes,'public',NEW.public_token_hash IS NOT NULL); share record;
BEGIN
 IF NEW.completed AND NOT OLD.completed THEN
  INSERT INTO app_file_shares VALUES(NEW.id,NEW.channel_id,NEW.user_id) ON CONFLICT DO NOTHING;
  PERFORM app_emit('file.created',data,NEW.user_id,NEW.channel_id);
 ELSIF NEW.completed THEN
  FOR share IN SELECT channel_id FROM app_file_shares WHERE file_id=NEW.id LOOP
   IF OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL THEN PERFORM app_emit('file.deleted',jsonb_build_object('id',NEW.id),NEW.user_id,share.channel_id);
   ELSIF NEW.deleted_at IS NULL THEN
    IF (OLD.name,OLD.description) IS DISTINCT FROM (NEW.name,NEW.description) THEN PERFORM app_emit('file.changed',data,NEW.user_id,share.channel_id);END IF;
    IF NEW.public_token_hash IS NOT NULL AND OLD.public_token_hash IS DISTINCT FROM NEW.public_token_hash THEN PERFORM app_emit('file.public',data,NEW.user_id,share.channel_id);END IF;
    IF OLD.public_token_hash IS NOT NULL AND NEW.public_token_hash IS NULL THEN PERFORM app_emit('file.unshared',jsonb_build_object('id',NEW.id,'visibility','public'),NEW.user_id,share.channel_id);END IF;
   END IF;
  END LOOP;
 END IF;RETURN NULL;
END $$;
CREATE TRIGGER app_file_events AFTER UPDATE ON app_files FOR EACH ROW EXECUTE FUNCTION app_file_events_v2();
CREATE FUNCTION app_file_share_events() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE row_data jsonb:=CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
BEGIN
 PERFORM app_emit(CASE WHEN TG_OP='DELETE' THEN 'file.unshared' ELSE 'file.shared' END,jsonb_build_object('id',row_data->>'file_id'),row_data->>'created_by',row_data->>'channel_id');RETURN NULL;
END $$;
CREATE TRIGGER app_file_share_events AFTER INSERT OR DELETE ON app_file_shares FOR EACH ROW EXECUTE FUNCTION app_file_share_events();

CREATE FUNCTION app_endpoint_verification_reset() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.manifest IS DISTINCT FROM OLD.manifest OR NEW.signing_secret IS DISTINCT FROM OLD.signing_secret THEN NEW.endpoint_verified_at:=NULL;END IF;RETURN NEW;
END $$;
CREATE TRIGGER app_endpoint_verification_reset BEFORE UPDATE ON app_installations FOR EACH ROW EXECUTE FUNCTION app_endpoint_verification_reset();
CREATE INDEX app_deliveries_hourly_count ON app_deliveries(installation_id,created_at) WHERE event_type<>'app.rate_limited';

ALTER TABLE app_deliveries ADD COLUMN first_delivered_at timestamptz;
CREATE INDEX app_deliveries_dispatch_count ON app_deliveries(installation_id,first_delivered_at) WHERE event_type<>'app.rate_limited';

-- Review fixes: current authorization and transport limits.
-- Harden event delivery and bound transport/retention work without rewriting deployed migrations.
CREATE INDEX app_deliveries_retention ON app_deliveries(created_at,id);
CREATE INDEX app_deliveries_ready ON app_deliveries(installation_id,available_at,created_at,id) WHERE acked_at IS NULL;
-- 滞留（未 ACK・期限内）の集計用。期限切れの未 ACK が溜まっても、行ごとにヒープを読まずに済む。
-- app_deliveries_backlog: GET /api/apps/{id}/metrics の滞留（インストールごと）。
-- app_deliveries_queue: zoo-dispatcher の zoo_dispatch_queue_depth・oldest_pending_seconds（全体）。
CREATE INDEX app_deliveries_backlog ON app_deliveries(installation_id,expires_at) INCLUDE (created_at,event_type) WHERE acked_at IS NULL;
CREATE INDEX app_deliveries_queue ON app_deliveries(expires_at) INCLUDE (created_at) WHERE acked_at IS NULL;
CREATE FUNCTION app_delivery_notify() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS (SELECT 1 FROM new_rows n JOIN app_installations i ON i.id=n.installation_id WHERE i.manifest::jsonb->>'transport'='http') THEN
  PERFORM pg_notify('app_delivery','');
 END IF;
 RETURN NULL;
END $$;
CREATE TRIGGER app_deliveries_notify AFTER INSERT ON app_deliveries REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION app_delivery_notify();
CREATE TABLE app_socket_sessions(id text PRIMARY KEY,installation_id text NOT NULL REFERENCES app_installations(id),expires_at timestamptz NOT NULL);
CREATE INDEX app_socket_sessions_active ON app_socket_sessions(installation_id,expires_at);
CREATE TABLE app_socket_presence_limits(installation_id text NOT NULL REFERENCES app_installations(id),window_start timestamptz NOT NULL,requests integer NOT NULL,PRIMARY KEY(installation_id,window_start));
CREATE FUNCTION app_redact_metadata(value jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
 SELECT CASE jsonb_typeof(value)
 WHEN 'object' THEN COALESCE((SELECT jsonb_object_agg(key,app_redact_metadata(item)) FROM jsonb_each(value) AS fields(key,item) WHERE key NOT IN('metadata','previous_metadata')),'{}'::jsonb)
 WHEN 'array' THEN COALESCE((SELECT jsonb_agg(app_redact_metadata(item)) FROM jsonb_array_elements(value) AS elements(item)),'[]'::jsonb)
 ELSE value END
$$;
CREATE FUNCTION app_link_urls(content text,domains jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
 SELECT COALESCE(jsonb_agg(DISTINCT url[1]),'[]'::jsonb) FROM regexp_matches(content,'https://[^[:space:]<>"\)]+','g') url
 WHERE EXISTS(SELECT 1 FROM jsonb_array_elements_text(COALESCE(domains,'[]')) domain WHERE url[1] ~ ('^https://' || replace(domain,'.','[.]') || '([/:?#]|$)'))
$$;
CREATE FUNCTION app_filter_payload(payload jsonb,manifest text,scopes text) RETURNS jsonb LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
 IF payload->>'type'='link.shared' AND payload->'data' ? 'content' THEN
  payload:=jsonb_set(payload,'{data}',jsonb_build_object('id',payload->'data'->'id','links',app_link_urls(payload->'data'->>'content',manifest::jsonb->'link_domains')));
 END IF;
 IF NOT scopes::jsonb ? 'metadata:read' THEN payload:=app_redact_metadata(payload);END IF;
 RETURN payload;
END $$;
CREATE FUNCTION app_delivery_payload(delivery app_deliveries) RETURNS jsonb LANGUAGE sql STABLE AS $$
 SELECT app_filter_payload(delivery.payload::jsonb,i.manifest,i.scopes) FROM app_installations i WHERE i.id=delivery.installation_id
$$;


CREATE OR REPLACE FUNCTION app_event_access(installation text,scope_name text,channel text,subject text,departed text DEFAULT NULL,terminal boolean DEFAULT false,event_name text DEFAULT NULL,actor text DEFAULT NULL) RETURNS text LANGUAGE sql STABLE AS $$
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
  AND (identity.user_id=departed OR scope_name='channels:read' AND NOT c.is_private AND NOT c.is_dm AND NOT EXISTS(SELECT 1 FROM users WHERE id=identity.user_id AND is_guest) OR EXISTS(SELECT 1 FROM channel_user cu WHERE cu.channel_id=c.id AND cu.user_id=identity.user_id))))
 ORDER BY identity.bot DESC LIMIT 1
$$;

CREATE OR REPLACE FUNCTION app_emit(event_name text,event_data jsonb,actor text,channel text DEFAULT NULL,subject text DEFAULT NULL,target_installation text DEFAULT NULL,departed text DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
DECLARE definition app_event_types; installation record; identity text; effective_subject text; event_uuid text:=md5(CASE WHEN event_name='app.rate_limited' THEN date_trunc('hour',now())::text||COALESCE(target_installation,'') ELSE pg_current_xact_id()::text||event_data::text||COALESCE(actor,'')||COALESCE(channel,'')||COALESCE(subject,'') END||event_name)::uuid::text; count_now bigint; terminal boolean; envelope jsonb;
BEGIN
 SELECT * INTO STRICT definition FROM app_event_types WHERE name=event_name;
 terminal:=event_name IN('app.uninstalled','app.deleted','tokens.revoked','channel.deleted');
 FOR installation IN SELECT i.*,a.bot_user_id FROM app_installations i JOIN apps a ON a.id=i.app_id
 WHERE (target_installation IS NULL OR i.id=target_installation)
 AND (definition.audience NOT IN('app','control') OR target_installation IS NOT NULL)
 AND (app_event_matches(i.manifest,event_name,channel,actor,app_event_access(i.id,definition.required_scope,channel,subject,departed,terminal))
 OR event_name IN('member.joined','member.left') AND app_event_access(i.id,definition.required_scope,channel,actor,departed,terminal)=actor AND app_event_matches(i.manifest,event_name,channel,actor,actor))
 LOOP
  identity:=app_event_access(installation.id,definition.required_scope,channel,subject,departed,terminal);
  effective_subject:=subject;
  IF NOT app_event_matches(installation.manifest,event_name,channel,actor,identity) THEN
   effective_subject:=actor;
   identity:=app_event_access(installation.id,definition.required_scope,channel,effective_subject,departed,terminal);
  END IF;
  IF identity IS NULL THEN CONTINUE; END IF;
  -- Suppression applies only to bot-authored message/typing loops, never channel or bot lifecycle changes.
  IF (event_name LIKE 'message.%' OR event_name IN('app.mentioned','user.typing'))
   AND EXISTS(SELECT 1 FROM users WHERE id=actor AND is_bot)
   AND NOT COALESCE((installation.manifest::jsonb->>'include_bot_events')::boolean,false)
   AND NOT COALESCE(installation.manifest::jsonb->'events' ? 'message.bot_message',false) THEN CONTINUE; END IF;
  IF EXISTS(SELECT 1 FROM app_deliveries WHERE installation_id=installation.id AND event_id=event_uuid) THEN CONTINUE; END IF;
  IF event_name<>'app.rate_limited' THEN
   -- Append-only accounting avoids taking installation locks in source transactions.
   SELECT COALESCE((SELECT events FROM app_event_limits WHERE installation_id=installation.id AND window_start=date_trunc('hour',now())),0)+count(*)+1 INTO count_now
    FROM app_deliveries WHERE installation_id=installation.id AND created_at>=date_trunc('hour',now()) AND event_type<>'app.rate_limited';
   IF count_now>30000 THEN
    IF app_event_matches(installation.manifest,'app.rate_limited',NULL,NULL) THEN
     PERFORM app_emit('app.rate_limited',jsonb_build_object('installation_id',installation.id,'window_start',date_trunc('hour',now()),'limit',30000),NULL,NULL,NULL,installation.id);
    END IF;
    CONTINUE;
   END IF;
  END IF;
  envelope:=jsonb_build_object('id',event_uuid,'version',1,'type',event_name,'occurred_at',now(),'actor_id',actor,'channel_id',channel,'subject_user_id',effective_subject,'data',event_data);
  envelope:=app_filter_payload(envelope,installation.manifest,installation.scopes);
  INSERT INTO app_deliveries(id,event_id,installation_id,channel_id,event_type,payload,required_scope,subject_user_id,access_user_id,allow_departed)
   VALUES(gen_random_uuid()::text,event_uuid,installation.id,channel,event_name,envelope::text,definition.required_scope,effective_subject,identity,COALESCE(identity=departed,false)) ON CONFLICT(installation_id,event_id) DO NOTHING;
 END LOOP;
END $$;

CREATE OR REPLACE FUNCTION app_member_events_v2() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE src jsonb:=CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
DECLARE row_data jsonb:=jsonb_build_object('user_id',src->>'user_id','channel_id',src->>'channel_id','joined_at',src->>'joined_at');
BEGIN
 PERFORM app_emit(CASE WHEN TG_OP='DELETE' THEN 'member.left' ELSE 'member.joined' END,row_data,row_data->>'user_id',row_data->>'channel_id',NULL,NULL,CASE WHEN TG_OP='DELETE' THEN row_data->>'user_id' END);
 RETURN CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END;
END $$;


CREATE FUNCTION app_mark_channel_created() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 PERFORM set_config('zoo.created_channels',(COALESCE(NULLIF(current_setting('zoo.created_channels',true),''),'[]')::jsonb||jsonb_build_array(NEW.id))::text,true);
 RETURN NEW;
END $$;
CREATE TRIGGER app_mark_channel_created BEFORE INSERT ON channels FOR EACH ROW EXECUTE FUNCTION app_mark_channel_created();

CREATE FUNCTION app_conversation_created() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 PERFORM app_emit(CASE WHEN c.is_dm THEN 'conversation.created' ELSE 'channel.created' END,to_jsonb(c),c.created_user_id,c.id)
 FROM channels c WHERE c.id=NEW.channel_id AND (c.is_private OR c.is_dm) AND COALESCE(NULLIF(current_setting('zoo.created_channels',true),''),'[]')::jsonb ? c.id;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER app_conversation_created AFTER INSERT ON channel_user DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app_conversation_created();
-- Remove any sensitive values queued before this forward migration.
UPDATE app_deliveries d SET payload=app_delivery_payload(d)::text WHERE acked_at IS NULL AND expires_at>now();


CREATE FUNCTION app_revoke_artifacts() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.status<>'installed' OR NEW.deleted_at IS NOT NULL THEN
  DELETE FROM app_ui WHERE installation_id IN(SELECT id FROM app_installations WHERE app_id=NEW.id);
  DELETE FROM app_responses WHERE installation_id IN(SELECT id FROM app_installations WHERE app_id=NEW.id);
 END IF;
 IF NEW.status='disabled' OR NEW.deleted_at IS NOT NULL THEN
  UPDATE app_files SET public_token_hash=NULL WHERE installation_id IN(SELECT id FROM app_installations WHERE app_id=NEW.id) AND public_token_hash IS NOT NULL;
 END IF;RETURN NULL;
END $$;
CREATE TRIGGER app_revoke_artifacts AFTER UPDATE OF status,deleted_at ON apps FOR EACH ROW EXECUTE FUNCTION app_revoke_artifacts();
-- This is a historical authorization hint, not ownership. Its foreign key makes
-- unrelated profile writes lock every recipient bot and deadlock each other.
-- app_delivery_allowed always resolves the current user and consent before send.
ALTER TABLE app_deliveries DROP CONSTRAINT app_deliveries_access_user_id_fkey;

-- Lifecycle control events must survive both source and dispatcher quotas.
CREATE FUNCTION app_event_quota_exempt(event_name text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
 SELECT event_name IN('app.rate_limited','app.uninstalled','app.deleted','tokens.revoked')
$$;
ALTER TABLE app_installations ADD COLUMN last_http_dispatch_at timestamptz;
CREATE INDEX app_installations_http_rotation ON app_installations(last_http_dispatch_at,id);

CREATE OR REPLACE FUNCTION app_emit(event_name text,event_data jsonb,actor text,channel text DEFAULT NULL,subject text DEFAULT NULL,target_installation text DEFAULT NULL,departed text DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
DECLARE definition app_event_types; installation record; identity text; effective_subject text; event_uuid text:=md5(CASE WHEN event_name='app.rate_limited' THEN date_trunc('hour',now())::text||COALESCE(target_installation,'') ELSE pg_current_xact_id()::text||event_data::text||COALESCE(actor,'')||COALESCE(channel,'')||COALESCE(subject,'') END||event_name)::uuid::text; count_now bigint; terminal boolean; envelope jsonb;
BEGIN
 SELECT * INTO STRICT definition FROM app_event_types WHERE name=event_name;
 terminal:=event_name IN('app.uninstalled','app.deleted','tokens.revoked','channel.deleted');
 FOR installation IN SELECT i.*,a.bot_user_id FROM app_installations i JOIN apps a ON a.id=i.app_id
 WHERE (target_installation IS NULL OR i.id=target_installation)
 AND (definition.audience NOT IN('app','control') OR target_installation IS NOT NULL)
 AND (app_event_matches(i.manifest,event_name,channel,actor,app_event_access(i.id,definition.required_scope,channel,subject,departed,terminal))
 OR event_name IN('member.joined','member.left') AND app_event_access(i.id,definition.required_scope,channel,actor,departed,terminal)=actor AND app_event_matches(i.manifest,event_name,channel,actor,actor))
 LOOP
  identity:=app_event_access(installation.id,definition.required_scope,channel,subject,departed,terminal);
  effective_subject:=subject;
  IF NOT app_event_matches(installation.manifest,event_name,channel,actor,identity) THEN
   effective_subject:=actor;
   identity:=app_event_access(installation.id,definition.required_scope,channel,effective_subject,departed,terminal);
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
  INSERT INTO app_deliveries(id,event_id,installation_id,channel_id,event_type,payload,required_scope,subject_user_id,access_user_id,allow_departed)
   VALUES(gen_random_uuid()::text,event_uuid,installation.id,channel,event_name,envelope::text,definition.required_scope,effective_subject,identity,COALESCE(identity=departed,false)) ON CONFLICT(installation_id,event_id) DO NOTHING;
 END LOOP;
END $$;

-- Ephemeral call room presence across multi-replica backend instances.
CREATE TABLE call_presence (
  channel_id text NOT NULL,
  session_id uuid NOT NULL,
  user_id text NOT NULL,
  user_name text NOT NULL,
  display_name text NOT NULL,
  is_muted boolean NOT NULL DEFAULT false,
  joined_at text NOT NULL,
  expires_at timestamptz NOT NULL,
  -- The client can use an SFU (docs/calls-sfu.md). A room switches to SFU only when every participant can.
  sfu_capable boolean NOT NULL DEFAULT false,
  -- The SFU this session was assigned to ('livekit' or 'cloudflare'), its LiveKit room, and its
  -- Cloudflare Realtime session.
  sfu_id text,
  sfu_room text,
  cf_session_id text,
  -- The LiveKit identity of this assignment ('{session_id}.{n}', new for each assignment). The departure
  -- worker removes exactly this identity, so a late removal never matches a later assignment's connection.
  livekit_identity text,
  -- The client can send and receive camera and screen video in mesh rooms (docs/calls.md). Peers add
  -- video m-lines only when both sides can. iOS, Android and older web clients never set it.
  video_capable boolean NOT NULL DEFAULT false,
  -- The participant is sending camera video or sharing a screen. Only mesh rooms carry video, so the
  -- switch to SFU clears both and update_state keeps them false in SFU rooms.
  is_video_on boolean NOT NULL DEFAULT false,
  is_screen_sharing boolean NOT NULL DEFAULT false,
  PRIMARY KEY (channel_id, session_id),
  CONSTRAINT call_presence_channel_id_fkey
    FOREIGN KEY (channel_id) REFERENCES channels (id)
    ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT call_presence_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON UPDATE CASCADE ON DELETE CASCADE
);

CREATE INDEX idx_call_presence_channel ON call_presence (channel_id, expires_at);
CREATE INDEX idx_call_presence_expires_at ON call_presence (expires_at);

-- sfu-bridge looks up rooms that have LiveKit participants (docs/calls-sfu.md).
CREATE INDEX idx_call_presence_livekit ON call_presence (channel_id) WHERE sfu_id = 'livekit';

-- Media mode of a call room. 'mesh' is P2P between clients; 'sfu' routes audio through an SFU.
-- epoch increases each time an empty room is reopened, so stale clients and the bridge can tell rooms apart.
CREATE TABLE call_rooms (
  channel_id text PRIMARY KEY REFERENCES channels(id) ON UPDATE CASCADE ON DELETE CASCADE,
  mode text NOT NULL DEFAULT 'mesh' CHECK (mode IN ('mesh','sfu')),
  epoch bigint NOT NULL DEFAULT 0,
  track_version bigint NOT NULL DEFAULT 0,
  bridge_epoch bigint,
  bridge_room_gen bigint
);

-- Audio tracks published on Cloudflare Realtime. 'direct' is pushed by the speaker's client; 'bridge' is a
-- LiveKit speaker relayed by sfu-bridge. Rows go away with the speaker's presence.
CREATE TABLE call_sfu_tracks (
  channel_id text NOT NULL,
  session_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('direct','bridge')),
  cf_session_id text NOT NULL,
  track_name text NOT NULL,
  bridge_epoch bigint,
  bridge_publish_id text,
  bridge_room_gen bigint,
  PRIMARY KEY (channel_id, session_id, source),
  CONSTRAINT call_sfu_tracks_presence_fkey
    FOREIGN KEY (channel_id, session_id) REFERENCES call_presence (channel_id, session_id)
    ON UPDATE CASCADE ON DELETE CASCADE
);

-- Sessions that left while assigned to an SFU. A backend worker closes their SFU media and deletes the row.
-- claimed_until: a worker claims rows in a short statement and calls the SFU APIs outside any transaction.
-- Another worker can take the row after this time (crashed worker), and failed rows wait until it to retry.
-- The newest registered sfu-bridge. Tracks pushed by an older bridge are rejected, so a bridge that
-- outlives its replacement cannot overwrite the new bridge's rows.
CREATE TABLE call_sfu_bridge (
  id smallint PRIMARY KEY CHECK (id = 1),
  epoch bigint NOT NULL
);

CREATE TABLE call_sfu_departures (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  channel_id text NOT NULL,
  session_id uuid NOT NULL,
  sfu_id text NOT NULL,
  sfu_room text,
  cf_session_id text,
  livekit_identity text,
  attempts integer NOT NULL DEFAULT 0,
  claimed_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- The departure worker claims each SFU's rows separately (sfu_id = '<sfu>' ORDER BY id). When that SFU has
-- few rows, the claim uses this index and does not read the other SFU's rows (e.g. LiveKit rows kept while
-- LiveKit is disabled). When it has many, the planner may scan the primary key instead and filter out the
-- other SFU's older rows, at most the other SFU's open departures.
CREATE INDEX idx_call_sfu_departures_sfu ON call_sfu_departures (sfu_id, id);

-- Every path that deletes call_presence (leave, sweep, kick, channel delete) records SFU departures here,
-- bumps the room's track list version, and wakes the backends.
CREATE FUNCTION record_call_sfu_departures() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE room record;
BEGIN
  INSERT INTO call_sfu_departures (channel_id, session_id, sfu_id, sfu_room, cf_session_id, livekit_identity)
  SELECT channel_id, session_id, sfu_id, sfu_room, cf_session_id, livekit_identity
  FROM departed_presence WHERE sfu_id IS NOT NULL;
  IF FOUND THEN
    FOR room IN
      UPDATE call_rooms r SET track_version = r.track_version + 1
      FROM (SELECT DISTINCT channel_id FROM departed_presence WHERE sfu_id IS NOT NULL) d
      WHERE r.channel_id = d.channel_id
      RETURNING r.channel_id, r.epoch, r.track_version
    LOOP
      PERFORM pg_notify('zoo_call_events', json_build_object(
        'type', 'sfu_tracks_changed', 'channel_id', room.channel_id,
        'epoch', room.epoch, 'version', room.track_version)::text);
    END LOOP;
    PERFORM pg_notify('zoo_call_events', json_build_object('type', 'sfu_departed')::text);
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER call_presence_after_delete AFTER DELETE ON call_presence
  REFERENCING OLD TABLE AS departed_presence
  FOR EACH STATEMENT EXECUTE FUNCTION record_call_sfu_departures();

-- Call invitations (ringing). A pending row is a live ring; the sweeper turns an expired one into 'missed'.
CREATE TABLE call_invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  channel_id text NOT NULL REFERENCES channels(id) ON UPDATE CASCADE ON DELETE CASCADE,
  inviter_id text NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
  invitee_id text NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','declined','cancelled','missed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  responded_at timestamptz,
  -- 呼ばれた人が通話に入った時刻。入室で席の予約を使い終えたことを表す（退出しても、予約は戻らない）。
  joined_at timestamptz
);
CREATE UNIQUE INDEX call_invites_pending_unique ON call_invites (channel_id, invitee_id) WHERE status = 'pending';
CREATE INDEX call_invites_invitee_pending ON call_invites (invitee_id) WHERE status = 'pending';
CREATE INDEX call_invites_inviter_pending ON call_invites (inviter_id) WHERE status = 'pending';
CREATE INDEX call_invites_expiry_pending ON call_invites (expires_at) WHERE status = 'pending';
CREATE INDEX call_invites_accepted_unjoined ON call_invites (channel_id, invitee_id) WHERE status = 'accepted' AND joined_at IS NULL;
ALTER TABLE call_invites REPLICA IDENTITY FULL;

ALTER TABLE call_presence ADD CONSTRAINT call_presence_session_id_key UNIQUE (session_id);

CREATE TABLE attachments (
  id text NOT NULL,
  message_id text,
  uploader_id text NOT NULL,
  channel_id text NOT NULL,
  file_name text NOT NULL,
  file_size bigint NOT NULL,
  content_type text NOT NULL,
  storage_key text NOT NULL,
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  CONSTRAINT attachments_message_id_fkey
    FOREIGN KEY (message_id) REFERENCES messages (id)
    ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT attachments_uploader_id_fkey
    FOREIGN KEY (uploader_id) REFERENCES users (id)
    ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT attachments_channel_id_fkey
    FOREIGN KEY (channel_id) REFERENCES channels (id)
    ON UPDATE CASCADE ON DELETE CASCADE
);

CREATE INDEX idx_attachments_message_id ON attachments (message_id);
CREATE INDEX idx_attachments_channel_id ON attachments (channel_id);
CREATE INDEX idx_attachments_channel_unattached ON attachments (channel_id) WHERE message_id IS NULL;
CREATE INDEX idx_attachments_uploader_id ON attachments (uploader_id);

-- Shared ephemeral bubble chat state; the database clock is authoritative for expiry.
CREATE TABLE bubble_chat_presence (
  user_id text NOT NULL,
  session_id text NOT NULL,
  content text NOT NULL,
  seq bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  retention_until timestamptz NOT NULL,
  PRIMARY KEY (user_id, session_id),
  CONSTRAINT bubble_chat_presence_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON UPDATE CASCADE ON DELETE CASCADE
);

CREATE INDEX idx_bubble_chat_presence_expires_at ON bubble_chat_presence (expires_at);
CREATE INDEX idx_bubble_chat_presence_retention_until ON bubble_chat_presence (retention_until);

-- Home posts are explicitly public and separate from private channel messages.
CREATE TABLE home_posts (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users (id) ON UPDATE CASCADE ON DELETE CASCADE,
  content text NOT NULL CHECK (char_length(content) BETWEEN 1 AND 1000 AND btrim(content) <> ''),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
CREATE INDEX idx_home_posts_created ON home_posts (created_at DESC, id DESC);
CREATE INDEX idx_home_posts_author ON home_posts (user_id, created_at DESC, id DESC);
ALTER TABLE home_posts DROP CONSTRAINT home_posts_content_check;
ALTER TABLE home_posts ADD CONSTRAINT home_posts_content_check CHECK(char_length(content) <= 40000);
ALTER TABLE home_posts ADD COLUMN apub boolean NOT NULL DEFAULT false,
  ADD COLUMN visibility text NOT NULL DEFAULT 'local' CHECK (visibility IN ('local','public','unlisted','followers')),
  ADD COLUMN channel_id text REFERENCES channels(id) ON DELETE SET NULL,
  ADD COLUMN updated_at timestamptz,
  ADD COLUMN deleted_at timestamptz,
  ADD CONSTRAINT home_posts_audience CHECK (apub = (visibility <> 'local')),
  ADD CONSTRAINT home_posts_channel_audience CHECK (channel_id IS NULL OR visibility <> 'followers');
ALTER TABLE messages ADD COLUMN home_post_id text UNIQUE,
  ADD COLUMN apub boolean NOT NULL DEFAULT false,
  ADD COLUMN apub_visibility text;
CREATE TABLE activitypub_settings (
  id boolean PRIMARY KEY DEFAULT true CHECK(id),
  ltl_channel_pattern text NOT NULL DEFAULT '' CHECK(length(ltl_channel_pattern)<=200)
);
INSERT INTO activitypub_settings DEFAULT VALUES;
CREATE TABLE apub_keys (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  private_key text NOT NULL,
  public_key text NOT NULL
);
CREATE TABLE apub_actors (
  id text PRIMARY KEY,
  inbox text NOT NULL,
  followers_url text NOT NULL,
  user_name text NOT NULL,
  display_name text NOT NULL,
  key_id text NOT NULL,
  public_key text NOT NULL,
  fetched_at timestamptz NOT NULL DEFAULT now(),
  blocked boolean NOT NULL DEFAULT false
);
CREATE TABLE apub_follows (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  actor_id text NOT NULL REFERENCES apub_actors(id),
  direction text NOT NULL CHECK(direction IN ('incoming','outgoing')),
  activity_id text NOT NULL UNIQUE,
  accepted boolean NOT NULL DEFAULT false,
  PRIMARY KEY(user_id,actor_id,direction)
);
CREATE TABLE apub_deliveries (
  id text PRIMARY KEY,
  sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  actor_id text NOT NULL REFERENCES apub_actors(id),
  payload text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz,
  delivered_at timestamptz,
  last_status integer,
  failed boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_apub_delivery_pending ON apub_deliveries(next_attempt_at) WHERE delivered_at IS NULL AND NOT failed;
CREATE INDEX idx_apub_delivery_recipient_sequence ON apub_deliveries(user_id, actor_id, sequence)
  WHERE delivered_at IS NULL AND NOT failed;
CREATE INDEX idx_apub_delivery_pending_sequence ON apub_deliveries(sequence)
  WHERE delivered_at IS NULL AND NOT failed;
-- Transactional projection of the earliest unfinished delivery for each recipient.
-- Flushes lock only projection rows, in recipient-key order.
CREATE TABLE apub_delivery_heads (
  user_id text NOT NULL,
  actor_id text NOT NULL,
  delivery_id text,
  sequence bigint,
  ready_at timestamptz,
  PRIMARY KEY (user_id, actor_id)
);
CREATE INDEX idx_apub_delivery_heads_ready ON apub_delivery_heads(ready_at, sequence);

-- Uncommitted recipient keys and a single deferred flush event per writer.
CREATE TABLE apub_delivery_head_changes (
  writer xid8 NOT NULL,
  flush boolean NOT NULL,
  user_id text NOT NULL,
  actor_id text NOT NULL,
  first_sequence bigint NOT NULL,
  PRIMARY KEY (writer, flush, user_id, actor_id)
);

CREATE FUNCTION refresh_apub_delivery_head(owner_id text, recipient_id text) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE head record;
BEGIN
  -- The flush holds the recipient row lock before taking this snapshot.
  SELECT d.id, d.sequence, GREATEST(d.next_attempt_at, d.lease_until) AS ready_at
  INTO head
  FROM public.apub_deliveries d
  WHERE d.delivered_at IS NULL AND NOT d.failed
    AND (d.user_id,d.actor_id,d.sequence) >= (owner_id,recipient_id,'-9223372036854775808'::bigint)
    AND (d.user_id,d.actor_id,d.sequence) <= (owner_id,recipient_id,'9223372036854775807'::bigint)
  ORDER BY d.user_id,d.actor_id,d.sequence LIMIT 1;

  IF FOUND THEN
    UPDATE public.apub_delivery_heads
    SET delivery_id=head.id, sequence=head.sequence, ready_at=head.ready_at
    WHERE user_id=owner_id AND actor_id=recipient_id
      AND (delivery_id,sequence,ready_at) IS DISTINCT FROM (head.id,head.sequence,head.ready_at);
  ELSE
    DELETE FROM public.apub_delivery_heads WHERE user_id=owner_id AND actor_id=recipient_id;
  END IF;
END $$;
REVOKE EXECUTE ON FUNCTION refresh_apub_delivery_head(text,text) FROM PUBLIC;

CREATE FUNCTION stage_apub_delivery_head() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  old_owner text;
  old_recipient text;
  old_sequence bigint;
  new_owner text;
  new_recipient text;
  new_sequence bigint;
  writer_id xid8;
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.delivered_at IS NULL AND NOT OLD.failed THEN
    old_owner := OLD.user_id;
    old_recipient := OLD.actor_id;
    old_sequence := OLD.sequence;
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.delivered_at IS NULL AND NOT NEW.failed THEN
    new_owner := NEW.user_id;
    new_recipient := NEW.actor_id;
    new_sequence := NEW.sequence;
  END IF;
  IF old_owner IS NULL AND new_owner IS NULL THEN
    RETURN NULL;
  END IF;

  writer_id := pg_current_xact_id();
  INSERT INTO public.apub_delivery_head_changes AS staged(writer,flush,user_id,actor_id,first_sequence)
  SELECT writer_id,false,owner_id,recipient_id,min(sequence)
  FROM (VALUES (old_owner,old_recipient,old_sequence),(new_owner,new_recipient,new_sequence))
       keys(owner_id,recipient_id,sequence)
  WHERE owner_id IS NOT NULL
  GROUP BY owner_id,recipient_id
  ON CONFLICT (writer,flush,user_id,actor_id) DO UPDATE
  SET first_sequence=EXCLUDED.first_sequence WHERE staged.first_sequence>EXCLUDED.first_sequence;
  IF FOUND THEN
    INSERT INTO public.apub_delivery_head_changes(writer,flush,user_id,actor_id,first_sequence)
    VALUES (writer_id,true,'','',0) ON CONFLICT DO NOTHING;
  END IF;
  RETURN NULL;
END $$;
REVOKE EXECUTE ON FUNCTION stage_apub_delivery_head() FROM PUBLIC;
CREATE TRIGGER apub_delivery_heads_stage
  AFTER INSERT OR UPDATE OF delivered_at,failed,next_attempt_at,lease_until,user_id,actor_id,sequence,id OR DELETE
  ON apub_deliveries FOR EACH ROW EXECUTE FUNCTION stage_apub_delivery_head();

CREATE FUNCTION flush_apub_delivery_heads() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE recipient record;
BEGIN
  -- Lock in the same order for every writer. PostgreSQL locks each
  -- conflicting row before checking the filter, without rewriting it.
  INSERT INTO public.apub_delivery_heads AS current_head(user_id,actor_id)
  SELECT user_id,actor_id FROM public.apub_delivery_head_changes
  WHERE writer=NEW.writer AND NOT flush ORDER BY user_id,actor_id
  ON CONFLICT (user_id,actor_id) DO UPDATE SET sequence=current_head.sequence WHERE false;

  FOR recipient IN
    SELECT changed.user_id,changed.actor_id
    FROM public.apub_delivery_head_changes changed
    CROSS JOIN LATERAL (
      SELECT sequence FROM public.apub_delivery_heads
      WHERE user_id=changed.user_id AND actor_id=changed.actor_id LIMIT 1
    ) head
    WHERE changed.writer=NEW.writer AND NOT changed.flush
      AND (head.sequence IS NULL OR head.sequence>=changed.first_sequence)
  LOOP
    PERFORM public.refresh_apub_delivery_head(recipient.user_id,recipient.actor_id);
  END LOOP;
  DELETE FROM public.apub_delivery_head_changes WHERE writer=NEW.writer;
  RETURN NULL;
END $$;
REVOKE EXECUTE ON FUNCTION flush_apub_delivery_heads() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER apub_delivery_heads_sync
  AFTER INSERT ON apub_delivery_head_changes DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.flush) EXECUTE FUNCTION flush_apub_delivery_heads();

CREATE FUNCTION truncate_apub_delivery_heads() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  TRUNCATE public.apub_delivery_heads;
  RETURN NULL;
END $$;
REVOKE EXECUTE ON FUNCTION truncate_apub_delivery_heads() FROM PUBLIC;
CREATE TRIGGER apub_delivery_heads_truncate AFTER TRUNCATE ON apub_deliveries
  FOR EACH STATEMENT EXECUTE FUNCTION truncate_apub_delivery_heads();

CREATE TABLE apub_inbox_receipts (
  id text NOT NULL,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  actor_id text NOT NULL,
  PRIMARY KEY(id,user_id),
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE apub_remote_posts (
  id text PRIMARY KEY,
  quote_uri text,
  actor_id text NOT NULL REFERENCES apub_actors(id),
  content text NOT NULL,
  visibility text NOT NULL CHECK(visibility IN ('public','unlisted','followers')),
  published timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  deleted_at timestamptz
);
CREATE TABLE apub_remote_recipients (
  post_id text NOT NULL REFERENCES apub_remote_posts(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY(post_id,user_id)
);
CREATE INDEX idx_apub_remote_published ON apub_remote_posts(published DESC,id DESC);

-- Synchronize both views inside the originating transaction. Comparisons prevent recursion.
CREATE FUNCTION sync_home_post() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE kind text; event_id text := gen_random_uuid()::text;
BEGIN
  IF NEW.channel_id IS NOT NULL THEN
    IF (TG_OP='INSERT' OR NEW.apub AND NEW.deleted_at IS NULL) AND (NEW.visibility='followers' OR NOT EXISTS (
      SELECT 1 FROM channels WHERE id=NEW.channel_id AND NOT is_private AND NOT is_dm AND deleted_at IS NULL
    )) THEN RAISE EXCEPTION 'Home posts require a public channel' USING ERRCODE='23514'; END IF;
    INSERT INTO messages(id,user_id,channel_id,content,created_at,updated_at,deleted_at,home_post_id,apub,apub_visibility)
      VALUES(NEW.id,NEW.user_id,NEW.channel_id,NEW.content,NEW.created_at AT TIME ZONE 'UTC',NEW.updated_at AT TIME ZONE 'UTC',NEW.deleted_at AT TIME ZONE 'UTC',NEW.id,NEW.apub,NEW.visibility)
      ON CONFLICT(id) DO UPDATE SET content=EXCLUDED.content,updated_at=EXCLUDED.updated_at,
        deleted_at=EXCLUDED.deleted_at,home_post_id=EXCLUDED.home_post_id,apub=EXCLUDED.apub,apub_visibility=EXCLUDED.apub_visibility
      WHERE (messages.content,messages.deleted_at,messages.home_post_id,messages.apub,messages.apub_visibility)
        IS DISTINCT FROM (EXCLUDED.content,EXCLUDED.deleted_at,EXCLUDED.home_post_id,EXCLUDED.apub,EXCLUDED.apub_visibility);
  END IF;
  IF TG_OP='INSERT' THEN
    IF NEW.apub AND NEW.deleted_at IS NULL THEN kind:='Create'; END IF;
  ELSIF NEW.apub AND NEW.deleted_at IS NULL AND NOT OLD.apub THEN kind:='Create';
  ELSIF OLD.apub AND OLD.deleted_at IS NULL AND (NOT NEW.apub OR NEW.deleted_at IS NOT NULL) THEN kind:='Delete';
  ELSIF NEW.apub AND NEW.deleted_at IS NULL AND (NEW.content,NEW.visibility) IS DISTINCT FROM (OLD.content,OLD.visibility) THEN kind:='Update';
  END IF;
  IF kind IS NOT NULL THEN
    INSERT INTO apub_deliveries(id,user_id,actor_id,payload)
      SELECT gen_random_uuid()::text,NEW.user_id,f.actor_id,
        json_build_object('zoo_post',CASE WHEN kind='Delete' THEN row_to_json(OLD) ELSE row_to_json(NEW) END,'type',kind,'activity_id',event_id)::text
      FROM apub_follows f JOIN apub_actors a ON a.id=f.actor_id
      WHERE f.user_id=NEW.user_id AND f.direction='incoming' AND f.accepted AND NOT a.blocked;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER home_post_sync AFTER INSERT OR UPDATE ON home_posts FOR EACH ROW EXECUTE FUNCTION sync_home_post();
CREATE FUNCTION valid_ltl_channel_regex(pattern text) RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  PERFORM '' ~ pattern;
  RETURN true;
EXCEPTION WHEN invalid_regular_expression THEN
  RETURN false;
END $$;
CREATE FUNCTION channel_matches_ltl(channel_name text, pattern text) RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  RETURN pattern<>'' AND channel_name ~ pattern;
EXCEPTION WHEN invalid_regular_expression THEN
  RETURN false;
END $$;
CREATE FUNCTION sync_channel_home_post() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.home_post_id IS NOT NULL THEN
    UPDATE home_posts SET parent_id=COALESCE(NEW.parent_id,parent_id),content=NEW.content,deleted_at=NEW.deleted_at AT TIME ZONE 'UTC',updated_at=NEW.updated_at AT TIME ZONE 'UTC'
    WHERE id=NEW.home_post_id AND (content,deleted_at,parent_id) IS DISTINCT FROM (NEW.content,NEW.deleted_at AT TIME ZONE 'UTC',COALESCE(NEW.parent_id,parent_id));
  ELSIF TG_OP='INSERT' AND NEW.deleted_at IS NULL AND EXISTS (
    SELECT 1 FROM channels c CROSS JOIN activitypub_settings s WHERE c.id=NEW.channel_id
      AND NOT c.is_private AND NOT c.is_dm AND c.deleted_at IS NULL
      AND (channel_matches_ltl(c.channel_name,s.ltl_channel_pattern) OR EXISTS(
        SELECT 1 FROM home_posts parent WHERE parent.id=NEW.parent_id AND parent.channel_id=NEW.channel_id AND parent.deleted_at IS NULL
      ))
  ) THEN
    INSERT INTO home_posts(id,user_id,content,channel_id,created_at,parent_id,visibility,reply_user_id)
      VALUES(NEW.id,NEW.user_id,NEW.content,NEW.channel_id,NEW.created_at AT TIME ZONE 'UTC',NEW.parent_id,
        COALESCE((SELECT visibility FROM home_posts WHERE id=NEW.parent_id),'local'),
        (SELECT user_id FROM home_posts WHERE id=NEW.parent_id)) ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER channel_home_post_sync AFTER INSERT OR UPDATE ON messages FOR EACH ROW EXECUTE FUNCTION sync_channel_home_post();
-- Already federated content cannot silently become a private channel conversation.
CREATE FUNCTION protect_federated_channel() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.is_private AND NOT OLD.is_private AND EXISTS(SELECT 1 FROM home_posts WHERE channel_id=NEW.id AND apub AND deleted_at IS NULL) THEN
    RAISE EXCEPTION 'Delete federated posts before making this channel private' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER protect_federated_channel_privacy BEFORE UPDATE ON channels FOR EACH ROW EXECUTE FUNCTION protect_federated_channel();

CREATE FUNCTION delete_channel_home_posts() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL THEN
    UPDATE home_posts SET deleted_at=now(),updated_at=now() WHERE channel_id=NEW.id AND deleted_at IS NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER delete_channel_home_posts AFTER UPDATE ON channels FOR EACH ROW EXECUTE FUNCTION delete_channel_home_posts();
-- Visibility and federation are independent choices in the Home composer.
-- Legacy 'local' stays valid for non-federated API clients.
ALTER TABLE home_posts DROP CONSTRAINT home_posts_audience;
ALTER TABLE home_posts ADD CONSTRAINT home_posts_audience
  CHECK (NOT apub OR visibility <> 'local');

-- Invalidation only: no post contents or identities are broadcast.
CREATE FUNCTION notify_home_timeline() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pg_notify('home_timeline', 'refresh');
    RETURN NULL;
END;
$$;
CREATE TRIGGER home_posts_home_live AFTER INSERT OR UPDATE OR DELETE ON home_posts FOR EACH STATEMENT EXECUTE FUNCTION notify_home_timeline();
CREATE TRIGGER apub_remote_posts_home_live AFTER INSERT OR UPDATE OR DELETE ON apub_remote_posts FOR EACH STATEMENT EXECUTE FUNCTION notify_home_timeline();
CREATE TRIGGER apub_remote_recipients_home_live AFTER INSERT OR UPDATE OR DELETE ON apub_remote_recipients FOR EACH STATEMENT EXECUTE FUNCTION notify_home_timeline();
CREATE TRIGGER apub_follows_home_live AFTER INSERT OR UPDATE OR DELETE ON apub_follows FOR EACH STATEMENT EXECUTE FUNCTION notify_home_timeline();
CREATE TRIGGER apub_actors_home_live AFTER INSERT OR UPDATE OR DELETE ON apub_actors FOR EACH STATEMENT EXECUTE FUNCTION notify_home_timeline();
CREATE TRIGGER channels_home_live AFTER INSERT OR UPDATE OR DELETE ON channels FOR EACH STATEMENT EXECUTE FUNCTION notify_home_timeline();
-- notification_level は Home の表示に影響しない。設定変更で全員の Home を refresh しないよう、
-- UPDATE は Home の内容を変える列だけに絞る (文レベルトリガーなので SET 句で判定する)。
CREATE TRIGGER channel_user_home_live AFTER INSERT OR UPDATE OF user_id, channel_id, joined_at OR DELETE ON channel_user FOR EACH STATEMENT EXECUTE FUNCTION notify_home_timeline();
CREATE TRIGGER users_home_live AFTER INSERT OR DELETE ON users FOR EACH ROW EXECUTE FUNCTION notify_home_timeline();
CREATE TRIGGER users_update_home_live AFTER UPDATE ON users FOR EACH ROW WHEN (OLD.* IS DISTINCT FROM NEW.*) EXECUTE FUNCTION notify_home_timeline();
CREATE TRIGGER user_role_home_live AFTER INSERT OR UPDATE OR DELETE ON user_role FOR EACH STATEMENT EXECUTE FUNCTION notify_home_timeline();
ALTER TABLE apub_follows ADD COLUMN activity_json text;
CREATE TABLE apub_reactions (
  post_id text NOT NULL,
  actor_id text NOT NULL,
  user_id text REFERENCES users(id) ON DELETE CASCADE,
  activity_id text NOT NULL UNIQUE,
  activity_json text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(post_id, actor_id)
);
CREATE TABLE apub_undone_activities (
  activity_id text NOT NULL,
  actor_id text NOT NULL,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY(activity_id, actor_id, user_id)
);
CREATE TABLE apub_notifications (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  actor_id text NOT NULL,
  activity_id text NOT NULL,
  kind text NOT NULL CHECK(kind IN ('follow_request','follow_accepted','like')),
  post_id text,
  is_read boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(user_id,activity_id,kind)
);
CREATE INDEX apub_notifications_owner ON apub_notifications(user_id,created_at DESC);
CREATE TRIGGER apub_reactions_home_live AFTER INSERT OR UPDATE OR DELETE ON apub_reactions FOR EACH STATEMENT EXECUTE FUNCTION notify_home_timeline();
CREATE TRIGGER apub_notifications_home_live AFTER INSERT OR UPDATE OR DELETE ON apub_notifications FOR EACH STATEMENT EXECUTE FUNCTION notify_home_timeline();
ALTER TABLE home_posts ADD COLUMN parent_id text;
ALTER TABLE home_posts ADD COLUMN parent_uri text;
ALTER TABLE home_posts ADD COLUMN reply_actor text;
ALTER TABLE home_posts ADD COLUMN reply_user_id text REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE apub_remote_posts ADD COLUMN parent_id text;
ALTER TABLE apub_remote_posts ADD COLUMN emojis jsonb NOT NULL DEFAULT '[]';
ALTER TABLE apub_actors ADD COLUMN emojis jsonb NOT NULL DEFAULT '[]';
ALTER TABLE apub_reactions ADD COLUMN reaction text NOT NULL DEFAULT '❤️';
ALTER TABLE apub_reactions ADD COLUMN emoji jsonb;
CREATE TABLE apub_emoji_images (
  id text PRIMARY KEY,
  url text NOT NULL UNIQUE CHECK(length(url)<=2048)
);
CREATE TABLE apub_post_reaction_emojis (
  post_id text PRIMARY KEY REFERENCES apub_remote_posts(id) ON DELETE CASCADE,
  emojis jsonb NOT NULL CHECK (jsonb_typeof(emojis) = 'array' AND jsonb_array_length(emojis) <= 128)
);
CREATE TABLE apub_emoji_catalog (
  origin text PRIMARY KEY,
  software text NOT NULL,
  emojis jsonb NOT NULL,
  fetched_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE apub_reposts (
  post_id text NOT NULL,
  actor_id text NOT NULL,
  user_id text REFERENCES users(id) ON DELETE CASCADE,
  activity_id text NOT NULL UNIQUE,
  activity_json text NOT NULL,
  visibility text NOT NULL CHECK(visibility IN ('local','public','unlisted','followers')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(post_id,actor_id)
);
CREATE TABLE apub_repost_recipients (
  activity_id text NOT NULL REFERENCES apub_reposts(activity_id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY(activity_id,user_id)
);
ALTER TABLE apub_notifications DROP CONSTRAINT apub_notifications_kind_check;
ALTER TABLE apub_notifications ADD CONSTRAINT apub_notifications_kind_check CHECK(kind IN ('follow_request','follow_accepted','like','reply','repost'));
CREATE INDEX home_reply_parent ON home_posts(parent_id);
CREATE INDEX remote_reply_parent ON apub_remote_posts(parent_id);
CREATE TRIGGER apub_reposts_home_live AFTER INSERT OR UPDATE OR DELETE ON apub_reposts FOR EACH STATEMENT EXECUTE FUNCTION notify_home_timeline();
CREATE TRIGGER apub_repost_recipients_home_live AFTER INSERT OR UPDATE OR DELETE ON apub_repost_recipients FOR EACH STATEMENT EXECUTE FUNCTION notify_home_timeline();
ALTER TABLE apub_notifications ADD COLUMN reaction text;
ALTER TABLE apub_notifications ADD COLUMN emoji jsonb;

CREATE OR REPLACE FUNCTION sync_home_post() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE kind text; event_id text := gen_random_uuid()::text;
BEGIN
  IF NEW.channel_id IS NOT NULL THEN
    IF (TG_OP='INSERT' OR NEW.apub AND NEW.deleted_at IS NULL) AND (NEW.visibility='followers' OR NOT EXISTS (
      SELECT 1 FROM channels WHERE id=NEW.channel_id AND NOT is_private AND NOT is_dm AND deleted_at IS NULL
    )) THEN RAISE EXCEPTION 'Home posts require a public channel' USING ERRCODE='23514'; END IF;
    INSERT INTO messages(id,user_id,channel_id,content,created_at,updated_at,deleted_at,home_post_id,apub,apub_visibility,parent_id)
      VALUES(NEW.id,NEW.user_id,NEW.channel_id,NEW.content,NEW.created_at AT TIME ZONE 'UTC',NEW.updated_at AT TIME ZONE 'UTC',NEW.deleted_at AT TIME ZONE 'UTC',NEW.id,NEW.apub,NEW.visibility,CASE WHEN EXISTS(SELECT 1 FROM messages parent WHERE parent.id=NEW.parent_id AND parent.channel_id=NEW.channel_id) THEN NEW.parent_id END)
      ON CONFLICT(id) DO UPDATE SET content=EXCLUDED.content,updated_at=EXCLUDED.updated_at,
        deleted_at=EXCLUDED.deleted_at,home_post_id=EXCLUDED.home_post_id,apub=EXCLUDED.apub,apub_visibility=EXCLUDED.apub_visibility,parent_id=EXCLUDED.parent_id
      WHERE (messages.content,messages.deleted_at,messages.home_post_id,messages.apub,messages.apub_visibility,messages.parent_id)
        IS DISTINCT FROM (EXCLUDED.content,EXCLUDED.deleted_at,EXCLUDED.home_post_id,EXCLUDED.apub,EXCLUDED.apub_visibility,EXCLUDED.parent_id);
  END IF;
  IF TG_OP='INSERT' THEN
    IF NEW.apub AND NEW.deleted_at IS NULL THEN kind:='Create'; END IF;
  ELSIF NEW.apub AND NEW.deleted_at IS NULL AND NOT OLD.apub THEN kind:='Create';
  ELSIF OLD.apub AND OLD.deleted_at IS NULL AND (NOT NEW.apub OR NEW.deleted_at IS NOT NULL) THEN kind:='Delete';
  ELSIF NEW.apub AND NEW.deleted_at IS NULL AND (NEW.content,NEW.visibility) IS DISTINCT FROM (OLD.content,OLD.visibility) THEN kind:='Update';
  END IF;
  IF kind IS NOT NULL THEN
    INSERT INTO apub_deliveries(id,user_id,actor_id,payload)
      SELECT gen_random_uuid()::text,NEW.user_id,a.id,
        json_build_object('zoo_post',CASE WHEN kind='Delete' THEN row_to_json(OLD) ELSE row_to_json(NEW) END,'type',kind,'activity_id',event_id)::text
      FROM apub_actors a
      WHERE NOT a.blocked AND (a.id=NEW.reply_actor OR EXISTS(SELECT 1 FROM apub_follows f WHERE f.actor_id=a.id AND f.user_id=NEW.user_id AND f.direction='incoming' AND f.accepted));
  END IF;
  RETURN NEW;
END $$;

ALTER TABLE apub_inbox_receipts DROP CONSTRAINT apub_inbox_receipts_pkey;
ALTER TABLE apub_inbox_receipts ADD PRIMARY KEY(id,actor_id,user_id);
CREATE TABLE apub_remote_tombstones (
  id text NOT NULL,
  actor_id text NOT NULL REFERENCES apub_actors(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(id,actor_id)
);
-- Preserve early Delete receipts without reserving another actor's canonical Note ID.
INSERT INTO apub_remote_tombstones(id,actor_id) SELECT id,actor_id FROM apub_remote_posts WHERE deleted_at IS NOT NULL;
DELETE FROM apub_remote_posts WHERE deleted_at IS NOT NULL;
ALTER TABLE apub_emoji_images ADD COLUMN last_seen_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX apub_emoji_images_last_seen ON apub_emoji_images(last_seen_at);

ALTER TABLE apub_remote_posts ADD COLUMN origin_verified boolean NOT NULL DEFAULT false;

CREATE TABLE apub_profiles (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  summary text NOT NULL DEFAULT '' CHECK (char_length(summary)<=1000),
  display_name text CHECK (display_name IS NULL OR (char_length(display_name) BETWEEN 1 AND 100))
);
ALTER TABLE apub_actors ADD COLUMN avatar jsonb, ADD COLUMN summary text NOT NULL DEFAULT '';
CREATE TRIGGER apub_profiles_home_live AFTER INSERT OR UPDATE OR DELETE ON apub_profiles FOR EACH STATEMENT EXECUTE FUNCTION notify_home_timeline();

-- Slack エクスポート ZIP の取り込み (#295)
-- 取り込み状態・Slack ID との対応表はすべてサーバー専用。Electric の Shape には載せない。

CREATE TABLE slack_import_jobs (
  id text NOT NULL,
  created_by text NOT NULL,
  status text NOT NULL DEFAULT 'uploading',
  file_name text NOT NULL,
  file_size bigint NOT NULL,
  storage_key text NOT NULL,
  team_id text,
  analysis text,
  mappings text,
  total_messages bigint NOT NULL DEFAULT 0,
  processed_messages bigint NOT NULL DEFAULT 0,
  total_files bigint NOT NULL DEFAULT 0,
  processed_files bigint NOT NULL DEFAULT 0,
  error text,
  attempts integer NOT NULL DEFAULT 0,
  lease_until timestamptz,
  lease_token text,
  available_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  -- 取り込みのジョブなら、ZIP を読むエクスポート (NULL ならエクスポート自身)
  source_id text,
  import_progress text,
  handoffs integer NOT NULL DEFAULT 0,
  storage_scope text,
  PRIMARY KEY (id),
  CONSTRAINT slack_import_jobs_status_check CHECK (status IN (
    'uploading', 'analyzing', 'ready', 'importing',
    'fetching_files', 'completed', 'failed', 'cancelled'
  )),
  CONSTRAINT slack_import_jobs_created_by_fkey
    FOREIGN KEY (created_by) REFERENCES users (id)
    ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT slack_import_jobs_source_id_fkey
    FOREIGN KEY (source_id) REFERENCES slack_import_jobs (id)
    ON UPDATE CASCADE ON DELETE RESTRICT
);
-- 旧ワーカーの UUID だけのリースでは、新しい集計条件のジョブを取得できない。
CREATE FUNCTION check_slack_zip_lease() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT starts_with(NEW.lease_token, 'zip-v2:' || OLD.storage_scope || ':') THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER check_slack_zip_lease BEFORE UPDATE OF lease_token ON slack_import_jobs
  FOR EACH ROW WHEN (OLD.storage_scope IS NOT NULL AND NEW.lease_token IS NOT NULL
    AND OLD.lease_token IS DISTINCT FROM NEW.lease_token)
  EXECUTE FUNCTION check_slack_zip_lease();


CREATE INDEX idx_slack_import_jobs_runnable ON slack_import_jobs (available_at)
  WHERE status IN ('analyzing', 'importing', 'fetching_files');
CREATE INDEX idx_slack_scoped_zip_retry ON slack_import_jobs (storage_scope,available_at,id)
  WHERE source_id IS NULL AND status='cancelled' AND error='ZIP deletion pending' AND storage_key='slack-imports/'||id||'/export.zip';
CREATE INDEX idx_slack_scoped_zip_cleanup ON slack_import_jobs (storage_scope,updated_at,id)
  WHERE source_id IS NULL AND status IN ('cancelled','failed') AND storage_key='slack-imports/'||id||'/export.zip';
CREATE INDEX idx_slack_import_jobs_ready ON slack_import_jobs (team_id,created_at,id)
  WHERE source_id IS NULL AND status='ready';
CREATE INDEX idx_slack_import_jobs_importing ON slack_import_jobs (source_id)
  WHERE status='importing';
CREATE INDEX idx_slack_import_jobs_uploading ON slack_import_jobs (created_at)
  WHERE source_id IS NULL AND status='uploading';
CREATE INDEX idx_slack_import_jobs_source_id ON slack_import_jobs (source_id);

-- API が開始時に承認した取り込み先。ワーカーには書き込み権限を与えない。
CREATE TABLE slack_import_approvals (
  archive boolean NOT NULL DEFAULT false,
  job_id text NOT NULL REFERENCES slack_import_jobs(id) ON DELETE CASCADE ON UPDATE CASCADE,
  slack_channel_id text NOT NULL,
  action text NOT NULL,
  channel_id text,
  creator text,
  is_private boolean NOT NULL,
  PRIMARY KEY (job_id, slack_channel_id)
);


-- Slack ユーザーと zoo ユーザーの対応。linked=false はプレースホルダ。
CREATE TABLE slack_users (
  team_id text NOT NULL,
  slack_user_id text NOT NULL,
  user_id text NOT NULL,
  linked boolean NOT NULL DEFAULT false,
  name text NOT NULL DEFAULT '',
  real_name text NOT NULL DEFAULT '',
  profile_source text NOT NULL DEFAULT 'unknown',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, slack_user_id),
  CONSTRAINT slack_users_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT slack_users_profile_source_check CHECK (profile_source IN ('unknown', 'fallback', 'profile'))
);

CREATE INDEX idx_slack_users_user_id ON slack_users (user_id);

-- Slack チャンネルと zoo チャンネルの対応と同期カーソル (最後に取り込んだ ts)。
CREATE TABLE slack_channels (
  team_id text NOT NULL,
  slack_channel_id text NOT NULL,
  channel_id text NOT NULL,
  last_ts text,
  -- Slack でチャンネルを作った人の Slack ID。取り込みで作ったチャンネル (slack_import_kind='created') の所有者
  -- (channels.created_user_id) を、この人の Zoo ユーザー (未連携ならプレースホルダ) にそろえる。
  -- NULL はまだ分からない (この列より前の取り込み)。同期が conversations.info で取り直して埋める
  creator_slack_user_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, slack_channel_id),
  CONSTRAINT slack_channels_channel_id_fkey
    FOREIGN KEY (channel_id) REFERENCES channels (id)
    ON UPDATE CASCADE ON DELETE CASCADE
);

CREATE INDEX idx_slack_channels_channel_id ON slack_channels (channel_id);

-- Slack の差分同期 (#292) のキューと再開位置。サーバー専用で、Electric の Shape には載せない。
-- Slack チャンネル (slack_channels) ごとに 1 行。同期の進み具合は slack_channels.last_ts (チャンネル単位で共有するカーソル) で、
-- ここには 1 回の同期の途中経過 (ページのカーソル、残りのスレッド) と、次に実行する日時・リースを持つ。
-- 新しいテーブルの追加だけなので、適用前のバックエンドが動いたままでも壊れない。
CREATE TABLE slack_channel_syncs (
  team_id text NOT NULL,
  slack_channel_id text NOT NULL,
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz,
  lease_token text,
  attempts integer NOT NULL DEFAULT 0,
  running boolean NOT NULL DEFAULT false,
  phase text NOT NULL DEFAULT 'history',
  run_oldest text,
  run_max_ts text,
  page_cursor text,
  pending_threads text NOT NULL DEFAULT '[]',
  known_threads text NOT NULL DEFAULT '[]',
  token_user_id text,
  last_synced_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  not_before timestamptz,
  swept_at timestamptz,
  run_light boolean NOT NULL DEFAULT false,
  rechecked_at timestamptz,
  PRIMARY KEY (team_id, slack_channel_id),
  CONSTRAINT slack_channel_syncs_phase_check CHECK (phase IN ('history', 'threads')),
  CONSTRAINT slack_channel_syncs_channel_fkey
    FOREIGN KEY (team_id, slack_channel_id) REFERENCES slack_channels (team_id, slack_channel_id)
    ON UPDATE CASCADE ON DELETE CASCADE
);


-- Slack の Events API (#293) が届いたチャンネルの「今すぐ同期して」の合図。受信口はこの表にだけ書く。
-- slack_channel_syncs の行は、同期のトランザクションが長く握るので、受信口がそこを UPDATE して待たされないようにするため、別の表にした。
-- 同期のワーカーが、最初の合図から数秒たった (デバウンス) チャンネルを、最短間隔を空けて取り、新しい同期を始めるときに行を消す。
-- 新しいテーブルと NULL 許容のカラムの追加だけなので、適用前のバックエンドが動いたままでも壊れない。
CREATE TABLE slack_channel_wakes (
  team_id text NOT NULL,
  slack_channel_id text NOT NULL,
  first_at timestamptz NOT NULL DEFAULT now(),
  last_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, slack_channel_id),
  CONSTRAINT slack_channel_wakes_channel_fkey
    FOREIGN KEY (team_id, slack_channel_id) REFERENCES slack_channels (team_id, slack_channel_id)
    ON UPDATE CASCADE ON DELETE CASCADE
);

-- Slack の Events API (#293) が知らせた「確かめ直すメッセージ」。編集・削除・リアクションの変更・範囲外のスレッドの返信は、
-- 差分同期の履歴では取れないので、同期が Slack API でそのメッセージ 1 件を取り直して、Zoo を API の状態に合わせる。
-- イベントの本文は保存しない (ID と ts、リアクションの名前だけ)。受信口が書き、同期のワーカーが処理して消す。
-- 新しいテーブルの追加だけなので、適用前のバックエンドが動いたままでも壊れない。
CREATE TABLE slack_message_hints (
  team_id text NOT NULL,
  slack_channel_id text NOT NULL,
  message_ts text NOT NULL,
  kind text NOT NULL,
  slack_user_id text NOT NULL DEFAULT '',
  reaction text NOT NULL DEFAULT '',
  thread_ts text NOT NULL DEFAULT '',
  attempts integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, slack_channel_id, message_ts, kind, slack_user_id, reaction),
  CONSTRAINT slack_message_hints_kind_check CHECK (kind IN ('changed', 'deleted', 'reaction', 'reply')),
  CONSTRAINT slack_message_hints_channel_fkey
    FOREIGN KEY (team_id, slack_channel_id) REFERENCES slack_channels (team_id, slack_channel_id)
    ON UPDATE CASCADE ON DELETE CASCADE
);

-- Slack のメッセージの `ts` と Zoo のメッセージ ID の対応表 (#293 のループ防止。書き込みは #294 の Zoo → Slack のブリッジ)。
-- #294 が Zoo の投稿を Slack に投稿 (`chat.postMessage`) したときの `ts` を、Zoo のメッセージ ID に結び付ける。
-- 差分同期・イベントの反映は、この表を先に見る: `origin='zoo'` (Zoo で作った投稿を Slack に出したもの) の `ts` は、
-- Slack から取り込まず (重複・ループを防ぐ)、編集・削除も反映しない (Zoo が正)。Slack のスレッドの返信や、
-- リアクションは、その `message_id` の投稿に付ける。`origin='slack'` の行は、決定的 ID と違う ID を使いたいときに使える。
-- 新しいテーブルの追加だけなので、適用前のバックエンドが動いたままでも壊れない。
CREATE TABLE slack_message_map (
  team_id text NOT NULL,
  slack_channel_id text NOT NULL,
  ts text NOT NULL,
  message_id text NOT NULL,
  origin text NOT NULL DEFAULT 'zoo',
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, slack_channel_id, ts),
  CONSTRAINT slack_message_map_origin_check CHECK (origin IN ('zoo', 'slack')),
  CONSTRAINT slack_message_map_message_id_key UNIQUE (message_id),
  CONSTRAINT slack_message_map_channel_fkey
    FOREIGN KEY (team_id, slack_channel_id) REFERENCES slack_channels (team_id, slack_channel_id)
    ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT slack_message_map_message_fkey
    FOREIGN KEY (message_id) REFERENCES messages (id)
    ON UPDATE CASCADE ON DELETE CASCADE
);

-- Slack から取り込む投稿が未取り込みチャンネル等の投稿を転送・引用している場合、決定的メッセージ ID と
-- 参照元 `(team_id, slack_channel_id, ts)` を予約する。POST /api/messages での同一 ID なりすまし作成と、
-- 偽造行を誤って転送先として解決してしまう問題を防止する（Electric の Shape には含めない内部表）。
CREATE TABLE slack_forward_targets (
  message_id text NOT NULL,
  team_id text NOT NULL,
  slack_channel_id text NOT NULL,
  ts text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id)
);

-- エクスポートに実体が含まれない添付ファイル。トークンで取得して attachments に移す。
-- 同じファイルが複数のメッセージに共有されることがあるため、メッセージごとに 1 行持つ。
CREATE TABLE slack_files (
  slack_channel_id text,
  team_id text NOT NULL,
  slack_file_id text NOT NULL,
  job_id text,
  message_id text NOT NULL,
  channel_id text NOT NULL,
  uploader_id text NOT NULL,
  name text NOT NULL,
  mimetype text NOT NULL,
  size bigint NOT NULL DEFAULT 0,
  url_private_download text,
  status text NOT NULL DEFAULT 'pending',
  attachment_id text,
  upload_key text,
  cleanup_started boolean NOT NULL DEFAULT false,
  cleanup_counted boolean NOT NULL DEFAULT false,
  upload_scope text,
  error text,
  attempts integer NOT NULL DEFAULT 0,
  in_content boolean NOT NULL DEFAULT false,
  lease_until timestamptz,
  lease_token text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, slack_file_id, message_id),
  CONSTRAINT slack_files_status_check CHECK (status IN ('pending', 'done', 'skipped', 'failed')),
  CONSTRAINT slack_files_job_id_fkey
    FOREIGN KEY (job_id) REFERENCES slack_import_jobs (id)
    ON UPDATE CASCADE ON DELETE SET NULL,
  CONSTRAINT slack_files_message_id_fkey
    FOREIGN KEY (message_id) REFERENCES messages (id)
    ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT slack_files_channel_id_fkey
    FOREIGN KEY (channel_id) REFERENCES channels (id)
    ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT slack_files_uploader_id_fkey
    FOREIGN KEY (uploader_id) REFERENCES users (id)
    ON UPDATE CASCADE ON DELETE RESTRICT
);

CREATE INDEX idx_slack_files_job_status ON slack_files (job_id, status);
CREATE INDEX idx_slack_files_message ON slack_files (team_id, message_id);
-- ジョブに紐づかない (または終わったジョブの) 添付を、順番に取得する行単位のループが引くためのインデックス
CREATE INDEX idx_slack_scoped_recovery ON slack_files (COALESCE(upload_scope,''),created_at,slack_file_id,message_id)
  WHERE status='pending' OR (upload_key IS NOT NULL AND NOT cleanup_started AND status IN ('failed','skipped'));
CREATE INDEX idx_slack_scoped_expired_files ON slack_files (COALESCE(upload_scope,''),lease_until)
  WHERE status='pending' AND lease_token IS NOT NULL AND NOT cleanup_started AND attempts>=3
    AND (upload_scope<>'' OR (upload_scope IS NULL AND upload_key IS NULL));
CREATE INDEX idx_slack_scoped_team_expired_files ON slack_files (COALESCE(upload_scope,''),team_id,lease_until)
  WHERE status='pending' AND lease_token IS NOT NULL AND NOT cleanup_started AND attempts>=3
    AND (upload_scope<>'' OR (upload_scope IS NULL AND upload_key IS NULL));
CREATE INDEX idx_slack_scoped_pending_cleanup ON slack_files (upload_scope,lease_until NULLS FIRST,team_id,slack_file_id,message_id)
  WHERE cleanup_started AND upload_key IS NOT NULL AND status='pending';
CREATE INDEX idx_slack_scoped_team_cleanup ON slack_files (upload_scope,team_id,lease_until NULLS FIRST,slack_file_id,message_id)
  WHERE cleanup_started AND upload_key IS NOT NULL AND status='pending';
CREATE INDEX idx_slack_scoped_retired_uploads ON slack_files (upload_scope,updated_at,team_id,slack_file_id,message_id)
  WHERE cleanup_started AND upload_key IS NOT NULL AND status='skipped' AND lease_token IS NULL;
CREATE INDEX idx_slack_files_upload_key ON slack_files (upload_key) WHERE upload_key IS NOT NULL;
-- 予約と競合した INSERT は予約側のコミットを待ち、削除中のキーを参照しない。
CREATE FUNCTION guard_slack_upload_key() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE reserved boolean;
BEGIN
  FOR reserved IN SELECT cleanup_started FROM public.slack_files
    WHERE upload_key=NEW.storage_key
      AND upload_key='attachments/'||channel_id||'/'||substr(encode(sha256(convert_to(
        'slack-file:'||team_id||':'||slack_file_id||':'||message_id,'UTF8')),'hex'),1,32)::uuid::text
    FOR UPDATE
  LOOP
    IF reserved THEN
      RAISE EXCEPTION 'Slack upload key retired' USING ERRCODE = '23514';
    END IF;
  END LOOP;
  RETURN NEW;
END $$;
CREATE TRIGGER attachments_guard_slack_upload BEFORE INSERT OR UPDATE OF storage_key ON attachments
  FOR EACH ROW EXECUTE FUNCTION guard_slack_upload_key();
CREATE INDEX idx_slack_files_pending_rows ON slack_files (created_at) WHERE status = 'pending';

-- 過去ログの一括取り込みでアプリへイベントを大量配送しないよう、
-- トランザクション内で zoo.suppress_app_events=on のときは app_emit を素通りさせる。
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

-- Keep legacy local Home reactions available in the channel during rolling upgrades.
CREATE FUNCTION sync_linked_post_reaction() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.user_id IS NOT NULL THEN
    IF TG_OP = 'DELETE' OR (OLD.post_id,OLD.user_id,OLD.reaction) IS DISTINCT FROM (NEW.post_id,NEW.user_id,NEW.reaction) THEN
      DELETE FROM message_reactions r USING home_posts p WHERE p.id=OLD.post_id AND p.channel_id IS NOT NULL
        AND r.message_id=p.id AND r.user_id=OLD.user_id AND r.emoji=OLD.reaction;
    END IF;
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.user_id IS NOT NULL THEN
    INSERT INTO message_reactions(id,message_id,user_id,emoji,created_at)
      SELECT gen_random_uuid()::text,p.id,NEW.user_id,NEW.reaction,NEW.created_at AT TIME ZONE 'UTC'
      FROM home_posts p JOIN messages m ON m.id=p.id WHERE p.id=NEW.post_id AND p.channel_id IS NOT NULL
        AND p.deleted_at IS NULL AND m.deleted_at IS NULL
      ON CONFLICT(message_id,user_id,emoji) DO NOTHING;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER linked_post_reaction_sync AFTER INSERT OR UPDATE OR DELETE ON apub_reactions
  FOR EACH ROW EXECUTE FUNCTION sync_linked_post_reaction();

CREATE FUNCTION notify_linked_message_reaction() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM home_posts WHERE id=CASE WHEN TG_OP='DELETE' THEN OLD.message_id ELSE NEW.message_id END AND channel_id IS NOT NULL) THEN
    PERFORM pg_notify('home_timeline','');
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER linked_message_reaction_live AFTER INSERT OR DELETE ON message_reactions
  FOR EACH ROW EXECUTE FUNCTION notify_linked_message_reaction();

-- Canonical inbox. Legacy tables remain rolling-deployment projections only.
CREATE TABLE notification_events (
  message_deleted boolean NOT NULL DEFAULT true,
  display_data jsonb NOT NULL DEFAULT '{}',
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
  source text NOT NULL DEFAULT 'channel' CHECK (source IN ('channel', 'activitypub')),
  actor_id text NOT NULL,
  channel_id text REFERENCES channels(id) ON UPDATE CASCADE ON DELETE CASCADE,
  message_id text REFERENCES messages(id) ON UPDATE CASCADE ON DELETE CASCADE,
  notification_type text NOT NULL,
  activity_id text,
  post_id text,
  reaction text,
  emoji jsonb,
  is_read boolean NOT NULL DEFAULT false,
  created_at timestamp(6) NOT NULL DEFAULT timezone('UTC', now()),
  in_app_only boolean NOT NULL DEFAULT false,
  CONSTRAINT notification_events_source_shape CHECK ((source = 'channel' AND channel_id IS NOT NULL AND activity_id IS NULL
          AND (message_id IS NOT NULL OR notification_type = 'missed_call'))
      OR (source = 'activitypub' AND channel_id IS NULL AND message_id IS NULL AND activity_id IS NOT NULL
          AND notification_type IN ('follow_request','follow_accepted','like','reply','repost'))),
  UNIQUE (user_id, activity_id, notification_type)
);
-- ActivityPub writes can fan out across recipients of the same activity or post.
CREATE INDEX notification_activitypub_activity ON notification_events(activity_id)
  WHERE source = 'activitypub';
CREATE INDEX notification_activitypub_post ON notification_events(post_id)
  WHERE source = 'activitypub' AND post_id IS NOT NULL;
CREATE INDEX notification_events_owner ON notification_events(user_id, created_at DESC, id DESC);
CREATE INDEX notification_events_unread ON notification_events(user_id) WHERE NOT is_read;
CREATE INDEX notification_events_message ON notification_events(message_id) WHERE message_id IS NOT NULL;
-- 全文検索の「自分が参加中」: 閲覧者へのメンションだけを、ほかの通知（DM・リアクションなど）を読まずに引く。
CREATE INDEX notification_events_user_mention ON notification_events(user_id, message_id) WHERE notification_type = 'mention';
-- 既存分割 DM (dm:/edm:) の統合移行で channel_id 単位・keyset バッチ更新を O(log N + K) で行う。
CREATE INDEX idx_notification_events_channel_id ON notification_events(channel_id, id) WHERE channel_id IS NOT NULL;
ALTER TABLE notification_events REPLICA IDENTITY FULL;
-- Match the existing ElectricSQL identities established by earlier migrations.
ALTER TABLE attachments REPLICA IDENTITY FULL;
ALTER TABLE channel_user REPLICA IDENTITY FULL;
ALTER TABLE user_channel_notification_settings REPLICA IDENTITY FULL;
ALTER TABLE channel_leave REPLICA IDENTITY FULL;
ALTER TABLE channels REPLICA IDENTITY FULL;
ALTER TABLE message_reactions REPLICA IDENTITY FULL;
ALTER TABLE messages REPLICA IDENTITY FULL;
ALTER TABLE notifications REPLICA IDENTITY FULL;
ALTER TABLE users REPLICA IDENTITY FULL;

-- Updatable, storage-free projections preserve the existing source-specific DTOs.
CREATE VIEW channel_notifications AS
  SELECT id,user_id,actor_id,channel_id,message_id,notification_type,is_read,created_at
  FROM notification_events WHERE source = 'channel' WITH LOCAL CHECK OPTION;
CREATE VIEW federated_notifications AS
  SELECT id,user_id,actor_id,activity_id,notification_type AS kind,post_id,is_read,
         created_at AT TIME ZONE 'UTC' AS created_at,reaction,emoji
  FROM notification_events WHERE source = 'activitypub';

CREATE FUNCTION sync_notification_events() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF TG_TABLE_NAME = 'notification_events' THEN
      IF OLD.source = 'channel' THEN DELETE FROM notifications WHERE id = OLD.id;
      ELSE DELETE FROM apub_notifications WHERE id = OLD.id; END IF;
    ELSE
      DELETE FROM notification_events WHERE id = OLD.id
        AND source = CASE WHEN TG_TABLE_NAME = 'notifications' THEN 'channel' ELSE 'activitypub' END;
    END IF;
    RETURN OLD;
  END IF;
  IF TG_TABLE_NAME = 'notifications' THEN
    INSERT INTO notification_events AS current (id,user_id,actor_id,channel_id,message_id,notification_type,is_read,created_at,source) VALUES (NEW.id,NEW.user_id,NEW.actor_id,NEW.channel_id,NEW.message_id,NEW.notification_type,NEW.is_read,NEW.created_at,'channel')
    ON CONFLICT (id) DO UPDATE SET user_id=EXCLUDED.user_id,actor_id=EXCLUDED.actor_id,channel_id=EXCLUDED.channel_id,message_id=EXCLUDED.message_id,notification_type=EXCLUDED.notification_type,is_read=EXCLUDED.is_read,created_at=EXCLUDED.created_at,source=EXCLUDED.source
    WHERE (current.user_id,current.actor_id,current.channel_id,current.message_id,current.notification_type,current.is_read,current.created_at,current.source) IS DISTINCT FROM (EXCLUDED.user_id,EXCLUDED.actor_id,EXCLUDED.channel_id,EXCLUDED.message_id,EXCLUDED.notification_type,EXCLUDED.is_read,EXCLUDED.created_at,EXCLUDED.source);
  ELSIF TG_TABLE_NAME = 'apub_notifications' THEN
    INSERT INTO notification_events AS current (id,user_id,actor_id,activity_id,notification_type,post_id,is_read,created_at,reaction,emoji,source) VALUES (NEW.id,NEW.user_id,NEW.actor_id,NEW.activity_id,NEW.kind,NEW.post_id,NEW.is_read,NEW.created_at AT TIME ZONE 'UTC',NEW.reaction,NEW.emoji,'activitypub')
    ON CONFLICT (id) DO UPDATE SET user_id=EXCLUDED.user_id,actor_id=EXCLUDED.actor_id,activity_id=EXCLUDED.activity_id,notification_type=EXCLUDED.notification_type,post_id=EXCLUDED.post_id,is_read=EXCLUDED.is_read,created_at=EXCLUDED.created_at,reaction=EXCLUDED.reaction,emoji=EXCLUDED.emoji,source=EXCLUDED.source
    WHERE (current.user_id,current.actor_id,current.activity_id,current.notification_type,current.post_id,current.is_read,current.created_at,current.reaction,current.emoji,current.source) IS DISTINCT FROM (EXCLUDED.user_id,EXCLUDED.actor_id,EXCLUDED.activity_id,EXCLUDED.notification_type,EXCLUDED.post_id,EXCLUDED.is_read,EXCLUDED.created_at,EXCLUDED.reaction,EXCLUDED.emoji,EXCLUDED.source);
  ELSE
    IF NEW.source = 'channel' THEN
      IF NEW.message_id IS NOT NULL THEN -- missed_call has no message and no legacy row
        INSERT INTO notifications AS current (id,user_id,actor_id,channel_id,message_id,notification_type,is_read,created_at) VALUES (NEW.id,NEW.user_id,NEW.actor_id,NEW.channel_id,NEW.message_id,NEW.notification_type,NEW.is_read,NEW.created_at)
        ON CONFLICT (id) DO UPDATE SET user_id=EXCLUDED.user_id,actor_id=EXCLUDED.actor_id,channel_id=EXCLUDED.channel_id,message_id=EXCLUDED.message_id,notification_type=EXCLUDED.notification_type,is_read=EXCLUDED.is_read,created_at=EXCLUDED.created_at
        WHERE (current.user_id,current.actor_id,current.channel_id,current.message_id,current.notification_type,current.is_read,current.created_at) IS DISTINCT FROM (EXCLUDED.user_id,EXCLUDED.actor_id,EXCLUDED.channel_id,EXCLUDED.message_id,EXCLUDED.notification_type,EXCLUDED.is_read,EXCLUDED.created_at);
      END IF;
    ELSE
      INSERT INTO apub_notifications AS current (id,user_id,actor_id,activity_id,kind,post_id,is_read,created_at,reaction,emoji) VALUES (NEW.id,NEW.user_id,NEW.actor_id,NEW.activity_id,NEW.notification_type,NEW.post_id,NEW.is_read,NEW.created_at AT TIME ZONE 'UTC',NEW.reaction,NEW.emoji)
      ON CONFLICT (id) DO UPDATE SET user_id=EXCLUDED.user_id,actor_id=EXCLUDED.actor_id,activity_id=EXCLUDED.activity_id,kind=EXCLUDED.kind,post_id=EXCLUDED.post_id,is_read=EXCLUDED.is_read,created_at=EXCLUDED.created_at,reaction=EXCLUDED.reaction,emoji=EXCLUDED.emoji
      WHERE (current.user_id,current.actor_id,current.activity_id,current.kind,current.post_id,current.is_read,current.created_at,current.reaction,current.emoji) IS DISTINCT FROM (EXCLUDED.user_id,EXCLUDED.actor_id,EXCLUDED.activity_id,EXCLUDED.kind,EXCLUDED.post_id,EXCLUDED.is_read,EXCLUDED.created_at,EXCLUDED.reaction,EXCLUDED.emoji);
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER notifications_sync_inbox AFTER INSERT OR UPDATE OR DELETE ON notifications
  FOR EACH ROW EXECUTE FUNCTION sync_notification_events();
CREATE TRIGGER apub_notifications_sync_inbox AFTER INSERT OR UPDATE OR DELETE ON apub_notifications
  FOR EACH ROW EXECUTE FUNCTION sync_notification_events();
CREATE TRIGGER notification_events_sync_inbox AFTER INSERT OR UPDATE OR DELETE ON notification_events
  FOR EACH ROW EXECUTE FUNCTION sync_notification_events();

-- Home images use unguessable capability URLs, including for federated delivery.
CREATE TABLE home_images (
  id text PRIMARY KEY,
  uploader_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  file_size bigint NOT NULL DEFAULT 0,
  content_type text NOT NULL,
  name text NOT NULL,
  width integer,
  height integer,
  blurhash text
);
ALTER TABLE home_posts ADD COLUMN media jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE apub_remote_posts ADD COLUMN media jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE home_images ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE home_images
  ADD COLUMN thumbnail_bytes bigint NOT NULL DEFAULT 0,
  ADD COLUMN thumbnail_ready boolean,
  ADD COLUMN thumbnail_conditional_write boolean NOT NULL DEFAULT false,
  ADD COLUMN original_write_confirmed boolean NOT NULL DEFAULT false,
  ADD COLUMN thumbnail_write_pending boolean NOT NULL DEFAULT false,
  ADD COLUMN thumbnail_check_at timestamptz NOT NULL DEFAULT (now()+interval '5 minutes');
CREATE INDEX home_images_uploader_created ON home_images(uploader_id,created_at);
CREATE TABLE home_image_upload_rates (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  window_start timestamptz NOT NULL,
  requests integer NOT NULL DEFAULT 0,
  PRIMARY KEY(user_id,window_start)
);
CREATE TABLE home_image_deletions (
  id text CONSTRAINT home_image_deletions_pkey PRIMARY KEY,
  uploader_id text NOT NULL,
  file_size bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE home_image_deletions RENAME TO home_image_deletion_queue;
ALTER TABLE home_image_deletion_queue
  ADD COLUMN thumbnail_accounted boolean NOT NULL DEFAULT false,
  ADD COLUMN unconfirmed_thumbnail_bytes bigint NOT NULL DEFAULT 0,
  ADD COLUMN legacy_write_pending boolean NOT NULL DEFAULT true,
  ADD COLUMN original_write_pending boolean NOT NULL DEFAULT false,
  ADD COLUMN thumbnail_write_pending boolean NOT NULL DEFAULT false;

CREATE FUNCTION home_image_can_have_thumbnail(content_type text, width integer, height integer)
RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT content_type IN ('image/png','image/jpeg','image/webp')
    AND (width IS NULL OR height IS NULL OR GREATEST(width,height)>768)
$$;

CREATE INDEX home_images_unconfirmed_thumbnail ON home_images(thumbnail_check_at,id)
  WHERE thumbnail_ready IS NULL;
CREATE INDEX home_images_uploader_unconfirmed_thumbnail
  ON home_images(uploader_id,(thumbnail_bytes>0),thumbnail_check_at,id)
  WHERE thumbnail_ready IS NULL
    AND home_image_can_have_thumbnail(content_type,width,height);

CREATE FUNCTION queue_home_image_deletion() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO home_image_deletion_queue(id,uploader_id,file_size,thumbnail_accounted,unconfirmed_thumbnail_bytes,legacy_write_pending,original_write_pending,thumbnail_write_pending)
  VALUES(OLD.id,OLD.uploader_id,
    OLD.file_size + CASE WHEN OLD.thumbnail_ready THEN OLD.thumbnail_bytes ELSE 0 END,
    true,
    CASE WHEN OLD.thumbnail_ready IS NULL THEN
      CASE WHEN OLD.thumbnail_bytes>0 THEN OLD.thumbnail_bytes
           WHEN home_image_can_have_thumbnail(OLD.content_type,OLD.width,OLD.height) THEN OLD.file_size
           ELSE 0 END
      ELSE 0 END,
    NOT OLD.thumbnail_conditional_write,
    OLD.thumbnail_conditional_write AND NOT OLD.original_write_confirmed,
    OLD.thumbnail_write_pending) ON CONFLICT DO NOTHING;
  RETURN OLD;
END $$;
CREATE TRIGGER home_image_deleted AFTER DELETE ON home_images FOR EACH ROW EXECUTE FUNCTION queue_home_image_deletion();

-- The legacy application uses one relation for quota and row-locked cleanup.
-- The exact quota SELECT can include pending rows. Cleanup scans only finite dates,
-- using the same indexed expression for its upper bound and ORDER BY.
CREATE VIEW home_image_deletions AS
SELECT id,uploader_id,file_size,
       CASE WHEN legacy_write_pending OR original_write_pending OR thumbnail_write_pending
            THEN 'infinity'::timestamptz ELSE created_at END AS created_at
FROM home_image_deletion_queue
WHERE (CASE WHEN legacy_write_pending OR original_write_pending OR thumbnail_write_pending
            THEN 'infinity'::timestamptz ELSE created_at END) <= (SELECT CASE
        WHEN current_query() = $legacy_quota$SELECT json_build_object('bytes',(SELECT COALESCE(sum(file_size),0) FROM home_images WHERE uploader_id=$1)+(SELECT COALESCE(sum(file_size),0) FROM home_image_deletions WHERE uploader_id=$1))::text$legacy_quota$
        THEN 'infinity'::timestamptz ELSE TIMESTAMPTZ '294276-12-31 23:59:59.999999+00' END);


CREATE INDEX home_posts_live_media ON home_posts USING gin(media jsonb_path_ops) WHERE deleted_at IS NULL;
CREATE INDEX attachments_storage_key ON attachments(storage_key);
CREATE INDEX home_images_created ON home_images(created_at);
CREATE INDEX home_image_deletions_uploader ON home_image_deletion_queue(uploader_id);
CREATE INDEX home_image_deletions_created ON home_image_deletion_queue(created_at);
CREATE INDEX home_image_deletions_current_created ON home_image_deletion_queue(created_at)
  WHERE NOT legacy_write_pending;
CREATE INDEX home_image_deletions_legacy_gc_created ON home_image_deletion_queue
  ((CASE WHEN legacy_write_pending OR original_write_pending OR thumbnail_write_pending
            THEN 'infinity'::timestamptz ELSE created_at END));
-- Shared service read projection; management and ownership remain in the emoji service.
CREATE TABLE shared_emoji_source(id text PRIMARY KEY CHECK (id='workspace'),url text);
CREATE TABLE shared_emojis(
  name text PRIMARY KEY,url text NOT NULL,category text NOT NULL DEFAULT '',
  aliases jsonb NOT NULL DEFAULT '[]'::jsonb,width integer,height integer,image_id text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE VIEW display_workspace_emojis AS
SELECT width,height,image_id,name,url,''::text AS created_by,updated_at,category,aliases FROM shared_emojis
WHERE EXISTS(SELECT 1 FROM shared_emoji_source WHERE id='workspace' AND url IS NOT NULL)
UNION ALL
SELECT width,height,image_id,name,url,created_by,updated_at,category,aliases FROM workspace_emojis
WHERE NOT EXISTS(SELECT 1 FROM shared_emoji_source WHERE id='workspace' AND url IS NOT NULL);

-- 連携した人のプレースホルダの投稿などを本人へ移す待ち行列 (slack::link::run_moves)。連携と同じ
-- トランザクションで入れ、移し終えたら消す。行があるのは、移し終えていない連携だけ
CREATE TABLE slack_link_moves (
  team_id text NOT NULL,
  slack_user_id text NOT NULL,
  user_id text NOT NULL,
  -- 連携した日時。新しく参加するチャンネルの既読の位置を、これより後にしない
  linked_at timestamptz NOT NULL DEFAULT now(),
  -- 連携した時点で、参加元ごとの保存済み投稿時刻 ({"<channels.id>": "<last_ts>" か null})。
  -- 新しく参加するチャンネルの既読の上限にする (移すまでに同期が進んでも、連携の時点で未読だった投稿を残す)
  cursors jsonb,
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, slack_user_id),
  CONSTRAINT slack_link_moves_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON UPDATE CASCADE ON DELETE CASCADE
);
CREATE INDEX idx_slack_link_moves_user_id ON slack_link_moves (user_id);

-- 各ユーザーによる Slack アカウントの連携 (#291)
-- ユーザートークンは AES-256-GCM で暗号化して保存する。Electric の Shape には載せない。
CREATE TABLE slack_user_links (
  user_id text NOT NULL,
  team_id text NOT NULL,
  team_name text NOT NULL DEFAULT '',
  slack_user_id text NOT NULL,
  slack_user_name text NOT NULL DEFAULT '',
  access_token_enc text NOT NULL,
  scopes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id),
  CONSTRAINT slack_user_links_slack_user_key UNIQUE (team_id, slack_user_id),
  CONSTRAINT slack_user_links_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES users (id)
    ON UPDATE CASCADE ON DELETE CASCADE
);

-- Slack アカウント連携の付け替え (slack::link::move_content) は、プレースホルダの投稿・添付を
-- 投稿者で引き、Home の返信先も付け替える。連携済みユーザーごとに投稿テーブルを全件走査しないよう、インデックスを足す。
-- 表示の再構築（display_scope_batch）が user_id 単位で id>cursor のキーセットを引くための複合索引（user_id 単独の検索もこの索引で足りる）。
CREATE INDEX messages_user_id_id ON messages (user_id, id);
CREATE INDEX idx_slack_files_uploader_id ON slack_files (uploader_id);
CREATE INDEX idx_home_posts_reply_user_id ON home_posts (reply_user_id) WHERE reply_user_id IS NOT NULL;
-- Display read models, atomically cached for Electric replication.
CREATE VIEW message_display_reactions AS
SELECT r.id,r.message_id,r.user_id,r.emoji,r.created_at,u.user_name,u.display_name,NULL::jsonb AS custom_emoji
FROM message_reactions r JOIN users u ON u.id=r.user_id
UNION ALL
SELECT r.activity_id,p.id,r.actor_id,
  CASE WHEN jsonb_typeof(r.emoji)='object' THEN COALESCE(
    (SELECT ':'||e.name||':' FROM display_workspace_emojis e WHERE e.image_id=r.emoji->>'image_id' ORDER BY e.name LIMIT 1),
    'apub:'||(r.emoji->>'image_id')||':'||(r.emoji->>'name')) ELSE r.reaction END,
  r.created_at AT TIME ZONE 'UTC',a.user_name||'@'||split_part(a.id,'/',3),a.display_name,r.emoji
FROM apub_reactions r JOIN home_posts p ON p.id=r.post_id JOIN messages m ON m.id=p.id
JOIN apub_actors a ON a.id=r.actor_id
WHERE p.channel_id IS NOT NULL AND p.deleted_at IS NULL AND m.deleted_at IS NULL
  AND r.user_id IS NULL AND NOT a.blocked;

CREATE FUNCTION message_content_emojis(content text) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT COALESCE(jsonb_object_agg(names.name,jsonb_build_object('url',e.url,'width',e.width,'height',e.height,'image_id',e.image_id)), '{}'::jsonb)
  FROM display_workspace_emojis e CROSS JOIN LATERAL (
    SELECT e.name UNION SELECT jsonb_array_elements_text(e.aliases)
  ) names WHERE strpos(content,':'||names.name||':')>0;
$$;

CREATE VIEW message_display AS
SELECT m.id, jsonb_build_object(
  'author', (SELECT jsonb_build_object('id',u.id,'user_name',u.user_name,
    'display_name',u.display_name,'avatar_url',u.avatar_url,'is_bot',u.is_bot,'app_id',u.app_id)
    FROM users u WHERE u.id=m.user_id),
  'emojis', COALESCE((SELECT jsonb_object_agg(names.name,jsonb_build_object('url',e.url,'width',e.width,'height',e.height,'image_id',e.image_id))
    FROM display_workspace_emojis e CROSS JOIN LATERAL (
      SELECT e.name UNION SELECT jsonb_array_elements_text(e.aliases)
    ) names WHERE strpos(m.content,':'||names.name||':')>0 OR EXISTS (
      SELECT 1 FROM message_display_reactions r WHERE r.message_id=m.id AND r.emoji=':'||names.name||':'
    )), '{}'::jsonb) || COALESCE((SELECT jsonb_object_agg(r.emoji,r.custom_emoji) FROM message_display_reactions r WHERE r.message_id=m.id AND r.custom_emoji IS NOT NULL AND r.emoji LIKE 'apub:%'),'{}'::jsonb),
  'attachments', COALESCE((SELECT jsonb_agg(to_jsonb(a) ORDER BY a.created_at,a.id)
    FROM attachments a WHERE a.message_id=m.id),'[]'::jsonb),
  'reactions', COALESCE((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.created_at,r.id)
    FROM message_display_reactions r WHERE r.message_id=m.id),'[]'::jsonb),
  'reply_count', (SELECT count(*) FROM messages reply WHERE reply.parent_id=m.id AND reply.deleted_at IS NULL)
) AS display_data FROM messages m;

CREATE VIEW notification_display AS
SELECT n.id, jsonb_build_object(
  'message', CASE WHEN m.deleted_at IS NULL AND m.id IS NOT NULL THEN
    jsonb_build_object('id',m.id,'user_id',m.user_id,'content',left(m.content,281),
      'emojis',COALESCE((SELECT jsonb_object_agg(e.key,e.value)
        FROM jsonb_each(COALESCE(m.display_data->'emojis','{}'::jsonb)) e
        WHERE strpos(left(m.content,281),':'||e.key||':')>0 OR
          badge.reaction->>'emoji' IN (e.key,':'||e.key||':')), '{}'::jsonb)) ELSE NULL END,
  'reactions', CASE WHEN n.notification_type='reaction' AND m.deleted_at IS NULL AND badge.reaction IS NOT NULL
    THEN jsonb_build_array(badge.reaction) ELSE '[]'::jsonb END,
  'actor', jsonb_build_object('id',u.id,'user_name',u.user_name,'display_name',u.display_name,
    'avatar_url',u.avatar_url,'is_bot',u.is_bot,'app_id',u.app_id),
  'channel', to_jsonb(c)
) AS display_data
FROM notification_events n JOIN users u ON u.id=n.actor_id JOIN channels c ON c.id=n.channel_id
LEFT JOIN messages m ON m.id=n.message_id AND m.channel_id=n.channel_id
LEFT JOIN LATERAL (
  SELECT entry.value AS reaction FROM jsonb_array_elements(COALESCE(m.display_data->'reactions','[]'::jsonb)) AS entry(value)
  WHERE n.notification_type='reaction' AND entry.value->>'user_id'=n.actor_id
  ORDER BY entry.value->>'created_at' DESC,entry.value->>'id' LIMIT 1
) badge ON true
WHERE n.source='channel';

CREATE FUNCTION refresh_message_display(target text) RETURNS void LANGUAGE plpgsql SET jit=off AS $$
BEGIN
  -- Serialize writers for this read model before taking the aggregate snapshot.
  PERFORM 1 FROM messages WHERE id=target FOR NO KEY UPDATE;
  -- 論理削除した行は、投影した内容（投稿者、添付、リアクション）も残さない。
  UPDATE messages m SET display_data=CASE WHEN m.deleted_at IS NULL THEN v.display_data ELSE '{}'::jsonb END
    FROM message_display v
    WHERE m.id=target AND v.id=m.id
      AND m.display_data IS DISTINCT FROM CASE WHEN m.deleted_at IS NULL THEN v.display_data ELSE '{}'::jsonb END;
END;
$$;

CREATE FUNCTION refresh_notification_display(target text) RETURNS void LANGUAGE plpgsql SET jit=off AS $$
BEGIN
  PERFORM 1 FROM notification_events WHERE id=target FOR NO KEY UPDATE;
  UPDATE notification_events n SET display_data=v.display_data FROM notification_display v
    WHERE n.id=target AND v.id=n.id AND n.display_data IS DISTINCT FROM v.display_data;
END;
$$;

CREATE FUNCTION sync_message_display() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target text;
BEGIN
  -- Include the row and both roots in the same deterministic lock order.
  FOR target IN SELECT DISTINCT id FROM (
    SELECT CASE WHEN TG_OP <> 'DELETE' THEN NEW.id END AS id
    UNION SELECT CASE WHEN TG_OP <> 'INSERT' THEN OLD.parent_id END
    UNION SELECT CASE WHEN TG_OP <> 'DELETE' THEN NEW.parent_id END
  ) targets WHERE id IS NOT NULL ORDER BY id LOOP
    PERFORM refresh_message_display(target);
    INSERT INTO display_refresh_queue(kind,target) VALUES ('message',target) ON CONFLICT DO NOTHING;
  END LOOP;
  RETURN NULL;
END;
$$;
CREATE TRIGGER messages_display_insert AFTER INSERT ON messages FOR EACH ROW EXECUTE FUNCTION sync_message_display();
CREATE TRIGGER messages_display_update AFTER UPDATE OF content,user_id,parent_id,deleted_at ON messages FOR EACH ROW EXECUTE FUNCTION sync_message_display();
CREATE TRIGGER messages_display_delete AFTER DELETE ON messages FOR EACH ROW EXECUTE FUNCTION sync_message_display();

CREATE FUNCTION sync_message_relation_display() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target text;
BEGIN
  FOR target IN SELECT DISTINCT id FROM (
    SELECT CASE WHEN TG_OP <> 'INSERT' THEN OLD.message_id END AS id
    UNION SELECT CASE WHEN TG_OP <> 'DELETE' THEN NEW.message_id END
  ) ids WHERE id IS NOT NULL ORDER BY id LOOP
    PERFORM refresh_message_display(target);
    INSERT INTO display_refresh_queue(kind,target) VALUES ('message',target) ON CONFLICT DO NOTHING;
  END LOOP;
  RETURN NULL;
END;
$$;
CREATE TRIGGER attachments_display AFTER INSERT OR UPDATE OR DELETE ON attachments FOR EACH ROW EXECUTE FUNCTION sync_message_relation_display();
CREATE TRIGGER reactions_display AFTER INSERT OR UPDATE OR DELETE ON message_reactions FOR EACH ROW EXECUTE FUNCTION sync_message_relation_display();

CREATE FUNCTION sync_notification_display() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM refresh_notification_display(NEW.id);
  IF NEW.source='channel' THEN
    INSERT INTO display_refresh_queue(kind,target) VALUES ('notification',NEW.id) ON CONFLICT DO NOTHING;
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER notifications_display_insert AFTER INSERT ON notification_events FOR EACH ROW EXECUTE FUNCTION sync_notification_display();
CREATE TRIGGER notifications_display_update AFTER UPDATE OF actor_id,channel_id,message_id,notification_type,source ON notification_events FOR EACH ROW EXECUTE FUNCTION sync_notification_display();

CREATE FUNCTION sync_message_notifications_display() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target text;
BEGIN
  IF current_setting('zoo.display_refresh',true)='metadata' THEN
    INSERT INTO display_refresh_queue(kind,target) SELECT 'notification',id FROM notification_events
      WHERE source='channel' AND message_id=NEW.id ORDER BY id ON CONFLICT DO NOTHING;
    RETURN NULL;
  END IF;
  FOR target IN SELECT n.id FROM notification_events n
    WHERE n.source='channel' AND n.message_id=NEW.id AND (
      OLD.content IS DISTINCT FROM NEW.content OR OLD.user_id IS DISTINCT FROM NEW.user_id OR
      OLD.deleted_at IS DISTINCT FROM NEW.deleted_at OR
      (OLD.display_data-'reactions') IS DISTINCT FROM (NEW.display_data-'reactions') OR
      n.notification_type='reaction' AND n.actor_id IN (
        SELECT reaction->>'user_id' FROM (
          (SELECT value AS reaction FROM jsonb_array_elements(COALESCE(OLD.display_data->'reactions','[]'))
           EXCEPT SELECT value FROM jsonb_array_elements(COALESCE(NEW.display_data->'reactions','[]')))
          UNION
          (SELECT value FROM jsonb_array_elements(COALESCE(NEW.display_data->'reactions','[]'))
           EXCEPT SELECT value FROM jsonb_array_elements(COALESCE(OLD.display_data->'reactions','[]')))
        ) changed
      )
    ) ORDER BY n.id LOOP
    PERFORM refresh_notification_display(target);
  END LOOP;
  RETURN NULL;
END;
$$;
CREATE TRIGGER message_notifications_display AFTER UPDATE OF content,user_id,display_data,deleted_at ON messages FOR EACH ROW EXECUTE FUNCTION sync_message_notifications_display();




CREATE FUNCTION sync_federated_reaction_display() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target text;
BEGIN
  IF TG_OP <> 'DELETE' AND jsonb_typeof(NEW.emoji)='object' THEN
    INSERT INTO apub_emoji_images(id,url) VALUES (NEW.emoji->>'image_id',NEW.emoji->>'url')
      ON CONFLICT(id) DO NOTHING;
  END IF;
  FOR target IN SELECT DISTINCT id FROM (
    SELECT CASE WHEN TG_OP <> 'INSERT' THEN OLD.post_id END AS id
    UNION SELECT CASE WHEN TG_OP <> 'DELETE' THEN NEW.post_id END
  ) ids WHERE id IS NOT NULL ORDER BY id LOOP
    IF EXISTS(SELECT 1 FROM messages WHERE id=target) THEN
      PERFORM refresh_message_display(target);
      INSERT INTO display_refresh_queue(kind,target) VALUES ('message',target) ON CONFLICT DO NOTHING;
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;
CREATE TRIGGER federated_reactions_display AFTER INSERT OR UPDATE OR DELETE ON apub_reactions FOR EACH ROW EXECUTE FUNCTION sync_federated_reaction_display();



-- Metadata changes enqueue read-model work; they never lock message rows.
-- Keep this private table out of Electric Shapes and application events.
CREATE TABLE display_refresh_queue (
  kind text NOT NULL CHECK (kind IN ('message','notification','user_messages','user_notifications','emoji','emoji_image','actor','channel')),
  target text NOT NULL,
  generation bigint NOT NULL DEFAULT txid_current(),
  cursor_id text NOT NULL DEFAULT '',
  attempts integer NOT NULL DEFAULT 0,
  retry_at timestamptz NOT NULL DEFAULT '-infinity',
  PRIMARY KEY(kind,target,generation)
);

CREATE INDEX display_refresh_scopes_idx ON display_refresh_queue(kind,target,generation)
  WHERE kind NOT IN ('message','notification');


-- Separate runnable lookups avoid scanning row jobs to find a scope (or vice versa).
CREATE INDEX display_refresh_rows_ready_idx ON display_refresh_queue(retry_at,kind,target,generation)
  WHERE kind IN ('message','notification');
CREATE INDEX display_refresh_scopes_ready_idx ON display_refresh_queue(retry_at,kind,target,generation)
  WHERE kind NOT IN ('message','notification');

CREATE FUNCTION sync_user_display() RETURNS trigger LANGUAGE plpgsql SET jit=off AS $$
BEGIN
  IF ROW(OLD.user_name,OLD.display_name,OLD.avatar_url,OLD.is_bot,OLD.app_id)
    IS NOT DISTINCT FROM ROW(NEW.user_name,NEW.display_name,NEW.avatar_url,NEW.is_bot,NEW.app_id) THEN RETURN NULL; END IF;
  INSERT INTO display_refresh_queue(kind,target) VALUES
    ('user_messages',NEW.id),('user_notifications',NEW.id) ON CONFLICT DO NOTHING;
  RETURN NULL;
END;
$$;

CREATE FUNCTION sync_emoji_display() RETURNS trigger LANGUAGE plpgsql SET jit=off AS $$
BEGIN
  PERFORM enqueue_emoji_display_scopes(COALESCE((
    WITH changed AS (
      SELECT name,url,aliases,width,height,image_id FROM new_emojis
      EXCEPT SELECT name,url,aliases,width,height,image_id FROM old_emojis
    ), removed AS (
      SELECT name,url,aliases,width,height,image_id FROM old_emojis
      EXCEPT SELECT name,url,aliases,width,height,image_id FROM new_emojis
    ), affected AS (SELECT * FROM changed UNION SELECT * FROM removed)
    SELECT jsonb_agg(to_jsonb(a)) FROM affected a
  ),'[]'::jsonb));
  RETURN NULL;
END;
$$;
-- A common transition-table shape for all three operations keeps filtering in
-- one function while preserving both sides of renames/deletions.
CREATE FUNCTION sync_emoji_insert_display() RETURNS trigger LANGUAGE plpgsql SET jit=off AS $$
BEGIN
  PERFORM enqueue_emoji_display_scopes(COALESCE((SELECT jsonb_agg(to_jsonb(e)) FROM new_emojis e),'[]'::jsonb));
  RETURN NULL;
END;
$$;
CREATE FUNCTION sync_emoji_delete_display() RETURNS trigger LANGUAGE plpgsql SET jit=off AS $$
BEGIN
  PERFORM enqueue_emoji_display_scopes(COALESCE((SELECT jsonb_agg(to_jsonb(e)) FROM old_emojis e),'[]'::jsonb));
  RETURN NULL;
END;
$$;
CREATE TRIGGER emojis_display_update AFTER UPDATE ON workspace_emojis REFERENCING OLD TABLE AS old_emojis NEW TABLE AS new_emojis FOR EACH STATEMENT EXECUTE FUNCTION sync_emoji_display();
CREATE TRIGGER emojis_display_insert AFTER INSERT ON workspace_emojis REFERENCING NEW TABLE AS new_emojis FOR EACH STATEMENT EXECUTE FUNCTION sync_emoji_insert_display();
CREATE TRIGGER emojis_display_delete AFTER DELETE ON workspace_emojis REFERENCING OLD TABLE AS old_emojis FOR EACH STATEMENT EXECUTE FUNCTION sync_emoji_delete_display();

CREATE FUNCTION sync_federated_actor_display() RETURNS trigger LANGUAGE plpgsql SET jit=off AS $$
BEGIN
  IF ROW(OLD.user_name,OLD.display_name,OLD.blocked) IS NOT DISTINCT FROM ROW(NEW.user_name,NEW.display_name,NEW.blocked) THEN RETURN NULL; END IF;
  INSERT INTO display_refresh_queue(kind,target) VALUES ('actor',NEW.id) ON CONFLICT DO NOTHING;
  RETURN NULL;
END;
$$;
CREATE FUNCTION sync_channel_notification_display() RETURNS trigger LANGUAGE plpgsql SET jit=off AS $$
BEGIN
  IF OLD IS NOT DISTINCT FROM NEW THEN RETURN NULL; END IF;
  INSERT INTO display_refresh_queue(kind,target) VALUES ('channel',NEW.id) ON CONFLICT DO NOTHING;
  RETURN NULL;
END;
$$;

-- One item per transaction: no workspace-wide gate and no multi-message lock
-- order to invert with old backends. Busy rows are retried on a later pass.
CREATE FUNCTION refresh_next_display() RETURNS boolean LANGUAGE plpgsql SET jit=off AS $$
-- 1回の呼び出しで、新規の行 (attempts=0) を最大32行、最初の行から約50ms以内に始められる分だけ
-- 1トランザクションで投影する。再試行の行 (attempts>0) は、呼び出し側が行ごとに広げた
-- statement_timeout で動くため、必ず単独で (ループで最初に取得した行として) 処理し、
-- 新規の行とは混ぜない。先頭の行が編集中でスキップされた場合も、後続の再試行の行は次の呼び出しに回す。
-- 50ms は GUC zoo.display_refresh_budget_ms で上書きできる (テスト用)。
-- 表示名の変更などで同じ投稿者の全投稿を書き直すとき、行ごとに別トランザクションにすると、
-- Electric が行ごとに別の更新として配信し、購読側の要求数が行数に比例して増える。
-- ロックの保持は、この呼び出しの間に限る (呼び出し側の statement_timeout が上限)。
DECLARE job record; i integer; started timestamptz := clock_timestamp(); processed integer := 0; fetched integer := 0;
  skipped_kinds text[] := '{}'; skipped_targets text[] := '{}'; skipped_generations bigint[] := '{}';
  budget interval := COALESCE(NULLIF(current_setting('zoo.display_refresh_budget_ms',true),'')::integer,50) * interval '1 millisecond';
BEGIN
  FOR job IN SELECT * FROM display_refresh_queue WHERE kind IN ('message','notification') AND retry_at<=statement_timestamp() ORDER BY retry_at,kind,target,generation LIMIT 32 FOR UPDATE SKIP LOCKED LOOP
    -- 再試行の行は、先頭に取得した行でなければ (処理できたかに関わらず) 次の呼び出しに回す。
    IF fetched>0 AND job.attempts>0 THEN
      IF processed=0 AND cardinality(skipped_targets)>0 THEN
        -- 先頭の行が編集中で飛ばされ、何も処理できなかった。飛ばした行を短く延期して、次の呼び出しが
        -- この再試行の行を (自分の attempts のタイムアウトで) 先頭として予約できるようにする。
        FOR i IN 1..cardinality(skipped_targets) LOOP
          UPDATE display_refresh_queue SET retry_at=clock_timestamp()+interval '500 milliseconds'
            WHERE kind=skipped_kinds[i] AND target=skipped_targets[i] AND generation=skipped_generations[i];
        END LOOP;
        RETURN true;
      END IF;
      EXIT;
    END IF;
    EXIT WHEN processed>0 AND clock_timestamp()-started>budget;
    fetched := fetched+1;
    BEGIN
    IF job.kind='message' THEN
      IF EXISTS(SELECT 1 FROM messages WHERE id=job.target) THEN
        PERFORM 1 FROM messages WHERE id=job.target FOR NO KEY UPDATE SKIP LOCKED;
        IF NOT FOUND THEN
          skipped_kinds := skipped_kinds||job.kind; skipped_targets := skipped_targets||job.target; skipped_generations := skipped_generations||job.generation;
          CONTINUE;
        END IF;
        PERFORM set_config('zoo.display_refresh','metadata',true);
        PERFORM refresh_message_display(job.target);
        PERFORM set_config('zoo.display_refresh','',true);
      END IF;
    ELSE
      IF EXISTS(SELECT 1 FROM notification_events WHERE id=job.target) THEN
        PERFORM 1 FROM notification_events WHERE id=job.target FOR NO KEY UPDATE SKIP LOCKED;
        IF NOT FOUND THEN
          skipped_kinds := skipped_kinds||job.kind; skipped_targets := skipped_targets||job.target; skipped_generations := skipped_generations||job.generation;
          CONTINUE;
        END IF;
        PERFORM refresh_notification_display(job.target);
      END IF;
    END IF;
    DELETE FROM display_refresh_queue WHERE kind=job.kind AND target=job.target AND generation=job.generation;
    processed := processed+1;
    EXIT WHEN job.attempts>0;
    EXCEPTION WHEN query_canceled OR OTHERS THEN
      UPDATE display_refresh_queue SET attempts=attempts+1,
        retry_at=clock_timestamp()+LEAST(60,power(2,LEAST(job.attempts,6))) * interval '1 second'
        WHERE kind=job.kind AND target=job.target AND generation=job.generation;
      RAISE WARNING 'Display row %/% deferred (SQLSTATE %)',job.kind,job.target,SQLSTATE;
      -- 時間切れの後に続けても同じ予算を使い切るため、ここまでの成果を確定して終える。
      RETURN true;
    END;
  END LOOP;
  RETURN processed>0;
END;
$$;

CREATE TRIGGER users_display AFTER UPDATE OF user_name,display_name,avatar_url,is_bot,app_id ON users FOR EACH ROW EXECUTE FUNCTION sync_user_display();
CREATE TRIGGER channels_notification_display AFTER UPDATE ON channels FOR EACH ROW EXECUTE FUNCTION sync_channel_notification_display();
CREATE TRIGGER federated_actors_display AFTER UPDATE OF user_name,display_name,blocked ON apub_actors FOR EACH ROW EXECUTE FUNCTION sync_federated_actor_display();

CREATE FUNCTION enqueue_emoji_display_scopes(changes jsonb) RETURNS void LANGUAGE sql AS $$
  INSERT INTO display_refresh_queue(kind,target)
    SELECT 'emoji',e->>'name' FROM jsonb_array_elements(changes) e
    UNION SELECT 'emoji',jsonb_array_elements_text(e->'aliases') FROM jsonb_array_elements(changes) e
    UNION SELECT 'emoji_image',e->>'image_id' FROM jsonb_array_elements(changes) e
      WHERE COALESCE(e->>'image_id','')<>''
    ON CONFLICT DO NOTHING;
$$;

CREATE FUNCTION display_scope_batch(scope_kind text,scope_target text,after_id text,batch integer)
RETURNS TABLE(row_kind text,row_id text,present boolean) LANGUAGE sql STABLE AS $$
  -- user_messages は各索引から after_id より後の異なる投稿IDを batch 件まで取り、本人の履歴全体を毎回は読まない。
  -- リアクション側は投稿IDごとに索引を引き直すため、同じ投稿に絵文字が多くても読む行数は batch 行で済む。
  SELECT 'message'::text,t.id,true FROM (
    (SELECT m.id FROM messages m WHERE scope_kind='user_messages' AND m.user_id=scope_target AND m.id>after_id
      ORDER BY m.id LIMIT batch)
    UNION
    (WITH RECURSIVE r(id,n) AS (
       SELECT (SELECT x.message_id FROM message_reactions x WHERE x.user_id=scope_target AND x.message_id>after_id
         ORDER BY x.message_id LIMIT 1),1 WHERE scope_kind='user_messages'
       UNION ALL
       SELECT (SELECT x.message_id FROM message_reactions x WHERE x.user_id=scope_target AND x.message_id>r.id
         ORDER BY x.message_id LIMIT 1),r.n+1 FROM r WHERE r.id IS NOT NULL AND r.n<batch)
     SELECT id FROM r WHERE id IS NOT NULL)
  ) t
  UNION ALL
  SELECT 'message'::text,m.id,true FROM messages m WHERE scope_kind='emoji' AND (strpos(m.content,':'||scope_target||':')>0 OR EXISTS (
      SELECT 1 FROM message_display_reactions r WHERE r.message_id=m.id AND r.emoji=':'||scope_target||':'))
  UNION ALL
  -- emoji_image / actor は apub_reactions の索引から after_id より後の「候補の投稿ID」を batch 件までだけ取る。
  -- ホーム投稿のように messages に行がない候補は present=false で返す（呼び出し側はキューに積まず、
  -- 調べた候補としてカーソルと件数に数える）。これで messages にない投稿が続いても探索量は batch で止まる。
  -- emoji_image は同じ投稿に複数の連合ユーザーが付けるため、投稿IDごとに索引を引き直して重複を避ける。
  SELECT 'message'::text,t.id,EXISTS(SELECT 1 FROM messages m WHERE m.id=t.id) FROM (WITH RECURSIVE r(id,n) AS (
       SELECT (SELECT x.post_id FROM apub_reactions x WHERE x.emoji->>'image_id'=scope_target AND x.post_id>after_id
         ORDER BY x.post_id LIMIT 1),1 WHERE scope_kind='emoji_image'
       UNION ALL
       SELECT (SELECT x.post_id FROM apub_reactions x WHERE x.emoji->>'image_id'=scope_target AND x.post_id>r.id
         ORDER BY x.post_id LIMIT 1),r.n+1 FROM r WHERE r.id IS NOT NULL AND r.n<batch)
     SELECT id FROM r WHERE id IS NOT NULL) t
  UNION ALL
  SELECT 'message'::text,t.id,EXISTS(SELECT 1 FROM messages m WHERE m.id=t.id) FROM (SELECT r.post_id AS id FROM apub_reactions r
      WHERE scope_kind='actor' AND r.actor_id=scope_target AND r.post_id>after_id ORDER BY r.post_id LIMIT batch) t
  UNION ALL
  SELECT 'notification',n.id,true FROM notification_events n WHERE n.source='channel' AND (
    (scope_kind='user_notifications' AND n.actor_id=scope_target) OR
    (scope_kind='channel' AND n.channel_id=scope_target));
$$;

CREATE FUNCTION expand_next_display_scope() RETURNS boolean LANGUAGE plpgsql SET jit=off AS $$
DECLARE job record; item record; last_id text; processed integer := 0;
BEGIN
  SELECT * INTO job FROM display_refresh_queue
    WHERE kind NOT IN ('message','notification') AND retry_at<=statement_timestamp() ORDER BY retry_at,kind,target,generation LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN false; END IF;
  BEGIN
  -- present=false（messages に行がない候補）は積まないが、調べた候補としてカーソルと件数には数える。
  FOR item IN SELECT * FROM display_scope_batch(job.kind,job.target,job.cursor_id,128)
    WHERE row_id>job.cursor_id ORDER BY row_id LIMIT 128 LOOP
    IF item.present THEN
      INSERT INTO display_refresh_queue(kind,target) VALUES(item.row_kind,item.row_id) ON CONFLICT DO NOTHING;
    END IF;
    last_id := item.row_id;
    processed := processed+1;
  END LOOP;
  IF processed<128 THEN
    DELETE FROM display_refresh_queue WHERE kind=job.kind AND target=job.target AND generation=job.generation;
  ELSE
    UPDATE display_refresh_queue SET cursor_id=last_id WHERE kind=job.kind AND target=job.target AND generation=job.generation;
  END IF;
  EXCEPTION WHEN query_canceled OR OTHERS THEN
    UPDATE display_refresh_queue SET attempts=attempts+1,
      retry_at=clock_timestamp()+LEAST(60,power(2,LEAST(job.attempts,6))) * interval '1 second'
      WHERE kind=job.kind AND target=job.target AND generation=job.generation;
    RAISE WARNING 'Display scope %/% deferred (SQLSTATE %)',job.kind,job.target,SQLSTATE;
  END;
  RETURN true;
END;
$$;

CREATE TRIGGER shared_emojis_display_update AFTER UPDATE ON shared_emojis REFERENCING OLD TABLE AS old_emojis NEW TABLE AS new_emojis FOR EACH STATEMENT EXECUTE FUNCTION sync_emoji_display();
CREATE TRIGGER shared_emojis_display_insert AFTER INSERT ON shared_emojis REFERENCING NEW TABLE AS new_emojis FOR EACH STATEMENT EXECUTE FUNCTION sync_emoji_insert_display();
CREATE TRIGGER shared_emojis_display_delete AFTER DELETE ON shared_emojis REFERENCING OLD TABLE AS old_emojis FOR EACH STATEMENT EXECUTE FUNCTION sync_emoji_delete_display();
CREATE FUNCTION sync_shared_emoji_source_display() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND OLD.url IS NOT DISTINCT FROM NEW.url THEN RETURN NULL; END IF;
  PERFORM enqueue_emoji_display_scopes(COALESCE((SELECT jsonb_agg(to_jsonb(e)) FROM (
    SELECT name,aliases,image_id FROM workspace_emojis UNION ALL SELECT name,aliases,image_id FROM shared_emojis
  ) e),'[]'::jsonb));
  RETURN NULL;
END;
$$;
CREATE TRIGGER shared_emoji_source_display AFTER INSERT OR UPDATE ON shared_emoji_source FOR EACH ROW EXECUTE FUNCTION sync_shared_emoji_source_display();

-- zoo-dispatcher 専用の DB ロール `zoo_dispatcher` の権限。
-- ロールはクラスタ共通で、本番ではアプリのロール（superuser でも CREATEROLE でもない）には作れない。
-- そのためインフラ側（CNPG の managed role など）で先に作る。ここでは、
--   * ロールが無く、作る権限があるときだけ NOLOGIN で作る（ローカル・CI・preview）
--   * ロールが無く作れないときは NOTICE を出して権限の付与を飛ばす（マイグレーションは失敗させない）
--   * ロールがあれば権限を付ける
-- 権限の付与を飛ばした場合は、ロールを作ったあとにこのファイルを同じ DB のオーナーで
-- `psql -f` すれば付与できる（何度流しても同じ結果になる）。
-- 配信関数（app_emit / app_event_access など）は SECURITY DEFINER ではないため、
-- 配信に必要な表の権限をこのロール自身が持つ。
-- 読めないもの: messages（本文の表）、トークンのハッシュ、ユーザー名・チャンネル名、API 側の表。
-- 読めるもの（送信に必要）: 配信キューの payload（イベント本文を含む）と、全アプリの署名鍵。
-- このロールの接続情報が漏れると、キュー内のイベントの中身と署名鍵が漏れる。
DO $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='zoo_dispatcher') THEN
  BEGIN
   CREATE ROLE zoo_dispatcher NOLOGIN;
  EXCEPTION WHEN insufficient_privilege THEN
   RAISE NOTICE 'role zoo_dispatcher does not exist and cannot be created here; create it first, then run this file again to grant privileges';
  END;
 END IF;
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='zoo_dispatcher') THEN
  GRANT USAGE ON SCHEMA public TO zoo_dispatcher;
  -- 配信キュー。UPDATE は配信の進行に使う列だけ。
  GRANT SELECT, INSERT, DELETE ON app_deliveries TO zoo_dispatcher;
  GRANT UPDATE (attempts, first_delivered_at, lease_until, lease_token, available_at, acked_at, last_error) ON app_deliveries TO zoo_dispatcher;
  GRANT SELECT ON app_installations TO zoo_dispatcher;
  GRANT UPDATE (last_http_dispatch_at) ON app_installations TO zoo_dispatcher;
  -- 配信可否の判定（app_event_access / app_event_matches / app_emit）が読む表。
  GRANT SELECT ON app_event_types, app_event_aliases TO zoo_dispatcher;
  GRANT SELECT (id, bot_user_id, status, deleted_at) ON apps TO zoo_dispatcher;
  GRANT SELECT (installation_id, user_id, scopes, revoked_at, expires_at) ON app_credentials TO zoo_dispatcher;
  GRANT SELECT (id, is_bot, is_guest, is_deactivated) ON users TO zoo_dispatcher;
  GRANT SELECT (id, is_private, is_dm, deleted_at) ON channels TO zoo_dispatcher;
  GRANT SELECT (channel_id, user_id) ON channel_user TO zoo_dispatcher;
  -- 配信履歴の 30 日保持は app_deliveries の DELETE だけで足りる。API 側の期限切れ削除は backend が行う。
 END IF;
END $$;
-- Coalesce local Actor updates durably before expanding them into signed deliveries.
CREATE TABLE apub_actor_updates (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  queued_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX apub_actor_updates_queued_at ON apub_actor_updates(queued_at, user_id);
CREATE FUNCTION enqueue_apub_actor_update(target_user text) RETURNS void LANGUAGE sql AS $$
  INSERT INTO apub_actor_updates(user_id)
    SELECT u.id FROM users u WHERE u.id=target_user AND NOT u.is_bot
      AND EXISTS(SELECT 1 FROM apub_follows f JOIN apub_actors a ON a.id=f.actor_id
        WHERE f.user_id=u.id AND f.direction='incoming' AND f.accepted AND NOT a.blocked)
    ON CONFLICT(user_id) DO UPDATE SET queued_at=EXCLUDED.queued_at;
$$;
CREATE FUNCTION enqueue_apub_avatar_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM enqueue_apub_actor_update(NEW.id);
  RETURN NULL;
END $$;
CREATE TRIGGER users_apub_avatar_update AFTER UPDATE OF avatar_url ON users
  FOR EACH ROW WHEN (OLD.avatar_url IS DISTINCT FROM NEW.avatar_url)
  EXECUTE FUNCTION enqueue_apub_avatar_update();

ALTER TABLE attachments ADD COLUMN width integer, ADD COLUMN height integer, ADD COLUMN blurhash text;

-- 投稿経路によらず、返信と同じトランザクションで活動時刻と再開状態を更新する。
CREATE FUNCTION update_thread_activity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.parent_id IS NULL OR NEW.deleted_at IS NOT NULL THEN RETURN NULL; END IF;
  IF TG_OP='UPDATE' AND NEW.parent_id IS NOT DISTINCT FROM OLD.parent_id THEN RETURN NULL; END IF;
  UPDATE messages parent SET
    thread_activity_at=GREATEST(parent.thread_activity_at,parent.created_at,NEW.created_at),
    -- INSERT 前にアーカイブされた通常の返信も再開し、過去の投稿の取り込みと区別する。
    thread_archive_at=CASE WHEN NEW.created_at >= parent.thread_archive_at
      OR NEW.created_at >= date_trunc('milliseconds',transaction_timestamp() AT TIME ZONE 'UTC')
      THEN NULL ELSE parent.thread_archive_at END
    WHERE parent.id=NEW.parent_id AND parent.channel_id=NEW.channel_id AND parent.deleted_at IS NULL;
  RETURN NULL;
END $$;
CREATE TRIGGER messages_thread_activity_insert AFTER INSERT ON messages
  FOR EACH ROW EXECUTE FUNCTION update_thread_activity();
CREATE TRIGGER messages_thread_activity_parent_update AFTER UPDATE OF parent_id ON messages
  FOR EACH ROW EXECUTE FUNCTION update_thread_activity();
-- E2EE: 端末と鍵（#354。仕様は docs/e2ee.md の「DB」）。
-- 暗号化チャンネル。作成時の指定と変更の拒否は #357 で足す。既存の行は false なので後方互換。
ALTER TABLE channels ADD COLUMN encrypted boolean NOT NULL DEFAULT false;
ALTER TABLE channels ADD CONSTRAINT channels_encrypted_private CHECK (NOT encrypted OR is_private);

CREATE TABLE e2ee_devices (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id text NOT NULL,
  display_name text NOT NULL DEFAULT '',
  curve25519_key text NOT NULL UNIQUE,
  ed25519_key text NOT NULL UNIQUE,
  device_keys jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz,
  -- 論理削除。30 日たったらバッチで行を消し、device_id を e2ee_deleted_device_ids に残す。
  deleted_at timestamptz,
  PRIMARY KEY (user_id, device_id)
);
-- 登録の回数制限（1 時間に 30 回）と、30 日の回収のバッチが使う。
CREATE INDEX e2ee_devices_user_created ON e2ee_devices (user_id, created_at);
CREATE INDEX e2ee_devices_deleted ON e2ee_devices (deleted_at) WHERE deleted_at IS NOT NULL;
ALTER TABLE e2ee_devices REPLICA IDENTITY FULL;

-- 削除した端末の device_id の墓標（鍵を持たない。再利用を防ぐためだけに残す）。
CREATE TABLE e2ee_deleted_device_ids (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id text NOT NULL,
  deleted_at timestamptz NOT NULL,
  PRIMARY KEY (user_id, device_id)
);

CREATE TABLE e2ee_one_time_keys (
  user_id text NOT NULL,
  device_id text NOT NULL,
  algorithm text NOT NULL CHECK (algorithm = 'signed_curve25519'),
  key_id text NOT NULL,
  key_json jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- 払い出した時刻。払い出した鍵も行を消さずに残し、アップロードの応答をなくした再送が、主キーの
  -- 衝突で入り直らないようにする（並行した払い出しのコミット前に再送が始まっても）。端末の行と一緒に消える。
  claimed_at timestamptz,
  PRIMARY KEY (user_id, device_id, algorithm, key_id),
  FOREIGN KEY (user_id, device_id) REFERENCES e2ee_devices ON DELETE CASCADE
);
-- 払い出しと件数の確認は、まだ払い出していない鍵だけを読む。
CREATE INDEX e2ee_one_time_keys_unclaimed ON e2ee_one_time_keys (user_id, device_id, created_at, key_id)
  WHERE claimed_at IS NULL;

CREATE TABLE e2ee_fallback_keys (
  user_id text NOT NULL,
  device_id text NOT NULL,
  algorithm text NOT NULL CHECK (algorithm = 'signed_curve25519'),
  key_id text NOT NULL,
  key_json jsonb NOT NULL,
  used boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, device_id, algorithm),
  FOREIGN KEY (user_id, device_id) REFERENCES e2ee_devices ON DELETE CASCADE
);

-- keys/claim の払い出しの要求の回数（当日（UTC）の行だけ持ち、前日までの行はバッチで回収する）。
CREATE TABLE e2ee_one_time_key_claim_counts (
  claimer_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_user_id text NOT NULL,
  target_device_id text NOT NULL,
  day date NOT NULL,
  claimed integer NOT NULL DEFAULT 0,
  PRIMARY KEY (claimer_user_id, target_user_id, target_device_id, day),
  FOREIGN KEY (target_user_id, target_device_id) REFERENCES e2ee_devices ON DELETE CASCADE
);
CREATE INDEX e2ee_one_time_key_claim_counts_day ON e2ee_one_time_key_claim_counts (day);

-- クロス署名鍵、署名、TOFU のピン。書き込みの API は #356 で足す。
-- keys/query の応答と、端末の削除で自己署名を消す処理（#354）が読み書きするので、表はここで作る。
CREATE TABLE e2ee_cross_signing_keys (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  usage text NOT NULL CHECK (usage IN ('master', 'self_signing', 'user_signing')),
  public_key text NOT NULL,
  key_json jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, usage)
);

CREATE TABLE e2ee_key_signatures (
  signer_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  signer_key_id text NOT NULL,
  target_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_key_id text NOT NULL,
  signature text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (signer_user_id, signer_key_id, target_user_id, target_key_id)
);
CREATE INDEX e2ee_key_signatures_target ON e2ee_key_signatures (target_user_id, target_key_id);

CREATE TABLE e2ee_tofu_pins (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  master_key text NOT NULL,
  pin_json jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, target_user_id)
);

-- アカウントの無効化（is_deactivated が false から true）と同じトランザクションで、端末をすべて削除する。
-- 経路（guest_kind の更新、App の API など）によらず同じにするため、トリガーで行う。
-- 無効化の UPDATE は users の行を FOR NO KEY UPDATE で持つので、ロックの順（users の行、端末単位のロック）に合う。
-- 端末単位のロックは DELETE /api/e2ee/devices/{device_id} と同じキーを device_id の昇順で取る。
CREATE FUNCTION e2ee_delete_devices_on_deactivate() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  d text;
BEGIN
  -- 鍵の行も端末ごとに device_id の昇順で消す。keys/claim は宛先を (user_id, device_id) の昇順で
  -- 払い出すので、同じ順で行ロックを取り、並行した claim と行き詰まらない。
  FOR d IN SELECT device_id FROM e2ee_devices
      WHERE user_id = NEW.id AND deleted_at IS NULL ORDER BY device_id COLLATE "C" LOOP
    PERFORM pg_advisory_xact_lock(2, hashtext(NEW.id || ':' || d));
    DELETE FROM e2ee_key_signatures
      WHERE signer_user_id = NEW.id AND target_user_id = NEW.id AND target_key_id = d;
    DELETE FROM e2ee_one_time_keys WHERE user_id = NEW.id AND device_id = d;
    DELETE FROM e2ee_fallback_keys WHERE user_id = NEW.id AND device_id = d;
    -- 未受信の to-device メッセージも消す（#355）。to-device の送信は同じ端末単位のロックのあとに
    -- deleted_at を読み直すので、このあとで削除済みの端末に入り直らない。
    DELETE FROM e2ee_to_device_messages WHERE recipient_user_id = NEW.id AND recipient_device_id = d;
  END LOOP;
  UPDATE e2ee_devices SET deleted_at = now() WHERE user_id = NEW.id AND deleted_at IS NULL;
  RETURN NULL;
END $$;
CREATE TRIGGER users_e2ee_deactivate AFTER UPDATE OF is_deactivated, guest_kind ON users
  FOR EACH ROW WHEN (NEW.is_deactivated AND NOT OLD.is_deactivated)
  EXECUTE FUNCTION e2ee_delete_devices_on_deactivate();

-- Explicit content labels; defaults preserve existing clients during rollout.
ALTER TABLE channels ADD COLUMN is_nsfw boolean NOT NULL DEFAULT false;
ALTER TABLE attachments ADD COLUMN is_sensitive boolean NOT NULL DEFAULT false;

-- E2EE: to-device メッセージ（#355。仕様は docs/e2ee.md の「to-device メッセージ」と「DB」）。
-- 宛先の端末ごとのキュー。受信確認（to_device/ack）で消す。生きている端末では時間で回収せず、
-- 件数（1 端末 1000 件）だけで抑える。端末の削除と無効化のときに、その端末宛ての行を消す。
CREATE TABLE e2ee_to_device_messages (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  recipient_user_id text NOT NULL,
  recipient_device_id text NOT NULL,
  sender_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sender_device_id text NOT NULL,
  txn_id text NOT NULL,
  type text NOT NULL,
  content jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (recipient_user_id, recipient_device_id) REFERENCES e2ee_devices ON DELETE CASCADE,
  UNIQUE (sender_user_id, sender_device_id, txn_id, recipient_user_id, recipient_device_id)
);
-- 宛先の端末の Shape、件数の確認、ack が使う。
CREATE INDEX e2ee_to_device_recipient ON e2ee_to_device_messages (recipient_user_id, recipient_device_id, id);
CREATE INDEX e2ee_to_device_created ON e2ee_to_device_messages (created_at);
ALTER TABLE e2ee_to_device_messages REPLICA IDENTITY FULL;

-- ack 後の再送を冪等にするための送信の記録。キューに入れた宛先にだけ書き、30 日で回収する。
CREATE TABLE e2ee_to_device_txns (
  sender_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sender_device_id text NOT NULL,
  txn_id text NOT NULL,
  recipient_user_id text NOT NULL,
  recipient_device_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sender_user_id, sender_device_id, txn_id, recipient_user_id, recipient_device_id)
);
CREATE INDEX e2ee_to_device_txns_created ON e2ee_to_device_txns (created_at);

-- E2EE: クロス署名、Secret Storage、鍵バックアップ（#356。仕様は docs/e2ee.md の「DB」）。
-- クロス署名鍵と署名は Shape で配る。
ALTER TABLE e2ee_cross_signing_keys REPLICA IDENTITY FULL;
ALTER TABLE e2ee_key_signatures REPLICA IDENTITY FULL;

-- クロス署名鍵の変更の記録。old_public_key は登録し直しの拒否（E2EE_KEY_REUSED）に使う。
CREATE TABLE e2ee_cross_signing_key_changes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  usage text NOT NULL CHECK (usage IN ('master', 'self_signing', 'user_signing')),
  old_public_key text,
  new_public_key text NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX e2ee_cs_key_changes_old ON e2ee_cross_signing_key_changes (user_id, old_public_key)
  WHERE old_public_key IS NOT NULL;

CREATE TABLE e2ee_secret_storage_keys (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key_id text NOT NULL,
  algorithm text NOT NULL CHECK (algorithm = 'm.secret_storage.v1.aes-hmac-sha2'),
  iv text NOT NULL,
  mac text NOT NULL,
  is_default boolean NOT NULL DEFAULT false,
  -- 既定の鍵の行で使う。鍵を作り直すときは前の値を引き継いで 1 増やす。
  secrets_revision bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key_id)
);
CREATE UNIQUE INDEX e2ee_secret_storage_keys_default
  ON e2ee_secret_storage_keys (user_id) WHERE is_default;

CREATE TABLE e2ee_secrets (
  user_id text NOT NULL,
  name text NOT NULL CHECK (name IN ('m.cross_signing.master', 'm.cross_signing.self_signing',
                                     'm.cross_signing.user_signing', 'm.megolm_backup.v1',
                                     'zoo.megolm_backup.previous')),
  key_id text NOT NULL,
  iv text NOT NULL,
  ciphertext text NOT NULL,
  mac text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, name),
  FOREIGN KEY (user_id, key_id) REFERENCES e2ee_secret_storage_keys ON DELETE CASCADE
);
CREATE INDEX e2ee_secrets_key ON e2ee_secrets (user_id, key_id);

CREATE TABLE e2ee_secret_storage_key_slots (
  -- slot_id（クライアントが作る UUID。AAD に入る）
  id text PRIMARY KEY,
  user_id text NOT NULL,
  key_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('passkey', 'recovery')),
  credential_id text,
  prf_salt text,
  nonce text NOT NULL,
  ciphertext text NOT NULL,
  label text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  FOREIGN KEY (user_id, key_id) REFERENCES e2ee_secret_storage_keys ON DELETE CASCADE,
  CHECK ((kind = 'passkey' AND credential_id IS NOT NULL AND prf_salt IS NOT NULL)
      OR (kind = 'recovery' AND credential_id IS NULL AND prf_salt IS NULL))
);
CREATE UNIQUE INDEX e2ee_slots_credential ON e2ee_secret_storage_key_slots (user_id, key_id, credential_id)
  WHERE kind = 'passkey';
CREATE UNIQUE INDEX e2ee_slots_recovery ON e2ee_secret_storage_key_slots (user_id, key_id)
  WHERE kind = 'recovery';

CREATE TABLE e2ee_key_backup_versions (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version bigint NOT NULL,
  algorithm text NOT NULL CHECK (algorithm = 'zoo.megolm_backup.v1.curve25519-aes-sha2'),
  auth_data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- 消した版も行を残し、番号と公開鍵の再利用の判定に使う。
  deleted_at timestamptz,
  -- この版のセッションの行の数と、session_data の JSON の大きさ（バイト）の合計。
  -- e2ee_key_backup_sessions のトリガーが保ち、アップロードの上限の判定に使う（docs/e2ee.md の鍵バックアップの API）。
  session_count bigint NOT NULL DEFAULT 0,
  session_bytes bigint NOT NULL DEFAULT 0,
  -- アップロードの証明（X-Zoo-Backup-Proof）を確かめる、サーバーだけが持つ Curve25519 の秘密鍵
  -- （パディングなしの base64）。公開鍵だけを版の応答の upload_key で返す。NULL の版（この列より前の版）は、
  -- 初めて要るときに backend が作る。
  upload_key text,
  PRIMARY KEY (user_id, version)
);
-- 過去の版と同じ公開鍵の拒否（E2EE_KEY_REUSED）に使う。
CREATE INDEX e2ee_key_backup_versions_public_key
  ON e2ee_key_backup_versions (user_id, (auth_data ->> 'public_key'));

CREATE TABLE e2ee_key_backup_sessions (
  user_id text NOT NULL,
  version bigint NOT NULL,
  -- チャンネルを消してもバックアップは残すので、外部キーを付けない。
  channel_id text NOT NULL,
  sender_key text NOT NULL,
  session_id text NOT NULL,
  first_message_index integer NOT NULL,
  forwarded_count integer NOT NULL,
  is_verified boolean NOT NULL,
  session_data jsonb NOT NULL,
  -- アップロードの証明（バックアップ鍵を持つ端末が上げた）付きで書いた行。証明のない要求は、この行を
  -- 置き換えられない（docs/e2ee.md の鍵バックアップの API の「アップロードの証明」）。
  proven boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, version, channel_id, sender_key, session_id),
  FOREIGN KEY (user_id, version) REFERENCES e2ee_key_backup_versions ON DELETE CASCADE
);

-- e2ee_key_backup_versions の session_count と session_bytes を、文ごとにまとめて保つ。
-- アップロードの INSERT ... ON CONFLICT DO UPDATE では、INSERT と UPDATE の両方のトリガーが動く。
CREATE FUNCTION e2ee_key_backup_session_totals() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE e2ee_key_backup_versions v
    SET session_count = v.session_count + d.n, session_bytes = v.session_bytes + d.bytes
    FROM (SELECT user_id, version, count(*) AS n, sum(octet_length(session_data::text)) AS bytes
          FROM new_rows GROUP BY user_id, version) d
    WHERE v.user_id = d.user_id AND v.version = d.version;
  ELSIF TG_OP = 'UPDATE' THEN
    UPDATE e2ee_key_backup_versions v
    SET session_count = v.session_count + d.n, session_bytes = v.session_bytes + d.bytes
    FROM (SELECT user_id, version, sum(n) AS n, sum(bytes) AS bytes
          FROM (SELECT user_id, version, 1 AS n, octet_length(session_data::text) AS bytes FROM new_rows
                UNION ALL
                SELECT user_id, version, -1, -octet_length(session_data::text) FROM old_rows) x
          GROUP BY user_id, version) d
    WHERE v.user_id = d.user_id AND v.version = d.version AND (d.n <> 0 OR d.bytes <> 0);
  ELSE
    UPDATE e2ee_key_backup_versions v
    SET session_count = v.session_count - d.n, session_bytes = v.session_bytes - d.bytes
    FROM (SELECT user_id, version, count(*) AS n, sum(octet_length(session_data::text)) AS bytes
          FROM old_rows GROUP BY user_id, version) d
    WHERE v.user_id = d.user_id AND v.version = d.version;
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER e2ee_key_backup_sessions_insert_totals AFTER INSERT ON e2ee_key_backup_sessions REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION e2ee_key_backup_session_totals();
CREATE TRIGGER e2ee_key_backup_sessions_update_totals AFTER UPDATE ON e2ee_key_backup_sessions REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION e2ee_key_backup_session_totals();
CREATE TRIGGER e2ee_key_backup_sessions_delete_totals AFTER DELETE ON e2ee_key_backup_sessions REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION e2ee_key_backup_session_totals();

-- Keep message visibility on the small inbox, rather than replicating every
-- undeleted message ID into Electric's notification dependency Shape.
CREATE FUNCTION set_notification_message_deleted() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Legacy/canonical inbox bridges use INSERT ... ON CONFLICT even for read
  -- receipts. Reuse the current projection for an unchanged parent instead of
  -- taking message locks while the bridge already owns the notification row.
  IF TG_OP = 'UPDATE' THEN
    IF NEW.source = OLD.source AND NEW.message_id IS NOT DISTINCT FROM OLD.message_id
      AND NEW.message_deleted = OLD.message_deleted THEN RETURN NEW; END IF;
  ELSIF pg_trigger_depth() > 1 THEN
    SELECT message_deleted INTO NEW.message_deleted FROM notification_events
      WHERE id = NEW.id AND source = NEW.source
        AND message_id IS NOT DISTINCT FROM NEW.message_id;
    IF FOUND THEN RETURN NEW; END IF;
  END IF;
  IF NEW.source = 'channel' AND NEW.message_id IS NULL THEN
    NEW.message_deleted := false; -- missed_call has no message to be deleted
    RETURN NEW;
  END IF;
  NEW.message_deleted := true;
  IF NEW.source = 'channel' THEN
    -- Serialize with soft deletion/restoration. A plain SELECT can see the old
    -- message while its updater cannot yet see this new notification.
    SELECT deleted_at IS NOT NULL INTO NEW.message_deleted
      FROM messages WHERE id = NEW.message_id FOR SHARE;
    NEW.message_deleted := COALESCE(NEW.message_deleted, true);
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER notification_message_deleted BEFORE INSERT OR UPDATE OF source,message_id,message_deleted ON notification_events
  FOR EACH ROW EXECUTE FUNCTION set_notification_message_deleted();

CREATE FUNCTION sync_notification_message_deleted() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE notification_events SET message_deleted = (NEW.deleted_at IS NOT NULL)
    WHERE source = 'channel' AND message_id = NEW.id
      AND message_deleted IS DISTINCT FROM (NEW.deleted_at IS NOT NULL);
  RETURN NULL;
END;
$$;
CREATE TRIGGER message_notification_deleted AFTER UPDATE OF deleted_at ON messages
  FOR EACH ROW WHEN (OLD.deleted_at IS DISTINCT FROM NEW.deleted_at)
  EXECUTE FUNCTION sync_notification_message_deleted();

-- E2EE: 暗号化チャンネル（#357。仕様は docs/e2ee.md の「DB」と「membership_epoch と送信の順序」）。
-- channels.encrypted と CHECK channels_encrypted_private は #354 で足した。
ALTER TABLE channels ADD COLUMN membership_epoch bigint NOT NULL DEFAULT 0;

ALTER TABLE messages ADD COLUMN ciphertext jsonb;
ALTER TABLE messages ADD COLUMN epoch bigint;
ALTER TABLE messages ADD COLUMN revision integer NOT NULL DEFAULT 0;
ALTER TABLE messages ADD CONSTRAINT messages_ciphertext_shape
  CHECK (ciphertext IS NULL OR (content = '' AND epoch IS NOT NULL));

-- encrypted は作成時だけ指定できる。後続の main migration が変換 API 用の保護関数に置き換える。
CREATE FUNCTION e2ee_protect_channel_encryption() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'channels.encrypted cannot be changed' USING ERRCODE = '23514';
END $$;
CREATE TRIGGER channels_encrypted_immutable BEFORE UPDATE ON channels
  FOR EACH ROW WHEN (OLD.encrypted IS DISTINCT FROM NEW.encrypted)
  EXECUTE FUNCTION e2ee_protect_channel_encryption();

-- 暗号化への切替後も復元可能な平文ノートを隠さない。チャンネル行の更新ロックを取得してから確認するため、
-- ノートAPIのチャンネルロックと切替が直列になる。
CREATE FUNCTION e2ee_reject_channel_encryption_with_notes() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT OLD.encrypted AND NEW.encrypted AND EXISTS (
    SELECT 1 FROM channel_notes
    WHERE channel_id = NEW.id
      AND (deleted_at IS NULL OR deleted_at >= (statement_timestamp() AT TIME ZONE 'UTC') - interval '24 hours')
  ) THEN
    RAISE EXCEPTION 'remove active and restorable channel notes before encrypting the channel' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER channels_encrypted_reject_notes BEFORE UPDATE OF encrypted ON channels
  FOR EACH ROW WHEN (OLD.encrypted IS DISTINCT FROM NEW.encrypted AND NEW.encrypted)
  EXECUTE FUNCTION e2ee_reject_channel_encryption_with_notes();

-- DBへ直接書く経路も含め、暗号化チャンネルに平文ノートを作らせない。暗号化列のUPDATEが取る
-- NO KEY UPDATEとも競合するFOR SHAREを使う。ノートAPIも先に同じチャンネルをFOR SHAREする。
-- 直接SQLでchannel_notesを更新・削除する経路も、先に同じchannels行をFOR SHAREして同じロック順を保つこと。
CREATE FUNCTION e2ee_reject_plaintext_channel_notes() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE enc boolean;
BEGIN
  SELECT encrypted INTO enc FROM channels WHERE id = NEW.channel_id FOR SHARE;
  IF COALESCE(enc, false) THEN
    RAISE EXCEPTION 'channel notes are unavailable in encrypted channels' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER channel_notes_e2ee_reject_plaintext BEFORE INSERT OR UPDATE ON channel_notes
  FOR EACH ROW EXECUTE FUNCTION e2ee_reject_plaintext_channel_notes();

-- 論理削除した行（DELETE /api/messages/{id} と履歴の消去）の暗号文は残さない。
CREATE FUNCTION e2ee_clear_deleted_ciphertext() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.ciphertext := NULL;
  RETURN NEW;
END $$;
CREATE TRIGGER messages_clear_deleted_ciphertext BEFORE INSERT OR UPDATE ON messages
  FOR EACH ROW WHEN (NEW.deleted_at IS NOT NULL AND NEW.ciphertext IS NOT NULL)
  EXECUTE FUNCTION e2ee_clear_deleted_ciphertext();

-- 論理削除した行（DELETE /api/messages/{id} と履歴の消去）の本文と付随データも残さない。行は墓石として残す
-- ので、Electric の shape から消える動き（move-out）は変わらない。
CREATE FUNCTION messages_clear_deleted_content() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.content := '';
  NEW.card := NULL;
  NEW.metadata := NULL;
  NEW.display_data := '{}'::jsonb;
  NEW.app_blocks := NULL;
  NEW.app_attachments := NULL;
  NEW.app_unfurls := NULL;
  RETURN NEW;
END $$;
CREATE TRIGGER messages_clear_deleted_content BEFORE INSERT OR UPDATE ON messages
  FOR EACH ROW WHEN (NEW.deleted_at IS NOT NULL AND (
    NEW.content <> '' OR NEW.card IS NOT NULL OR NEW.metadata IS NOT NULL OR NEW.display_data <> '{}'::jsonb
    OR NEW.app_blocks IS NOT NULL OR NEW.app_attachments IS NOT NULL OR NEW.app_unfurls IS NOT NULL))
  EXECUTE FUNCTION messages_clear_deleted_content();

-- そのユーザーが参加しているすべての暗号化チャンネル（削除済みを除く）の membership_epoch を 1 増やす。
-- 端末の削除、アカウントの無効化、クロス署名鍵の変更、鍵バックアップの版の作成で使う。
-- 行は id の昇順にまとめてロックし、ロックした行だけを更新する（並行した一括更新と行き詰まらない）。
-- 参加先を読む前に、メンバー単位のロック (3, hashtext(user_id)) を取る。暗号化チャンネルへのメンバーの追加も、
-- 追加する人について同じロックを取ってから channel_user に書く。これで、参加先を確定してからコミットするまでに
-- 新しい所属が確定せず、追加されたチャンネルが増加から漏れない。
-- ロックの順：users の行、ユーザー単位のロック (1)、端末単位のロック (2)、メンバー単位のロック (3)、channels の行。
CREATE FUNCTION e2ee_bump_membership_epochs(target_user text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  ids text[];
BEGIN
  PERFORM pg_advisory_xact_lock(3, hashtext(target_user));
  SELECT array_agg(id) INTO ids FROM (
    SELECT id FROM channels
      WHERE encrypted AND deleted_at IS NULL
        AND id IN (SELECT channel_id FROM channel_user WHERE user_id = target_user)
      ORDER BY id FOR NO KEY UPDATE
  ) locked;
  IF ids IS NOT NULL THEN
    UPDATE channels SET membership_epoch = membership_epoch + 1
      WHERE id = ANY (ids) AND encrypted AND deleted_at IS NULL;
  END IF;
END $$;

-- アカウントの無効化でも、参加しているすべての暗号化チャンネルの membership_epoch を増やす。
-- ロックの順（users の行、端末単位のロック、channels の行、e2ee_devices の行）に合わせ、端末単位のロックのあと、
-- e2ee_devices の更新の前に増やす。
CREATE OR REPLACE FUNCTION e2ee_delete_devices_on_deactivate() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  d text;
BEGIN
  -- 鍵の行も端末ごとに device_id の昇順で消す。keys/claim は宛先を (user_id, device_id) の昇順で
  -- 払い出すので、同じ順で行ロックを取り、並行した claim と行き詰まらない。
  FOR d IN SELECT device_id FROM e2ee_devices
      WHERE user_id = NEW.id AND deleted_at IS NULL ORDER BY device_id COLLATE "C" LOOP
    PERFORM pg_advisory_xact_lock(2, hashtext(NEW.id || ':' || d));
    DELETE FROM e2ee_key_signatures
      WHERE signer_user_id = NEW.id AND target_user_id = NEW.id AND target_key_id = d;
    DELETE FROM e2ee_one_time_keys WHERE user_id = NEW.id AND device_id = d;
    DELETE FROM e2ee_fallback_keys WHERE user_id = NEW.id AND device_id = d;
    -- 未受信の to-device メッセージも消す（#355）。to-device の送信は同じ端末単位のロックのあとに
    -- deleted_at を読み直すので、このあとで削除済みの端末に入り直らない。
    DELETE FROM e2ee_to_device_messages WHERE recipient_user_id = NEW.id AND recipient_device_id = d;
  END LOOP;
  PERFORM e2ee_bump_membership_epochs(NEW.id);
  UPDATE e2ee_devices SET deleted_at = now() WHERE user_id = NEW.id AND deleted_at IS NULL;
  RETURN NULL;
END $$;

-- membership_epoch だけの変更では、通知の表示、App のイベント、Home の同期を作り直さない。
CREATE OR REPLACE FUNCTION sync_channel_notification_display() RETURNS trigger LANGUAGE plpgsql SET jit=off AS $$
BEGIN
  IF (to_jsonb(OLD) - 'membership_epoch') IS NOT DISTINCT FROM (to_jsonb(NEW) - 'membership_epoch') THEN RETURN NULL; END IF;
  INSERT INTO display_refresh_queue(kind,target) VALUES ('channel',NEW.id) ON CONFLICT DO NOTHING;
  RETURN NULL;
END;
$$;
CREATE OR REPLACE FUNCTION app_channel_events_v2() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE row_data jsonb:=CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;channel text:=row_data->>'id';actor text:=COALESCE(NULLIF(current_setting('zoo.actor_id',true),''),row_data->>'created_user_id');
BEGIN
 -- membership_epoch だけの変更（暗号化チャンネルのメンバーや端末の変化）は、チャンネルのイベントにしない。
 IF TG_OP='UPDATE' AND (to_jsonb(OLD) - 'membership_epoch') IS NOT DISTINCT FROM (to_jsonb(NEW) - 'membership_epoch') THEN RETURN NULL; END IF;
 IF TG_OP='INSERT' AND NOT NEW.is_private AND NOT NEW.is_dm THEN
  PERFORM app_emit(CASE WHEN NEW.is_dm THEN 'conversation.created' ELSE 'channel.created' END,row_data,actor,channel);
 ELSIF TG_OP='INSERT' THEN NULL;
 ELSIF TG_OP='DELETE' OR row_data->>'deleted_at' IS NOT NULL AND to_jsonb(OLD)->>'deleted_at' IS NULL THEN
  PERFORM app_emit('channel.deleted',row_data,actor,channel);
 ELSE
  IF OLD.archive_at IS DISTINCT FROM NEW.archive_at THEN PERFORM app_emit(CASE WHEN NEW.archive_at IS NULL THEN 'channel.unarchived' ELSE 'channel.archived' END,row_data,actor,channel);END IF;
  IF OLD.channel_name<>NEW.channel_name THEN PERFORM app_emit('channel.renamed',row_data||jsonb_build_object('previous_name',OLD.channel_name),actor,channel);END IF;
  IF OLD.description IS DISTINCT FROM NEW.description THEN PERFORM app_emit('channel.purpose_changed',row_data,actor,channel);END IF;
  IF OLD.topic IS DISTINCT FROM NEW.topic THEN PERFORM app_emit('channel.topic_changed',row_data,actor,channel);END IF;
  IF OLD.is_private<>NEW.is_private THEN PERFORM app_emit('channel.privacy_changed',row_data||jsonb_build_object('previous_is_private',OLD.is_private),actor,channel);END IF;
  IF OLD.posting_policy<>NEW.posting_policy THEN PERFORM app_emit('channel.posting_permissions_changed',row_data,actor,channel);END IF;
  IF to_jsonb(OLD) IS DISTINCT FROM row_data THEN PERFORM app_emit('channel.updated',row_data,actor,channel);END IF;
 END IF;
 RETURN NULL;
END $$;

-- 文レベルのトリガーは OLD と NEW を見られないので、UPDATE だけを行レベルのトリガーに分ける。
DROP TRIGGER channels_home_live ON channels;
CREATE TRIGGER channels_home_live AFTER INSERT OR DELETE ON channels FOR EACH STATEMENT EXECUTE FUNCTION notify_home_timeline();
CREATE TRIGGER channels_home_live_update AFTER UPDATE ON channels FOR EACH ROW
  WHEN ((to_jsonb(OLD) - 'membership_epoch') IS DISTINCT FROM (to_jsonb(NEW) - 'membership_epoch'))
  EXECUTE FUNCTION notify_home_timeline();

-- 通知の表示に埋め込むチャンネルは列を明示し、membership_epoch を含めない。
CREATE OR REPLACE VIEW notification_display AS
SELECT n.id, jsonb_build_object(
  'message', CASE WHEN m.deleted_at IS NULL AND m.id IS NOT NULL THEN
    jsonb_build_object('id',m.id,'user_id',m.user_id,'content',left(m.content,281),
      'emojis',COALESCE((SELECT jsonb_object_agg(e.key,e.value)
        FROM jsonb_each(COALESCE(m.display_data->'emojis','{}'::jsonb)) e
        WHERE strpos(left(m.content,281),':'||e.key||':')>0 OR
          badge.reaction->>'emoji' IN (e.key,':'||e.key||':')), '{}'::jsonb)) ELSE NULL END,
  'reactions', CASE WHEN n.notification_type='reaction' AND m.deleted_at IS NULL AND badge.reaction IS NOT NULL
    THEN jsonb_build_array(badge.reaction) ELSE '[]'::jsonb END,
  'actor', jsonb_build_object('id',u.id,'user_name',u.user_name,'display_name',u.display_name,
    'avatar_url',u.avatar_url,'is_bot',u.is_bot,'app_id',u.app_id),
  'channel', jsonb_build_object('id',c.id,'channel_name',c.channel_name,'description',c.description,'created_user_id',c.created_user_id,'is_private',c.is_private,'is_dm',c.is_dm,'created_at',c.created_at,'updated_at',c.updated_at,'archive_at',c.archive_at,'deleted_at',c.deleted_at,'imported_from_slack',c.imported_from_slack,'slack_import_kind',c.slack_import_kind,'slack_imported_at',c.slack_imported_at,'topic',c.topic,'posting_policy',c.posting_policy,'encrypted',c.encrypted,'is_nsfw',c.is_nsfw)
) AS display_data
FROM notification_events n JOIN users u ON u.id=n.actor_id JOIN channels c ON c.id=n.channel_id
LEFT JOIN messages m ON m.id=n.message_id AND m.channel_id=n.channel_id
LEFT JOIN LATERAL (
  SELECT entry.value AS reaction FROM jsonb_array_elements(COALESCE(m.display_data->'reactions','[]'::jsonb)) AS entry(value)
  WHERE n.notification_type='reaction' AND entry.value->>'user_id'=n.actor_id
  ORDER BY entry.value->>'created_at' DESC,entry.value->>'id' LIMIT 1
) badge ON true
WHERE n.source='channel';

-- E2EE: 暗号化チャンネルで平文に依存する機能を止める（#358。仕様は docs/e2ee.md の「DB」と「機能ごとの扱い」）。

-- 暗号化チャンネルの messages に平文が入らないようにする。API 以外の経路（Webhook、App と委任トークン、
-- Slack 取り込み、Home の同期など）で書き込まれても止める最後の防御。論理削除した行の ciphertext は
-- messages_clear_deleted_ciphertext（名前の順でこれより先に動く）が消す。
CREATE FUNCTION e2ee_reject_plaintext_messages() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM channels WHERE id = NEW.channel_id AND encrypted) THEN
    RETURN NEW;
  END IF;
  IF NEW.deleted_at IS NULL AND (NEW.content <> '' OR NEW.ciphertext IS NULL) THEN
    RAISE EXCEPTION 'messages in an encrypted channel require ciphertext and empty content' USING ERRCODE = '23514';
  END IF;
  IF NULLIF(NEW.app_attachments, '') IS NOT NULL OR NULLIF(NEW.app_blocks, '') IS NOT NULL
     OR NULLIF(NEW.app_unfurls, '') IS NOT NULL OR NULLIF(NEW.metadata, '') IS NOT NULL
     OR NULLIF(NEW.card, '') IS NOT NULL OR NEW.home_post_id IS NOT NULL OR NEW.apub THEN
    RAISE EXCEPTION 'messages in an encrypted channel cannot carry plaintext fields' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER messages_e2ee_reject_plaintext BEFORE INSERT OR UPDATE ON messages
  FOR EACH ROW EXECUTE FUNCTION e2ee_reject_plaintext_messages();

-- 暗号化チャンネルには App（Bot）と Webhook のユーザーを入れない。
CREATE FUNCTION e2ee_reject_bot_members() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM users WHERE id = NEW.user_id AND is_bot)
     AND EXISTS (SELECT 1 FROM channels WHERE id = NEW.channel_id AND encrypted) THEN
    RAISE EXCEPTION 'apps cannot join an encrypted channel' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER channel_user_e2ee_reject_bots BEFORE INSERT OR UPDATE ON channel_user
  FOR EACH ROW EXECUTE FUNCTION e2ee_reject_bot_members();

-- 暗号化チャンネルのメッセージは App のイベントにしない。
CREATE OR REPLACE FUNCTION app_message_events_v2() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE data jsonb; row_data jsonb; old_data jsonb; installation record;
BEGIN
 -- 暗号化チャンネルのメッセージは App のイベントにしない（本文の解析による app.mentioned と link.shared も作らない）。
 IF EXISTS(SELECT 1 FROM channels WHERE id=(CASE WHEN TG_OP='DELETE' THEN OLD.channel_id ELSE NEW.channel_id END) AND encrypted) THEN RETURN NULL; END IF;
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
   IF is_mention(NEW.content,installation.user_name) THEN PERFORM app_emit('app.mentioned',data,NEW.user_id,NEW.channel_id,NULL,installation.id);END IF;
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

-- 暗号化チャンネルは Home/LTL に同期しない（暗号化チャンネルは非公開なので今も対象外だが、明示する）。
CREATE OR REPLACE FUNCTION sync_channel_home_post() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.home_post_id IS NOT NULL THEN
    UPDATE home_posts SET parent_id=COALESCE(NEW.parent_id,parent_id),content=NEW.content,deleted_at=NEW.deleted_at AT TIME ZONE 'UTC',updated_at=NEW.updated_at AT TIME ZONE 'UTC'
    WHERE id=NEW.home_post_id AND (content,deleted_at,parent_id) IS DISTINCT FROM (NEW.content,NEW.deleted_at AT TIME ZONE 'UTC',COALESCE(NEW.parent_id,parent_id));
  ELSIF TG_OP='INSERT' AND NEW.deleted_at IS NULL AND EXISTS (
    SELECT 1 FROM channels c CROSS JOIN activitypub_settings s WHERE c.id=NEW.channel_id
      AND NOT c.is_private AND NOT c.is_dm AND NOT c.encrypted AND c.deleted_at IS NULL
      AND (channel_matches_ltl(c.channel_name,s.ltl_channel_pattern) OR EXISTS(
        SELECT 1 FROM home_posts parent WHERE parent.id=NEW.parent_id AND parent.channel_id=NEW.channel_id AND parent.deleted_at IS NULL
      ))
  ) THEN
    INSERT INTO home_posts(id,user_id,content,channel_id,created_at,parent_id,visibility,reply_user_id)
      VALUES(NEW.id,NEW.user_id,NEW.content,NEW.channel_id,NEW.created_at AT TIME ZONE 'UTC',NEW.parent_id,
        COALESCE((SELECT visibility FROM home_posts WHERE id=NEW.parent_id),'local'),
        (SELECT user_id FROM home_posts WHERE id=NEW.parent_id)) ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END $$;

-- E2EE: 暗号化した添付（#364。仕様は docs/e2ee.md の「暗号化した添付」）。
-- 暗号化チャンネルの attachments には、クライアントで暗号化した添付だけを置く。本当のファイル名、MIME、
-- 画像の大きさは Megolm で暗号化した本文に入るので、行には決まったファイル名と Content-Type だけを許し、
-- 画像の情報（width、height、blurhash）を持たせない。保存先も、presign が作る attachments/<channel_id>/ に限る
-- （Home の画像などの平文のオブジェクトを指させない）。API 以外の経路で書き込まれても止める最後の防御。
CREATE FUNCTION e2ee_reject_plaintext_attachments() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM channels WHERE id = NEW.channel_id AND encrypted) THEN
    RETURN NEW;
  END IF;
  IF NEW.file_name <> 'encrypted.bin' OR NEW.content_type <> 'application/octet-stream'
     OR NEW.width IS NOT NULL OR NEW.height IS NOT NULL OR NEW.blurhash IS NOT NULL
     OR left(NEW.storage_key, length('attachments/' || NEW.channel_id || '/')) <> 'attachments/' || NEW.channel_id || '/' THEN
    RAISE EXCEPTION 'attachments in an encrypted channel must be encrypted on the client' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER attachments_e2ee_reject_plaintext BEFORE INSERT OR UPDATE ON attachments
  FOR EACH ROW EXECUTE FUNCTION e2ee_reject_plaintext_attachments();

-- E2EE: Bot を端末として暗号化チャンネルに参加させる（#366。仕様は docs/e2ee.md の「Bot の端末」）。
-- チャンネルのメンバーが明示的に許可した Bot だけを、暗号化チャンネルのメンバーにする。許可は Bot が
-- チャンネルから外れると消える（channel_user の行の削除のトリガー）。
CREATE TABLE e2ee_bot_grants (
  channel_id text NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  bot_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  granted_by text REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (channel_id, bot_user_id)
);
CREATE INDEX e2ee_bot_grants_bot ON e2ee_bot_grants (bot_user_id);

-- 暗号化チャンネルには、許可のない App（Bot）と Webhook のユーザーを入れない。
CREATE OR REPLACE FUNCTION e2ee_reject_bot_members() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM users WHERE id = NEW.user_id AND is_bot)
     AND EXISTS (SELECT 1 FROM channels WHERE id = NEW.channel_id AND encrypted)
     AND NOT EXISTS (SELECT 1 FROM e2ee_bot_grants WHERE channel_id = NEW.channel_id AND bot_user_id = NEW.user_id) THEN
    RAISE EXCEPTION 'apps cannot join an encrypted channel' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

-- Bot がチャンネルから外れたら（退出、キック、App の管理画面からの削除のどれでも）、許可も消す。
-- もう一度入れるには、メンバーがもう一度許可する。
CREATE FUNCTION e2ee_revoke_bot_grant() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM e2ee_bot_grants WHERE channel_id = OLD.channel_id AND bot_user_id = OLD.user_id;
  RETURN NULL;
END $$;
CREATE TRIGGER channel_user_e2ee_revoke_bot_grant AFTER DELETE ON channel_user
  FOR EACH ROW EXECUTE FUNCTION e2ee_revoke_bot_grant();

-- 暗号化チャンネルのメッセージは、許可のある Bot の App（e2ee:device を持つインストール）にだけ、暗号文と
-- 照合に使う列だけのイベントにする（本文の解析による app.mentioned と link.shared は作らない）。
CREATE OR REPLACE FUNCTION app_message_events_v2() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE data jsonb; row_data jsonb; old_data jsonb; installation record; channel_ref text; encrypted_event text;
BEGIN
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
   IF is_mention(NEW.content,installation.user_name) THEN PERFORM app_emit('app.mentioned',data,NEW.user_id,NEW.channel_id,NULL,installation.id);END IF;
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

-- E2EE: 既存の非公開チャンネルと DM を暗号化に切り替える（#367。仕様は docs/e2ee.md の「既存のチャンネルの暗号化」）。
-- encrypted は false から true にだけ変えられる（true から false は今までどおり拒否する）。切り替えは
-- POST /api/channels/{id}/encrypt が、チャンネルの行を FOR UPDATE でロックして行う。平文を書く経路（下のトリガーと、
-- API の平文の経路）は、チャンネルの行を FOR KEY SHARE で読んでから encrypted を判定するので、切り替えと直列になる
-- （FOR KEY SHARE は FOR UPDATE とだけ衝突し、外部キーの検査と同じ強さなので、ほかの書き込みを待たせない）。
-- 切り替えるときは、許可のない App（Bot）と Webhook のユーザーがメンバーにいないこと、Incoming Webhook が
-- ないことを求める（API の 409 E2EE_CONVERSION_BLOCKED の最後の防御）。
CREATE OR REPLACE FUNCTION e2ee_protect_channel_encryption() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.encrypted THEN
    RAISE EXCEPTION 'channels.encrypted cannot be changed' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM channel_user cu JOIN users u ON u.id = cu.user_id
               WHERE cu.channel_id = NEW.id AND u.is_bot
                 AND NOT EXISTS (SELECT 1 FROM e2ee_bot_grants g
                                   WHERE g.channel_id = cu.channel_id AND g.bot_user_id = cu.user_id))
     OR EXISTS (SELECT 1 FROM channel_webhooks WHERE channel_id = NEW.id) THEN
    RAISE EXCEPTION 'remove apps and webhooks before encrypting the channel' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

-- 暗号化チャンネルの messages に平文が入らないようにする（#358）。#367 からは、切り替える前の平文の行
-- （epoch と ciphertext のない行）が残る。その行は、本文と平文の列をそのままにするか消すだけの更新
-- （リアクションの表示、論理削除、投稿者の付け替えなど）を認め、新しい平文を足す更新と、暗号文への書き換えは拒否する。
-- 新しい行は、今までどおり暗号文だけを認める。
CREATE OR REPLACE FUNCTION e2ee_reject_plaintext_messages() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  enc boolean;
BEGIN
  -- encrypted の条件を WHERE に入れると、切り替える前の版で条件に合わない行はロックされず、切り替えを待たない。
  SELECT encrypted INTO enc FROM channels WHERE id = NEW.channel_id FOR KEY SHARE;
  IF NOT COALESCE(enc, false) THEN
    RETURN NEW;
  END IF;
  -- 別のチャンネルから移した行は、切り替える前からこのチャンネルにあった行ではないので、例外にしない。
  IF TG_OP = 'UPDATE' AND OLD.channel_id = NEW.channel_id AND OLD.epoch IS NULL AND OLD.ciphertext IS NULL THEN
    IF NEW.ciphertext IS NOT NULL OR NEW.epoch IS NOT NULL
       OR (NEW.content IS DISTINCT FROM OLD.content AND NEW.content <> '')
       OR (NULLIF(NEW.app_attachments, '') IS DISTINCT FROM NULLIF(OLD.app_attachments, '') AND NULLIF(NEW.app_attachments, '') IS NOT NULL)
       OR (NULLIF(NEW.app_blocks, '') IS DISTINCT FROM NULLIF(OLD.app_blocks, '') AND NULLIF(NEW.app_blocks, '') IS NOT NULL)
       OR (NULLIF(NEW.app_unfurls, '') IS DISTINCT FROM NULLIF(OLD.app_unfurls, '') AND NULLIF(NEW.app_unfurls, '') IS NOT NULL)
       OR (NULLIF(NEW.metadata, '') IS DISTINCT FROM NULLIF(OLD.metadata, '') AND NULLIF(NEW.metadata, '') IS NOT NULL)
       OR (NULLIF(NEW.card, '') IS DISTINCT FROM NULLIF(OLD.card, '') AND NULLIF(NEW.card, '') IS NOT NULL)
       OR (NEW.home_post_id IS DISTINCT FROM OLD.home_post_id AND NEW.home_post_id IS NOT NULL)
       OR (NEW.apub AND NOT OLD.apub)
       OR (OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL) THEN
      RAISE EXCEPTION 'messages written before the channel was encrypted cannot be changed to carry new content' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  -- 削除済みの行は本文が空になる（messages_clear_deleted_content）。それでも、別のチャンネルから暗号文のない
  -- 行を移してくることは、削除済みかどうかにかかわらず認めない。
  IF NEW.content <> '' OR (NEW.deleted_at IS NULL AND NEW.ciphertext IS NULL)
     OR (TG_OP = 'UPDATE' AND OLD.channel_id IS DISTINCT FROM NEW.channel_id AND NEW.ciphertext IS NULL) THEN
    RAISE EXCEPTION 'messages in an encrypted channel require ciphertext and empty content' USING ERRCODE = '23514';
  END IF;
  IF NULLIF(NEW.app_attachments, '') IS NOT NULL OR NULLIF(NEW.app_blocks, '') IS NOT NULL
     OR NULLIF(NEW.app_unfurls, '') IS NOT NULL OR NULLIF(NEW.metadata, '') IS NOT NULL
     OR NULLIF(NEW.card, '') IS NOT NULL
     -- Home との同期（sync_home_post）は、削除済みの行を INSERT ... ON CONFLICT で書き戻す。削除済みの行は本文が空なので、
     -- Home との紐付けだけは認める。
     OR (NEW.deleted_at IS NULL AND (NEW.home_post_id IS NOT NULL OR NEW.apub)) THEN
    RAISE EXCEPTION 'messages in an encrypted channel cannot carry plaintext fields' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

-- 暗号化チャンネルの attachments には、クライアントで暗号化した添付だけを置く（#364）。#367 からは、切り替える前の
-- 平文の添付が残る。その行は、中身、保存先、紐付けを変えない更新（センシティブの印など）だけを認める。
-- 紐付けていない平文の添付を、切り替えたあとのメッセージに紐付けることはできない。
CREATE OR REPLACE FUNCTION e2ee_reject_plaintext_attachments() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  enc boolean;
  chan_is_dm boolean;
  chan_deleted_at timestamp(3);
BEGIN
  SELECT encrypted, is_dm, deleted_at INTO enc, chan_is_dm, chan_deleted_at
  FROM channels WHERE id = NEW.channel_id FOR KEY SHARE;
  IF TG_OP = 'INSERT' AND COALESCE(chan_is_dm, false) AND chan_deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'cannot write to a deleted DM channel' USING ERRCODE = '23514';
  END IF;
  IF NOT COALESCE(enc, false) THEN
    RETURN NEW;
  END IF;
  -- 既存の分割 1 対 1 DM（dm:{a}:{b} と edm:{a}:{b}）の統合移行に限り、
  -- 紐付け済みかつ移行先チャンネルに親メッセージが移った添付を、channel_id 以外の全列を変えずに移す更新だけを認める。
  IF TG_OP = 'UPDATE'
     AND current_setting('zoo.dm_merge_migration', true) = 'on'
     AND OLD.channel_id IS DISTINCT FROM NEW.channel_id
     AND OLD.message_id IS NOT NULL
     AND (to_jsonb(NEW) - 'channel_id') IS NOT DISTINCT FROM (to_jsonb(OLD) - 'channel_id')
     AND EXISTS (
       SELECT 1 FROM channels d
       JOIN channels e ON e.channel_name = 'e' || d.channel_name
       WHERE d.id = OLD.channel_id AND e.id = NEW.channel_id
         AND d.is_dm AND NOT d.encrypted AND d.deleted_at IS NULL
         AND d.channel_name LIKE 'dm:%' AND d.channel_name NOT LIKE 'dm:group:%'
         AND e.is_dm AND e.encrypted AND e.deleted_at IS NULL
     )
     AND EXISTS (
       SELECT 1 FROM messages m
       WHERE m.id = OLD.message_id AND m.channel_id = NEW.channel_id
     ) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE'
     AND (OLD.file_name <> 'encrypted.bin' OR OLD.content_type <> 'application/octet-stream'
          OR OLD.width IS NOT NULL OR OLD.height IS NOT NULL OR OLD.blurhash IS NOT NULL
          OR left(OLD.storage_key, length('attachments/' || OLD.channel_id || '/')) <> 'attachments/' || OLD.channel_id || '/') THEN
    IF (NEW.file_name, NEW.content_type, NEW.width, NEW.height, NEW.blurhash, NEW.storage_key, NEW.message_id, NEW.channel_id)
       IS NOT DISTINCT FROM (OLD.file_name, OLD.content_type, OLD.width, OLD.height, OLD.blurhash, OLD.storage_key, OLD.message_id, OLD.channel_id) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'attachments uploaded before the channel was encrypted cannot be changed' USING ERRCODE = '23514';
  END IF;
  IF NEW.file_name <> 'encrypted.bin' OR NEW.content_type <> 'application/octet-stream'
     OR NEW.width IS NOT NULL OR NEW.height IS NOT NULL OR NEW.blurhash IS NOT NULL
     OR left(NEW.storage_key, length('attachments/' || NEW.channel_id || '/')) <> 'attachments/' || NEW.channel_id || '/' THEN
    RAISE EXCEPTION 'attachments in an encrypted channel must be encrypted on the client' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

-- 暗号化チャンネルには、許可のない App（Bot）と Webhook のユーザーを入れない（#366）。切り替えと直列にするため、
-- チャンネルの行を FOR KEY SHARE で読んでから判定する。
CREATE OR REPLACE FUNCTION e2ee_reject_bot_members() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  enc boolean;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM users WHERE id = NEW.user_id AND is_bot) THEN
    RETURN NEW;
  END IF;
  SELECT encrypted INTO enc FROM channels WHERE id = NEW.channel_id FOR KEY SHARE;
  IF COALESCE(enc, false)
     AND NOT EXISTS (SELECT 1 FROM e2ee_bot_grants WHERE channel_id = NEW.channel_id AND bot_user_id = NEW.user_id) THEN
    RAISE EXCEPTION 'apps cannot join an encrypted channel' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

-- 暗号化チャンネルには Incoming Webhook を作らない（#358 の API の拒否の最後の防御）。切り替えと直列にする。
CREATE FUNCTION e2ee_reject_channel_webhooks() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  enc boolean;
BEGIN
  SELECT encrypted INTO enc FROM channels WHERE id = NEW.channel_id FOR KEY SHARE;
  IF COALESCE(enc, false) THEN
    RAISE EXCEPTION 'webhooks cannot be added to an encrypted channel' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER channel_webhooks_e2ee_reject BEFORE INSERT OR UPDATE OF channel_id ON channel_webhooks
  FOR EACH ROW EXECUTE FUNCTION e2ee_reject_channel_webhooks();

-- Thread membership survives archival; an explicit leave is never inferred from history.
CREATE TABLE thread_participants (
  thread_id text NOT NULL REFERENCES messages(id) ON DELETE CASCADE ON UPDATE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE ON UPDATE CASCADE,
  joined_at timestamp(3) NOT NULL DEFAULT (now() AT TIME ZONE 'UTC'),
  left_at timestamp(3),
  updated_at timestamp(3) NOT NULL DEFAULT (now() AT TIME ZONE 'UTC'),
  PRIMARY KEY (thread_id,user_id)
);
CREATE INDEX thread_participants_joined ON thread_participants(user_id,thread_id) WHERE left_at IS NULL;
ALTER TABLE messages ADD COLUMN reply_target_id text;
ALTER TABLE home_posts ADD COLUMN reply_target_id text;

-- Rollout is explicit: deploy readers/writers before normalizing historical data.
CREATE TABLE thread_rollout (
  id boolean PRIMARY KEY DEFAULT true CHECK(id),
  phase text NOT NULL DEFAULT 'collecting' CHECK(phase IN ('collecting','normalizing','ready')),
  migration_after text
);
INSERT INTO thread_rollout(id) VALUES(true);
CREATE TABLE thread_migration_completed (
  thread_id text PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  completed_at timestamptz NOT NULL DEFAULT now()
);

-- Keep the original reply target separately, including targets in legacy URLs.
CREATE FUNCTION thread_root(target text) RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE current_id text:=target; next_id text; seen text[]:='{}';
BEGIN
  LOOP
    IF current_id=ANY(seen) THEN RAISE EXCEPTION 'Cyclic thread parent' USING ERRCODE='23514'; END IF;
    seen:=array_append(seen,current_id);
    SELECT parent_id INTO next_id FROM messages WHERE id=current_id;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF next_id IS NULL THEN RETURN current_id; END IF;
    current_id:=next_id;
  END LOOP;
END $$;

CREATE FUNCTION normalize_thread_parent() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE root_id text;
BEGIN
  IF NEW.parent_id IS NULL THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' AND NEW.parent_id IS NOT DISTINCT FROM OLD.parent_id THEN RETURN NEW; END IF;
  IF (SELECT phase FROM thread_rollout WHERE id)='collecting' THEN RETURN NEW; END IF;
  root_id:=thread_root(NEW.parent_id);
  -- Slack の履歴の取り込みは、削除済みの親への返信も書く (zoo.slack_import)。
  IF root_id IS NULL OR root_id=NEW.id OR NOT EXISTS (
    SELECT 1 FROM messages WHERE id=root_id AND channel_id=NEW.channel_id AND (
      deleted_at IS NULL
      OR current_setting('zoo.thread_migration',true)='on'
      OR current_setting('zoo.slack_import',true)='on'
    )
  ) THEN RAISE EXCEPTION 'Invalid thread parent' USING ERRCODE='23514'; END IF;
  -- The encrypted payload authenticates parent_id; never silently rewrite it.
  IF NEW.ciphertext IS NOT NULL AND (root_id IS DISTINCT FROM NEW.parent_id OR
      (TG_OP='UPDATE' AND NEW.parent_id IS DISTINCT FROM OLD.parent_id)) THEN
    RAISE EXCEPTION 'Encrypted thread parent cannot be normalized' USING ERRCODE='23514';
  END IF;
  NEW.reply_target_id:=COALESCE(NEW.reply_target_id,CASE WHEN TG_OP='UPDATE' AND current_setting('zoo.thread_migration',true)='on' THEN OLD.parent_id ELSE NEW.parent_id END);
  NEW.parent_id:=root_id;
  -- All membership changes and archival serialize on this root before reply triggers run.
  PERFORM 1 FROM messages WHERE id=root_id FOR NO KEY UPDATE;
  RETURN NEW;
END $$;
CREATE TRIGGER messages_00_thread_parent BEFORE INSERT OR UPDATE OF parent_id ON messages
  FOR EACH ROW EXECUTE FUNCTION normalize_thread_parent();

CREATE FUNCTION normalize_home_thread_parent() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE current_id text:=NEW.parent_id; next_id text; seen text[]:=ARRAY[NEW.id];
BEGIN
  IF current_id IS NULL THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' AND NEW.parent_id IS NOT DISTINCT FROM OLD.parent_id THEN RETURN NEW; END IF;
  IF (SELECT phase FROM thread_rollout WHERE id)='collecting' THEN RETURN NEW; END IF;
  NEW.reply_target_id:=COALESCE(NEW.reply_target_id,CASE WHEN TG_OP='UPDATE' AND current_setting('zoo.thread_migration',true)='on' THEN OLD.parent_id ELSE current_id END);
  LOOP
    IF current_id=ANY(seen) THEN RAISE EXCEPTION 'Cyclic Home reply' USING ERRCODE='23514'; END IF;
    seen:=array_append(seen,current_id);
    SELECT parent_id INTO next_id FROM home_posts WHERE id=current_id;
    IF NOT FOUND THEN SELECT parent_id INTO next_id FROM messages WHERE id=current_id; END IF;
    IF next_id IS NULL THEN EXIT; END IF;
    current_id:=next_id;
  END LOOP;
  NEW.parent_id:=current_id;
  -- parent_uri and reply_actor retain the actual federation reply target.
  RETURN NEW;
END $$;
CREATE TRIGGER home_posts_00_thread_parent BEFORE INSERT OR UPDATE OF parent_id ON home_posts
  FOR EACH ROW EXECUTE FUNCTION normalize_home_thread_parent();

CREATE OR REPLACE FUNCTION update_thread_activity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_author text; live_post boolean;
BEGIN
  IF current_setting('zoo.thread_migration',true)='on' THEN RETURN NULL; END IF;
  IF NEW.parent_id IS NULL OR NEW.deleted_at IS NOT NULL THEN RETURN NULL; END IF;
  IF TG_OP='UPDATE' AND NEW.parent_id IS NOT DISTINCT FROM OLD.parent_id THEN RETURN NULL; END IF;
  SELECT user_id INTO parent_author FROM messages
    WHERE id=NEW.parent_id AND deleted_at IS NULL FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  live_post:=TG_OP='INSERT' AND NEW.created_at >= date_trunc('milliseconds',transaction_timestamp() AT TIME ZONE 'UTC');
  INSERT INTO thread_participants(thread_id,user_id)
    VALUES(NEW.parent_id,parent_author),(NEW.parent_id,NEW.user_id) ON CONFLICT DO NOTHING;
  IF live_post THEN
    UPDATE thread_participants SET left_at=NULL,joined_at=now() AT TIME ZONE 'UTC',updated_at=now() AT TIME ZONE 'UTC'
      WHERE thread_id=NEW.parent_id AND user_id=NEW.user_id AND left_at IS NOT NULL;
  END IF;
  UPDATE messages SET
    thread_activity_at=GREATEST(thread_activity_at,created_at,NEW.created_at),
    thread_archive_at=CASE WHEN live_post THEN NULL ELSE thread_archive_at END
    WHERE id=NEW.parent_id;
  RETURN NULL;
END $$;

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

CREATE OR REPLACE FUNCTION sync_message_display() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target text;
BEGIN
  IF current_setting('zoo.thread_migration',true)='on' THEN RETURN NULL; END IF;
  -- Include the row and both roots in the same deterministic lock order.
  FOR target IN SELECT DISTINCT id FROM (
    SELECT CASE WHEN TG_OP <> 'DELETE' THEN NEW.id END AS id
    UNION SELECT CASE WHEN TG_OP <> 'INSERT' THEN OLD.parent_id END
    UNION SELECT CASE WHEN TG_OP <> 'DELETE' THEN NEW.parent_id END
  ) targets WHERE id IS NOT NULL ORDER BY id LOOP
    PERFORM refresh_message_display(target);
    INSERT INTO display_refresh_queue(kind,target) VALUES ('message',target) ON CONFLICT DO NOTHING;
  END LOOP;
  RETURN NULL;
END;
$$;

-- One invocation is one short transaction. Never lock all messages to migrate.
CREATE FUNCTION migrate_thread_batch(batch_size integer DEFAULT 1) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE root record; changed integer:=0; targets text[]; target text; after_id text; wrapped boolean:=false;
BEGIN
  IF (SELECT phase FROM thread_rollout WHERE id)<>'normalizing' THEN
    RAISE EXCEPTION 'Start thread normalization after deploying compatible clients and backend';
  END IF;
  -- Serialize batch cursors, then lock roots in the same order as live writes.
  SELECT migration_after INTO after_id FROM thread_rollout WHERE id FOR UPDATE;
  PERFORM set_config('zoo.thread_migration','on',true);
  LOOP
    EXIT WHEN changed>=greatest(1,least(batch_size,100));
    SELECT m.id INTO root FROM messages m
      WHERE m.id>COALESCE(after_id,'') AND m.parent_id IS NULL
        AND (m.thread_activity_at IS NOT NULL OR EXISTS(SELECT 1 FROM messages child WHERE child.parent_id=m.id))
        AND NOT EXISTS(SELECT 1 FROM thread_migration_completed done WHERE done.thread_id=m.id)
      ORDER BY m.id LIMIT 1 FOR NO KEY UPDATE;
    IF NOT FOUND THEN
      -- A subsequent sweep catches roots created behind the cursor during rollout.
      UPDATE thread_rollout SET migration_after=NULL WHERE id;
      IF changed=0 AND after_id IS NOT NULL AND NOT wrapped THEN
        after_id:=NULL; wrapped:=true; CONTINUE;
      END IF;
      EXIT;
    END IF;
    WITH RECURSIVE descendants AS (
      SELECT id FROM messages WHERE id=root.id
      UNION ALL SELECT child.id FROM messages child JOIN descendants d ON child.parent_id=d.id
    ) SELECT array_agg(id) INTO targets FROM descendants;
    IF EXISTS(SELECT 1 FROM messages WHERE id=ANY(targets) AND ciphertext IS NOT NULL
        AND parent_id IS NOT NULL AND parent_id<>root.id) THEN
      RAISE EXCEPTION 'Encrypted nested replies require a separate migration';
    END IF;
    -- Preserve every user's explicit root decision; merge nested membership only
    -- when the root has no decision yet. A nested leave takes precedence.
    INSERT INTO thread_participants(thread_id,user_id,joined_at,left_at)
      SELECT root.id,user_id,min(joined_at),max(left_at) FROM thread_participants
      WHERE thread_id=ANY(targets) GROUP BY user_id ON CONFLICT DO NOTHING;
    INSERT INTO thread_participants(thread_id,user_id)
      SELECT DISTINCT root.id,user_id FROM messages WHERE id=ANY(targets) AND deleted_at IS NULL
      ON CONFLICT DO NOTHING;
    UPDATE messages m SET thread_activity_at=states.activity_at,thread_archive_at=states.archive_at
      FROM (SELECT max(thread_activity_at) AS activity_at,
        CASE WHEN bool_or(thread_archive_at IS NULL) THEN NULL ELSE max(thread_archive_at) END AS archive_at
        FROM messages WHERE id=ANY(targets) AND thread_activity_at IS NOT NULL) states
      WHERE m.id=root.id;
    UPDATE messages SET reply_target_id=COALESCE(reply_target_id,parent_id),parent_id=root.id,
      thread_activity_at=NULL,thread_archive_at=NULL
      WHERE id=ANY(targets) AND id<>root.id;
    -- Rebuild only the migrated conversation, not the whole message table.
    FOREACH target IN ARRAY targets LOOP PERFORM refresh_message_display(target); END LOOP;
    INSERT INTO thread_migration_completed(thread_id) VALUES(root.id) ON CONFLICT DO NOTHING;
    after_id:=root.id;
    UPDATE thread_rollout SET migration_after=after_id WHERE id;
    changed:=changed+1;
  END LOOP;
  PERFORM set_config('zoo.thread_migration','off',true);
  RETURN changed;
END $$;

CREATE FUNCTION home_thread_root(target text) RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE current_id text:=target; next_id text; seen text[]:='{}';
BEGIN
  LOOP
    IF current_id=ANY(seen) THEN RAISE EXCEPTION 'Cyclic Home parent' USING ERRCODE='23514'; END IF;
    seen:=array_append(seen,current_id);
    SELECT parent_id INTO next_id FROM home_posts WHERE id=current_id;
    IF NOT FOUND THEN SELECT parent_id INTO next_id FROM messages WHERE id=current_id; END IF;
    IF next_id IS NULL THEN RETURN current_id; END IF;
    current_id:=next_id;
  END LOOP;
END $$;

CREATE FUNCTION migrate_home_thread_batch(batch_size integer DEFAULT 100) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE affected integer;
BEGIN
  IF (SELECT phase FROM thread_rollout WHERE id)<>'normalizing' THEN RAISE EXCEPTION 'Thread rollout is not normalizing'; END IF;
  PERFORM set_config('zoo.thread_migration','on',true);
  WITH batch AS (
    SELECT h.id,home_thread_root(h.parent_id) AS root_id FROM home_posts h
      WHERE h.parent_id IS NOT NULL AND h.parent_id IS DISTINCT FROM home_thread_root(h.parent_id)
      ORDER BY h.id LIMIT greatest(1,least(batch_size,1000)) FOR UPDATE SKIP LOCKED
  ) UPDATE home_posts h SET reply_target_id=COALESCE(h.reply_target_id,h.parent_id),parent_id=b.root_id
    FROM batch b WHERE h.id=b.id;
  GET DIAGNOSTICS affected=ROW_COUNT;
  PERFORM set_config('zoo.thread_migration','off',true);
  RETURN affected;
END $$;

-- Seek remote timelines by recipient without sorting their entire stored history.
ALTER TABLE apub_remote_recipients
  ADD COLUMN parent_id text,
  ADD COLUMN actor_id text NOT NULL DEFAULT '',
  ADD COLUMN published timestamptz NOT NULL DEFAULT 'epoch',
  ADD COLUMN reply_to_user boolean NOT NULL DEFAULT false,
  ADD COLUMN post_deleted boolean NOT NULL DEFAULT false;
CREATE INDEX apub_recipient_actor_timeline ON apub_remote_recipients(user_id,actor_id,published DESC,post_id DESC) WHERE NOT post_deleted;
CREATE INDEX apub_recipient_reply_actor_timeline ON apub_remote_recipients(user_id,actor_id,published DESC,post_id DESC) WHERE reply_to_user AND NOT post_deleted;
CREATE INDEX apub_recipient_reply_timeline ON apub_remote_recipients(user_id,published DESC,post_id DESC) WHERE reply_to_user AND NOT post_deleted;
ALTER TABLE apub_repost_recipients
  ADD COLUMN actor_id text NOT NULL DEFAULT '',
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT 'epoch';
CREATE INDEX apub_repost_recipient_timeline ON apub_repost_recipients(user_id,actor_id,created_at DESC,('repost:'||activity_id) DESC);
CREATE INDEX apub_own_repost_timeline ON apub_reposts(user_id,created_at DESC,('repost:'||activity_id) DESC) WHERE user_id IS NOT NULL;
CREATE INDEX apub_public_repost_timeline ON apub_reposts(created_at DESC,('repost:'||activity_id) DESC) WHERE user_id IS NOT NULL AND visibility IN ('local','public');
CREATE INDEX home_live_author_timeline ON home_posts(user_id,created_at DESC,id DESC) WHERE deleted_at IS NULL;
CREATE INDEX home_live_reply_timeline ON home_posts(reply_user_id,created_at DESC,id DESC) WHERE deleted_at IS NULL AND reply_user_id IS NOT NULL;
CREATE INDEX notification_activitypub_timeline ON notification_events(user_id,created_at DESC,id DESC) WHERE source='activitypub';

CREATE FUNCTION set_apub_recipient_order() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p apub_remote_posts%ROWTYPE;
BEGIN
  -- SHARE serializes receipt insertion with changes to the post's ordering keys.
  SELECT * INTO p FROM apub_remote_posts WHERE id=NEW.post_id FOR SHARE;
  IF p.parent_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(20880,(hashtextextended(p.parent_id,0) & 1023)::integer);
  END IF;
  NEW.parent_id:=p.parent_id;
  NEW.actor_id:=p.actor_id;
  NEW.published:=p.published;
  NEW.post_deleted:=p.deleted_at IS NOT NULL;
  NEW.reply_to_user:=EXISTS(SELECT 1 FROM home_posts WHERE id=p.parent_id AND user_id=NEW.user_id);
  RETURN NEW;
END $$;
CREATE TRIGGER apub_recipient_order BEFORE INSERT OR UPDATE OF post_id,user_id ON apub_remote_recipients FOR EACH ROW EXECUTE FUNCTION set_apub_recipient_order();
CREATE FUNCTION sync_apub_recipient_order() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE stripe integer;
BEGIN
  FOR stripe IN SELECT DISTINCT (hashtextextended(parent,0) & 1023)::integer
    FROM (VALUES(OLD.parent_id),(NEW.parent_id)) parents(parent) WHERE parent IS NOT NULL ORDER BY 1
  LOOP
    PERFORM pg_advisory_xact_lock(20880,stripe);
  END LOOP;
  UPDATE apub_remote_recipients r SET parent_id=NEW.parent_id,actor_id=NEW.actor_id,published=NEW.published,post_deleted=NEW.deleted_at IS NOT NULL,
    reply_to_user=EXISTS(SELECT 1 FROM home_posts WHERE id=NEW.parent_id AND user_id=r.user_id)
  WHERE r.post_id=NEW.id AND (r.parent_id,r.actor_id,r.published,r.post_deleted,r.reply_to_user) IS DISTINCT FROM
    (NEW.parent_id,NEW.actor_id,NEW.published,NEW.deleted_at IS NOT NULL,EXISTS(SELECT 1 FROM home_posts WHERE id=NEW.parent_id AND user_id=r.user_id));
  RETURN NULL;
END $$;
CREATE TRIGGER apub_post_recipient_order AFTER UPDATE OF actor_id,published,parent_id,deleted_at ON apub_remote_posts FOR EACH ROW
  WHEN ((OLD.actor_id,OLD.published,OLD.parent_id,OLD.deleted_at IS NOT NULL) IS DISTINCT FROM (NEW.actor_id,NEW.published,NEW.parent_id,NEW.deleted_at IS NOT NULL))
  EXECUTE FUNCTION sync_apub_recipient_order();
-- Use 1,024 lock stripes: bulk inserts cannot exhaust advisory lock memory.
CREATE FUNCTION sync_home_reply_recipient_order() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent text:=COALESCE(NEW.id,OLD.id);
BEGIN
  PERFORM pg_advisory_xact_lock(20880,(hashtextextended(parent,0) & 1023)::integer);
  UPDATE apub_remote_recipients r SET reply_to_user=EXISTS(SELECT 1 FROM home_posts WHERE id=parent AND user_id=r.user_id)
  FROM apub_remote_posts p WHERE p.id=r.post_id AND p.parent_id=parent
    AND r.reply_to_user IS DISTINCT FROM EXISTS(SELECT 1 FROM home_posts WHERE id=parent AND user_id=r.user_id);
  RETURN NULL;
END $$;
CREATE TRIGGER home_reply_recipient_order AFTER INSERT OR DELETE OR UPDATE OF user_id ON home_posts FOR EACH ROW EXECUTE FUNCTION sync_home_reply_recipient_order();
CREATE FUNCTION set_apub_repost_recipient_order() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT actor_id,created_at INTO NEW.actor_id,NEW.created_at FROM apub_reposts WHERE activity_id=NEW.activity_id FOR SHARE;
  RETURN NEW;
END $$;
CREATE TRIGGER apub_repost_recipient_order BEFORE INSERT OR UPDATE OF activity_id ON apub_repost_recipients FOR EACH ROW EXECUTE FUNCTION set_apub_repost_recipient_order();
CREATE FUNCTION sync_apub_repost_recipient_order() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE apub_repost_recipients SET actor_id=NEW.actor_id,created_at=NEW.created_at
    WHERE activity_id=NEW.activity_id AND (actor_id,created_at) IS DISTINCT FROM (NEW.actor_id,NEW.created_at);
  RETURN NULL;
END $$;
CREATE TRIGGER apub_repost_order AFTER UPDATE OF actor_id,created_at ON apub_reposts FOR EACH ROW EXECUTE FUNCTION sync_apub_repost_recipient_order();

-- Keep private/unlisted histories out of public and guest ordered scans.
CREATE INDEX home_public_timeline ON home_posts(created_at DESC,id DESC) WHERE deleted_at IS NULL AND visibility IN ('public','local');
CREATE INDEX home_public_author_timeline ON home_posts(user_id,created_at DESC,id DESC) WHERE deleted_at IS NULL AND visibility IN ('public','local');
CREATE INDEX home_public_reply_timeline ON home_posts(reply_user_id,created_at DESC,id DESC) WHERE deleted_at IS NULL AND visibility IN ('public','local') AND reply_user_id IS NOT NULL;
CREATE INDEX home_public_channel_timeline ON home_posts(channel_id,created_at DESC,id DESC) WHERE deleted_at IS NULL AND visibility IN ('public','local') AND channel_id IS NOT NULL;

CREATE INDEX home_public_profile_timeline ON home_posts(user_id,created_at DESC,id DESC) WHERE apub AND visibility='public' AND deleted_at IS NULL;

-- Foreign-key checks and cascades also need indexes covering deleted receipts.
CREATE INDEX apub_remote_posts_actor ON apub_remote_posts(actor_id);
CREATE INDEX apub_remote_recipients_owner ON apub_remote_recipients(user_id,post_id);
CREATE INDEX apub_follows_actor ON apub_follows(actor_id);
CREATE INDEX apub_accepted_followers_by_user ON apub_follows(user_id,actor_id)
    WHERE direction='incoming' AND accepted;
CREATE INDEX apub_deliveries_actor ON apub_deliveries(actor_id);

CREATE TABLE apub_reply_counts (
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  parent_id text NOT NULL,
  actor_id text NOT NULL,
  n bigint NOT NULL DEFAULT 0,
  PRIMARY KEY(user_id,parent_id,actor_id)
);
CREATE INDEX apub_recipient_parent_actor ON apub_remote_recipients(user_id,parent_id,actor_id) WHERE parent_id IS NOT NULL AND NOT post_deleted;
CREATE FUNCTION maintain_apub_reply_counts() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE old_user text; old_parent text; old_actor text; new_user text; new_parent text; new_actor text; item record;
BEGIN
  IF TG_OP<>'INSERT' AND OLD.parent_id IS NOT NULL AND NOT OLD.post_deleted THEN
    old_user:=OLD.user_id;old_parent:=OLD.parent_id;old_actor:=OLD.actor_id;
  END IF;
  IF TG_OP<>'DELETE' AND NEW.parent_id IS NOT NULL AND NOT NEW.post_deleted THEN
    new_user:=NEW.user_id;new_parent:=NEW.parent_id;new_actor:=NEW.actor_id;
  END IF;
  IF (old_user,old_parent,old_actor) IS NOT DISTINCT FROM (new_user,new_parent,new_actor) THEN RETURN NULL; END IF;
  -- Order actual counter keys, including moves between parents/actors/owners.
  FOR item IN SELECT u,p,a,sum(delta)::bigint AS delta FROM
    (VALUES(old_user,old_parent,old_actor,-1),(new_user,new_parent,new_actor,1)) changes(u,p,a,delta)
    WHERE u IS NOT NULL GROUP BY u,p,a ORDER BY u,p,a
  LOOP
    -- A cascading user deletion removes counters itself; do not recreate them.
    IF EXISTS(SELECT 1 FROM users WHERE id=item.u) THEN
      INSERT INTO apub_reply_counts(user_id,parent_id,actor_id,n) VALUES(item.u,item.p,item.a,item.delta)
      ON CONFLICT(user_id,parent_id,actor_id) DO UPDATE SET n=apub_reply_counts.n+EXCLUDED.n;
    END IF;
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER apub_reply_counts_change AFTER INSERT OR DELETE OR UPDATE OF user_id,parent_id,actor_id,post_deleted ON apub_remote_recipients FOR EACH ROW EXECUTE FUNCTION maintain_apub_reply_counts();

CREATE TABLE home_reaction_totals (
 post_id text NOT NULL,
 source_kind smallint NOT NULL,
 group_key text NOT NULL,
 reaction text NOT NULL,
 emoji jsonb,
 n bigint NOT NULL DEFAULT 0,
 PRIMARY KEY(post_id,source_kind,group_key)
);
CREATE INDEX home_reaction_totals_live ON home_reaction_totals(post_id,source_kind,group_key) WHERE n>0;
CREATE TABLE home_repost_totals (
 post_id text PRIMARY KEY,
 n bigint NOT NULL DEFAULT 0
);
CREATE TABLE home_private_repost_totals (
 user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 post_id text NOT NULL,
 n bigint NOT NULL DEFAULT 0,
 PRIMARY KEY(user_id,post_id)
);
ALTER TABLE apub_repost_recipients ADD COLUMN post_id text NOT NULL DEFAULT '';
ALTER TABLE apub_repost_recipients ADD COLUMN private_counted boolean NOT NULL DEFAULT false;
CREATE INDEX apub_blocked_actors ON apub_actors(id) WHERE blocked;
CREATE INDEX apub_reaction_owner_post ON apub_reactions(post_id,user_id) WHERE user_id IS NOT NULL;
-- 表示の再構築（display_scope_batch）が actor_id / 絵文字画像ID 単位で post_id>cursor のキーセットを引く索引。
CREATE INDEX apub_reaction_actor_post ON apub_reactions(actor_id,post_id);
CREATE INDEX apub_reaction_image_post ON apub_reactions((emoji->>'image_id'),post_id) WHERE (emoji->>'image_id') IS NOT NULL;
CREATE INDEX apub_repost_owner_post ON apub_reposts(user_id,post_id) WHERE user_id IS NOT NULL;

-- Explicit UTF-8 keeps keys independent of client_encoding; JSONB canonically
-- encodes both fixed argument types. Hashing keeps long custom URIs out of keys.
CREATE FUNCTION home_reaction_key(reaction text, emoji jsonb) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
 SELECT encode(sha256(convert_to(jsonb_build_array(reaction,emoji)::text,'UTF8')),'hex');
$$;
CREATE INDEX apub_reaction_group_order ON apub_reactions(post_id,(user_id IS NULL),home_reaction_key(reaction,emoji),created_at);
CREATE INDEX message_reaction_group_order ON message_reactions(message_id,home_reaction_key(emoji,NULL::jsonb),created_at);

CREATE FUNCTION maintain_home_reaction_totals() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE before_row jsonb; after_row jsonb; item record;
BEGIN
 IF TG_OP<>'INSERT' THEN before_row:=to_jsonb(OLD); END IF;
 IF TG_OP<>'DELETE' THEN after_row:=to_jsonb(NEW); END IF;
 -- The existing display triggers lock messages too. Take that lock before
 -- the shared counter, including linked-post reactions from either API.
 PERFORM id FROM messages WHERE id IN (
  SELECT COALESCE(r->>'post_id',r->>'message_id') FROM (VALUES(before_row),(after_row)) v(r)
 ) ORDER BY id FOR NO KEY UPDATE;
 FOR item IN
  WITH changes AS (SELECT r,d FROM (VALUES(before_row,-1),(after_row,1)) v(r,d) WHERE r IS NOT NULL),
  entries AS (SELECT CASE WHEN TG_TABLE_NAME='message_reactions' THEN r->>'message_id' ELSE r->>'post_id' END AS post_id,
   CASE WHEN TG_TABLE_NAME='message_reactions' THEN 2 WHEN r->>'user_id' IS NULL THEN 0 ELSE 1 END::smallint AS kind,
   CASE WHEN TG_TABLE_NAME='message_reactions' THEN r->>'emoji' ELSE r->>'reaction' END AS reaction,
   CASE WHEN TG_TABLE_NAME='message_reactions' THEN NULL::jsonb ELSE NULLIF(r->'emoji','null'::jsonb) END AS emoji,d FROM changes)
  SELECT post_id,kind,home_reaction_key(reaction,emoji) AS key,reaction,emoji,sum(d)::bigint AS delta
   FROM entries GROUP BY post_id,kind,key,reaction,emoji HAVING sum(d)<>0 ORDER BY post_id,kind,key
 LOOP
  INSERT INTO home_reaction_totals(post_id,source_kind,group_key,reaction,emoji,n)
   VALUES(item.post_id,item.kind,item.key,item.reaction,item.emoji,item.delta)
   ON CONFLICT(post_id,source_kind,group_key) DO UPDATE SET n=home_reaction_totals.n+EXCLUDED.n;
 END LOOP;
 RETURN NULL;
END $$;
CREATE TRIGGER home_reaction_totals_change AFTER INSERT OR UPDATE OR DELETE ON apub_reactions FOR EACH ROW EXECUTE FUNCTION maintain_home_reaction_totals();
CREATE TRIGGER home_message_reaction_totals_change AFTER INSERT OR UPDATE OR DELETE ON message_reactions FOR EACH ROW EXECUTE FUNCTION maintain_home_reaction_totals();

CREATE FUNCTION maintain_home_repost_totals() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE before_row jsonb; after_row jsonb; item record; stripe integer;
BEGIN
 IF TG_OP<>'INSERT' THEN before_row:=to_jsonb(OLD); END IF;
 IF TG_OP<>'DELETE' THEN after_row:=to_jsonb(NEW); END IF;
 -- Public and per-recipient deltas for a post share a transaction lock.
 -- No request can hold private counter keys in opposite recipient orders.
 FOR stripe IN SELECT DISTINCT (hashtextextended(r->>'post_id',0) & 1023)::integer
  FROM (VALUES(before_row),(after_row)) v(r) WHERE r IS NOT NULL ORDER BY 1
 LOOP
  PERFORM pg_advisory_xact_lock(20881,stripe);
 END LOOP;
 FOR item IN
  WITH changes AS (SELECT r,d FROM (VALUES(before_row,-1),(after_row,1)) v(r,d) WHERE r IS NOT NULL)
  SELECT r->>'post_id' AS post_id,CASE WHEN TG_TABLE_NAME='apub_reposts' THEN NULL::text ELSE r->>'user_id' END AS user_id,sum(d)::bigint AS delta
   FROM changes WHERE CASE WHEN TG_TABLE_NAME='apub_reposts' THEN r->>'visibility' IN ('public','local') ELSE (r->>'private_counted')::boolean END
   GROUP BY post_id,user_id HAVING sum(d)<>0 ORDER BY user_id,post_id
 LOOP
  IF item.user_id IS NULL THEN
   INSERT INTO home_repost_totals(post_id,n) VALUES(item.post_id,item.delta)
    ON CONFLICT(post_id) DO UPDATE SET n=home_repost_totals.n+EXCLUDED.n;
  ELSIF EXISTS(SELECT 1 FROM users WHERE id=item.user_id) THEN
   INSERT INTO home_private_repost_totals(user_id,post_id,n) VALUES(item.user_id,item.post_id,item.delta)
    ON CONFLICT(user_id,post_id) DO UPDATE SET n=home_private_repost_totals.n+EXCLUDED.n;
  END IF;
 END LOOP;
 RETURN NULL;
END $$;
CREATE TRIGGER home_repost_totals_change AFTER INSERT OR UPDATE OR DELETE ON apub_reposts FOR EACH ROW EXECUTE FUNCTION maintain_home_repost_totals();

CREATE OR REPLACE FUNCTION set_apub_repost_recipient_order() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p apub_reposts%ROWTYPE;
BEGIN
 SELECT * INTO p FROM apub_reposts WHERE activity_id=NEW.activity_id FOR SHARE;
 NEW.actor_id:=p.actor_id; NEW.created_at:=p.created_at; NEW.post_id:=p.post_id;
 NEW.private_counted:=p.visibility NOT IN ('public','local') AND p.user_id IS DISTINCT FROM NEW.user_id;
 RETURN NEW;
END $$;
DROP TRIGGER apub_repost_recipient_order ON apub_repost_recipients;
CREATE TRIGGER apub_repost_recipient_order BEFORE INSERT OR UPDATE OF activity_id,user_id ON apub_repost_recipients FOR EACH ROW EXECUTE FUNCTION set_apub_repost_recipient_order();
CREATE OR REPLACE FUNCTION sync_apub_repost_recipient_order() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 UPDATE apub_repost_recipients r SET actor_id=NEW.actor_id,created_at=NEW.created_at,post_id=NEW.post_id,
  private_counted=NEW.visibility NOT IN ('public','local') AND NEW.user_id IS DISTINCT FROM r.user_id
  WHERE activity_id=NEW.activity_id AND (r.actor_id,r.created_at,r.post_id,r.private_counted) IS DISTINCT FROM
   (NEW.actor_id,NEW.created_at,NEW.post_id,NEW.visibility NOT IN ('public','local') AND NEW.user_id IS DISTINCT FROM r.user_id);
 RETURN NULL;
END $$;
DROP TRIGGER apub_repost_order ON apub_reposts;
CREATE TRIGGER apub_repost_order AFTER UPDATE OF actor_id,created_at,post_id,user_id,visibility ON apub_reposts FOR EACH ROW EXECUTE FUNCTION sync_apub_repost_recipient_order();

CREATE INDEX apub_private_repost_recipient_post ON apub_repost_recipients(user_id,post_id) WHERE private_counted;


CREATE TRIGGER home_private_repost_totals_change AFTER INSERT OR UPDATE OR DELETE ON apub_repost_recipients FOR EACH ROW EXECUTE FUNCTION maintain_home_repost_totals();

-- One seekable watermark per channel/author; a viewer's own long history is
-- represented by one row, so at most two authors decide channel unread state.
CREATE TABLE channel_message_authors (
  channel_id text NOT NULL REFERENCES channels(id) ON UPDATE CASCADE ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
  latest_at timestamp(3),
  PRIMARY KEY(channel_id,user_id)
);
CREATE INDEX channel_message_authors_user ON channel_message_authors(user_id,channel_id);
CREATE INDEX channel_message_authors_latest ON channel_message_authors(channel_id,latest_at DESC,user_id DESC) WHERE latest_at IS NOT NULL;
CREATE INDEX messages_channel_author_latest ON messages(channel_id,user_id,created_at DESC,id DESC) WHERE parent_id IS NULL AND deleted_at IS NULL;

CREATE FUNCTION maintain_channel_message_authors() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE before_row messages%ROWTYPE; after_row messages%ROWTYPE; item record; latest timestamp(3);
BEGIN
  IF TG_OP<>'INSERT' THEN before_row:=OLD; END IF;
  IF TG_OP<>'DELETE' THEN after_row:=NEW; END IF;
  IF TG_OP='UPDATE' AND (OLD.channel_id,OLD.user_id,OLD.created_at,OLD.parent_id,OLD.deleted_at)
    IS NOT DISTINCT FROM (NEW.channel_id,NEW.user_id,NEW.created_at,NEW.parent_id,NEW.deleted_at) THEN RETURN NULL; END IF;
  FOR item IN
    SELECT DISTINCT channel_id,user_id FROM (VALUES
      (before_row.channel_id,before_row.user_id,before_row.parent_id,before_row.deleted_at),
      (after_row.channel_id,after_row.user_id,after_row.parent_id,after_row.deleted_at)
    ) keys(channel_id,user_id,parent_id,deleted_at)
    WHERE channel_id IS NOT NULL AND parent_id IS NULL AND deleted_at IS NULL ORDER BY channel_id,user_id
  LOOP
    -- Cascading parent deletion/rename must not recreate an obsolete FK key.
    IF NOT EXISTS(SELECT 1 FROM channels WHERE id=item.channel_id) OR NOT EXISTS(SELECT 1 FROM users WHERE id=item.user_id) THEN
      DELETE FROM channel_message_authors WHERE channel_id=item.channel_id AND user_id=item.user_id;
      CONTINUE;
    END IF;
    INSERT INTO channel_message_authors(channel_id,user_id) VALUES(item.channel_id,item.user_id) ON CONFLICT DO NOTHING;
    PERFORM 1 FROM channel_message_authors WHERE channel_id=item.channel_id AND user_id=item.user_id FOR UPDATE;
    SELECT created_at INTO latest FROM messages WHERE channel_id=item.channel_id AND user_id=item.user_id
      AND parent_id IS NULL AND deleted_at IS NULL ORDER BY created_at DESC,id DESC LIMIT 1;
    UPDATE channel_message_authors SET latest_at=latest WHERE channel_id=item.channel_id AND user_id=item.user_id
      AND latest_at IS DISTINCT FROM latest;
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER messages_channel_author_latest AFTER INSERT OR DELETE OR UPDATE OF channel_id,user_id,created_at,parent_id,deleted_at ON messages
  FOR EACH ROW EXECUTE FUNCTION maintain_channel_message_authors();

-- Skip completed import history during every Slack channel claim.
CREATE INDEX slack_import_jobs_active_team ON slack_import_jobs(team_id) WHERE status IN ('analyzing','importing');
CREATE INDEX slack_channel_syncs_due_order ON slack_channel_syncs(available_at,team_id,slack_channel_id);
-- Keep a team-specific claim from walking other teams' due rows.
CREATE INDEX slack_channel_syncs_team_due_order ON slack_channel_syncs(team_id,available_at,slack_channel_id);
CREATE INDEX slack_channel_wakes_due_order ON slack_channel_wakes(first_at,team_id,slack_channel_id);
-- SIP credentials stay outside Electric/publication; only authenticated REST may read them.
CREATE TABLE sip_lines (
 id text PRIMARY KEY,
 name text NOT NULL,
 owner_user_id text REFERENCES users(id),
 websocket_path text NOT NULL,
 sip_domain text NOT NULL,
 username text NOT NULL,
 password_ciphertext text NOT NULL,
 phone_number text NOT NULL DEFAULT '',
 created_by text NOT NULL REFERENCES users(id),
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE sip_line_members (
 line_id text NOT NULL REFERENCES sip_lines(id) ON DELETE CASCADE,
 user_id text NOT NULL REFERENCES users(id),
 PRIMARY KEY(line_id,user_id)
);
CREATE TABLE sip_phones (
 id text PRIMARY KEY,
 line_id text NOT NULL REFERENCES sip_lines(id) ON DELETE CASCADE,
 name text NOT NULL,
 extension text NOT NULL
);
CREATE INDEX sip_lines_owner_idx ON sip_lines(owner_user_id);
CREATE INDEX sip_line_members_user_idx ON sip_line_members(user_id);
-- Ephemeral, authenticated gateway registrations. No SIP credentials or call history.
CREATE TABLE phone_sessions (
 id text PRIMARY KEY,
 user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 line_id text NOT NULL REFERENCES sip_lines(id) ON DELETE CASCADE,
 line_revision timestamptz NOT NULL,
 peer_id text NOT NULL,
 gateway_session_id bigint,
 gateway_handle_id bigint,
 lease_owner text,
 expires_at timestamptz NOT NULL DEFAULT (now() + interval '60 seconds'),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX phone_sessions_user_expiry ON phone_sessions(user_id, expires_at);
CREATE INDEX phone_sessions_line_idx ON phone_sessions(line_id);
-- PBX realtime and line quotas must not scan other users' directory entries.
CREATE INDEX sip_phones_line_extension_idx ON sip_phones(line_id, extension);
CREATE INDEX sip_lines_created_by_idx ON sip_lines(created_by);

-- メッセージ部品（Discord Components V2 形式、docs/apps.md「メッセージ部品」）を入れる列を足す。
-- これまでの card（MessageCard）と app_blocks（旧 Block の一覧）は、この列に移していく。
-- 旧列はまだ消さない（後のマイグレーションで消す）。列の追加と関数の置き換えだけなので、適用前のバックエンドが
-- 動いたままでも壊れない。既存の行の変換は zoo_components_backfill で行う（暗号化チャンネルの行は変換しない）。
ALTER TABLE messages ADD COLUMN components text;
ALTER TABLE app_link_unfurls ADD COLUMN components text;
-- 新しいバックエンドは components だけを書く。旧バックエンドは card を書くので、NOT NULL だけ外す。
ALTER TABLE app_link_unfurls ALTER COLUMN card DROP NOT NULL;

CREATE OR REPLACE FUNCTION messages_clear_deleted_content() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.content := '';
  NEW.card := NULL;
  NEW.components := NULL;
  NEW.metadata := NULL;
  NEW.display_data := '{}'::jsonb;
  NEW.app_blocks := NULL;
  NEW.app_attachments := NULL;
  NEW.app_unfurls := NULL;
  RETURN NEW;
END $$;
DROP TRIGGER messages_clear_deleted_content ON messages;
CREATE TRIGGER messages_clear_deleted_content BEFORE INSERT OR UPDATE ON messages
  FOR EACH ROW WHEN (NEW.deleted_at IS NOT NULL AND (
    NEW.content <> '' OR NEW.card IS NOT NULL OR NEW.components IS NOT NULL OR NEW.metadata IS NOT NULL
    OR NEW.display_data <> '{}'::jsonb
    OR NEW.app_blocks IS NOT NULL OR NEW.app_attachments IS NOT NULL OR NEW.app_unfurls IS NOT NULL))
  EXECUTE FUNCTION messages_clear_deleted_content();

-- 暗号化チャンネルの平文の検査に components を足す（20261128010000 の本体に、components の 2 か所を足したもの）。
CREATE OR REPLACE FUNCTION e2ee_reject_plaintext_messages() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  enc boolean;
BEGIN
  -- encrypted の条件を WHERE に入れると、切り替える前の版で条件に合わない行はロックされず、切り替えを待たない。
  SELECT encrypted INTO enc FROM channels WHERE id = NEW.channel_id FOR KEY SHARE;
  IF NOT COALESCE(enc, false) THEN
    RETURN NEW;
  END IF;
  -- 別のチャンネルから移した行は、切り替える前からこのチャンネルにあった行ではないので、例外にしない。
  IF TG_OP = 'UPDATE' AND OLD.channel_id = NEW.channel_id AND OLD.epoch IS NULL AND OLD.ciphertext IS NULL THEN
    IF NEW.ciphertext IS NOT NULL OR NEW.epoch IS NOT NULL
       OR (NEW.content IS DISTINCT FROM OLD.content AND NEW.content <> '')
       OR (NULLIF(NEW.app_attachments, '') IS DISTINCT FROM NULLIF(OLD.app_attachments, '') AND NULLIF(NEW.app_attachments, '') IS NOT NULL)
       OR (NULLIF(NEW.app_blocks, '') IS DISTINCT FROM NULLIF(OLD.app_blocks, '') AND NULLIF(NEW.app_blocks, '') IS NOT NULL)
       OR (NULLIF(NEW.app_unfurls, '') IS DISTINCT FROM NULLIF(OLD.app_unfurls, '') AND NULLIF(NEW.app_unfurls, '') IS NOT NULL)
       OR (NULLIF(NEW.metadata, '') IS DISTINCT FROM NULLIF(OLD.metadata, '') AND NULLIF(NEW.metadata, '') IS NOT NULL)
       OR (NULLIF(NEW.card, '') IS DISTINCT FROM NULLIF(OLD.card, '') AND NULLIF(NEW.card, '') IS NOT NULL)
       OR (NULLIF(NEW.components, '') IS DISTINCT FROM NULLIF(OLD.components, '') AND NULLIF(NEW.components, '') IS NOT NULL)
       OR (NEW.home_post_id IS DISTINCT FROM OLD.home_post_id AND NEW.home_post_id IS NOT NULL)
       OR (NEW.apub AND NOT OLD.apub)
       OR (OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL) THEN
      RAISE EXCEPTION 'messages written before the channel was encrypted cannot be changed to carry new content' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  -- 削除済みの行は本文が空になる（messages_clear_deleted_content）。それでも、別のチャンネルから暗号文のない
  -- 行を移してくることは、削除済みかどうかにかかわらず認めない。
  IF NEW.content <> '' OR (NEW.deleted_at IS NULL AND NEW.ciphertext IS NULL)
     OR (TG_OP = 'UPDATE' AND OLD.channel_id IS DISTINCT FROM NEW.channel_id AND NEW.ciphertext IS NULL) THEN
    RAISE EXCEPTION 'messages in an encrypted channel require ciphertext and empty content' USING ERRCODE = '23514';
  END IF;
  IF NULLIF(NEW.app_attachments, '') IS NOT NULL OR NULLIF(NEW.app_blocks, '') IS NOT NULL
     OR NULLIF(NEW.app_unfurls, '') IS NOT NULL OR NULLIF(NEW.metadata, '') IS NOT NULL
     OR NULLIF(NEW.card, '') IS NOT NULL OR NULLIF(NEW.components, '') IS NOT NULL
     -- Home との同期（sync_home_post）は、削除済みの行を INSERT ... ON CONFLICT で書き戻す。削除済みの行は本文が空なので、
     -- Home との紐付けだけは認める。
     OR (NEW.deleted_at IS NULL AND (NEW.home_post_id IS NOT NULL OR NEW.apub)) THEN
    RAISE EXCEPTION 'messages in an encrypted channel cannot carry plaintext fields' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

-- external_select の選択肢の問い合わせ（invoke の kind "options"）。アプリの応答を 1 分だけ置く。
ALTER TABLE app_ui DROP CONSTRAINT app_ui_kind_check;
ALTER TABLE app_ui ADD CONSTRAINT app_ui_kind_check CHECK(kind IN ('home','modal','ephemeral','trigger','options'));
INSERT INTO app_event_types VALUES('options.requested',NULL,'app');

-- モーダルのファイル送信（file_upload）。利用者が上げた添付を、送信先のアプリが 1 日だけ取得できるようにする。
CREATE TABLE app_submitted_files (
  attachment_id text NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
  installation_id text NOT NULL REFERENCES app_installations(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (attachment_id, installation_id)
);
-- アプリの削除（外部キー）と、付与の確認の両方に使う。attachment_id も入れるので、主キーの代わりに選ばれても 1 行だけを読む
CREATE INDEX app_submitted_files_installation ON app_submitted_files(installation_id, attachment_id);
CREATE INDEX app_submitted_files_expiry ON app_submitted_files(expires_at);
-- 期限切れの画面の掃除（delivery.rs）。問い合わせ（options）の行は 1 分で切れて増えるので、全件を読まずに
-- 期限切れの行だけを、どの接続でも同じ順に消す（全件読みでは開始位置が接続ごとに違い、同時の掃除がデッドロックする）
CREATE INDEX app_ui_expiry ON app_ui(expires_at) WHERE expires_at IS NOT NULL;
-- 利用者の画面の一覧（GET /api/apps/{id}/surfaces）。全件を読まず、その利用者の画面だけを更新順に読む。
-- 一覧に出さない trigger・options（短い間だけの行）は入れない（入れると、消えた行の項目が溜まり、主キーで引く問い合わせの計画もこの索引に寄る）
CREATE INDEX app_ui_user ON app_ui(user_id, updated_at) WHERE kind NOT IN ('trigger','options');
-- ユーザーごとのピン留めしたチャンネル・DM。位置はユーザーごとに独立して並べる。
CREATE TABLE user_pinned_channels (
  user_id text NOT NULL REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
  channel_id text NOT NULL REFERENCES channels(id) ON UPDATE CASCADE ON DELETE CASCADE,
  position integer NOT NULL CHECK (position >= 0),
  created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, channel_id)
);
CREATE INDEX idx_user_pinned_channels_user_position ON user_pinned_channels (user_id, position, channel_id);
CREATE INDEX idx_user_pinned_channels_channel ON user_pinned_channels (channel_id);

-- ピン留めの並びの版。書き込みはユーザー単位でこの行をロックして直列にする。
CREATE TABLE user_channel_pin_states (
  user_id text NOT NULL PRIMARY KEY REFERENCES users(id) ON UPDATE CASCADE ON DELETE CASCADE,
  version bigint NOT NULL DEFAULT 0 CHECK (version >= 0),
  updated_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE user_pinned_channels REPLICA IDENTITY FULL;

-- 全文検索（メッセージ・添付ファイル名・チャンネルノート）。docs/search.md を参照。
-- pg_bigm は trusted ではないので、本番では CNPG の Database リソースがスーパーユーザーとして作る。
-- ここは IF NOT EXISTS なので、作成済みなら zoo2 ロールでも通る。
-- 拡張は public に置き、opclass と関数は public. を付けて呼ぶ（テストは別スキーマの search_path で動くため）。
CREATE EXTENSION IF NOT EXISTS pg_bigm WITH SCHEMA public;
CREATE EXTENSION IF NOT EXISTS btree_gin WITH SCHEMA public;
-- 先頭の列は作成月（年*12+月）。検索は新しい月から 1 か月ずつ、月の等価条件で引く。
-- 2 文字以上の語では、GIN は月とバイグラムの posting を突き合わせるので、索引の読み取りはその月の、語の 2 文字の組の
-- posting（候補が 0 件でも読む）に、ヒープの走査は「その月の候補」（2 文字の組をすべて含む行。再確認で除かれる行を
-- 含む）に限られ、総履歴に比例しない。
-- 1 文字の語は部分一致で読み飛ばせないため、検索側で索引の条件から外し、その月の行をヒープで確かめる（docs/search.md）。
-- 本文は lower() で英字の大文字・小文字を区別しない（C ロケールなので日本語には影響しない）。
-- fastupdate = off: 既定の pending list は、検索のたびに月によらず全体を読むので持たない（書き込みは索引に直接入れる）。
CREATE INDEX messages_search_month ON messages USING gin (
  ((date_part('year', created_at) * 12 + date_part('month', created_at))::integer) public.int4_ops,
  lower(content) public.gin_bigm_ops
) WITH (fastupdate = off) WHERE deleted_at IS NULL AND content <> '';
CREATE INDEX attachments_search_month ON attachments USING gin (
  ((date_part('year', created_at) * 12 + date_part('month', created_at))::integer) public.int4_ops,
  lower(file_name) public.gin_bigm_ops
) WITH (fastupdate = off) WHERE message_id IS NOT NULL;
CREATE INDEX channel_notes_search_month ON channel_notes USING gin (
  ((date_part('year', created_at) * 12 + date_part('month', created_at))::integer) public.int4_ops,
  lower(title || E'\n' || content) public.gin_bigm_ops
) WITH (fastupdate = off) WHERE deleted_at IS NULL;
-- 検索範囲の下限（SCOPE_SQL の floor）に、生きている最古の返信も入れるため。親が削除されても返信は残り、
-- 取り込みでチャンネルの作成日時より古い返信もありうる。チャンネルごとに先頭の 1 行だけ引く。
CREATE INDEX messages_search_reply_floor ON messages (channel_id, created_at)
  WHERE parent_id IS NOT NULL AND deleted_at IS NULL;

-- Slack の取り込み（差分同期・イベント）が、直近の返信を、zoo の返信と同じライブの投稿として扱えるようにする。
-- 取り込みの返信は作成日時が Slack の投稿時刻なので、トランザクション開始時刻との比べだけでは、ライブと判定されない。
-- `zoo.thread_live_import` が `on` のトランザクションの INSERT は、ライブの返信として、スレッドを再Openし、
-- 退出済みの投稿者を再参加させる（Home の返信と同じ）。フラグは、バックエンドが直近の返信にだけ立てる。
-- 履歴の取り込みや、同じ投稿IDの再送（AFTER INSERT が動かない）では、立てても何も変わらない。
CREATE OR REPLACE FUNCTION update_thread_activity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_author text; live_post boolean; posted_now boolean; imported_live boolean; import_flag text;
BEGIN
  IF current_setting('zoo.thread_migration',true)='on' THEN RETURN NULL; END IF;
  IF NEW.parent_id IS NULL OR NEW.deleted_at IS NOT NULL THEN RETURN NULL; END IF;
  IF TG_OP='UPDATE' AND NEW.parent_id IS NOT DISTINCT FROM OLD.parent_id THEN RETURN NULL; END IF;
  SELECT user_id INTO parent_author FROM messages
    WHERE id=NEW.parent_id AND deleted_at IS NULL FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  posted_now:=TG_OP='INSERT' AND NEW.created_at >= date_trunc('milliseconds',transaction_timestamp() AT TIME ZONE 'UTC');
  -- フラグ zoo.thread_live_import: on は、取り込みの直近の返信（ライブ）、off は、取り込みの履歴（ライブにしない）、
  -- 未設定・空文字列は、zoo の返信。一度も設定していない接続では、current_setting が NULL を返すので、空文字列にそろえる
  -- （NULL のままだと、条件が NULL になって、zoo の返信の再参加の UPDATE が動かなくなる）
  import_flag:=COALESCE(current_setting('zoo.thread_live_import',true),'');
  imported_live:=TG_OP='INSERT' AND import_flag='on';
  -- 履歴の取り込み（off）は、時計のずれで作成日時が DB の時刻より先でも（posted_now が真でも）、ライブにしない
  live_post:=imported_live OR (posted_now AND import_flag<>'off');
  INSERT INTO thread_participants(thread_id,user_id)
    VALUES(NEW.parent_id,parent_author),(NEW.parent_id,NEW.user_id) ON CONFLICT DO NOTHING;
  IF live_post THEN
    -- 取り込みの返信は作成日時が過去なので、遅れて届くと、返信より後に退出した人を再参加させてしまう。
    -- 取り込みの直近の返信（imported_live）は、時計のずれで作成日時が DB の時刻より先でも、返信より後の退出は
    -- 取り消さない（left_at < created_at の返信だけが再参加させる）。
    -- zoo の返信（フラグなしで posted_now）は、従来どおり常に再参加する。履歴の取り込み（off）は、ここに来ない。
    UPDATE thread_participants SET left_at=NULL,joined_at=now() AT TIME ZONE 'UTC',updated_at=now() AT TIME ZONE 'UTC'
      WHERE thread_id=NEW.parent_id AND user_id=NEW.user_id AND left_at IS NOT NULL
        AND (left_at < NEW.created_at OR NOT imported_live);
  END IF;
  UPDATE messages SET
    thread_activity_at=GREATEST(thread_activity_at,created_at,NEW.created_at),
    thread_archive_at=CASE WHEN live_post THEN NULL ELSE thread_archive_at END
    WHERE id=NEW.parent_id;
  RETURN NULL;
END $$;

-- メッセージ転送（引用）機能の参照先 ID 配列。NULL 許容・FK なしで後方互換と Slack 順不同取り込みを保つ。
ALTER TABLE messages ADD COLUMN forwarded_message_ids jsonb;

-- DM 転送元の参加者取得などで channel_id 先頭の参照に使う（ChannelUser_pkey は (user_id, channel_id)）。
CREATE INDEX idx_channel_user_channel_id ON channel_user (channel_id, user_id);

CREATE OR REPLACE FUNCTION messages_clear_deleted_content() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.content := '';
  NEW.card := NULL;
  NEW.components := NULL;
  NEW.metadata := NULL;
  NEW.display_data := '{}'::jsonb;
  NEW.app_blocks := NULL;
  NEW.app_attachments := NULL;
  NEW.app_unfurls := NULL;
  NEW.forwarded_message_ids := NULL;
  RETURN NEW;
END $$;
DROP TRIGGER messages_clear_deleted_content ON messages;
CREATE TRIGGER messages_clear_deleted_content BEFORE INSERT OR UPDATE ON messages
  FOR EACH ROW WHEN (NEW.deleted_at IS NOT NULL AND (
    NEW.content <> '' OR NEW.card IS NOT NULL OR NEW.components IS NOT NULL OR NEW.metadata IS NOT NULL
    OR NEW.display_data <> '{}'::jsonb
    OR NEW.app_blocks IS NOT NULL OR NEW.app_attachments IS NOT NULL OR NEW.app_unfurls IS NOT NULL
    OR NEW.forwarded_message_ids IS NOT NULL))
  EXECUTE FUNCTION messages_clear_deleted_content();

CREATE OR REPLACE FUNCTION e2ee_reject_plaintext_messages() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  enc boolean;
  chan_is_dm boolean;
  chan_deleted_at timestamp(3);
BEGIN
  -- encrypted の条件を WHERE に入れると、切り替える前の版で条件に合わない行はロックされず、切り替えを待たない。
  SELECT encrypted, is_dm, deleted_at INTO enc, chan_is_dm, chan_deleted_at
  FROM channels WHERE id = NEW.channel_id FOR KEY SHARE;
  IF TG_OP = 'INSERT' AND COALESCE(chan_is_dm, false) AND chan_deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'cannot write to a deleted DM channel' USING ERRCODE = '23514';
  END IF;
  IF NOT COALESCE(enc, false) THEN
    RETURN NEW;
  END IF;
  -- 既存の分割 1 対 1 DM（dm:{a}:{b} と edm:{a}:{b}）の統合移行に限り、
  -- 同一ペアの有効な平文 DM から対応する暗号化 DM へ、channel_id 以外の全列を変えずに移す更新だけを認める。
  IF TG_OP = 'UPDATE'
     AND current_setting('zoo.dm_merge_migration', true) = 'on'
     AND OLD.channel_id IS DISTINCT FROM NEW.channel_id
     AND OLD.epoch IS NULL AND OLD.ciphertext IS NULL
     AND (to_jsonb(NEW) - 'channel_id') IS NOT DISTINCT FROM (to_jsonb(OLD) - 'channel_id')
     AND EXISTS (
       SELECT 1 FROM channels d
       JOIN channels e ON e.channel_name = 'e' || d.channel_name
       WHERE d.id = OLD.channel_id AND e.id = NEW.channel_id
         AND d.is_dm AND NOT d.encrypted AND d.deleted_at IS NULL
         AND d.channel_name LIKE 'dm:%' AND d.channel_name NOT LIKE 'dm:group:%'
         AND e.is_dm AND e.encrypted AND e.deleted_at IS NULL
     ) THEN
    RETURN NEW;
  END IF;
  -- 別のチャンネルから移した行は、切り替える前からこのチャンネルにあった行ではないので、例外にしない。
  IF TG_OP = 'UPDATE' AND OLD.channel_id = NEW.channel_id AND OLD.epoch IS NULL AND OLD.ciphertext IS NULL THEN
    IF NEW.ciphertext IS NOT NULL OR NEW.epoch IS NOT NULL
       OR (NEW.content IS DISTINCT FROM OLD.content AND NEW.content <> '')
       OR (NULLIF(NEW.app_attachments, '') IS DISTINCT FROM NULLIF(OLD.app_attachments, '') AND NULLIF(NEW.app_attachments, '') IS NOT NULL)
       OR (NULLIF(NEW.app_blocks, '') IS DISTINCT FROM NULLIF(OLD.app_blocks, '') AND NULLIF(NEW.app_blocks, '') IS NOT NULL)
       OR (NULLIF(NEW.app_unfurls, '') IS DISTINCT FROM NULLIF(OLD.app_unfurls, '') AND NULLIF(NEW.app_unfurls, '') IS NOT NULL)
       OR (NULLIF(NEW.metadata, '') IS DISTINCT FROM NULLIF(OLD.metadata, '') AND NULLIF(NEW.metadata, '') IS NOT NULL)
       OR (NULLIF(NEW.card, '') IS DISTINCT FROM NULLIF(OLD.card, '') AND NULLIF(NEW.card, '') IS NOT NULL)
       OR (NULLIF(NEW.components, '') IS DISTINCT FROM NULLIF(OLD.components, '') AND NULLIF(NEW.components, '') IS NOT NULL)
       OR (NEW.forwarded_message_ids IS DISTINCT FROM OLD.forwarded_message_ids AND NEW.forwarded_message_ids IS NOT NULL)
       OR (NEW.home_post_id IS DISTINCT FROM OLD.home_post_id AND NEW.home_post_id IS NOT NULL)
       OR (NEW.apub AND NOT OLD.apub)
       OR (OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL) THEN
      RAISE EXCEPTION 'messages written before the channel was encrypted cannot be changed to carry new content' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  -- 削除済みの行は本文が空になる（messages_clear_deleted_content）。それでも、別のチャンネルから暗号文のない
  -- 行を移してくることは、削除済みかどうかにかかわらず認めない。
  IF NEW.content <> '' OR (NEW.deleted_at IS NULL AND NEW.ciphertext IS NULL)
     OR (TG_OP = 'UPDATE' AND OLD.channel_id IS DISTINCT FROM NEW.channel_id AND NEW.ciphertext IS NULL) THEN
    RAISE EXCEPTION 'messages in an encrypted channel require ciphertext and empty content' USING ERRCODE = '23514';
  END IF;
  IF NULLIF(NEW.app_attachments, '') IS NOT NULL OR NULLIF(NEW.app_blocks, '') IS NOT NULL
     OR NULLIF(NEW.app_unfurls, '') IS NOT NULL OR NULLIF(NEW.metadata, '') IS NOT NULL
     OR NULLIF(NEW.card, '') IS NOT NULL OR NULLIF(NEW.components, '') IS NOT NULL
     OR NEW.forwarded_message_ids IS NOT NULL
     -- Home との同期（sync_home_post）は、削除済みの行を INSERT ... ON CONFLICT で書き戻す。削除済みの行は本文が空なので、
     -- Home との紐付けだけは認める。
     OR (NEW.deleted_at IS NULL AND (NEW.home_post_id IS NOT NULL OR NEW.apub)) THEN
    RAISE EXCEPTION 'messages in an encrypted channel cannot carry plaintext fields' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE VIEW notification_display AS
SELECT n.id, jsonb_build_object(
  'message', CASE WHEN m.deleted_at IS NULL AND m.id IS NOT NULL THEN
    jsonb_build_object('id',m.id,'user_id',m.user_id,'content',left(m.content,281),
      'root_at',CASE WHEN m.parent_id IS NULL THEN (extract(epoch FROM m.created_at)*1000)::bigint END,
      'has_forwards',(m.forwarded_message_ids IS NOT NULL AND jsonb_typeof(m.forwarded_message_ids)='array' AND jsonb_array_length(m.forwarded_message_ids)>0),
      'emojis',COALESCE((SELECT jsonb_object_agg(e.key,e.value)
        FROM jsonb_each(COALESCE(m.display_data->'emojis','{}'::jsonb)) e
        WHERE strpos(left(m.content,281),':'||e.key||':')>0 OR
          badge.reaction->>'emoji' IN (e.key,':'||e.key||':')), '{}'::jsonb)) ELSE NULL END,
  'reactions', CASE WHEN n.notification_type='reaction' AND m.deleted_at IS NULL AND badge.reaction IS NOT NULL
    THEN jsonb_build_array(badge.reaction) ELSE '[]'::jsonb END,
  'actor', jsonb_build_object('id',u.id,'user_name',u.user_name,'display_name',u.display_name,
    'avatar_url',u.avatar_url,'is_bot',u.is_bot,'app_id',u.app_id),
  'channel', jsonb_build_object('id',c.id,'channel_name',c.channel_name,'description',c.description,'created_user_id',c.created_user_id,'is_private',c.is_private,'is_dm',c.is_dm,'created_at',c.created_at,'updated_at',c.updated_at,'archive_at',c.archive_at,'deleted_at',c.deleted_at,'imported_from_slack',c.imported_from_slack,'slack_import_kind',c.slack_import_kind,'slack_imported_at',c.slack_imported_at,'topic',c.topic,'posting_policy',c.posting_policy,'encrypted',c.encrypted,'is_nsfw',c.is_nsfw)
) AS display_data
FROM notification_events n JOIN users u ON u.id=n.actor_id JOIN channels c ON c.id=n.channel_id
-- Resolve at most one message by primary key before checking the channel.
-- Otherwise stale statistics can cause a channel scan for every notification.
LEFT JOIN LATERAL (
  SELECT id,channel_id,user_id,content,parent_id,created_at,deleted_at,forwarded_message_ids,display_data
  FROM messages WHERE id=n.message_id LIMIT 1
) m ON m.channel_id=n.channel_id
LEFT JOIN LATERAL (
  SELECT entry.value AS reaction FROM jsonb_array_elements(COALESCE(m.display_data->'reactions','[]'::jsonb)) AS entry(value)
  WHERE n.notification_type='reaction' AND entry.value->>'user_id'=n.actor_id
  ORDER BY entry.value->>'created_at' DESC,entry.value->>'id' LIMIT 1
) badge ON true
WHERE n.source='channel';

-- Plan only the lookup for the changed message ID. With skewed history a generic
-- lookup can scan unrelated notifications. Nested refreshes can reuse their plans.
CREATE OR REPLACE FUNCTION sync_message_notifications_display() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target text;
BEGIN
  IF current_setting('zoo.display_refresh',true)='metadata' THEN
    EXECUTE $lookup$
      INSERT INTO display_refresh_queue(kind,target) SELECT 'notification',id FROM notification_events
        WHERE source='channel' AND message_id=$1 ORDER BY id ON CONFLICT DO NOTHING
    $lookup$ USING NEW.id;
    RETURN NULL;
  END IF;
  -- FOR uses a cursor. Even EXECUTE ... USING can get a generic cursor plan,
  -- so quote just the message ID as a literal and bind the display data.
  FOR target IN EXECUTE format($lookup$
    SELECT n.id FROM notification_events n
    WHERE n.source='channel' AND n.message_id=%L AND (
      $1 OR n.notification_type='reaction' AND n.actor_id IN (
        SELECT reaction->>'user_id' FROM (
          (SELECT value AS reaction FROM jsonb_array_elements($2)
           EXCEPT SELECT value FROM jsonb_array_elements($3))
          UNION
          (SELECT value FROM jsonb_array_elements($3)
           EXCEPT SELECT value FROM jsonb_array_elements($2))
        ) changed
      )
    ) ORDER BY n.id
  $lookup$, NEW.id) USING
    OLD.content IS DISTINCT FROM NEW.content OR OLD.user_id IS DISTINCT FROM NEW.user_id OR
      OLD.deleted_at IS DISTINCT FROM NEW.deleted_at OR
      OLD.forwarded_message_ids IS DISTINCT FROM NEW.forwarded_message_ids OR
      (OLD.display_data-'reactions') IS DISTINCT FROM (NEW.display_data-'reactions'),
    COALESCE(OLD.display_data->'reactions','[]'), COALESCE(NEW.display_data->'reactions','[]')
  LOOP
    PERFORM refresh_notification_display(target);
  END LOOP;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS message_notifications_display ON messages;
CREATE TRIGGER message_notifications_display AFTER UPDATE OF content,user_id,display_data,deleted_at,forwarded_message_ids ON messages FOR EACH ROW EXECUTE FUNCTION sync_message_notifications_display();

-- Slack チャンネルの対応先 (取り込み先) を付け替えたら、同期の途中経過を捨てる。
-- 途中経過 (ページのカーソル・残りのスレッド・今回の最大 ts) は、古い対応先のためのものなので、
-- 新しい対応先には使えない。カーソル (slack_channels.last_ts) はブリッジの付け替えが NULL にし、
-- ここでは再開位置と実行中の印を戻す。
CREATE FUNCTION reset_slack_channel_sync_on_remap() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE slack_channel_syncs
  SET running=false,
      phase='history',
      run_oldest=NULL,
      run_max_ts=NULL,
      page_cursor=NULL,
      pending_threads='[]',
      swept_at=NULL,
      run_light=false,
      lease_token=NULL,
      lease_until=NULL,
      updated_at=now()
  WHERE team_id=NEW.team_id AND slack_channel_id=NEW.slack_channel_id;
  RETURN NEW;
END $$;

CREATE TRIGGER reset_slack_channel_sync_on_remap
AFTER UPDATE OF channel_id ON slack_channels
FOR EACH ROW WHEN (OLD.channel_id IS DISTINCT FROM NEW.channel_id)
EXECUTE FUNCTION reset_slack_channel_sync_on_remap();

CREATE TABLE apub_media_blurhash_queue (
  post_id text PRIMARY KEY REFERENCES apub_remote_posts(id) ON DELETE CASCADE,
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_id text,
  image_retry_counts jsonb
);
CREATE INDEX apub_media_blurhash_queue_available ON apub_media_blurhash_queue(available_at,post_id);

-- Keep private versions fetched for quotes outside the Inbox and notification store.
CREATE TABLE apub_quote_originals (
  id text PRIMARY KEY,
  actor_id text NOT NULL REFERENCES apub_actors(id),
  content text NOT NULL,
  published timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  superseded boolean NOT NULL DEFAULT false,
  superseded_by_public boolean NOT NULL DEFAULT false,
  observed_audience text,
  revision bigint NOT NULL DEFAULT 1,
  parent_id text,
  emojis jsonb NOT NULL,
  media jsonb NOT NULL
);
CREATE INDEX apub_quote_originals_actor ON apub_quote_originals(actor_id);

-- Signed quote access applies to the fetched version.
CREATE TABLE apub_quote_grants (
  post_id text NOT NULL REFERENCES apub_quote_originals(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  note_revision bigint NOT NULL,
  PRIMARY KEY (post_id,user_id)
);
CREATE INDEX apub_quote_grants_user ON apub_quote_grants(user_id);
CREATE TRIGGER apub_quote_grants_home_live AFTER INSERT OR UPDATE OR DELETE ON apub_quote_grants
  FOR EACH STATEMENT EXECUTE FUNCTION notify_home_timeline();

ALTER TABLE home_posts ADD COLUMN quote_uri text;

-- Ordered public history for a single remote profile.
CREATE INDEX apub_remote_public_profile_order ON apub_remote_posts(actor_id,published DESC,id DESC)
  WHERE origin_verified AND visibility='public' AND deleted_at IS NULL;

ALTER TABLE apub_remote_posts ADD COLUMN origin_narrowed_at timestamptz;
ALTER TABLE apub_remote_posts ADD COLUMN public_reply_initialized boolean NOT NULL DEFAULT false;
ALTER TABLE apub_remote_posts ADD COLUMN audience_hidden boolean NOT NULL DEFAULT false;
ALTER TABLE apub_remote_recipients ADD COLUMN public_reply boolean NOT NULL DEFAULT false;

CREATE TABLE apub_public_reply_counts (
  parent_id text NOT NULL,
  actor_id text NOT NULL,
  n bigint NOT NULL,
  PRIMARY KEY(parent_id,actor_id)
);
ALTER TABLE apub_reply_counts ADD COLUMN public_n bigint NOT NULL DEFAULT 0;

CREATE FUNCTION apub_project_post_audience() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.updated_at>OLD.updated_at AND NEW.updated_at>NEW.origin_narrowed_at THEN
    NEW.origin_narrowed_at:=NULL;
  END IF;
  NEW.public_reply_initialized:=true;
  NEW.audience_hidden:=NEW.origin_verified AND NEW.visibility='public' AND (
    COALESCE(NEW.origin_narrowed_at>=NEW.updated_at,false) OR EXISTS(
      SELECT 1 FROM apub_quote_originals q WHERE q.id=NEW.id AND q.actor_id=NEW.actor_id
        AND (q.updated_at>NEW.updated_at OR (q.updated_at=NEW.updated_at AND NOT q.superseded_by_public))
    )
  );
  RETURN NEW;
END $$;
CREATE TRIGGER apub_post_audience BEFORE INSERT OR UPDATE
  ON apub_remote_posts FOR EACH ROW EXECUTE FUNCTION apub_project_post_audience();

CREATE FUNCTION apub_sync_quote_audience() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    UPDATE apub_remote_posts SET audience_hidden=false WHERE id=OLD.id AND origin_verified AND visibility='public';
  ELSE
    UPDATE apub_remote_posts p SET audience_hidden=false WHERE p.id=NEW.id AND p.origin_verified AND p.visibility='public'
      AND p.audience_hidden IS DISTINCT FROM (
        COALESCE(p.origin_narrowed_at>=p.updated_at,false) OR (
          p.actor_id=NEW.actor_id AND (NEW.updated_at>p.updated_at OR (NEW.updated_at=p.updated_at AND NOT NEW.superseded_by_public))
        )
      );
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER apub_quote_audience AFTER INSERT OR DELETE OR UPDATE OF actor_id,updated_at,superseded_by_public
  ON apub_quote_originals FOR EACH ROW EXECUTE FUNCTION apub_sync_quote_audience();

CREATE OR REPLACE FUNCTION set_apub_recipient_order() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p apub_remote_posts%ROWTYPE;
BEGIN
  SELECT * INTO p FROM apub_remote_posts WHERE id=NEW.post_id FOR SHARE;
  IF p.parent_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(20880,(hashtextextended(p.parent_id,0) & 1023)::integer);
  END IF;
  NEW.parent_id:=p.parent_id;
  NEW.actor_id:=p.actor_id;
  NEW.published:=p.published;
  NEW.post_deleted:=p.deleted_at IS NOT NULL OR p.audience_hidden;
  NEW.public_reply:=p.origin_verified AND p.visibility='public' AND NOT NEW.post_deleted;
  NEW.reply_to_user:=EXISTS(SELECT 1 FROM home_posts WHERE id=p.parent_id AND user_id=NEW.user_id);
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION sync_apub_recipient_order() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE stripe integer; hidden boolean; is_public boolean;
BEGIN
  FOR stripe IN SELECT DISTINCT (hashtextextended(parent,0) & 1023)::integer
    FROM (VALUES(OLD.parent_id),(NEW.parent_id)) parents(parent) WHERE parent IS NOT NULL ORDER BY 1
  LOOP
    PERFORM pg_advisory_xact_lock(20880,stripe);
  END LOOP;
  hidden:=NEW.deleted_at IS NOT NULL OR NEW.audience_hidden;
  is_public:=NEW.origin_verified AND NEW.visibility='public' AND NOT hidden;
  UPDATE apub_remote_recipients r SET parent_id=NEW.parent_id,actor_id=NEW.actor_id,published=NEW.published,
    post_deleted=hidden,public_reply=is_public,
    reply_to_user=EXISTS(SELECT 1 FROM home_posts WHERE id=NEW.parent_id AND user_id=r.user_id)
  WHERE r.post_id=NEW.id AND (r.parent_id,r.actor_id,r.published,r.post_deleted,r.public_reply,r.reply_to_user) IS DISTINCT FROM
    (NEW.parent_id,NEW.actor_id,NEW.published,hidden,is_public,
      EXISTS(SELECT 1 FROM home_posts WHERE id=NEW.parent_id AND user_id=r.user_id));
  RETURN NULL;
END $$;
DROP TRIGGER apub_post_recipient_order ON apub_remote_posts;
CREATE TRIGGER apub_post_recipient_order AFTER UPDATE ON apub_remote_posts FOR EACH ROW
  WHEN ((OLD.actor_id,OLD.published,OLD.parent_id,OLD.deleted_at IS NOT NULL,OLD.audience_hidden,OLD.origin_verified,OLD.visibility,OLD.public_reply_initialized)
    IS DISTINCT FROM (NEW.actor_id,NEW.published,NEW.parent_id,NEW.deleted_at IS NOT NULL,NEW.audience_hidden,NEW.origin_verified,NEW.visibility,NEW.public_reply_initialized))
  EXECUTE FUNCTION sync_apub_recipient_order();

CREATE OR REPLACE FUNCTION maintain_apub_reply_counts() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE old_user text; old_parent text; old_actor text; old_public integer:=0;
        new_user text; new_parent text; new_actor text; new_public integer:=0; item record;
BEGIN
  IF TG_OP<>'INSERT' AND OLD.parent_id IS NOT NULL AND NOT OLD.post_deleted THEN
    old_user:=OLD.user_id; old_parent:=OLD.parent_id; old_actor:=OLD.actor_id; old_public:=OLD.public_reply::integer;
  END IF;
  IF TG_OP<>'DELETE' AND NEW.parent_id IS NOT NULL AND NOT NEW.post_deleted THEN
    new_user:=NEW.user_id; new_parent:=NEW.parent_id; new_actor:=NEW.actor_id; new_public:=NEW.public_reply::integer;
  END IF;
  IF (old_user,old_parent,old_actor,old_public) IS NOT DISTINCT FROM (new_user,new_parent,new_actor,new_public) THEN RETURN NULL; END IF;
  FOR item IN SELECT u,p,a,sum(delta)::bigint AS delta,sum(public_delta)::bigint AS public_delta FROM
    (VALUES(old_user,old_parent,old_actor,-1,-old_public),(new_user,new_parent,new_actor,1,new_public)) changes(u,p,a,delta,public_delta)
    WHERE u IS NOT NULL GROUP BY u,p,a ORDER BY u,p,a
  LOOP
    IF EXISTS(SELECT 1 FROM users WHERE id=item.u) THEN
      INSERT INTO apub_reply_counts(user_id,parent_id,actor_id,n,public_n) VALUES(item.u,item.p,item.a,item.delta,item.public_delta)
      ON CONFLICT(user_id,parent_id,actor_id) DO UPDATE
      SET n=apub_reply_counts.n+EXCLUDED.n,public_n=apub_reply_counts.public_n+EXCLUDED.public_n;
    END IF;
  END LOOP;
  RETURN NULL;
END $$;
DROP TRIGGER apub_reply_counts_change ON apub_remote_recipients;
CREATE TRIGGER apub_reply_counts_change AFTER INSERT OR DELETE OR UPDATE OF user_id,parent_id,actor_id,post_deleted,public_reply
  ON apub_remote_recipients FOR EACH ROW EXECUTE FUNCTION maintain_apub_reply_counts();

CREATE FUNCTION apub_count_public_replies() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE old_parent text; old_actor text; new_parent text; new_actor text; item record; stripe integer;
BEGIN
  IF TG_OP<>'INSERT' AND OLD.public_reply_initialized AND OLD.origin_verified AND OLD.visibility='public' AND OLD.deleted_at IS NULL AND NOT OLD.audience_hidden THEN
    old_parent:=OLD.parent_id; old_actor:=OLD.actor_id;
  END IF;
  IF TG_OP<>'DELETE' AND NEW.public_reply_initialized AND NEW.origin_verified AND NEW.visibility='public' AND NEW.deleted_at IS NULL AND NOT NEW.audience_hidden THEN
    new_parent:=NEW.parent_id; new_actor:=NEW.actor_id;
  END IF;
  IF (old_parent,old_actor) IS NOT DISTINCT FROM (new_parent,new_actor) THEN RETURN NULL; END IF;
  FOR stripe IN SELECT DISTINCT (hashtextextended(parent,0) & 1023)::integer
    FROM (VALUES(old_parent),(new_parent)) parents(parent) WHERE parent IS NOT NULL ORDER BY 1
  LOOP
    PERFORM pg_advisory_xact_lock(20880,stripe);
  END LOOP;
  FOR item IN SELECT p,a,sum(delta)::bigint AS delta FROM
    (VALUES(old_parent,old_actor,-1),(new_parent,new_actor,1)) changes(p,a,delta)
    WHERE p IS NOT NULL GROUP BY p,a HAVING sum(delta)<>0 ORDER BY p,a
  LOOP
    INSERT INTO apub_public_reply_counts(parent_id,actor_id,n) VALUES(item.p,item.a,item.delta)
    ON CONFLICT(parent_id,actor_id) DO UPDATE SET n=apub_public_reply_counts.n+EXCLUDED.n;
    DELETE FROM apub_public_reply_counts WHERE parent_id=item.p AND actor_id=item.a AND n=0;
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER apub_post_public_counts AFTER INSERT OR DELETE OR UPDATE
  ON apub_remote_posts FOR EACH ROW EXECUTE FUNCTION apub_count_public_replies();
DROP INDEX apub_remote_public_profile_order;
CREATE INDEX apub_remote_public_profile_order_visible ON apub_remote_posts(actor_id,published DESC,id DESC)
  WHERE origin_verified AND visibility='public' AND deleted_at IS NULL AND NOT audience_hidden;
DROP TRIGGER apub_post_public_counts ON apub_remote_posts;
DROP FUNCTION apub_count_public_replies();

CREATE FUNCTION apub_count_public_reply_changes() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE changes text; item record;
BEGIN
  -- Transition tables collapse bulk changes before touching the same counter.
  IF TG_OP='INSERT' THEN
    changes:='SELECT parent_id,actor_id,1 AS delta FROM new_posts
      WHERE origin_verified AND visibility=''public'' AND deleted_at IS NULL AND NOT audience_hidden';
  ELSIF TG_OP='DELETE' THEN
    changes:='SELECT parent_id,actor_id,-1 AS delta FROM old_posts
      WHERE origin_verified AND visibility=''public'' AND deleted_at IS NULL AND NOT audience_hidden';
  ELSE
    changes:='SELECT parent_id,actor_id,1 AS delta FROM new_posts
      WHERE origin_verified AND visibility=''public'' AND deleted_at IS NULL AND NOT audience_hidden
      UNION ALL
      SELECT parent_id,actor_id,-1 AS delta FROM old_posts
      WHERE origin_verified AND visibility=''public'' AND deleted_at IS NULL AND NOT audience_hidden';
  END IF;
  FOR item IN EXECUTE 'SELECT parent_id,actor_id,sum(delta)::bigint AS delta
    FROM (' || changes || ') posts WHERE parent_id IS NOT NULL
    GROUP BY parent_id,actor_id HAVING sum(delta)<>0
    ORDER BY (hashtextextended(parent_id,0) & 1023),parent_id,actor_id'
  LOOP
    PERFORM pg_advisory_xact_lock(20880,(hashtextextended(item.parent_id,0) & 1023)::integer);
    INSERT INTO apub_public_reply_counts(parent_id,actor_id,n)
    VALUES(item.parent_id,item.actor_id,item.delta)
    ON CONFLICT(parent_id,actor_id) DO UPDATE SET n=apub_public_reply_counts.n+EXCLUDED.n;
    DELETE FROM apub_public_reply_counts
    WHERE parent_id=item.parent_id AND actor_id=item.actor_id AND n=0;
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER apub_post_public_counts_insert AFTER INSERT ON apub_remote_posts
  REFERENCING NEW TABLE AS new_posts FOR EACH STATEMENT EXECUTE FUNCTION apub_count_public_reply_changes();
CREATE TRIGGER apub_post_public_counts_update AFTER UPDATE ON apub_remote_posts
  REFERENCING OLD TABLE AS old_posts NEW TABLE AS new_posts
  FOR EACH STATEMENT EXECUTE FUNCTION apub_count_public_reply_changes();
CREATE TRIGGER apub_post_public_counts_delete AFTER DELETE ON apub_remote_posts
  REFERENCING OLD TABLE AS old_posts FOR EACH STATEMENT EXECUTE FUNCTION apub_count_public_reply_changes();

DROP TRIGGER apub_post_audience ON apub_remote_posts;
CREATE OR REPLACE FUNCTION apub_project_post_audience() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.updated_at>OLD.updated_at AND NEW.updated_at>NEW.origin_narrowed_at THEN
    NEW.origin_narrowed_at:=NULL;
  END IF;
  NEW.audience_hidden:=NEW.origin_verified AND NEW.visibility='public' AND (
    COALESCE(NEW.origin_narrowed_at>=NEW.updated_at,false) OR EXISTS(
      SELECT 1 FROM apub_quote_originals q WHERE q.id=NEW.id AND q.actor_id=NEW.actor_id
        AND (q.updated_at>NEW.updated_at OR (q.updated_at=NEW.updated_at AND NOT q.superseded_by_public))
    )
  );
  RETURN NEW;
END $$;
CREATE TRIGGER apub_post_audience BEFORE INSERT OR UPDATE OF origin_verified,visibility,updated_at,origin_narrowed_at,audience_hidden,actor_id
  ON apub_remote_posts FOR EACH ROW EXECUTE FUNCTION apub_project_post_audience();

DROP TRIGGER apub_post_recipient_order ON apub_remote_posts;
CREATE TRIGGER apub_post_recipient_order AFTER UPDATE ON apub_remote_posts FOR EACH ROW
  WHEN ((OLD.actor_id,OLD.published,OLD.parent_id,OLD.deleted_at IS NOT NULL,OLD.audience_hidden,OLD.origin_verified,OLD.visibility)
    IS DISTINCT FROM (NEW.actor_id,NEW.published,NEW.parent_id,NEW.deleted_at IS NOT NULL,NEW.audience_hidden,NEW.origin_verified,NEW.visibility))
  EXECUTE FUNCTION sync_apub_recipient_order();

ALTER TABLE apub_remote_posts DROP COLUMN public_reply_initialized;

CREATE OR REPLACE FUNCTION apub_project_post_audience() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.updated_at>OLD.updated_at AND NEW.updated_at>NEW.origin_narrowed_at THEN
    NEW.origin_narrowed_at:=NULL;
  END IF;
  NEW.audience_hidden:=NEW.origin_verified AND (
    (NEW.visibility IN ('public','unlisted') AND COALESCE(NEW.origin_narrowed_at>=NEW.updated_at,false)) OR (NEW.visibility='public' AND EXISTS(
      SELECT 1 FROM apub_quote_originals q WHERE q.id=NEW.id AND q.actor_id=NEW.actor_id
        AND (q.updated_at>NEW.updated_at OR (q.updated_at=NEW.updated_at AND NOT q.superseded_by_public))
    ))
  );
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION apub_project_post_audience() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.updated_at>OLD.updated_at AND NEW.updated_at>NEW.origin_narrowed_at THEN
    NEW.origin_narrowed_at:=NULL;
  END IF;
  NEW.audience_hidden:=NEW.origin_verified AND NEW.visibility IN ('public','unlisted') AND (
    COALESCE(NEW.origin_narrowed_at>=NEW.updated_at,false) OR EXISTS(
      SELECT 1 FROM apub_quote_originals q WHERE q.id=NEW.id AND q.actor_id=NEW.actor_id
        AND (q.updated_at>NEW.updated_at OR (q.updated_at=NEW.updated_at AND NOT q.superseded_by_public))
    )
  );
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION apub_sync_quote_audience() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    UPDATE apub_remote_posts SET audience_hidden=false WHERE id=OLD.id AND origin_verified AND visibility IN ('public','unlisted');
  ELSE
    UPDATE apub_remote_posts p SET audience_hidden=false WHERE p.id=NEW.id AND p.origin_verified AND p.visibility IN ('public','unlisted')
      AND p.audience_hidden IS DISTINCT FROM (
        COALESCE(p.origin_narrowed_at>=p.updated_at,false) OR (
          p.actor_id=NEW.actor_id AND (NEW.updated_at>p.updated_at OR (NEW.updated_at=p.updated_at AND NOT NEW.superseded_by_public))
        )
      );
  END IF;
  RETURN NULL;
END $$;

ALTER TABLE apub_remote_posts ADD COLUMN origin_unlisted_at timestamptz;

CREATE FUNCTION apub_quote_conflicts_with_post(p apub_remote_posts, q apub_quote_originals)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT p.actor_id=q.actor_id AND (
    q.updated_at>p.updated_at OR (
      q.updated_at=p.updated_at AND NOT q.superseded_by_public
      AND NOT (
        p.visibility='unlisted' AND COALESCE(q.observed_audience='unlisted',false)
        AND (p.content,p.published,p.parent_id,p.emojis)
            IS NOT DISTINCT FROM (q.content,q.published,q.parent_id,q.emojis)
        AND ARRAY(SELECT item - 'blurhash' FROM jsonb_array_elements(p.media) WITH ORDINALITY AS m(item,ord) ORDER BY ord)
          = ARRAY(SELECT item - 'blurhash' FROM jsonb_array_elements(q.media) WITH ORDINALITY AS m(item,ord) ORDER BY ord)
      )
    )
  )
$$;

CREATE OR REPLACE FUNCTION apub_project_post_audience() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.updated_at>OLD.updated_at AND NEW.updated_at>NEW.origin_narrowed_at THEN
    NEW.origin_narrowed_at:=NULL;
  END IF;
  NEW.audience_hidden:=NEW.origin_verified AND NEW.visibility IN ('public','unlisted') AND (
    COALESCE(NEW.origin_narrowed_at>=NEW.updated_at,false)
    OR (NEW.visibility='public' AND COALESCE(NEW.origin_unlisted_at>=NEW.updated_at,false)) OR EXISTS(
      SELECT 1 FROM apub_quote_originals q WHERE q.id=NEW.id AND apub_quote_conflicts_with_post(NEW,q)
    )
  );
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION apub_sync_quote_audience() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    UPDATE apub_remote_posts SET audience_hidden=false
    WHERE id=OLD.id AND origin_verified AND visibility IN ('public','unlisted') AND audience_hidden;
  ELSE
    UPDATE apub_remote_posts p SET audience_hidden=false
    WHERE p.id=NEW.id AND p.origin_verified AND p.visibility IN ('public','unlisted')
      AND p.audience_hidden IS DISTINCT FROM (
        COALESCE(p.origin_narrowed_at>=p.updated_at,false)
        OR (p.visibility='public' AND COALESCE(p.origin_unlisted_at>=p.updated_at,false))
        OR apub_quote_conflicts_with_post(p,NEW)
      );
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER apub_post_audience ON apub_remote_posts;
CREATE TRIGGER apub_post_audience BEFORE INSERT OR UPDATE OF origin_verified,visibility,updated_at,origin_narrowed_at,origin_unlisted_at,audience_hidden,actor_id
  ON apub_remote_posts FOR EACH ROW EXECUTE FUNCTION apub_project_post_audience();

DROP TRIGGER apub_quote_audience ON apub_quote_originals;
CREATE TRIGGER apub_quote_audience AFTER INSERT OR DELETE OR UPDATE OF actor_id,updated_at,superseded_by_public,observed_audience,content,published,parent_id,emojis,media
  ON apub_quote_originals FOR EACH ROW EXECUTE FUNCTION apub_sync_quote_audience();

CREATE OR REPLACE FUNCTION apub_project_post_audience() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.updated_at>OLD.updated_at AND NEW.updated_at>NEW.origin_narrowed_at THEN
    NEW.origin_narrowed_at:=NULL;
  END IF;
  NEW.audience_hidden:=NEW.origin_verified AND NEW.visibility IN ('public','unlisted') AND (
    COALESCE(NEW.origin_narrowed_at>=NEW.updated_at,false)
    OR (COALESCE(NEW.origin_unlisted_at>NEW.updated_at,false)
      OR (NEW.visibility='public' AND COALESCE(NEW.origin_unlisted_at=NEW.updated_at,false))) OR EXISTS(
      SELECT 1 FROM apub_quote_originals q WHERE q.id=NEW.id AND apub_quote_conflicts_with_post(NEW,q)
    )
  );
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION apub_sync_quote_audience() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    UPDATE apub_remote_posts SET audience_hidden=false
    WHERE id=OLD.id AND origin_verified AND visibility IN ('public','unlisted') AND audience_hidden;
  ELSE
    UPDATE apub_remote_posts p SET audience_hidden=false
    WHERE p.id=NEW.id AND p.origin_verified AND p.visibility IN ('public','unlisted')
      AND p.audience_hidden IS DISTINCT FROM (
        COALESCE(p.origin_narrowed_at>=p.updated_at,false)
        OR (COALESCE(p.origin_unlisted_at>p.updated_at,false)
          OR (p.visibility='public' AND COALESCE(p.origin_unlisted_at=p.updated_at,false)))
        OR apub_quote_conflicts_with_post(p,NEW)
      );
  END IF;
  RETURN NULL;
END $$;

CREATE INDEX apub_pending_unlisted_recheck ON apub_remote_posts(actor_id,origin_unlisted_at,id)
WHERE origin_verified AND deleted_at IS NULL AND audience_hidden
  AND (origin_narrowed_at IS NULL OR origin_narrowed_at<origin_unlisted_at)
  AND (origin_unlisted_at>updated_at AND visibility IN ('public','unlisted')
    OR origin_unlisted_at=updated_at AND visibility='public');

CREATE TABLE mcp_oauth_clients (
  id text PRIMARY KEY,
  redirect_uris text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE TABLE mcp_oauth_grants (
  code_hash text PRIMARY KEY,
  client_id text NOT NULL REFERENCES mcp_oauth_clients(id),
  user_id text NOT NULL REFERENCES users(id),
  redirect_uri text NOT NULL,
  code_challenge text NOT NULL,
  resource text NOT NULL,
  scopes text NOT NULL,
  code_expires_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  revoked_at timestamptz,
  rotations integer NOT NULL DEFAULT 0
);
CREATE INDEX mcp_oauth_grants_client ON mcp_oauth_grants(client_id);
CREATE INDEX mcp_oauth_grants_user ON mcp_oauth_grants(user_id);
CREATE TABLE mcp_oauth_credentials (
  access_hash text PRIMARY KEY,
  refresh_hash text UNIQUE NOT NULL,
  grant_hash text NOT NULL REFERENCES mcp_oauth_grants(code_hash),
  expires_at timestamptz NOT NULL,
  rotated_at timestamptz
);
CREATE INDEX mcp_oauth_credentials_grant ON mcp_oauth_credentials(grant_hash);

ALTER TABLE mcp_oauth_clients ADD COLUMN display_name varchar(80) NOT NULL DEFAULT 'MCP';
ALTER TABLE mcp_oauth_credentials ADD COLUMN retain_until timestamptz NOT NULL DEFAULT (now() + interval '30 days');
CREATE INDEX mcp_oauth_credentials_expiry ON mcp_oauth_credentials(retain_until, access_hash);
CREATE INDEX mcp_oauth_grants_expiry ON mcp_oauth_grants(expires_at, code_hash);
CREATE INDEX mcp_oauth_clients_expiry ON mcp_oauth_clients(expires_at, id);
ALTER TABLE mcp_oauth_clients ADD COLUMN allows_refresh boolean NOT NULL DEFAULT false;
ALTER TABLE mcp_oauth_credentials ALTER COLUMN refresh_hash DROP NOT NULL;
CREATE TABLE mcp_oauth_registration_capacity (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  used integer NOT NULL CHECK (used BETWEEN 0 AND 100000)
);
INSERT INTO mcp_oauth_registration_capacity (used) SELECT count(*)::integer FROM mcp_oauth_clients;

-- 自分宛てのイベント（scope messages:read.addressed）。docs/apps.md の「参加していないチャンネルでのコマンド」。
-- Bot が参加していない公開チャンネルで、次のイベントだけを、その App に渡してよいかを決める。
--   * app.mentioned: 公開チャンネルで Bot がメンションされたとき（投稿者が無効化されておらず、ゲストは今もメンバーである間だけ）。
--   * 利用者の操作（command / shortcut / action / view / options）: command_availability が workspace の App で、
--     操作した利用者（actor）が今もその公開チャンネルを見られる間（ゲストはメンバーであるときだけ）。
-- 非公開チャンネルは、Bot を招待（参加）したときだけ（Bot が参加しているチャンネルの判定は呼び出し側の
-- channel_user で行う）。暗号化チャンネル・DM（人間同士・グループ）・アーカイブ済み・削除済みのチャンネルでは、
-- 常に渡さない。
-- 読む行は、インストール・チャンネル・利用者の主キーと channel_user の主キーが 1 回ずつで、履歴の件数に依存しない。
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

-- 配信の可否に、イベント名と操作者を渡す（app_emit と app_delivery_allowed から）。Bot が参加している
-- チャンネルの判定は前のとおり。参加していないチャンネルは、Bot 自身の資格（委任トークンでない）で、
-- 自分宛てのイベントだけを app_addressed_access で通す。event_name が NULL の呼び出し（旧 backend の
-- 配信の行など、actor_id の無い行）は、前と同じ結果になる。
CREATE OR REPLACE FUNCTION app_event_access(installation text,scope_name text,channel text,subject text,departed text DEFAULT NULL,terminal boolean DEFAULT false,event_name text DEFAULT NULL,actor text DEFAULT NULL) RETURNS text LANGUAGE sql STABLE AS $$
 -- PostgreSQL can stop the materialized CTE after the first eligible Bot.
 -- If none exists, reuse the candidates already examined for the delegated fallback.
 WITH eligible AS MATERIALIZED (
 SELECT identity.user_id,identity.bot FROM app_installations i JOIN apps a ON a.id=i.app_id
 CROSS JOIN LATERAL (
  SELECT a.bot_user_id AS user_id,true AS bot
  UNION ALL
  SELECT t.user_id,false FROM app_credentials t JOIN users u ON u.id=t.user_id
   WHERE t.installation_id=i.id AND t.revoked_at IS NULL AND t.expires_at>now() AND NOT u.is_deactivated
   -- Without a subject, membership or departure already qualifies the Bot.
   -- Only public channels:read can admit a delegate but exclude a guest Bot.
   AND (subject IS NOT NULL OR scope_name='channels:read'
        AND EXISTS(SELECT 1 FROM users b WHERE b.id=a.bot_user_id AND b.is_guest))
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
 )
 SELECT COALESCE((SELECT user_id FROM eligible WHERE bot LIMIT 1),
                 (SELECT user_id FROM eligible WHERE NOT bot LIMIT 1))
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
-- 一時的な失権と、投稿自体が消えたイベントを区別する。
CREATE OR REPLACE FUNCTION app_delivery_source_exists(delivery app_deliveries) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT CASE
 WHEN delivery.event_type IN ('message.created','message.updated','message.replied',
  'message.thread_broadcast','message.emote','message.metadata_posted','message.metadata_updated',
  'app.mentioned','link.shared')
  OR delivery.event_type='shortcut.invoked' AND jsonb_typeof(delivery.payload::jsonb #> '{data,message}')='object'
 THEN EXISTS (
  SELECT 1 FROM messages m
  WHERE m.id=CASE delivery.event_type
   WHEN 'message.replied' THEN delivery.payload::jsonb #>> '{data,reply,id}'
   WHEN 'shortcut.invoked' THEN delivery.payload::jsonb #>> '{data,message_id}'
   ELSE delivery.payload::jsonb #>> '{data,id}' END
  AND m.channel_id=delivery.channel_id AND m.deleted_at IS NULL
)
 ELSE true END
$$;

-- 保留中の旧形式も含め、削除通知は投稿の識別に必要な項目だけを渡す。
CREATE OR REPLACE FUNCTION app_delivery_payload(delivery app_deliveries) RETURNS jsonb LANGUAGE sql STABLE AS $$
 SELECT CASE WHEN delivery.event_type='message.metadata_deleted' THEN
  -- 投稿が残っていればメタデータ単独の削除。再送時にも現在の権限と投稿を照合する。
  jsonb_set(delivery.payload::jsonb,'{data}',
   jsonb_build_object('id',delivery.payload::jsonb #> '{data,id}') ||
   CASE WHEN i.scopes::jsonb ? 'metadata:read' AND delivery.payload::jsonb->'data' ? 'previous_metadata'
    AND EXISTS (SELECT 1 FROM messages m WHERE m.id=delivery.payload::jsonb #>> '{data,id}'
     AND m.channel_id=delivery.channel_id AND m.deleted_at IS NULL)
   THEN jsonb_build_object('previous_metadata',delivery.payload::jsonb #> '{data,previous_metadata}')
   ELSE '{}'::jsonb END)
 WHEN delivery.event_type='message.deleted'
 THEN jsonb_set(delivery.payload::jsonb,'{data}',jsonb_build_object(
  'id',delivery.payload::jsonb #> '{data,id}','channel_id',delivery.channel_id,
  'parent_id',delivery.payload::jsonb #> '{data,parent_id}','user_id',delivery.payload::jsonb #> '{data,user_id}',
  'deleted_at',delivery.payload::jsonb #> '{data,deleted_at}')
  || CASE WHEN delivery.payload::jsonb #> '{data,encrypted}'='true'::jsonb THEN jsonb_build_object(
   'encrypted',true,'epoch',delivery.payload::jsonb #> '{data,epoch}',
   'revision',delivery.payload::jsonb #> '{data,revision}','ciphertext',NULL,
   'message_kind',delivery.payload::jsonb #> '{data,message_kind}',
   'created_at',delivery.payload::jsonb #> '{data,created_at}',
   'updated_at',delivery.payload::jsonb #> '{data,updated_at}')
  ELSE '{}'::jsonb END)
 WHEN delivery.event_type='link.shared' THEN
  jsonb_set(delivery.payload::jsonb,'{data}',jsonb_build_object(
   'id',delivery.payload::jsonb #> '{data,id}',
   'links',app_link_urls(COALESCE(
    (SELECT string_agg(url,' ') FROM jsonb_array_elements_text(delivery.payload::jsonb #> '{data,links}') url),
    delivery.payload::jsonb #>> '{data,content}',''),i.manifest::jsonb->'link_domains')))
 ELSE app_filter_payload(delivery.payload::jsonb,i.manifest,i.scopes) END
 FROM app_installations i WHERE i.id=delivery.installation_id
$$;

CREATE OR REPLACE FUNCTION app_delivery_allowed(delivery app_deliveries) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT app_delivery_source_exists(delivery)
 AND CASE WHEN delivery.event_type IN ('message.created','message.updated','message.deleted','message.replied',
  'message.thread_broadcast','message.emote','message.metadata_posted','message.metadata_updated',
  'message.metadata_deleted','app.mentioned','link.shared')
 THEN EXISTS (SELECT 1 FROM channels c WHERE c.id=delivery.channel_id
  AND c.encrypted=COALESCE(delivery.payload::jsonb #> '{data,encrypted}'='true'::jsonb,false)
  AND (NOT c.encrypted OR EXISTS (
   SELECT 1 FROM app_installations i JOIN apps a ON a.id=i.app_id
   JOIN e2ee_bot_grants g ON g.bot_user_id=a.bot_user_id AND g.channel_id=c.id
   WHERE i.id=delivery.installation_id AND i.scopes::jsonb ? 'e2ee:device')))
 ELSE true END
 AND (delivery.event_type<>'link.shared' OR jsonb_array_length(app_delivery_payload(delivery) #> '{data,links}')>0)
 AND app_event_access(delivery.installation_id,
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

-- claim_filtered は未 ACK を終了通知優先・作成時刻・ID 順で読み、取得できた時点で止める。
-- 元の投稿が消えて回収済みの行は、手動再送で available_at が戻るまで索引から外す。
CREATE INDEX app_deliveries_claim_order ON app_deliveries
 (installation_id,(CASE WHEN event_type='app.uninstalled' THEN 0 ELSE 1 END),created_at,id)
 WHERE acked_at IS NULL AND available_at<'infinity'::timestamptz;
CREATE INDEX app_deliveries_expiry_cursor ON app_deliveries(expires_at,id)
 WHERE acked_at IS NULL AND available_at<'infinity'::timestamptz;

DO $$
BEGIN
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='zoo_dispatcher') THEN
  GRANT SELECT (id,channel_id,deleted_at) ON messages TO zoo_dispatcher;
  GRANT SELECT (channel_id,bot_user_id) ON e2ee_bot_grants TO zoo_dispatcher;
 ELSE
  RAISE NOTICE 'Create zoo_dispatcher and reapply the message delivery grant';
 END IF;
END $$;

-- zoo_dispatcher は配信の判定（app_addressed_access）で channels の暗号化とアーカイブを読む。
-- マイグレーションでは 20261212000001_app_addressed_dispatcher_grant に分けてある（ロールを後から作った環境で
-- そのファイルだけを psql -f で流せるように）。ロールが無ければ飛ばす（何度流しても同じ結果になる）。
DO $$
BEGIN
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='zoo_dispatcher') THEN
  GRANT SELECT (encrypted, archive_at) ON channels TO zoo_dispatcher;
 ELSE
  RAISE NOTICE 'role zoo_dispatcher does not exist yet; create it (CNPG managed role), then run this file again (psql -f) to grant privileges';
 END IF;
END $$;

-- 参加していないチャンネルへの投稿（scope messages:write.unjoined）。docs/apps.md の「参加していないチャンネルへの投稿」。
-- authorized_at: 管理者の承認（再承認・無効化を含む）で App の権限が変わった時刻。イベント文脈は、この時刻より
-- 後に配信したイベントだけを使える（再承認の前に配信したイベントで投稿させない）。旧 backend の承認でも
-- 進むよう、承認が書く列の更新をトリガーで拾う。時刻は now()（承認のトランザクションの開始時刻）ではなく、
-- 行を書き換えた時点の clock_timestamp() にする（承認の処理中に配信したイベントを、承認後の文脈にしない）。
ALTER TABLE app_installations ADD COLUMN authorized_at timestamptz NOT NULL DEFAULT now();
CREATE FUNCTION app_installation_authorized() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 NEW.authorized_at:=clock_timestamp();RETURN NEW;
END $$;
CREATE TRIGGER app_installation_authorized BEFORE UPDATE OF active,scopes,manifest,revision,approved_by ON app_installations FOR EACH ROW EXECUTE FUNCTION app_installation_authorized();
-- 管理者が投稿を止める設定（既定は有効）。App の workspace:write（preferences の置き換え）では変えられないよう、
-- preferences とは別の列にする。
ALTER TABLE workspace_settings ADD COLUMN apps_unjoined_posts boolean NOT NULL DEFAULT true;
-- 投稿グラント: 利用者の操作（イベント）を根拠に、その発生元チャンネルへ後から投稿してよいという許可。
-- 1 イベントにつき 1 件（source_event_id）。使うたびに、作成者（granted_by）が今もチャンネルを見られるかを確かめる。
CREATE TABLE app_post_grants (
 id text PRIMARY KEY,
 installation_id text NOT NULL REFERENCES app_installations(id),
 channel_id text NOT NULL REFERENCES channels(id),
 granted_by text NOT NULL REFERENCES users(id),
 source_event_id text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL,
 revoked_at timestamptz,
 UNIQUE(installation_id,source_event_id)
);
-- 一覧（インストールごと、id の keyset）と、無効化・scope を外す再承認での一括失効、作成時の件数の上限
-- （インストールごとに失効していない 1000 件。backend の grants::MAX_LIVE_GRANTS）。上限があるので、失効の
-- トリガーが書き換える行は 1 インストールにつき 1000 行まで。
CREATE INDEX app_post_grants_live ON app_post_grants(installation_id,id) WHERE revoked_at IS NULL;
-- 期限切れの失効（期限の古い順に 1000 件ずつ）と、失効から 30 日を過ぎた行の削除（1000 件ずつ）。
CREATE INDEX app_post_grants_expiry ON app_post_grants(expires_at) WHERE revoked_at IS NULL;
CREATE INDEX app_post_grants_revoked ON app_post_grants(revoked_at) WHERE revoked_at IS NOT NULL;
-- 外部キー（channels・users）の参照元の索引。暗号化されたチャンネルの許可は、使うときに拒否する（暗号化は
-- 戻せないので、切り替えで行を書き換えない。チャンネルごとの許可の件数に比例する書き込みを切り替えに足さない）。
CREATE INDEX app_post_grants_channel ON app_post_grants(channel_id);
CREATE INDEX app_post_grants_granted_by ON app_post_grants(granted_by);
-- 無効化（active=false）と、messages:write.unjoined を外す再承認で、グラントを失効させる。
-- インストールの行は件数の上限で 1000 行までだが、取り消し済みの行が多いインストールでは件数の見積もりが
-- 実際より大きくなり、期限の索引（全インストールの未失効の行）を読む計画になりうる。索引 app_post_grants_live の
-- (installation_id, id) の順に 1000 件ずつ取り出して、読む行をそのインストールの未失効の行に限る。残りが無くなるまで
-- 繰り返すので、上限を超えた行があっても取り残さない。
CREATE FUNCTION app_post_grants_revoke() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT NEW.active OR NOT NEW.scopes::jsonb ? 'messages:write.unjoined' THEN
  LOOP
   UPDATE app_post_grants SET revoked_at=now() WHERE id IN(SELECT id FROM app_post_grants WHERE installation_id=NEW.id AND revoked_at IS NULL ORDER BY id LIMIT 1000);
   EXIT WHEN NOT FOUND;
  END LOOP;
 END IF;
 RETURN NULL;
END $$;
CREATE TRIGGER app_post_grants_revoke AFTER UPDATE OF active,scopes ON app_installations FOR EACH ROW EXECUTE FUNCTION app_post_grants_revoke();
-- イベント文脈の使用回数（1 イベントにつき最大 3 回）。配信の行と一緒に消える。
CREATE TABLE app_context_uses (
 delivery_id text PRIMARY KEY REFERENCES app_deliveries(id) ON DELETE CASCADE,
 uses smallint NOT NULL CHECK (uses BETWEEN 1 AND 3)
);
-- AppConsole の監査履歴。管理操作（app_id ごとに新しい順 100 件）と、参加していないチャンネルへの投稿の記録
-- （action が unjoined.。新しい順の keyset）を別の部分索引で読み、投稿の記録の件数が管理操作の履歴の読み取りに
-- 響かないようにする。投稿の記録は 90 日で消す（作成順に 1000 件ずつ）。
CREATE INDEX app_audit_log_admin ON app_audit_log(app_id,created_at) WHERE action NOT LIKE 'unjoined.%';
CREATE INDEX app_audit_log_posts ON app_audit_log(app_id,created_at,id) WHERE action LIKE 'unjoined.%';
CREATE INDEX app_audit_log_posts_expiry ON app_audit_log(created_at) WHERE action LIKE 'unjoined.%';
-- ワークスペースの設定の変更履歴（App に属さない管理操作。今は参加していないチャンネルへの投稿の停止・再開）。
-- 変更したときだけ 1 行書く。管理者の操作の記録なので消さない。
CREATE TABLE workspace_audit_log (
 id text PRIMARY KEY,
 actor_id text NOT NULL REFERENCES users(id),
 action text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX workspace_audit_log_created ON workspace_audit_log(created_at);
CREATE INDEX workspace_audit_log_actor ON workspace_audit_log(actor_id);
-- 標準 App（Zoo が同梱する App。docs/apps.md の「標準 App」）と、その最初の 1 つ zoobot の seed。
-- 有効な資格情報をインストールごとに引く索引。app_emit は、イベントごとに全インストールについて app_event_access を
-- 呼び、その中でインストールの有効な委任資格情報（revoked_at IS NULL AND expires_at>now()）を探す。索引が無いと、
-- 失効済みを含む全資格情報を毎回走査する（標準 App の Bot は 1 時間ごとの更新で失効済みの行が増え続ける）。
-- 未失効の行だけを持つ部分索引にし、expires_at を範囲条件で引けるよう 2 列目に置く。
-- マイグレーションでは、標準 App の追加（apps のロックを取る）とは別に CONCURRENTLY で作る（20261213025000）。
CREATE INDEX app_credentials_live ON app_credentials(installation_id,expires_at) WHERE revoked_at IS NULL;
-- system_key: 標準 App の識別子（コードが参照する固定の名前）。一般の App は NULL。
ALTER TABLE apps ADD COLUMN system_key text UNIQUE CHECK (system_key ~ '^[a-z][a-z0-9_]{0,31}$');
-- インストールごとの App API のレート上限（1 分あたりの要求数）。一般の App は既定の 120。標準 App は
-- app_system_rate_limit の値を、承認・無効化・上限の変更のたびにトリガー（app_installations_rate_limit）が入れる
-- （旧 backend が承認しても標準 App の上限になる）。配信の列（last_http_dispatch_at など）だけの更新では動かず、
-- zoo_dispatcher ロールに apps の権限を求めない。
ALTER TABLE app_installations ADD COLUMN rate_limit_per_minute integer NOT NULL DEFAULT 120 CHECK (rate_limit_per_minute BETWEEN 1 AND 6000);
-- 標準 App ごとのレート上限。標準 App を足すときは、ここをマイグレーションで置き換える。NULL なら列の値のまま。
CREATE FUNCTION app_system_rate_limit(key text) RETURNS integer LANGUAGE sql IMMUTABLE AS $$
 SELECT CASE key WHEN 'zoobot' THEN 600 END
$$;
CREATE FUNCTION app_installations_rate_limit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
 key text;
BEGIN
 SELECT system_key INTO key FROM apps WHERE id=NEW.app_id;
 IF key IS NOT NULL THEN
  NEW.rate_limit_per_minute := COALESCE(app_system_rate_limit(key),NEW.rate_limit_per_minute);
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER app_installations_rate_limit BEFORE INSERT OR UPDATE OF active,approved_by,scopes,manifest,revision,rate_limit_per_minute ON app_installations FOR EACH ROW EXECUTE FUNCTION app_installations_rate_limit();
-- 標準 App は削除できず（無効化はできる）、設定（名前・説明・アイコン・manifest・リビジョン・system_key・所有者・Bot）も
-- 変えられない。API でも 403 にするが、旧 backend の削除・PATCH もここで止める。承認・無効化（status）は変えられる。
-- 設定はマイグレーションで変える。そのときは同じトランザクションで SET LOCAL zoo.system_app_migration='on' とする
-- （docs/apps.md の「標準 App」）。削除はこの指定があっても拒否する。
CREATE FUNCTION apps_keep_system() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.system_key IS NULL AND NEW.system_key IS NULL THEN
  RETURN NEW;
 END IF;
 IF NEW.deleted_at IS NOT NULL THEN
  RAISE EXCEPTION 'standard app % cannot be deleted; disable it instead',COALESCE(OLD.system_key,NEW.system_key) USING ERRCODE='check_violation';
 END IF;
 IF current_setting('zoo.system_app_migration',true) IS DISTINCT FROM 'on'
  AND (NEW.name,NEW.description,NEW.icon_url,NEW.manifest,NEW.revision,NEW.system_key,NEW.owner_id,NEW.bot_user_id)
   IS DISTINCT FROM (OLD.name,OLD.description,OLD.icon_url,OLD.manifest,OLD.revision,OLD.system_key,OLD.owner_id,OLD.bot_user_id) THEN
  RAISE EXCEPTION 'standard app % is configured by migrations only (SET LOCAL zoo.system_app_migration=''on'')',COALESCE(OLD.system_key,NEW.system_key) USING ERRCODE='check_violation';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER apps_keep_system BEFORE UPDATE ON apps FOR EACH ROW EXECUTE FUNCTION apps_keep_system();
-- 標準 App の Bot のユーザー名も、コードが参照する固定の名前なので同じく変えられない（表示名は apps の名前と一緒に
-- マイグレーションで変える）。app_id を持つ Bot のときだけ apps を主キーで 1 行引く。
CREATE FUNCTION users_keep_system_bot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.app_id IS NOT NULL AND NEW.user_name IS DISTINCT FROM OLD.user_name
  AND current_setting('zoo.system_app_migration',true) IS DISTINCT FROM 'on'
  AND EXISTS(SELECT 1 FROM apps WHERE id=OLD.app_id AND system_key IS NOT NULL) THEN
  RAISE EXCEPTION 'the bot of a standard app cannot be renamed (SET LOCAL zoo.system_app_migration=''on'')' USING ERRCODE='check_violation';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER users_keep_system_bot BEFORE UPDATE OF user_name ON users FOR EACH ROW EXECUTE FUNCTION users_keep_system_bot();
-- zoobot の seed。ユーザー名 zoobot が既に使われていたら、黙って奪わずに止める（名前を変えてから適用し直す）。
DO $$
BEGIN
 IF EXISTS(SELECT 1 FROM users WHERE user_name='zoobot') THEN
  RAISE EXCEPTION 'username "zoobot" is already taken; rename that user before applying this migration (docs/apps.md: standard apps)';
 END IF;
END $$;
-- Bot のユーザー。bot_mentionable は、承認で apps.status が installed になったときにトリガー（sync_app_profile）が立てる。
INSERT INTO users(id,user_name,display_name,is_bot) VALUES('7a6f6f62-6f74-4a00-8000-000000000002','zoobot','Zoo Bot',true);
-- 承認待ち（pending）で置く。強い scope を、マイグレーションが勝手に承認済みにしない。owner_id は Bot 自身
-- （システムの利用者はいない。管理は管理者が can_manage で行う）。manifest は docs/apps.md の「標準 App」。
INSERT INTO apps(id,owner_id,bot_user_id,name,description,status,manifest,system_key) VALUES(
 '7a6f6f62-6f74-4a00-8000-000000000001',
 '7a6f6f62-6f74-4a00-8000-000000000002',
 '7a6f6f62-6f74-4a00-8000-000000000002',
 'Zoo Bot',
 'Zoo の標準 Bot です。リマインダー（/remind）を提供します。 / The built-in Zoo bot for reminders (/remind).',
 'pending',
 '{"scopes":["messages:read","messages:write","messages:read.addressed","messages:write.unjoined","dm:write","commands:read","ui:write","users:read"],"events":["message.created","app.mentioned","command.invoked","shortcut.invoked","action.invoked","view.submitted","home.opened","user.changed"],"dm_enabled":true,"transport":"websocket","commands":["remind"],"message_shortcuts":["remind_me"],"command_availability":"workspace"}',
 'zoobot'
);
UPDATE users SET app_id='7a6f6f62-6f74-4a00-8000-000000000001' WHERE id='7a6f6f62-6f74-4a00-8000-000000000002';

CREATE TABLE zap_versions (
 app_id text NOT NULL REFERENCES apps(id),
 id text NOT NULL,
 label text NOT NULL,
 definition text NOT NULL,
 status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','pending','approved','rejected')),
 reviewed_at timestamptz,
 manifest jsonb,

 PRIMARY KEY (app_id,id)
);

CREATE TABLE zap_releases (
 app_id text PRIMARY KEY REFERENCES apps(id),
 version_id text NOT NULL,
 installation_revision integer NOT NULL,
 release_id uuid NOT NULL DEFAULT gen_random_uuid(),
 FOREIGN KEY (app_id,version_id) REFERENCES zap_versions(app_id,id)
);

CREATE TABLE zap_consents (
 app_id text NOT NULL,
 version_id text NOT NULL,
 user_id text NOT NULL REFERENCES users(id),
 PRIMARY KEY (app_id,version_id,user_id),
 FOREIGN KEY (app_id,version_id) REFERENCES zap_versions(app_id,id)
);
CREATE INDEX zap_consents_user_id_idx ON zap_consents(user_id);

-- Private delivery references only. Never publish through Electric.
CREATE TABLE notify_jobs (
  id text PRIMARY KEY,
  job jsonb NOT NULL,
  ready_at timestamptz NOT NULL DEFAULT now(),
  lease text,
  outcome text
);
CREATE INDEX notify_jobs_ready ON notify_jobs (ready_at, id);
CREATE INDEX notify_jobs_pending ON notify_jobs (ready_at, id) WHERE outcome IS NULL;
CREATE INDEX notify_jobs_calls ON notify_jobs (ready_at, id) WHERE outcome IS NULL AND job->>'kind' IN ('start','end');

CREATE SCHEMA IF NOT EXISTS notify_private;
REVOKE ALL ON SCHEMA notify_private FROM PUBLIC;
-- The worker can neither supply an arbitrary message id nor rewrite job data.
CREATE OR REPLACE VIEW notify_private.delivery WITH (security_barrier=true) AS
SELECT q.id,q.lease,CASE WHEN q.job->>'kind'='read' THEN jsonb_build_object(
 'user',u.id,'read_endpoint',p.endpoint
) WHEN q.job->>'kind'='end' THEN jsonb_build_object(
 'user',u.id,'endpoint',p.endpoint,'p256dh',p.p256dh,'auth',p.auth_secret
) ELSE jsonb_build_object(
 'user',u.id,'device',q.job->>'device','endpoint',p.endpoint,'p256dh',p.p256dh,'auth',p.auth_secret,
 'token',a.device_token,'hash',a.revocation_hash,
 'actor',coalesce(nullif(actor.display_name,''),actor.user_name),'actor_id',actor.id,
 'channel',c.channel_name,'channel_id',c.id,'dm',c.is_dm,
 'type',n.notification_type,'message_id',m.id,
 'is_root',m.parent_id IS NULL,
 'message_at',CASE WHEN q.job->>'provider'='fcm' AND n.notification_type<>'reaction'
    THEN (extract(epoch FROM m.created_at)*1000)::bigint END,
 'content',CASE WHEN NOT c.encrypted THEN left(m.content,240) END,
 'forwarded',CASE WHEN NOT c.encrypted AND jsonb_typeof(m.forwarded_message_ids)='array' AND m.forwarded_message_ids<>'[]'::jsonb
   THEN btrim(m.content,U&'\0009\000A\000B\000C\000D\0020\0085\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000')='' END,
 'reaction_allowed',q.job->>'provider'='fcm' AND n.notification_type='reaction'
    AND NOT c.encrypted AND NOT c.is_dm AND NOT c.is_nsfw,
 'avatar_url',CASE WHEN NOT c.encrypted AND NOT c.is_nsfw AND q.job->>'provider'='fcm' THEN actor.avatar_url END,
 'image_id',CASE WHEN q.job->>'provider'='fcm' AND NOT c.encrypted AND NOT c.is_private AND NOT c.is_dm AND NOT c.is_nsfw
       AND n.notification_type<>'reaction' THEN (
   SELECT att.id FROM public.attachments att
   JOIN public.home_posts h ON h.id=att.message_id AND h.channel_id=c.id AND h.deleted_at IS NULL
   WHERE att.channel_id=c.id AND att.message_id=m.id AND NOT att.is_sensitive AND att.file_size<=4194304
     AND att.content_type IN ('image/png','image/jpeg','image/webp','image/gif')
   ORDER BY att.created_at,att.id LIMIT 1) END,
 'encrypted',CASE WHEN c.encrypted AND m.ciphertext IS NOT NULL THEN jsonb_build_object(
    'channel_id',c.id,'message_id',m.id,'parent_id',m.parent_id,'user_id',m.user_id,
    'message_kind',m.message_kind,'epoch',m.epoch,'revision',m.revision,'ciphertext',m.ciphertext) END,
 'expires',CASE WHEN n.id IS NOT NULL THEN extract(epoch FROM n.created_at)+300
                ELSE extract(epoch FROM i.expires_at) END,
 'expires_at',to_char(i.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
) END AS payload,
 CASE WHEN q.job->>'kind'='test' THEN
   encode(sha256(convert_to(jsonb_build_array(a.revocation_hash,extract(epoch FROM a.created_at))::text,'UTF8')),'hex')
 END AS send_generation
FROM public.notify_jobs q
JOIN public.users u ON u.id=q.job->>'recipient' AND NOT u.is_deactivated
LEFT JOIN public.push_subscriptions p ON p.id=q.job->>'device' AND p.user_id=u.id
 AND q.job->>'provider' IN ('web','fcm')
 AND encode(sha256(convert_to(jsonb_build_array(p.endpoint,p.p256dh,p.auth_secret,extract(epoch FROM p.created_at))::text,'UTF8')),'hex')=q.job->>'generation'
LEFT JOIN public.apns_subscriptions a ON a.id=q.job->>'device' AND a.user_id=u.id
 AND a.environment=q.job->>'provider'
 AND (encode(sha256(convert_to(jsonb_build_array(a.revocation_hash,extract(epoch FROM a.created_at))::text,'UTF8')),'hex')=q.job->>'generation'
   OR (q.job->>'kind'='test' AND encode(sha256(convert_to(a.revocation_hash,'UTF8')),'hex')=q.job->>'generation'))
LEFT JOIN public.notification_events n ON n.id=q.job->>'id' AND q.job->>'kind'='event'
 AND n.source='channel' AND n.user_id=u.id AND NOT n.message_deleted AND NOT n.is_read
LEFT JOIN public.call_invites i ON i.id=(CASE WHEN q.job->>'kind' IN ('start','end') THEN q.job->>'id' END)::uuid AND i.invitee_id=u.id
LEFT JOIN public.channels c ON c.id=coalesce(n.channel_id,i.channel_id)
LEFT JOIN public.users actor ON actor.id=coalesce(n.actor_id,i.inviter_id)
LEFT JOIN public.messages m ON m.id=n.message_id AND m.channel_id=c.id AND m.deleted_at IS NULL
LEFT JOIN public.user_channel_notification_settings s ON s.user_id=u.id AND s.channel_id=c.id
WHERE q.outcome IS NULL AND q.lease IS NOT NULL AND q.ready_at>clock_timestamp()
 AND (p.id IS NOT NULL OR a.id IS NOT NULL)
 AND (q.job->>'provider'<>'fcm' OR CASE q.job->>'kind'
      WHEN 'read' THEN p.endpoint LIKE 'fcm:%'
      WHEN 'event' THEN n.notification_type<>'missed_call'
        AND (n.notification_type='reaction' OR m.parent_id IS NOT NULL OR NOT EXISTS (
          SELECT 1 FROM public.channel_read_states r
          WHERE r.user_id=u.id AND r.channel_id=c.id AND r.last_read_at>=m.created_at))
      ELSE c.is_dm AND p.endpoint LIKE 'fcm:%:dm-calls' END)
 AND ((q.job->>'kind'='read' AND q.job->>'provider'='fcm' AND p.id IS NOT NULL)
   OR (q.job->>'kind'='test' AND a.id IS NOT NULL) OR (
    c.id IS NOT NULL AND (c.deleted_at IS NULL OR (q.job->>'kind'='end' AND q.job->>'provider'='web')) AND actor.id IS NOT NULL
    AND (q.job->>'kind'='end' OR NOT c.is_private AND NOT c.is_dm AND NOT u.is_guest OR EXISTS(
      SELECT 1 FROM public.channel_user WHERE user_id=u.id AND channel_id=c.id))
    AND (q.job->>'kind'='end' OR NOT EXISTS(
      SELECT 1 FROM public.user_event_settings WHERE user_id=u.id AND dnd_until>now()))
    AND CASE q.job->>'kind'
      WHEN 'event' THEN n.created_at+interval '5 minutes'>clock_timestamp() AT TIME ZONE 'UTC' AND (m.id IS NOT NULL OR n.notification_type='missed_call')
        AND CASE WHEN n.notification_type IN ('mention','missed_call') THEN true
                 WHEN n.notification_type='channel_message' THEN s.notification_level='all'
                 ELSE coalesce(s.notification_level,'mentions')<>'mute' END
      WHEN 'start' THEN i.status='pending' AND i.expires_at>clock_timestamp() AND c.archive_at IS NULL
        AND NOT actor.is_deactivated
        AND (a.id IS NULL OR q.job->>'sfu'<>'true' OR NOT EXISTS(
          SELECT 1 FROM public.call_rooms WHERE channel_id=c.id AND mode='sfu'))
      WHEN 'end' THEN i.status<>'pending' AND ((q.job->>'provider'='fcm' AND c.is_dm) OR (q.job->>'provider'='web' AND p.p256dh IS NOT NULL AND p.auth_secret IS NOT NULL))
      ELSE false END));

-- Owner-only relations. Each entry point enforces its own transition.
CREATE OR REPLACE FUNCTION notify_private.lag_seconds()
RETURNS SETOF text LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
SELECT json_build_object('lag',COALESCE((SELECT floor(extract(epoch FROM now()-ready_at))
    FROM public.notify_jobs WHERE outcome IS NULL AND ready_at<=now() ORDER BY ready_at,id LIMIT 1),0))::text
$$;
REVOKE ALL ON FUNCTION notify_private.lag_seconds() FROM PUBLIC;

CREATE OR REPLACE FUNCTION notify_private.claim_call(text)
RETURNS SETOF text LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
WITH candidate AS MATERIALIZED (
    SELECT id,ready_at FROM public.notify_jobs WHERE ready_at<=now() AND outcome IS NULL AND job->>'kind' IN ('start','end')
    ORDER BY ready_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
) UPDATE public.notify_jobs j SET lease=$1,outcome=CASE WHEN j.outcome IS NOT NULL THEN 'cleanup' END,ready_at=now()+interval '30 seconds'
FROM candidate c WHERE j.id=c.id RETURNING json_build_object('id',j.id,'job',j.job,
    'cleanup',j.outcome IS NOT NULL,'lag',floor(extract(epoch FROM now()-c.ready_at)))::text
$$;
REVOKE ALL ON FUNCTION notify_private.claim_call(text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION notify_private.claim(text)
RETURNS SETOF text LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
WITH candidate AS MATERIALIZED (
    SELECT id,ready_at FROM public.notify_jobs WHERE ready_at<=now()
    ORDER BY ready_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
) UPDATE public.notify_jobs j SET lease=$1,outcome=CASE WHEN j.outcome IS NOT NULL THEN 'cleanup' END,ready_at=now()+interval '30 seconds'
FROM candidate c WHERE j.id=c.id RETURNING json_build_object('id',j.id,'job',j.job,
    'cleanup',j.outcome IS NOT NULL,'lag',floor(extract(epoch FROM now()-c.ready_at)))::text
$$;
REVOKE ALL ON FUNCTION notify_private.claim(text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION notify_private.target(text,text)
RETURNS SETOF text LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
SELECT json_build_object('data',payload,
    'digest',encode(sha256(convert_to(payload::text,'UTF8')),'hex'))::text
    FROM notify_private.delivery WHERE id=$1 AND lease=$2
$$;
REVOKE ALL ON FUNCTION notify_private.target(text,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION notify_private.begin_send(text,text,text)
RETURNS SETOF text LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
WITH locked AS MATERIALIZED (
    SELECT id,ready_at FROM public.notify_jobs WHERE id=$1 AND lease=$2 AND outcome IS NULL FOR UPDATE
)
UPDATE public.notify_jobs j SET outcome='started',ready_at=now()+interval '1 day',
    job=CASE WHEN d.send_generation IS NULL THEN j.job ELSE jsonb_set(j.job,'{generation}',to_jsonb(d.send_generation)) END
    FROM notify_private.delivery d, locked l WHERE j.id=$1 AND l.id=j.id AND l.ready_at>clock_timestamp() AND j.lease=$2 AND j.outcome IS NULL
      AND j.ready_at>clock_timestamp() AND d.id=j.id AND d.lease=j.lease
      AND encode(sha256(convert_to(d.payload::text,'UTF8')),'hex')=$3
    RETURNING json_build_object('remaining',CASE WHEN j.job->>'kind' IN ('event','start')
        THEN (d.payload->>'expires')::numeric-extract(epoch FROM clock_timestamp()) END)::text
$$;
REVOKE ALL ON FUNCTION notify_private.begin_send(text,text,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION notify_private.cleanup(text,text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DELETE FROM public.notify_jobs WHERE id=$1 AND lease=$2 AND outcome='cleanup' AND ready_at>clock_timestamp()
$$;
REVOKE ALL ON FUNCTION notify_private.cleanup(text,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION notify_private.skip(text,text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
UPDATE public.notify_jobs SET outcome='skipped',ready_at=now()+interval '1 day' WHERE id=$1 AND lease=$2 AND outcome IS NULL AND ready_at>clock_timestamp()
$$;
REVOKE ALL ON FUNCTION notify_private.skip(text,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION notify_private.finish(text,text,text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
UPDATE public.notify_jobs SET outcome=$3 WHERE id=$1 AND lease=$2 AND outcome='started' AND $3 IN ('ok','error')
$$;
REVOKE ALL ON FUNCTION notify_private.finish(text,text,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION notify_private.prepare_failed(text,text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
UPDATE public.notify_jobs
SET job=jsonb_set(job,'{failures}',to_jsonb(coalesce((job->>'failures')::int,0)+1)),
    outcome=CASE WHEN coalesce((job->>'failures')::int,0)>=2 THEN 'error' END,
    ready_at=CASE WHEN coalesce((job->>'failures')::int,0)>=2 THEN now()+interval '1 day'
                  ELSE now()+interval '5 seconds' END,
    lease=NULL
WHERE id=$1 AND lease=$2 AND outcome IS NULL AND ready_at>clock_timestamp()
$$;
REVOKE ALL ON FUNCTION notify_private.prepare_failed(text,text) FROM PUBLIC;

-- Only the exact device generation marked for transmission can be revoked.
CREATE OR REPLACE FUNCTION notify_private.invalidate(k text, owner_token text, invalid_at timestamp)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp
SET lock_timeout='500ms' AS $$
DECLARE
  j jsonb;
  device text;
  previous_hash text;
BEGIN
  SELECT job INTO j FROM public.notify_jobs
   WHERE id=k AND lease=owner_token AND outcome='started' FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  device:=j->>'device';
  IF j->>'provider' IN ('web','fcm') THEN
    DELETE FROM public.push_subscriptions p WHERE p.id=device AND p.user_id=j->>'recipient'
      AND encode(sha256(convert_to(jsonb_build_array(p.endpoint,p.p256dh,p.auth_secret,extract(epoch FROM p.created_at))::text,'UTF8')),'hex')=j->>'generation';
    RETURN;
  END IF;
  IF invalid_at IS NULL THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(device,0));
  SELECT revocation_hash INTO previous_hash FROM public.apns_subscriptions a
   WHERE a.id=device AND a.user_id=j->>'recipient'
     AND encode(sha256(convert_to(jsonb_build_array(a.revocation_hash,extract(epoch FROM a.created_at))::text,'UTF8')),'hex')=j->>'generation';
  IF NOT FOUND THEN RETURN; END IF;
  LOCK TABLE public.apns_revocations IN ROW EXCLUSIVE MODE;
  PERFORM id FROM public.apns_revocation_capacity WHERE id FOR UPDATE;
  WITH expired AS (
    SELECT id FROM public.apns_revocations
    WHERE revoked_at < (statement_timestamp() AT TIME ZONE 'UTC') - interval '11 minutes'
    ORDER BY revoked_at LIMIT 128 FOR UPDATE SKIP LOCKED
  ) DELETE FROM public.apns_revocations r USING expired WHERE r.id=expired.id;
  WITH removed AS (
    DELETE FROM public.apns_subscriptions WHERE id=device AND revocation_hash=previous_hash
       AND created_at<=invalid_at RETURNING id
  ), markers AS (
    SELECT device AS id UNION ALL SELECT encode(sha256(convert_to(device||':'||previous_hash,'UTF8')),'hex') FROM removed
  )
  INSERT INTO public.apns_revocations AS r(id,revoked_at,invalidated_at)
  SELECT id,statement_timestamp() AT TIME ZONE 'UTC',invalid_at FROM markers
  ON CONFLICT (id) DO UPDATE SET revoked_at=EXCLUDED.revoked_at,
      invalidated_at=GREATEST(r.invalidated_at,EXCLUDED.invalidated_at)
  WHERE r.invalidated_at IS NOT NULL
     OR r.revoked_at < (statement_timestamp() AT TIME ZONE 'UTC') - interval '11 minutes';
END $$;
REVOKE ALL ON FUNCTION notify_private.invalidate(text,text,timestamp) FROM PUBLIC;

-- 本文・部品の候補を取り込み元単位で探す。名前の上限と末尾の点は rewrite_mentions に合わせる。
CREATE FUNCTION slack_mention_keys(text,text) RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT SET search_path=pg_catalog AS $$
  SELECT ARRAY(
    SELECT md5($1)||':'||rtrim(m[1],'.')
    FROM regexp_matches($2 COLLATE "C",'@([-A-Za-z0-9_.]{1,80})','g') m
  )
$$;

CREATE INDEX idx_messages_import_mentions ON messages USING gin (
  public.slack_mention_keys(import_team_id,content || E'\n' || COALESCE(components,''))
) WITH (fastupdate=off) WHERE import_version IS NOT NULL;

-- Sparse paths of live slots. Every lookup uses a full primary key.
CREATE TABLE apub_queue_radix (
  kind smallint NOT NULL,
  owner_id text NOT NULL,
  recipient_id text NOT NULL,
  prefix bytea NOT NULL,
  occupied bit(256) NOT NULL,
  PRIMARY KEY (kind,owner_id,recipient_id,prefix)
);
-- These rows are staged and consumed by a deferred trigger in the same
-- transaction. Crash recovery needs only the logged queue and radix.
CREATE UNLOGGED TABLE apub_queue_radix_changes (
  writer xid8 NOT NULL,
  kind smallint NOT NULL,
  owner_id text NOT NULL,
  recipient_id text NOT NULL,
  slot bytea NOT NULL,
  delta smallint NOT NULL,
  backfill boolean NOT NULL DEFAULT false,
  PRIMARY KEY (writer,kind,owner_id,recipient_id,slot)
);
ALTER TABLE apub_media_blurhash_queue ADD COLUMN schedule_order bigint;
CREATE SEQUENCE apub_media_schedule_order_seq OWNED BY apub_media_blurhash_queue.schedule_order;
CREATE FUNCTION assign_apub_media_order() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog,pg_temp AS $$
BEGIN
  NEW.schedule_order := nextval('public.apub_media_schedule_order_seq');
  RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION assign_apub_media_order() FROM PUBLIC;
CREATE TRIGGER apub_media_schedule_order BEFORE INSERT ON apub_media_blurhash_queue
  FOR EACH ROW EXECUTE FUNCTION assign_apub_media_order();


CREATE FUNCTION apub_queue_media_key(at_time timestamptz, slot_id bigint) RETURNS bytea
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog AS $$
  SELECT set_byte(timestamptz_send(at_time),0,get_byte(timestamptz_send(at_time),0)#128)||int8send(slot_id)
$$;
CREATE FUNCTION apub_queue_slot_id(slot bytea) RETURNS bigint
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog AS $$
  SELECT ('x'||right(encode(slot,'hex'),16))::bit(64)::bigint
$$;

CREATE FUNCTION set_apub_queue_radix(kind_id integer, owner_key text, recipient_key text,
                                     slot bytea, present boolean) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog,pg_temp AS $$
DECLARE
  depth integer;
  node bytea;
  previous bit(256);
  changed bit(256);
BEGIN
  -- The caller holds the delivery head or media shard lock.
  FOR depth IN REVERSE length(slot)-1..0 LOOP
    node := substring(slot FOR depth);
    SELECT occupied INTO previous FROM public.apub_queue_radix
    WHERE kind=kind_id AND owner_id=owner_key AND recipient_id=recipient_key AND prefix=node;
    changed := set_bit(COALESCE(previous,0::bit(256)),get_byte(slot,depth),present::integer);
    IF changed=COALESCE(previous,0::bit(256)) THEN
      EXIT;
    END IF;
    IF NOT present AND changed=0::bit(256) AND (kind_id<>1 OR depth<>0) THEN
      DELETE FROM public.apub_queue_radix
      WHERE kind=kind_id AND owner_id=owner_key AND recipient_id=recipient_key AND prefix=node;
    ELSIF previous IS NOT NULL THEN
      UPDATE public.apub_queue_radix SET occupied=changed
      WHERE kind=kind_id AND owner_id=owner_key AND recipient_id=recipient_key AND prefix=node;
    ELSE
      INSERT INTO public.apub_queue_radix VALUES(kind_id,owner_key,recipient_key,node,changed);
    END IF;
    EXIT WHEN (COALESCE(previous,0::bit(256))=0::bit(256))=(changed=0::bit(256));
  END LOOP;
END $$;
REVOKE EXECUTE ON FUNCTION set_apub_queue_radix(integer,text,text,bytea,boolean) FROM PUBLIC;

CREATE FUNCTION next_apub_queue_radix(kind_id integer, owner_key text, recipient_key text,
                                      after_slot bytea, slot_length integer) RETURNS bytea
LANGUAGE plpgsql STABLE SET search_path = pg_catalog,pg_temp AS $$
DECLARE
  depth integer;
  node bytea := ''::bytea;
  mask bit(256);
  next_bit integer;
  skipped integer;
BEGIN
  IF after_slot IS NOT NULL THEN
    node := NULL;
    FOR depth IN REVERSE slot_length-1..0 LOOP
      skipped := get_byte(after_slot,depth)+1;
      SELECT occupied INTO mask FROM public.apub_queue_radix
      WHERE kind=kind_id AND owner_id=owner_key AND recipient_id=recipient_key
        AND prefix=substring(after_slot FOR depth);
      next_bit := position(B'1' IN substring(mask FROM skipped+1));
      IF next_bit>0 THEN
        node := substring(after_slot FOR depth)||set_byte(decode('00','hex'),0,skipped+next_bit-1);
        EXIT;
      END IF;
    END LOOP;
    IF node IS NULL THEN RETURN NULL; END IF;
  END IF;
  WHILE length(node)<slot_length LOOP
    SELECT occupied INTO mask FROM public.apub_queue_radix
    WHERE kind=kind_id AND owner_id=owner_key AND recipient_id=recipient_key AND prefix=node;
    next_bit := position(B'1' IN mask);
    IF next_bit IS NULL OR next_bit=0 THEN RETURN NULL; END IF;
    node := node||set_byte(decode('00','hex'),0,next_bit-1);
  END LOOP;
  RETURN node;
END $$;

CREATE FUNCTION stage_apub_queue_radix() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog,pg_temp AS $$
DECLARE
  writer_id xid8;
  kind_id integer := TG_ARGV[0]::integer;
  source_sql text;
  old_sql text;
  new_sql text;
  input_sql text;
BEGIN
  -- Check the transition table that exists for this event. UPDATE populates
  -- both tables for the same rows, including changes to the previous head.
  IF TG_OP='DELETE' THEN
    IF NOT EXISTS (SELECT 1 FROM radix_old) THEN RETURN NULL; END IF;
  ELSE
    IF NOT EXISTS (SELECT 1 FROM radix_new) THEN RETURN NULL; END IF;
  END IF;
  writer_id := pg_current_xact_id();

  IF kind_id=0 THEN
    source_sql := 'SELECT user_id AS owner_key,actor_id AS recipient_key,sequence,
        int8send(sequence # ''-9223372036854775808''::bigint) AS slot,%s AS delta
        FROM %s WHERE delivered_at IS NULL AND NOT failed';
  ELSE
    source_sql := 'SELECT ''''::text AS owner_key,(schedule_order & 31)::text AS recipient_key,
        schedule_order AS sequence,public.apub_queue_media_key(available_at,schedule_order) AS slot,%s AS delta
        FROM %s WHERE schedule_order IS NOT NULL';
  END IF;
  IF TG_OP<>'INSERT' THEN old_sql := format(source_sql,-1,'radix_old'); END IF;
  IF TG_OP<>'DELETE' THEN new_sql := format(source_sql,1,'radix_new'); END IF;
  input_sql := concat_ws(' UNION ALL ',old_sql,new_sql);
  IF kind_id=0 THEN
    EXECUTE 'INSERT INTO public.apub_delivery_head_changes AS staged(writer,flush,user_id,actor_id,first_sequence)
      SELECT $1,false,owner_key,recipient_key,min(sequence) FROM ('||input_sql||') keys
      GROUP BY owner_key,recipient_key
      ON CONFLICT (writer,flush,user_id,actor_id) DO UPDATE SET first_sequence=EXCLUDED.first_sequence
      WHERE EXCLUDED.first_sequence<staged.first_sequence' USING writer_id;
  END IF;
  EXECUTE 'INSERT INTO public.apub_queue_radix_changes AS changes(writer,kind,owner_id,recipient_id,slot,delta)
    SELECT $1,$2,owner_key,recipient_key,slot,sum(delta)
    FROM ('||input_sql||') keys GROUP BY owner_key,recipient_key,slot HAVING sum(delta)<>0
    ON CONFLICT (writer,kind,owner_id,recipient_id,slot) DO UPDATE SET delta=changes.delta+EXCLUDED.delta'
    USING writer_id,kind_id;
  INSERT INTO public.apub_delivery_head_changes(writer,flush,user_id,actor_id,first_sequence)
  VALUES (writer_id,true,'','',0) ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
REVOKE EXECUTE ON FUNCTION stage_apub_queue_radix() FROM PUBLIC;
DROP TRIGGER apub_delivery_heads_stage ON apub_deliveries;
CREATE TRIGGER apub_queue_radix_delivery_insert
  AFTER INSERT ON apub_deliveries REFERENCING NEW TABLE AS radix_new
  FOR EACH STATEMENT EXECUTE FUNCTION stage_apub_queue_radix('0');
CREATE TRIGGER apub_queue_radix_delivery_update
  AFTER UPDATE ON apub_deliveries REFERENCING OLD TABLE AS radix_old NEW TABLE AS radix_new
  FOR EACH STATEMENT EXECUTE FUNCTION stage_apub_queue_radix('0');
CREATE TRIGGER apub_queue_radix_delivery_delete
  AFTER DELETE ON apub_deliveries REFERENCING OLD TABLE AS radix_old
  FOR EACH STATEMENT EXECUTE FUNCTION stage_apub_queue_radix('0');
CREATE TRIGGER apub_queue_radix_media_insert
  AFTER INSERT ON apub_media_blurhash_queue REFERENCING NEW TABLE AS radix_new
  FOR EACH STATEMENT EXECUTE FUNCTION stage_apub_queue_radix('1');
CREATE TRIGGER apub_queue_radix_media_update
  AFTER UPDATE ON apub_media_blurhash_queue REFERENCING OLD TABLE AS radix_old NEW TABLE AS radix_new
  FOR EACH STATEMENT EXECUTE FUNCTION stage_apub_queue_radix('1');
CREATE TRIGGER apub_queue_radix_media_delete
  AFTER DELETE ON apub_media_blurhash_queue REFERENCING OLD TABLE AS radix_old
  FOR EACH STATEMENT EXECUTE FUNCTION stage_apub_queue_radix('1');

CREATE FUNCTION truncate_apub_queue_radix() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog,pg_temp AS $$
DECLARE kind_id integer := TG_ARGV[0]::integer;
BEGIN
  DELETE FROM public.apub_queue_radix_changes WHERE writer=pg_current_xact_id() AND kind=kind_id;
  DELETE FROM public.apub_queue_radix WHERE kind=kind_id AND (kind_id<>1 OR prefix<>''::bytea);
  IF kind_id=1 THEN
    UPDATE public.apub_queue_radix SET occupied=0::bit(256) WHERE kind=1;
  ELSE
    DELETE FROM public.apub_delivery_head_changes WHERE writer=pg_current_xact_id() AND NOT flush;
  END IF;
  RETURN NULL;
END $$;
REVOKE EXECUTE ON FUNCTION truncate_apub_queue_radix() FROM PUBLIC;
CREATE TRIGGER apub_queue_radix_delivery_truncate AFTER TRUNCATE ON apub_deliveries
  FOR EACH STATEMENT EXECUTE FUNCTION truncate_apub_queue_radix('0');
CREATE TRIGGER apub_queue_radix_media_truncate AFTER TRUNCATE ON apub_media_blurhash_queue
  FOR EACH STATEMENT EXECUTE FUNCTION truncate_apub_queue_radix('1');

-- Try the earliest live slot across the fixed shards. Skip a locked or
-- concurrently rescheduled candidate by seeking strictly after its key.
CREATE FUNCTION next_apub_media_order() RETURNS bigint
LANGUAGE plpgsql SET search_path = pg_catalog,pg_temp AS $$
DECLARE
  cursor_slot bytea;
  candidate bytea;
  configured_order bigint;
  cutoff bytea := public.apub_queue_media_key(now(),9223372036854775807);
BEGIN
  LOOP
    WITH live_shards AS MATERIALIZED (
      SELECT shard FROM generate_series(0,31) shard
      CROSS JOIN LATERAL (
        SELECT occupied FROM public.apub_queue_radix
        WHERE kind=1 AND owner_id='' AND recipient_id=shard::text AND prefix=''::bytea
        LIMIT 1
      ) root
      WHERE occupied<>0::bit(256)
    )
    SELECT slot INTO candidate FROM live_shards
    CROSS JOIN LATERAL (SELECT public.next_apub_queue_radix(1,'',shard::text,cursor_slot,16) AS slot OFFSET 0) node
    WHERE slot<=cutoff ORDER BY slot LIMIT 1;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT schedule_order INTO configured_order FROM public.apub_media_blurhash_queue
    WHERE schedule_order=public.apub_queue_slot_id(candidate)
      AND public.apub_queue_media_key(available_at,schedule_order)=candidate
    FOR UPDATE SKIP LOCKED;
    IF FOUND THEN RETURN configured_order; END IF;
    cursor_slot := candidate;
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION flush_apub_delivery_heads() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  recipient record;
  radix_change record;
  media_shard text;
  present boolean;
BEGIN
  -- Lock in the same order for every writer. PostgreSQL locks each
  -- conflicting row before checking the filter, without rewriting it.
  INSERT INTO public.apub_delivery_heads AS current_head(user_id,actor_id)
  SELECT user_id,actor_id FROM public.apub_delivery_head_changes
  WHERE writer=NEW.writer AND NOT flush ORDER BY user_id,actor_id
  ON CONFLICT (user_id,actor_id) DO UPDATE SET sequence=current_head.sequence WHERE false;

  -- Media changes share this deferred event. Lock their roots after
  -- delivery heads and before touching any sparse paths.
  FOR media_shard IN
    SELECT DISTINCT recipient_id FROM public.apub_queue_radix_changes
    WHERE writer=NEW.writer AND kind=1 AND delta<>0
    ORDER BY recipient_id
  LOOP
    PERFORM 1 FROM public.apub_queue_radix
    WHERE kind=1 AND owner_id='' AND recipient_id=media_shard AND prefix=''::bytea
    FOR UPDATE;
  END LOOP;
  FOR radix_change IN
    SELECT kind,owner_id,recipient_id,slot,delta,backfill FROM public.apub_queue_radix_changes
    WHERE writer=NEW.writer AND delta<>0 ORDER BY kind,owner_id,recipient_id,slot
  LOOP
    present := radix_change.delta>0;
    IF radix_change.backfill THEN
      -- A legacy writer may have completed the candidate after the page was read.
      SELECT EXISTS (
        SELECT 1 FROM public.apub_deliveries
        WHERE sequence=(public.apub_queue_slot_id(radix_change.slot) # '-9223372036854775808'::bigint)
          AND user_id=radix_change.owner_id AND actor_id=radix_change.recipient_id
          AND delivered_at IS NULL AND NOT failed
      ) INTO present;
    END IF;
    PERFORM public.set_apub_queue_radix(radix_change.kind,radix_change.owner_id,
      radix_change.recipient_id,radix_change.slot,present);
  END LOOP;
  DELETE FROM public.apub_queue_radix_changes WHERE writer=NEW.writer;

  FOR recipient IN
    SELECT changed.user_id,changed.actor_id
    FROM public.apub_delivery_head_changes changed
    CROSS JOIN LATERAL (
      SELECT sequence FROM public.apub_delivery_heads
      WHERE user_id=changed.user_id AND actor_id=changed.actor_id LIMIT 1
    ) head
    WHERE changed.writer=NEW.writer AND NOT changed.flush
      AND (head.sequence IS NULL OR head.sequence>=changed.first_sequence)
  LOOP
    PERFORM public.refresh_apub_delivery_head(recipient.user_id,recipient.actor_id);
  END LOOP;
  DELETE FROM public.apub_delivery_head_changes WHERE writer=NEW.writer;
  RETURN NULL;
END $$;
INSERT INTO apub_queue_radix
SELECT 1,'',shard::text,''::bytea,0::bit(256) FROM generate_series(0,31) shard;
CREATE UNIQUE INDEX apub_media_blurhash_schedule_order ON apub_media_blurhash_queue(schedule_order)
  WHERE schedule_order IS NOT NULL;
CREATE OR REPLACE FUNCTION refresh_apub_delivery_head(owner_id text, recipient_id text) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE head record;
BEGIN
  -- The flush holds the recipient row lock before taking this snapshot.
  SELECT d.id, d.sequence, GREATEST(d.next_attempt_at, d.lease_until) AS ready_at
  INTO head
  FROM public.apub_deliveries d
  WHERE d.sequence=(
    public.apub_queue_slot_id(public.next_apub_queue_radix(0,owner_id,recipient_id,NULL,8))
      # '-9223372036854775808'::bigint);

  IF FOUND THEN
    UPDATE public.apub_delivery_heads
    SET delivery_id=head.id, sequence=head.sequence, ready_at=head.ready_at
    WHERE user_id=owner_id AND actor_id=recipient_id
      AND (delivery_id,sequence,ready_at) IS DISTINCT FROM (head.id,head.sequence,head.ready_at);
  ELSE
    DELETE FROM public.apub_delivery_heads WHERE user_id=owner_id AND actor_id=recipient_id;
  END IF;
END $$;

-- Exact scheduled counts using four-way prefixes of PostgreSQL timestamps.
CREATE FUNCTION public.integration_queue_tick(at_time timestamptz) RETURNS bigint
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog AS $$
  SELECT CASE
    WHEN at_time = 'infinity' THEN NULL
    WHEN at_time = '-infinity' THEN 0
    ELSE ((extract(epoch FROM at_time) * 1000000 - 946684800000000)::bigint
          # '-9223372036854775808'::bigint)
  END
$$;

CREATE TABLE public.integration_queue_changes (
  writer xid8 NOT NULL,
  sequence bigint GENERATED BY DEFAULT AS IDENTITY (CACHE 64),
  target regclass,
  tick bigint,
  shard integer,
  delta bigint,
  PRIMARY KEY (writer, sequence)
);
REVOKE ALL ON TABLE public.integration_queue_changes FROM PUBLIC;
REVOKE ALL ON SEQUENCE public.integration_queue_changes_sequence_seq FROM PUBLIC;

CREATE FUNCTION public.integration_queue_apply(target_table regclass, input_rows text, writer_id xid8)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  EXECUTE format($query$
    WITH changes AS MATERIALIZED (
      SELECT tick, shard, sum(delta) AS delta FROM (%s) AS input
      WHERE tick IS NOT NULL GROUP BY tick, shard HAVING sum(delta) <> 0
    )
    INSERT INTO %s AS counts (stride, prefix, shard, n0, n1, n2, n3)
    SELECT depth, prefix, shard, n0, n1, n2, n3
    FROM (
      SELECT depth, CASE WHEN depth = 62 THEN 0 ELSE tick >> (depth + 2) END AS prefix, shard,
        coalesce(sum(delta) FILTER (WHERE (tick >> depth & 3) = 0),0) AS n0,
        coalesce(sum(delta) FILTER (WHERE (tick >> depth & 3) = 1),0) AS n1,
        coalesce(sum(delta) FILTER (WHERE (tick >> depth & 3) = 2),0) AS n2,
        coalesce(sum(delta) FILTER (WHERE (tick >> depth & 3) = 3),0) AS n3
      FROM changes CROSS JOIN generate_series(0, 62, 2) AS depth
      GROUP BY depth, prefix, shard
    ) AS delta
    WHERE n0 <> 0 OR n1 <> 0 OR n2 <> 0 OR n3 <> 0
    ORDER BY depth, prefix, shard
    ON CONFLICT (stride, prefix, shard) DO UPDATE
      SET n0 = counts.n0 + excluded.n0,
          n1 = counts.n1 + excluded.n1,
          n2 = counts.n2 + excluded.n2,
          n3 = counts.n3 + excluded.n3
  $query$, input_rows, target_table) USING writer_id;
END
$$;
REVOKE ALL ON FUNCTION public.integration_queue_apply(regclass,text,xid8) FROM PUBLIC;

-- Stage only transaction-private deltas during application statements.
CREATE FUNCTION public.integration_queue_adjust() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  old_rows text;
  new_rows text;
  input_rows text;
  staged bigint;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    old_rows := format(
      'SELECT public.integration_queue_tick(%I) AS tick, %s AS shard, -1 AS delta
       FROM queue_old WHERE queue_status_tracked AND (%s)',
      TG_ARGV[1], TG_ARGV[2], TG_ARGV[3]
    );
  END IF;
  IF TG_OP <> 'DELETE' THEN
    new_rows := format(
      'SELECT public.integration_queue_tick(%I) AS tick, %s AS shard, 1 AS delta
       FROM queue_new WHERE (%s)',
      TG_ARGV[1], TG_ARGV[2], TG_ARGV[3]
    );
  END IF;
  input_rows := concat_ws(' UNION ALL ', old_rows, new_rows);
  -- Assign an XID only when a nonzero grouped delta reaches the INSERT.
  EXECUTE format(
    'INSERT INTO public.integration_queue_changes(writer,target,tick,shard,delta)
     SELECT pg_current_xact_id(),$1,tick,shard,sum(delta) FROM (%s) AS input
     WHERE tick IS NOT NULL GROUP BY tick,shard HAVING sum(delta)<>0',
    input_rows
  ) USING TG_ARGV[0]::regclass;
  GET DIAGNOSTICS staged = ROW_COUNT;
  IF staged > 0 THEN
    INSERT INTO public.integration_queue_changes(writer,sequence)
    VALUES (pg_current_xact_id(),0) ON CONFLICT DO NOTHING;
  END IF;
  RETURN NULL;
END
$$;

-- Scope journal reads to this writer even when statistics describe an empty journal.
CREATE FUNCTION public.integration_queue_flush() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET enable_seqscan = off AS $$
DECLARE queued record;
BEGIN
  IF NEW.sequence = 0 THEN
    -- A second deferred event runs after events already queued by the writer,
    -- including the recipient-head projection. It never locks source rows.
    INSERT INTO public.integration_queue_changes(writer,sequence) VALUES (NEW.writer,-1);
    RETURN NULL;
  END IF;
  FOR queued IN
    SELECT target, bool_or(tick IS NULL) AS reset
    FROM public.integration_queue_changes WHERE writer=NEW.writer AND target IS NOT NULL
    GROUP BY target ORDER BY target
  LOOP
    IF queued.reset THEN
      -- Preserve old rows for readers that already hold a snapshot.
      PERFORM set_config('enable_seqscan','on',true);
      EXECUTE format('DELETE FROM %s',queued.target);
      PERFORM set_config('enable_seqscan','off',true);
    END IF;
    PERFORM public.integration_queue_apply(queued.target,format(
      'SELECT tick,shard,delta FROM public.integration_queue_changes
       WHERE writer=$1 AND target=%L::regclass AND tick IS NOT NULL',queued.target
    ),NEW.writer);
  END LOOP;
  DELETE FROM public.integration_queue_changes WHERE writer=NEW.writer;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION public.integration_queue_flush() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER flush_integration_queue_changes
AFTER INSERT ON public.integration_queue_changes DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (NEW.sequence <= 0) EXECUTE FUNCTION public.integration_queue_flush();

CREATE FUNCTION public.integration_queue_prepare_row() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  NEW.queue_status_tracked := true;
  RETURN NEW;
END
$$;

-- Clearing a queue only replaces this writer's pending changes for that queue.
CREATE FUNCTION public.integration_queue_clear() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET enable_seqscan = off AS $$
DECLARE
  writer_id xid8 := pg_current_xact_id();
  target_table regclass := TG_ARGV[0]::regclass;
BEGIN
  DELETE FROM public.integration_queue_changes WHERE writer=writer_id AND target=target_table;
  INSERT INTO public.integration_queue_changes(writer,target) VALUES (writer_id,target_table);
  INSERT INTO public.integration_queue_changes(writer,sequence) VALUES (writer_id,0) ON CONFLICT DO NOTHING;
  RETURN NULL;
END
$$;

-- Each prefix matches at most eight rows, one per shard. Read child
-- intervals strictly before the cutoff except at the inclusive leaf.
CREATE FUNCTION public.integration_queue_due(target regclass, cutoff timestamptz) RETURNS bigint
LANGUAGE plpgsql STABLE SET search_path = pg_catalog SET enable_seqscan = off AS $$
DECLARE
  total bigint;
BEGIN
  EXECUTE format($query$
    SELECT least(101, coalesce(sum(
      CASE WHEN cutoff.child >= 0 THEN counts.n0 ELSE 0 END +
      CASE WHEN cutoff.child >= 1 THEN counts.n1 ELSE 0 END +
      CASE WHEN cutoff.child >= 2 THEN counts.n2 ELSE 0 END +
      CASE WHEN cutoff.child >= 3 THEN counts.n3 ELSE 0 END
    ),0))
    FROM generate_series(0, 62, 2) AS depth
    CROSS JOIN LATERAL (
      SELECT CASE WHEN depth = 62 THEN 0 ELSE $1 >> (depth + 2) END AS prefix,
             ($1 >> depth & 3) - CASE WHEN depth = 0 THEN 0 ELSE 1 END AS child
    ) AS cutoff
    CROSS JOIN LATERAL (
      SELECT n0, n1, n2, n3 FROM %s
      WHERE stride = depth AND prefix = cutoff.prefix AND cutoff.child >= 0
      OFFSET 0
    ) AS counts
  $query$, target) INTO total USING public.integration_queue_tick(cutoff);
  RETURN total;
END
$$;

REVOKE ALL ON FUNCTION public.integration_queue_adjust() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.integration_queue_clear() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.integration_queue_due(regclass,timestamptz) FROM PUBLIC;


CREATE TABLE public.apub_delivery_due_counts (
  stride integer NOT NULL,
  prefix bigint NOT NULL,
  shard integer NOT NULL,
  n0 bigint NOT NULL,
  n1 bigint NOT NULL,
  n2 bigint NOT NULL,
  n3 bigint NOT NULL,
  PRIMARY KEY (stride, prefix, shard)
) WITH (fillfactor = 70);

ALTER TABLE public.apub_deliveries ADD COLUMN queue_status_tracked boolean NOT NULL DEFAULT false;

CREATE TRIGGER track_apub_delivery_due_counts BEFORE INSERT OR UPDATE ON public.apub_deliveries
  FOR EACH ROW EXECUTE FUNCTION public.integration_queue_prepare_row();
CREATE TRIGGER insert_apub_delivery_due_counts AFTER INSERT ON public.apub_deliveries
  REFERENCING NEW TABLE AS queue_new
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_queue_adjust('public.apub_delivery_due_counts', 'next_attempt_at', 'hashtextextended(id,0) & 7', 'delivered_at IS NULL AND NOT failed');
CREATE TRIGGER update_apub_delivery_due_counts AFTER UPDATE ON public.apub_deliveries
  REFERENCING OLD TABLE AS queue_old NEW TABLE AS queue_new
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_queue_adjust('public.apub_delivery_due_counts', 'next_attempt_at', 'hashtextextended(id,0) & 7', 'delivered_at IS NULL AND NOT failed');
CREATE TRIGGER delete_apub_delivery_due_counts AFTER DELETE ON public.apub_deliveries
  REFERENCING OLD TABLE AS queue_old
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_queue_adjust('public.apub_delivery_due_counts', 'next_attempt_at', 'hashtextextended(id,0) & 7', 'delivered_at IS NULL AND NOT failed');
CREATE TRIGGER clear_apub_delivery_due_counts AFTER TRUNCATE ON public.apub_deliveries
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_queue_clear('public.apub_delivery_due_counts');


CREATE TABLE public.apub_media_due_counts (
  stride integer NOT NULL,
  prefix bigint NOT NULL,
  shard integer NOT NULL,
  n0 bigint NOT NULL,
  n1 bigint NOT NULL,
  n2 bigint NOT NULL,
  n3 bigint NOT NULL,
  PRIMARY KEY (stride, prefix, shard)
) WITH (fillfactor = 70);

ALTER TABLE public.apub_media_blurhash_queue ADD COLUMN queue_status_tracked boolean NOT NULL DEFAULT false;

CREATE TRIGGER track_apub_media_due_counts BEFORE INSERT OR UPDATE ON public.apub_media_blurhash_queue
  FOR EACH ROW EXECUTE FUNCTION public.integration_queue_prepare_row();
CREATE TRIGGER insert_apub_media_due_counts AFTER INSERT ON public.apub_media_blurhash_queue
  REFERENCING NEW TABLE AS queue_new
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_queue_adjust('public.apub_media_due_counts', 'available_at', 'hashtextextended(post_id,0) & 7', 'true');
CREATE TRIGGER update_apub_media_due_counts AFTER UPDATE ON public.apub_media_blurhash_queue
  REFERENCING OLD TABLE AS queue_old NEW TABLE AS queue_new
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_queue_adjust('public.apub_media_due_counts', 'available_at', 'hashtextextended(post_id,0) & 7', 'true');
CREATE TRIGGER delete_apub_media_due_counts AFTER DELETE ON public.apub_media_blurhash_queue
  REFERENCING OLD TABLE AS queue_old
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_queue_adjust('public.apub_media_due_counts', 'available_at', 'hashtextextended(post_id,0) & 7', 'true');
CREATE TRIGGER clear_apub_media_due_counts AFTER TRUNCATE ON public.apub_media_blurhash_queue
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_queue_clear('public.apub_media_due_counts');


CREATE TABLE public.slack_zip_due_counts (
  stride integer NOT NULL,
  prefix bigint NOT NULL,
  shard integer NOT NULL,
  n0 bigint NOT NULL,
  n1 bigint NOT NULL,
  n2 bigint NOT NULL,
  n3 bigint NOT NULL,
  PRIMARY KEY (stride, prefix, shard)
) WITH (fillfactor = 70);

ALTER TABLE public.slack_import_jobs ADD COLUMN queue_status_tracked boolean NOT NULL DEFAULT false;

CREATE TRIGGER track_slack_zip_due_counts BEFORE INSERT OR UPDATE ON public.slack_import_jobs
  FOR EACH ROW EXECUTE FUNCTION public.integration_queue_prepare_row();
CREATE TRIGGER insert_slack_zip_due_counts AFTER INSERT ON public.slack_import_jobs
  REFERENCING NEW TABLE AS queue_new
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_queue_adjust('public.slack_zip_due_counts', 'available_at', 'hashtextextended(id,0) & 7', 'status IN (''analyzing'',''importing'',''fetching_files'')');
CREATE TRIGGER update_slack_zip_due_counts AFTER UPDATE ON public.slack_import_jobs
  REFERENCING OLD TABLE AS queue_old NEW TABLE AS queue_new
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_queue_adjust('public.slack_zip_due_counts', 'available_at', 'hashtextextended(id,0) & 7', 'status IN (''analyzing'',''importing'',''fetching_files'')');
CREATE TRIGGER delete_slack_zip_due_counts AFTER DELETE ON public.slack_import_jobs
  REFERENCING OLD TABLE AS queue_old
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_queue_adjust('public.slack_zip_due_counts', 'available_at', 'hashtextextended(id,0) & 7', 'status IN (''analyzing'',''importing'',''fetching_files'')');
CREATE TRIGGER clear_slack_zip_due_counts AFTER TRUNCATE ON public.slack_import_jobs
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_queue_clear('public.slack_zip_due_counts');


CREATE TABLE public.slack_sync_due_counts (
  stride integer NOT NULL,
  prefix bigint NOT NULL,
  shard integer NOT NULL,
  n0 bigint NOT NULL,
  n1 bigint NOT NULL,
  n2 bigint NOT NULL,
  n3 bigint NOT NULL,
  PRIMARY KEY (stride, prefix, shard)
) WITH (fillfactor = 70);

ALTER TABLE public.slack_channel_syncs ADD COLUMN queue_status_tracked boolean NOT NULL DEFAULT false;

CREATE TRIGGER track_slack_sync_due_counts BEFORE INSERT OR UPDATE ON public.slack_channel_syncs
  FOR EACH ROW EXECUTE FUNCTION public.integration_queue_prepare_row();
CREATE TRIGGER insert_slack_sync_due_counts AFTER INSERT ON public.slack_channel_syncs
  REFERENCING NEW TABLE AS queue_new
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_queue_adjust('public.slack_sync_due_counts', 'available_at', 'hashtextextended(concat_ws('':'',team_id,slack_channel_id),0) & 7', 'true');
CREATE TRIGGER update_slack_sync_due_counts AFTER UPDATE ON public.slack_channel_syncs
  REFERENCING OLD TABLE AS queue_old NEW TABLE AS queue_new
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_queue_adjust('public.slack_sync_due_counts', 'available_at', 'hashtextextended(concat_ws('':'',team_id,slack_channel_id),0) & 7', 'true');
CREATE TRIGGER delete_slack_sync_due_counts AFTER DELETE ON public.slack_channel_syncs
  REFERENCING OLD TABLE AS queue_old
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_queue_adjust('public.slack_sync_due_counts', 'available_at', 'hashtextextended(concat_ws('':'',team_id,slack_channel_id),0) & 7', 'true');
CREATE TRIGGER clear_slack_sync_due_counts AFTER TRUNCATE ON public.slack_channel_syncs
  FOR EACH STATEMENT EXECUTE FUNCTION public.integration_queue_clear('public.slack_sync_due_counts');


CREATE FUNCTION public.activitypub_queue_due() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT least(101, public.integration_queue_due('public.apub_delivery_due_counts', now())
    + public.integration_queue_due('public.apub_media_due_counts', now()))::text
$$;
REVOKE ALL ON FUNCTION public.activitypub_queue_due() FROM PUBLIC;
DO $$
BEGIN
  IF pg_catalog.to_regrole('zoo_public_api') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.activitypub_queue_due() TO zoo_public_api;
  END IF;
END
$$;


CREATE FUNCTION public.slack_queue_due() RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT least(101, public.integration_queue_due('public.slack_zip_due_counts', now())
    + public.integration_queue_due('public.slack_sync_due_counts', now()))::text
$$;
REVOKE ALL ON FUNCTION public.slack_queue_due() FROM PUBLIC;
DO $$
BEGIN
  IF pg_catalog.to_regrole('zoo_public_api') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.slack_queue_due() TO zoo_public_api;
  END IF;
END
$$;

-- Owner-only maintenance. Serialize one source at a time against writers so
-- the comparison and optional replacement describe the same committed state.
CREATE FUNCTION public.integration_queue_reconcile(source_table regclass, repair boolean DEFAULT false)
RETURNS TABLE (different_buckets bigint, untracked_rows bigint)
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  target_table regclass;
  time_column text;
  shard_sql text;
  eligibility text;
  writer_id xid8;
BEGIN
  CASE source_table
    WHEN 'public.apub_deliveries'::regclass THEN
      target_table := 'public.apub_delivery_due_counts';
      time_column := 'next_attempt_at';
      shard_sql := 'hashtextextended(id,0) & 7';
      eligibility := 'delivered_at IS NULL AND NOT failed';
    WHEN 'public.apub_media_blurhash_queue'::regclass THEN
      target_table := 'public.apub_media_due_counts';
      time_column := 'available_at';
      shard_sql := 'hashtextextended(post_id,0) & 7';
      eligibility := 'true';
    WHEN 'public.slack_import_jobs'::regclass THEN
      target_table := 'public.slack_zip_due_counts';
      time_column := 'available_at';
      shard_sql := 'hashtextextended(id,0) & 7';
      eligibility := 'status IN (''analyzing'',''importing'',''fetching_files'')';
    WHEN 'public.slack_channel_syncs'::regclass THEN
      target_table := 'public.slack_sync_due_counts';
      time_column := 'available_at';
      shard_sql := 'hashtextextended(concat_ws('':'',team_id,slack_channel_id),0) & 7';
      eligibility := 'true';
    ELSE
      RAISE EXCEPTION 'Unknown integration queue';
  END CASE;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Use a fresh READ COMMITTED transaction for queue maintenance';
  END IF;
  writer_id := pg_current_xact_id();
  IF EXISTS (SELECT 1 FROM public.integration_queue_changes WHERE writer=writer_id) THEN
    RAISE EXCEPTION 'Use a fresh transaction without queue writes for queue maintenance';
  END IF;
  EXECUTE format('LOCK TABLE %s IN SHARE ROW EXCLUSIVE MODE',source_table);
  EXECUTE format('CREATE TEMP TABLE integration_queue_expected (LIKE %s INCLUDING INDEXES) ON COMMIT DROP',target_table);
  PERFORM public.integration_queue_apply('pg_temp.integration_queue_expected',format(
    'SELECT public.integration_queue_tick(%I) AS tick, %s AS shard, 1 AS delta FROM %s WHERE %s',
    time_column,shard_sql,source_table,eligibility
  ),writer_id);
  EXECUTE format($query$
    SELECT count(*) FROM pg_temp.integration_queue_expected e
    FULL JOIN %s a USING (stride,prefix,shard)
    WHERE (coalesce(e.n0,0),coalesce(e.n1,0),coalesce(e.n2,0),coalesce(e.n3,0))
       IS DISTINCT FROM
          (coalesce(a.n0,0),coalesce(a.n1,0),coalesce(a.n2,0),coalesce(a.n3,0))
  $query$,target_table) INTO different_buckets;
  EXECUTE format('SELECT count(*) FROM %s WHERE (%s) AND NOT queue_status_tracked',
    source_table,eligibility) INTO untracked_rows;
  IF repair AND (different_buckets <> 0 OR untracked_rows <> 0) THEN
    IF untracked_rows <> 0 THEN
      EXECUTE format('UPDATE %s SET queue_status_tracked=true WHERE (%s) AND NOT queue_status_tracked',
        source_table,eligibility);
      -- The rebuilt count includes these rows already. Keep the sentinel so
      -- its deferred event still cleans up its own transaction.
      DELETE FROM public.integration_queue_changes WHERE writer=writer_id AND target=target_table;
    END IF;
    EXECUTE format('DELETE FROM %s',target_table);
    EXECUTE format('INSERT INTO %s SELECT * FROM pg_temp.integration_queue_expected',target_table);
  END IF;
  DROP TABLE pg_temp.integration_queue_expected;
  RETURN NEXT;
END
$$;
REVOKE ALL ON FUNCTION public.integration_queue_reconcile(regclass,boolean) FROM PUBLIC;

-- Ignore accounts and event settings that have no deadline during expiry.
-- The key column lets the expiry go on from a (deadline, key) cursor without sorting ties.
CREATE INDEX users_status_expiry_cursor ON users (status_expires_at, id)
  WHERE status_expires_at IS NOT NULL;
CREATE INDEX user_event_settings_active_expiry_cursor ON user_event_settings (active_until, user_id)
  WHERE presence = 'active' AND active_until IS NOT NULL;
CREATE INDEX user_event_settings_dnd_expiry_cursor ON user_event_settings (dnd_until, user_id)
  WHERE dnd_until IS NOT NULL;

-- Managed emoji URLs contain a UUID and are shorter than this index prefix.
CREATE INDEX workspace_emojis_image_by_url ON workspace_emojis
  (left(url, 64), (width IS NULL), name);
