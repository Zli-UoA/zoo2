-- Slack でチャンネルを作った人の Slack ID。取り込みで作ったチャンネルの所有者を、その人にそろえるために持つ。
-- NULL 許容の列の追加なので、適用前のバックエンドが動いたままでも壊れない
ALTER TABLE slack_channels ADD COLUMN creator_slack_user_id text;
-- プレースホルダが持つチャンネルの所有者を、連携した本人へ移すときに引く (channels は数千行の規模)
CREATE INDEX idx_channels_created_user_id ON channels (created_user_id);
