package zoo

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.selects.select
import kotlinx.coroutines.supervisorScope

/** 失効は通信障害と区別する。取り消された要求からは失効も発行しない。 */
val Throwable.deniesDisplayAccess: Boolean
    get() = this is ApiException && (status == 401 || status == 403 || status == 404 || status == 410)

enum class DisplayOrigin { Saved, Current }

/**
 * 一回の読み取り。保存先や通信は Session / Repository が所有し、画面は要求ごとに結果の採用条件を渡す。
 * null は控えなし。空の一覧は控えでも今回の結果でも有効な値。
 * 同じ表示を構成する必須の読み取りは and で束ね、控え同士、今回の応答同士だけを組み合わせる。
 */
class DisplayRead<T : Any>(
    private val saved: (suspend () -> T?)? = null,
    private val latest: suspend () -> T,
) {
    fun <U : Any> and(other: DisplayRead<U>): DisplayRead<Pair<T, U>> = DisplayRead(
        saved = if (saved == null || other.saved == null) null else ({
            val (left, right) = parallel(saved, other.saved)
            if (left != null && right != null) left to right else null
        }),
        latest = { parallel(latest, other.latest) },
    )

    /**
     * 読み出しは並行、採用は呼び出し元で直列。遅い控えが今回の結果を上書きすることはない。
     * 表示対象・権限・編集の世代が変わったら、以前の要求の失敗も次の画面には渡さない。
     */
    suspend fun collect(
        current: () -> Boolean,
        publish: suspend (T, DisplayOrigin) -> Unit,
    ) = supervisorScope {
        if (!current()) return@supervisorScope
        val cache = saved?.let { read ->
            async {
                try { read() }
                catch (cancelled: CancellationException) { throw cancelled }
                catch (_: Exception) { null }
            }
        }
        val remote = async { latest() }
        var restored = false
        suspend fun restore() {
            restored = true
            val value = cache?.await() ?: return
            currentCoroutineContext().ensureActive()
            if (current()) publish(value, DisplayOrigin.Saved)
        }
        try {
            val savedFirst = cache != null && select {
                remote.onJoin { false }
                cache.onJoin { true }
            }
            if (savedFirst) restore()
            val result = try {
                remote.await()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                currentCoroutineContext().ensureActive()
                if (!current()) return@supervisorScope
                if (!failure.deniesDisplayAccess && !restored) restore()
                if (current()) throw failure
                return@supervisorScope
            }
            currentCoroutineContext().ensureActive()
            if (current()) publish(result, DisplayOrigin.Current)
        } finally {
            cache?.cancel()
        }
    }

    companion object {
        /** ページ境界や表示項目など、同じ要求の必須の結果がどちらも揃うまで外に渡さない。 */
        suspend fun <A, B> parallel(first: suspend () -> A, second: suspend () -> B): Pair<A, B> = coroutineScope {
            val left = async { first() }
            val right = async { second() }
            left.await() to right.await()
        }
    }
}
