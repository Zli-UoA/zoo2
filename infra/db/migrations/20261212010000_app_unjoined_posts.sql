-- 参加していないチャンネルへの投稿（scope messages:write.unjoined）。docs/apps.md の「参加していないチャンネルへの投稿」。
-- 旧 backend が動いたままでも壊れないよう、追加だけにする（列は既定値付き、表と関数は新規）。旧 backend は
-- 新しい表・列を読まず、承認・無効化の UPDATE はトリガーが拾う。
-- app_installations・app_audit_log は承認・監査で書かれるので、ロック待ちが長引かないよう lock_timeout を付ける。
SET lock_timeout = '10s';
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
