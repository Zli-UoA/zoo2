-- atlas:txmode none

-- messages(user_id, id) と message_reactions(user_id, message_id)（#958）が、user_id 単独の索引の
-- 先頭列と同じ検索・外部キーの参照を満たすため、重複する単一列の索引を削除する（書き込みと容量を減らす）。
-- どちらも読み取り専用の索引で、アプリのコードは索引名を指定しない。
DROP INDEX CONCURRENTLY IF EXISTS idx_messages_user_id;
DROP INDEX CONCURRENTLY IF EXISTS idx_message_reactions_user_id;
