-- リマインダー（/remind）。zoobot 自身の DB に置き、Zoo の user_reminders は使わない（apps/zoobot/docs/reminders.md）。
--
-- 発火は 2 段に分ける。
-- 1. 期限の確定: 期限の来た reminders の行を FOR UPDATE SKIP LOCKED で取り、次回（next_fire_at）を進めるのと、
--    reminder_fires の INSERT を 1 つのトランザクションで行う。
-- 2. 投稿: reminder_fires の pending を SKIP LOCKED で取り（リースを付けて確定し）、投稿が成功したら posted にする。
--    メッセージの ID（message_id）と本文（rendered_content）は確定時に決めて保存するので、再試行で 409 にならない。
--
-- マイグレーションは「追加だけ」にする（旧版の zoobot が新しいスキーマでも動くように。README のロールバック）。
-- 探索上限と実行計画は apps/zoobot/docs/reminders.md の「SQL の探索上限」。

-- 利用者ごとの設定と、Bot との DM のチャンネル（open_dm の結果を覚え、発火のたびに開き直さない）。
CREATE TABLE zoobot_users (
    user_id text PRIMARY KEY,
    dm_channel_id text,
    -- /remind tz で利用者が決めたタイムゾーン（IANA 名）。client_timezone より優先する。
    time_zone text CHECK (char_length(time_zone) <= 64),
    -- 最後に受け取ったクライアントのタイムゾーン（client_timezone）。送らないクライアントからの実行で使う。
    client_time_zone text CHECK (char_length(client_time_zone) <= 64),
    -- 最後に発行したリマインダーの番号。削除した番号を別のリマインダーに使い回さない（前の確認に残る
    -- `/remind delete 2` が新しいものを消さないように）。作成と同じトランザクションで進める。
    last_reminder_number integer NOT NULL DEFAULT 0,
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE reminders (
    id uuid PRIMARY KEY,
    creator_id text NOT NULL,
    -- 作成者ごとの通し番号（/remind done 3 などで指す）。
    number integer NOT NULL CHECK (number > 0),
    -- self: 作成者の Bot DM、user: 同じチャンネルのメンバーの Bot DM、channel: コマンドを実行したチャンネル。
    target_kind text NOT NULL CHECK (target_kind IN ('self', 'user', 'channel')),
    target_user_id text,
    target_channel_id text,
    -- user 宛ての通知に出す作成者の名前（作成時の user_name）。
    creator_name text,
    content text NOT NULL CHECK (char_length(content) BETWEEN 1 AND 4000),
    -- 作成のもとになったイベント。配信の再送で二重に作らない。
    source_event_id text UNIQUE,
    -- メッセージショートカットから作ったときの、元のメッセージ（本文は持たない）。
    source_channel_id text,
    source_message_id text,
    -- 繰り返しの規則（NULL は 1 回だけ）。形は src/reminders/model.rs の StoredRule（周期の起点 anchor を含む）。
    rule jsonb,
    time_zone text NOT NULL,
    -- 次の規則どおりの回（1 回だけのリマインダーが発火した後は NULL）。
    next_fire_at timestamptz,
    -- スヌーズした 1 回（規則の回とは別）。
    snoozed_until timestamptz,
    -- 次に発火する時刻。期限の走査はこの列の索引で行う。
    due_at timestamptz GENERATED ALWAYS AS (LEAST(next_fire_at, snoozed_until)) STORED,
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'done')),
    last_fired_at timestamptz,
    fire_count integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    -- 完了にした時刻（保持期間の起点）。
    completed_at timestamptz,
    CONSTRAINT reminders_number_key UNIQUE (creator_id, number),
    CONSTRAINT reminders_target_check CHECK (
        (target_kind = 'channel' AND target_channel_id IS NOT NULL)
        OR (target_kind <> 'channel' AND target_user_id IS NOT NULL)
    ),
    CONSTRAINT reminders_due_check CHECK (status <> 'active' OR due_at IS NOT NULL),
    CONSTRAINT reminders_done_check CHECK (status <> 'done' OR completed_at IS NOT NULL)
);
-- 期限の走査（status='active' AND due_at<=now() ORDER BY due_at LIMIT n）と、次の期限（min(due_at)）。
CREATE INDEX reminders_due ON reminders (due_at) WHERE status = 'active';
-- 一覧と有効な件数の上限（作成者ごと）。
CREATE INDEX reminders_active_by_creator ON reminders (creator_id, number) WHERE status = 'active';
-- 退会の掃除（その人宛てのものを target_user_id で引く）と、ブロックしたときの未投稿の発火の取り消し
-- （完了済みも含めて creator_id まで引く）。
CREATE INDEX reminders_target_user ON reminders (target_user_id, creator_id) WHERE target_user_id IS NOT NULL;
-- メンバー宛ての上限（受け取る側の有効な件数）と、ブロックしたときの完了（creator_id まで引く）。
-- 条件と同じ部分索引にして、プランナーが期限の索引（reminders_due）を全件たどる計画を選ばないようにする。
CREATE INDEX reminders_received ON reminders (target_user_id, creator_id)
    WHERE status = 'active' AND target_kind = 'user';
-- メンバー宛ての上限（送る側の有効な件数）。
CREATE INDEX reminders_sent ON reminders (creator_id) WHERE status = 'active' AND target_kind = 'user';
-- 作成者×チャンネルの投稿許可が、まだ使われているか（完了済みの行も含む。取り消しの判定）。
CREATE INDEX reminders_channel_grant ON reminders (creator_id, target_channel_id)
    WHERE target_kind = 'channel';
-- 保持期間を過ぎた完了済みの削除。
CREATE INDEX reminders_completed ON reminders (completed_at) WHERE status = 'done';

CREATE TABLE reminder_fires (
    reminder_id uuid NOT NULL REFERENCES reminders (id) ON DELETE CASCADE,
    -- 発火の予定時刻（遅れて確定しても、予定の時刻）。
    fire_at timestamptz NOT NULL,
    -- 投稿の冪等キー（reminder_id と fire_at から決める UUID v5）。
    message_id uuid NOT NULL UNIQUE,
    -- 投稿先。DM は最初の試行で決めて保存し、再試行でも同じチャンネルに送る。
    channel_id text,
    rendered_content text NOT NULL,
    -- 本文を投稿できた時刻（ボタンを付ける前）。あれば、再試行では本文を投稿し直さず、message_id の投稿に
    -- ボタンを付けることだけをやり直す（届いた本文の投稿し直しの失敗で、発火をあきらめない）。
    body_posted_at timestamptz,
    attempts integer NOT NULL DEFAULT 0,
    -- 取り出した（リースを取った）回数。結果を記録した試行は attempts に数えるので、取り出す時に leases が
    -- attempts を上回っていれば、前の試行の結果を記録できなかった（DB の失敗・停止）。その試行で本文が届いた
    -- 可能性を消せないので、あきらめたときの通知を「届いたか確かめられませんでした」にする。
    leases integer NOT NULL DEFAULT 0,
    -- 前の試行で本文の POST を送った後に答えを読めなかった（応答の途切れ・時間切れなど。Zoo が保存した可能性が
    -- ある）。再試行の予約と同じ更新で立て、後の試行の答えで、届かなかったと言い切らない。
    maybe_posted boolean NOT NULL DEFAULT false,
    -- cancelled: 投稿前に取り消した（受け取る人が作成者をブロックした、利用者が完了にした）。
    state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'posted', 'failed', 'cancelled')),
    -- 次に試す時刻。取り出した行には、投稿の間のリース（数分後）を入れる。
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    -- 失敗の分類（HTTP の状態と Zoo のエラーコード）。本文や秘密の値は入れない。
    last_error text CHECK (char_length(last_error) <= 200),
    created_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    PRIMARY KEY (reminder_id, fire_at),
    CONSTRAINT reminder_fires_finished_check CHECK ((state = 'pending') = (finished_at IS NULL))
);
-- 投稿の取り出し（state='pending' AND next_attempt_at<=now() ORDER BY next_attempt_at LIMIT n）と、次の時刻。
CREATE INDEX reminder_fires_pending ON reminder_fires (next_attempt_at) WHERE state = 'pending';
-- 保持期間を過ぎた記録の削除。
CREATE INDEX reminder_fires_finished ON reminder_fires (finished_at) WHERE state <> 'pending';

-- 作成者への、まだ送れていない失敗の通知（発火を failed にしたときに、同じトランザクションで足す）。
-- 送れたら・あきらめたら（4xx、試行の上限）行を消す。一時的な失敗・送る前の停止からは、発火のループが
-- 再試行する（元の発火は投稿し直さない）。ID は通知の ID の元（発火のメッセージ ID から決める UUID v5）で、
-- 送るときは送るチャンネルと合わせて決めるので、送った後に消す前に止まっても Zoo が二重を見分ける。
-- 本文は番号と理由だけで、リマインダーの本文は入れない。リマインダーを消すと一緒に消える。
CREATE TABLE reminder_notices (
    id uuid PRIMARY KEY,
    reminder_id uuid NOT NULL REFERENCES reminders (id) ON DELETE CASCADE,
    creator_id text NOT NULL,
    content text NOT NULL CHECK (char_length(content) <= 1000),
    attempts integer NOT NULL DEFAULT 0,
    -- 次に試す時刻。取り出した行には、送る間のリース（数分後）を入れる。
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now()
);
-- 取り出し（next_attempt_at<=now() ORDER BY next_attempt_at LIMIT n）と次の時刻。外部キーの CASCADE 用。
CREATE INDEX reminder_notices_due ON reminder_notices (next_attempt_at);
CREATE INDEX reminder_notices_reminder ON reminder_notices (reminder_id);

-- channel 宛ての投稿許可（POST /api/apps/v1/post-grants）。作成者×チャンネルで 1 つにし、作成のたびに
-- そのイベントから取り直した許可に差し替える（取り消し・期限切れの許可を使い続けない。古い許可は取り消す）。
-- 行が無いチャンネル宛て（zoobot が参加している非公開チャンネル）は、許可なしで投稿する。
CREATE TABLE reminder_grants (
    creator_id text NOT NULL,
    channel_id text NOT NULL,
    grant_id text NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (creator_id, channel_id)
);

-- 作成の記録（作成の頻度の上限と、作成イベントの再送の判定）。リマインダーを削除しても数が戻らず、
-- 同じイベントの再送で作り直さないよう、行とは別に持つ。31 日（Zoo が未 ACK の配信を残す 30 日と、手動の
-- 再送の有効期間 1 日）を過ぎた行は保守で消す。
CREATE TABLE reminder_creations (
    reminder_id uuid PRIMARY KEY,
    creator_id text NOT NULL,
    -- 作成したイベントと、発行した番号（削除した後の再送にも同じ番号で答える）。
    source_event_id text,
    number integer NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
-- 作成イベントの再送の判定（1 行）。
CREATE UNIQUE INDEX reminder_creations_event ON reminder_creations (source_event_id) WHERE source_event_id IS NOT NULL;
-- 作成者ごとの直近 1 分・1 日の件数。
CREATE INDEX reminder_creations_by_creator ON reminder_creations (creator_id, created_at);
-- 31 日を過ぎた行の削除。
CREATE INDEX reminder_creations_created ON reminder_creations (created_at);

-- 処理済みの操作のイベント（作成・完了・スヌーズ・削除・ブロック・タイムゾーン）。状態の更新と同じトランザクションで
-- 記録し、再送では状態を変えずに、記録した返事を送り直す（後の操作を古い操作の再送で上書きしない）。
-- 作成の記録と同じく 31 日を過ぎた行は保守で消す。返事には本文を入れない（番号・時刻・名前だけ）。
CREATE TABLE reminder_operations (
    event_id text PRIMARY KEY,
    reply text,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX reminder_operations_created ON reminder_operations (created_at);

-- 「この人からのリマインダーを止める」。user_id が受け取る側、blocked_user_id が止められた作成者。
CREATE TABLE reminder_blocks (
    user_id text NOT NULL,
    blocked_user_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, blocked_user_id)
);
-- 退会した作成者の掃除。
CREATE INDEX reminder_blocks_blocked ON reminder_blocks (blocked_user_id);
