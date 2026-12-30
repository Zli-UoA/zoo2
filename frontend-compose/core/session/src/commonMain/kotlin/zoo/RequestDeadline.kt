package zoo

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * [block]（認証ヘッダーの取得・トークンの更新から、応答の本文を読み終えるまで）の結果を [millis] だけ待つ。期限を過ぎたら
 * null を返し、待つのをやめる。トークンの更新は取り消せない（`NonCancellable`）ので、[block] を [scope] の別の処理で動かし、
 * 呼び出し側はその完了を待たない。[cancelLate] なら期限後に [block] を取り消し（更新は終わるまで続く。終わった後の要求は
 * 送らない）、そうでなければ最後まで動かして結果を捨てる（保存は届いたかが分からないまま、次の保存の `base_rev` で競合を検知する）。
 * [block] の失敗はそのまま投げる。[onLate] は、期限を過ぎて最後まで動かすとき（[cancelLate] でないとき）に、期限の時点で
 * 呼び、返した関数に後から届いた結果（成功・失敗）を渡す（[scope] が終わったら渡さない）。
 */
internal suspend fun <T : Any> awaitWithin(
    scope: CoroutineScope, millis: Long, cancelLate: Boolean = true,
    onLate: (() -> (Result<T>) -> Unit)? = null, block: suspend () -> T,
): T? {
    // 失敗で scope（Session）を取り消さないよう、結果として受け取る。
    val job = scope.async { runCatching { block() } }
    val result = try {
        withTimeoutOrNull(millis) { job.await() }
    } catch (cancelled: CancellationException) {
        job.cancel()
        throw cancelled
    }
    if (result == null) {
        if (cancelLate) job.cancel()
        else onLate?.invoke()?.let { finished ->
            scope.launch {
                val late = try { job.await() } catch (_: CancellationException) { return@launch }
                finished(late)
            }
        }
        return null
    }
    return result.getOrThrow()
}
