package zoo

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import io.ktor.http.encodeURLParameter
import kotlinx.serialization.json.jsonObject

suspend fun Session.readProfileAccount(actor: String, generation: Long): Row {
    val account = readActivityPub("/api/activitypub/accounts?actor=${actor.encodeURLParameter()}", generation).jsonObject
    require(account.text("id") == actor)
    return account
}

/** フォロー状態は保存しない。開いている窓と、受理した操作の完了までだけ共有する。 */
class ProfileFollows internal constructor(private val app: Session) {
    enum class Relation { None, Requested, Accepted }
    private val accounts = mutableMapOf<String, Account>()
    private var change = Long.MIN_VALUE

    fun open(id: String) = accounts.getOrPut(id) { Account(id) }.also { it.windows++ }

    internal fun discard(id: String) {
        accounts.remove(id)?.invalidate()
    }

    inner class Account internal constructor(private val id: String) {
        internal var windows = 0
        private var connected: Int? by mutableStateOf(null)
        private var confirmed: Relation? by mutableStateOf(null)
        val relation get() = confirmed.takeIf { connected == app.networkRevision }
        var pending by mutableStateOf(false)
            private set
        var revision = 0L
            private set

        internal fun invalidate() {
            revision++
            confirmed = null
        }

        private fun accept(account: Row) {
            connected = app.networkRevision
            confirmed = when {
                !account.flag("remote") || id == app.config.userId -> null
                !account.present("following") -> Relation.None
                account.flag("following") -> Relation.Accepted
                else -> Relation.Requested
            }
        }

        fun confirm(account: Row, started: Long) {
            if (started == revision && !pending && account.text("id") == id) accept(account)
        }

        fun toggle(request: (suspend () -> Unit) -> Unit) {
            val before = relation ?: return
            if (pending || !app.env.online || accounts[id] !== this) return
            pending = true
            val started = ++revision
            val connection = app.networkRevision
            request {
                try {
                    val follow = before == Relation.None
                    val result = app.api.request("/api/activitypub/follows", if (follow) "POST" else "DELETE", obj("actor" to id))
                    if (!follow) {
                        confirmed = Relation.None
                        app.activityPubAccess.revoke(ActivityPubAccess.Removal.Audience)
                    } else {
                        confirmed = null
                        if (started != revision || connection != app.networkRevision) return@request
                        require(result.jsonObject.text("actor_id") == id)
                        // 一覧は最大500件。操作前の取得とも共有せず、本人の結果だけを確認する。
                        val account = try {
                            app.readProfileAccount(id, ++change)
                        } catch (failure: ApiException) {
                            if (started == revision && failure.deniesDisplayAccess) {
                                app.activityPubAccess.revoke(ActivityPubAccess.Removal.Actor(id))
                            }
                            throw failure
                        }
                        if (started == revision && connection == app.networkRevision) accept(account)
                    }
                } finally {
                    pending = false
                    revision++
                    releaseIfUnused()
                }
            }
        }

        fun close() {
            windows--
            releaseIfUnused()
        }

        private fun releaseIfUnused() {
            if (windows == 0 && !pending && accounts[id] === this) accounts.remove(id)
        }
    }
}
