package zoo.android

import zoo.Row
import zoo.text

/**
 * 今の接続で同期し終えた参加情報（`SyncedTable.connectionRows`）から、自分が参加しているチャンネルを取り出す。
 * まだ追いついていない（再接続の直後など）ときは null。切断前の参加情報で「届いていない」と決めないために使う。
 */
fun syncedJoinedChannels(connectionRows: List<Row>?, userId: String): Set<String>? =
    connectionRows?.filter { it.text("user_id") == userId }?.mapTo(mutableSetOf()) { it.text("channel_id") }
