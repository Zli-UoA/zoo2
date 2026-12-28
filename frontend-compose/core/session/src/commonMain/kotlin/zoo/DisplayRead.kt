package zoo

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.selects.select
import kotlinx.coroutines.supervisorScope
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlin.coroutines.AbstractCoroutineContextElement
import kotlin.coroutines.CoroutineContext
import kotlin.coroutines.EmptyCoroutineContext

/** 失効は通信障害と区別する。取り消された要求からは失効も発行しない。 */
val Throwable.deniesDisplayAccess: Boolean
    get() = this is ApiException && (status == 401 || status == 403 || status == 404 || status == 410)

/** 必須の読み取りの失効だけを、ほかの子のキャンセル完了より先に親へ渡す。 */
private class DisplayDenial : AbstractCoroutineContextElement(Key) {
    companion object Key : CoroutineContext.Key<DisplayDenial>
    val cause = CompletableDeferred<ApiException>()
}

enum class DisplayOrigin { Saved, Current }

/** 本文や配列を欠く壊れた応答は、確定した空一覧と区別する。 */
fun JsonElement.confirmedRows(): List<Row> {
    val rows = if (this is JsonObject && "txid" in this) getValue("data") else this
    return rows.jsonArray.map { it.jsonObject }
}

suspend fun <T> Session.prepareDisplay(prepare: () -> T): T =
    withContext(platform.dataDispatcher ?: EmptyCoroutineContext) { prepare() }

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
        refresh: Boolean = true,
        onDenied: suspend (ApiException) -> Unit = {},
        publish: suspend (T, DisplayOrigin) -> Unit,
    ) {
        if (!current()) return
        // 控えも呼び出した画面の子。取り消しを待つ DB ドライバでも失効の通知を止めない。
        val owner = CoroutineScope(currentCoroutineContext())
        val cache = saved?.let { read ->
            owner.async {
                try { read() }
                catch (cancelled: CancellationException) { throw cancelled }
                catch (_: Exception) { null }
            }
        }
        var restored = false
        suspend fun restore() {
            restored = true
            val value = cache?.await() ?: return
            currentCoroutineContext().ensureActive()
            if (current()) publish(value, DisplayOrigin.Saved)
        }
        if (!refresh) {
            restore()
            return
        }
        try {
            supervisorScope {
                val denied = DisplayDenial()
                val remote = async(denied) { latest() }
                val savedFirst = cache != null && select {
                    denied.cause.onJoin { false }
                    remote.onJoin { false }
                    cache.onJoin { true }
                }
                if (savedFirst) restore()
                val result = try {
                    select<T> {
                        denied.cause.onAwait { throw it }
                        remote.onAwait { it }
                    }
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (failure: Exception) {
                    currentCoroutineContext().ensureActive()
                    if (!current()) return@supervisorScope
                    if (failure is ApiException && failure.deniesDisplayAccess) {
                        cache?.cancel()
                        onDenied(failure)
                    } else if (!restored) restore()
                    if (current()) throw failure
                    return@supervisorScope
                }
                currentCoroutineContext().ensureActive()
                if (current()) publish(result, DisplayOrigin.Current)
            }
        } finally {
            cache?.cancel()
        }
    }

    companion object {
        /** ページ境界や表示項目など、同じ要求の必須の結果がどちらも揃うまで外に渡さない。 */
        suspend fun <A, B> parallel(first: suspend () -> A, second: suspend () -> B): Pair<A, B> = coroutineScope {
            val left = async { readSource(first) }
            val right = async { readSource(second) }
            val a = left.await()
            val b = right.await()
            a.getOrThrow() to b.getOrThrow()
        }

        // 一方の一時的な障害で他方の失効通知を取り消さない。失効と画面破棄は直ちに伝える。
        private suspend fun <A> readSource(read: suspend () -> A): Result<A> = try {
            Result.success(read())
        } catch (failure: Exception) {
            if (failure is CancellationException) throw failure
            if (failure is ApiException && failure.deniesDisplayAccess) {
                currentCoroutineContext()[DisplayDenial]?.cause?.complete(failure)
                throw failure
            }
            Result.failure(failure)
        }
    }
}
