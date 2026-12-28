package zoo

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.withContext

/** 同じログインの各窓で、失効が判明した時点で対象の表示を取り消す。 */
class ActivityPubAccess internal constructor(private val app: Session) {
    sealed class Removal(val target: String) {
        class Actor(val id: String) : Removal(ActivityPubDisplay.actor(id))
        data object Audience : Removal(ActivityPubDisplay.audience)
        class Timeline(val name: String) : Removal(homeTimelineCacheKey(name))
        class Post(val id: String) : Removal(ActivityPubDisplay.post(id))
    }

    private val windows = mutableSetOf<(Removal) -> Unit>()
    private val pending = MutableStateFlow(0)

    /** 接続前に別の窓が用意した投稿には、このログインで判明した削除や公開範囲の変更が含まれない。 */
    var acceptsStartupPosts by mutableStateOf(true)
        private set

    fun observe(remove: (Removal) -> Unit): () -> Unit {
        windows.add(remove)
        return { windows.remove(remove) }
    }

    /** 失効処理中に開いた窓には削除前の控えや書き込み世代を渡さない。 */
    suspend fun generation(online: Boolean = true): Long {
        pending.first { it == 0 }
        return if (online) app.platform.activityPubDisplayGeneration() else -1L
    }

    suspend fun revoke(change: Removal) {
        pending.update { it + 1 }
        try {
            if (change is Removal.Post || change === Removal.Audience) acceptsStartupPosts = false
            when (change) {
                is Removal.Post -> app.homeTimelines.remove(change.id)
                is Removal.Actor -> {
                    app.profileFollows.discard(change.id)
                    app.homeTimelines.removeActor(change.id)
                }
                is Removal.Timeline -> app.homeTimelines.deny(change.name)
                Removal.Audience -> app.homeTimelines.clear()
            }
            windows.toList().forEach { it(change) }
            withContext(NonCancellable) { app.platform.revokeActivityPubDisplay(setOf(change.target)) }
        } finally {
            pending.update { it - 1 }
        }
    }
}
