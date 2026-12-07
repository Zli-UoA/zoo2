package zoo.android

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import zoo.Row
import zoo.text

/** 前回のアプリで応答を受け取れなかった送信が、サーバーに届いていたか。 */
internal enum class RestoredSendOutcome {
    /** 受け付け済み（その後に削除されたものも含む）。もう一度送らない。 */
    Delivered,
    /** 届いていない。失敗した送信として「下書きに戻す」を出す。 */
    NotDelivered,
    /** まだ決められない。「送信中」のまま残し、あとで元の ID で確かめ直す。 */
    Undetermined,
    /**
     * 登録済みスラッシュコマンドとして送ったもの。コマンドの API は送信 ID を使わないので、実行されたかを元の ID で確かめられない。
     * 同じ操作を二度実行させないよう、「下書きに戻す」も確かめ直しも出さずに終える。
     */
    Unconfirmable,
}

/**
 * `POST /api/messages/forwards/resolve` の応答（`{"data":{"items":{id:{"status":...}}}}`）から、ID ごとの `status` を取り出す。
 * 形が違うときは null（確かめられなかったものとして扱う）。
 */
internal fun resolvedSendStatuses(response: JsonElement): Map<String, String?>? {
    val items = ((response as? JsonObject)?.get("data") as? JsonObject)?.get("items") as? JsonObject ?: return null
    return items.mapValues { (_, item) -> ((item as? JsonObject)?.get("status") as? JsonPrimitive)?.contentOrNull }
}

/**
 * `unavailable` は「無い」だけでなく「見えない」（非公開チャンネルから外れている間など）も含む。
 * 今そのチャンネルに参加しているときだけ、届いていないと決める。参加していなければ、参加し直したときに確かめ直す。
 * `command` は登録済みスラッシュコマンドとして送ったもの（コマンドが無く通常の投稿へ切り替えたものは含まない）。元の ID の
 * 投稿が見つかったとき（通常の投稿に切り替えて届いていた）だけ届いたと決め、それ以外は [RestoredSendOutcome.Unconfirmable]。
 */
internal fun restoredSendOutcome(status: String?, member: Boolean, command: Boolean = false): RestoredSendOutcome = when {
    status == "ok" || status == "deleted" -> RestoredSendOutcome.Delivered
    command -> RestoredSendOutcome.Unconfirmable
    status == "unavailable" -> if (member) RestoredSendOutcome.NotDelivered else RestoredSendOutcome.Undetermined
    else -> RestoredSendOutcome.Undetermined
}

/**
 * 照合の応答を受けた時点で、送信先のチャンネルに参加していると言えるか。画面の効果が写した参加情報（[synced]・[joined]）と、
 * 応答を受けた時点で読み直した今の接続の参加情報（[joinedNow]。無効になっていれば null）の両方で参加しているときだけ true。
 * 片方でも未確定・不参加なら、`unavailable` を「届いていない」と決めない（参加情報が追いついたときに確かめ直す）。
 */
internal fun restoredSendMember(key: String, synced: Boolean, joined: Set<String>, joinedNow: Set<String>?): Boolean {
    val channel = key.substringBefore(':')
    return synced && channel in joined && joinedNow != null && channel in joinedNow
}

/**
 * 今の接続で同期し終えた参加情報（`SyncedTable.connectionRows`）から、自分が参加しているチャンネルを取り出す。
 * まだ追いついていない（再接続の直後など）ときは null。切断前の参加情報で「届いていない」と決めないために使う。
 */
internal fun syncedJoinedChannels(connectionRows: List<Row>?, userId: String): Set<String>? =
    connectionRows?.filter { it.text("user_id") == userId }?.mapTo(mutableSetOf()) { it.text("channel_id") }
