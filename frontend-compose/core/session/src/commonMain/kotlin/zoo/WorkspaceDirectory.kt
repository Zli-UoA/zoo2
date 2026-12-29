package zoo

/** 参照専用。招待や送信の許可は現在の connectionRows で別に確認する。 */
class WorkspaceDirectory(
    val channels: List<Row>, val members: List<Row>, val users: List<Row>,
    val ready: Boolean = true, val denied: Boolean = false, previous: WorkspaceDirectory? = null,
) {
    val byId = channels.associateBy { it.text("id") }
    val membersByChannel = members.groupBy { it.text("channel_id") }
    val usersById = users.associateBy { it.text("id") }
    val usernames = users.mapTo(mutableSetOf()) { it.text("user_name") }

    val memberIds = membersByChannel.mapValues { (_, rows) ->
        rows.asSequence().filterNot { it.present("deleted_at") }.map { it.text("user_id") }.toSet()
    }

    /** 表示名・新着だけの更新なら同じ世代。以前見えていた範囲が狭くなるときは直ちに切り離す。 */
    val access: Any = previous?.takeIf { old ->
        old.ready && old.memberIds.all { (id, before) -> memberIds[id].orEmpty().containsAll(before) } &&
            old.byId.all { (id, before) ->
                val now = byId[id]
                now != null && (before === now || !now.present("deleted_at") &&
                    now.flag("is_private") == before.flag("is_private") &&
                    now.indicatesEncryption() == before.indicatesEncryption() &&
                    now.flag("is_nsfw") == before.flag("is_nsfw"))
            } && old.usersById.all { (id, before) ->
                val now = usersById[id]
                now != null && (before === now || now.flag("is_guest") == before.flag("is_guest") &&
                    now.flag("is_deactivated") == before.flag("is_deactivated"))
            }
    }?.access ?: Any()

    fun matches(rooms: List<Row>, memberships: List<Row>, people: List<Row>) =
        channels === rooms && members === memberships && users === people

    companion object {
        val Empty = WorkspaceDirectory(emptyList(), emptyList(), emptyList(), ready = false)
        val Denied = WorkspaceDirectory(emptyList(), emptyList(), emptyList(), ready = false, denied = true)
    }
}
